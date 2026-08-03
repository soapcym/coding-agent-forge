import { randomUUID } from "node:crypto";

import { AgentLoop } from "../agent/agent-loop.js";
import { createPlanCoordinator } from "../planning/coordinator.js";
import {
  APPROVAL_CORE_LIMITS,
  APPROVAL_CORE_SCHEMA_VERSION,
  ApprovalContractDecodeError,
  approvalGuiCategoryForTool,
  decodeApprovalCoreCommand,
  type ApprovalCoreCommand,
  type ApprovalCoreErrorCode,
  type ApprovalCoreResponse,
  type ApprovalCoreResponseData,
  type ApprovalCoreSessionGrant,
  type ApprovalCoreState,
  type ApprovalGuiSessionGrant,
  type ApprovalGuiState,
} from "../approval/approval-contract.js";
import {
  SessionApprovalError,
  SessionApprovalManager,
} from "../approval/session-grants.js";
import { FakeModel } from "../models/fake-model.js";
import { AgentSession } from "../session/agent-session.js";
import type { AgentSessionInitialContext } from "../session/agent-session.js";
import type { AgentEvent } from "../session/events.js";
import { projectReadOnlyTools } from "../tools/filesystem-tools.js";
import type { Tool } from "../tools/tool.js";
import { ToolExecutionError } from "../tools/tool-error.js";
import { ToolRegistry } from "../tools/tool-registry.js";
import { InMemoryTrajectorySink } from "../trajectory/trajectory.js";
import { DeclaredReadOnlyWorkspaceDiffTracker } from "../trajectory/workspace-diff.js";
import {
  CONTEXT_RESUME_CORE_SCHEMA_VERSION,
  type ContextResumeCore,
  type ContextResumeCoreResponse,
} from "../context-resume/context-resume-core.js";
import {
  CORE_EXPORT_LIMITS,
  CORE_EXPORT_SCHEMA_VERSION,
  CoreExportError,
  type CoreExportErrorCode,
  type CoreExportStatus,
  type CoreSessionExportMessageV1,
  type CoreSessionExportV1,
} from "../export/export-contract.js";
import {
  GUI_LOCAL_EXPORT_SCHEMA_VERSION,
  GuiLocalExportContractError,
  decodeGuiLocalExportCommand,
  type GuiLocalExportCommand,
  type GuiLocalExportResponse,
} from "../gui-export/local-export-contract.js";
import {
  GUI_CORE_LIMITS,
  GUI_CORE_SCHEMA_VERSION,
  GuiContractDecodeError,
  decodeGuiCoreCommand,
  type GuiCoreCommand,
  type GuiCoreErrorCode,
  type GuiCoreResponse,
  type GuiCoreResponseData,
  type GuiEventEnvelope,
  type GuiProviderMode,
  type GuiSession,
  type GuiSnapshot,
} from "../gui-prototype/core-contract.js";
import {
  GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION,
  decodeGuiCheckpointReplayCommand,
  type GuiCheckpointReplayCommand,
  type GuiCheckpointReplayResponse,
  type GuiCheckpointReplayResponseData,
} from "../gui-replay/replay-contract.js";
import {
  HostCheckpointReplayCatalogError,
  type HostCheckpointReplayCatalog,
} from "./checkpoint-replay-catalog.js";
import type { TrustedDirectoryPicker } from "./directory-picker-contract.js";
import {
  type LocalExportBinding,
  type LocalSecureExportHost,
} from "./local-export.js";
import {
  ProjectGrantError,
  ProjectGrantStore,
} from "./project-grants.js";
import {
  GUI_THREAD_LIMITS,
  GUI_THREAD_SCHEMA_VERSION,
  GuiThreadContractError,
  decodeGuiThreadCommand,
  type GuiThreadCommand,
  type GuiThreadErrorCode,
  type GuiThreadProjection,
  type GuiThreadResponse,
  type GuiThreadResponseData,
  type GuiThreadSummary,
} from "../gui-thread/thread-contract.js";
import {
  FileThreadStore,
  ThreadStoreError,
} from "../thread/file-thread-store.js";
import { PersistentThreadRuntime } from "../thread/persistent-thread-runtime.js";
import { ProjectContextManager } from "../context/project-context.js";
import { createInspectWorkspaceChangesTool } from "../tools/workspace-changes-tool.js";
import {
  createPersistentThread,
  type PersistentThread,
  type ThreadContextLimits,
  type ThreadSummarizer,
} from "../thread/thread.js";

const MAX_RETAINED_EVENTS = 500;
const MAX_RETAINED_EVENT_BYTES = 2 * 1024 * 1024;
const MAX_RETAINED_SESSIONS = 20;
const MAX_RETAINED_RUN_RECORDS = 100;
const MAX_ARCHIVED_SESSIONS = 50;
const MAX_TERMINAL_EVENTS_PER_SESSION = 64;
const MAX_ARCHIVED_EVIDENCE_BYTES = 256 * 1024;
const DEFAULT_THREAD_CONTEXT_LIMITS: ThreadContextLimits = {
  maxMessages: 128,
  maxBytes: 256 * 1024,
  recentTurns: 16,
};
const RETRY_REVALIDATION_DIRECTIVE = [
  "Retry safety requirement:",
  "- Re-read and revalidate current workspace state before any side effect.",
  "- Re-evaluate current tool permissions and obtain fresh approval.",
  "- Do not replay prior tool calls or approvals.",
  "",
  "Original user task:",
].join("\n");

export type GuiSessionFactory = (
  canonicalWorkspace: string,
  options: {
    sessionIdFactory: () => string;
    runIdFactory: () => string;
    readOnlyTools: Tool[];
    validateGrant: () => Promise<void>;
    initialContext?: AgentSessionInitialContext;
  },
) =>
  | AgentSession
  | {
      session: AgentSession;
      providerMode: GuiProviderMode;
    };

interface SessionRuntime {
  projectId: string;
  grantId: string;
  session: AgentSession;
  providerMode: GuiProviderMode;
  events: GuiEventEnvelope[];
  createdAt: string;
  lastActivityAt: string;
  nextSequence: number;
  pendingTask?: {
    displayTask: string;
    sourceRunId?: string;
  };
  runRecords: Map<
    string,
    {
      task: string;
      sourceRunId?: string;
      terminal: boolean;
      stopReason?: "completed" | "max_steps" | "failed" | "cancelled";
    }
  >;
  toolStartedAt: Map<string, number>;
  currentRunId?: string;
  abortController?: AbortController;
  approvals: SessionApprovalManager;
  approvalRevocations: Map<string, string>;
  unsubscribe: () => void;
  runPromise?: Promise<void>;
  threadId?: string;
  onRunStarted?: (runId: string) => void;
}

interface ProjectRuntime {
  sessions: Map<string, SessionRuntime>;
  sessionOrder: string[];
  archivedEvidence: Array<{
    sessionId: string;
    terminalEvents: GuiEventEnvelope[];
  }>;
  selectedSessionId?: string;
  selectedThreadId?: string;
}

export interface LocalGuiCoreHostOptions {
  grantStore: ProjectGrantStore;
  directoryPicker: TrustedDirectoryPicker;
  /**
   * Optional Host-owned read-only checkpoint catalog. Supplying it transfers
   * lifecycle ownership to this Host; close() releases its owner lock.
   */
  checkpointReplayCatalog?: Pick<
    HostCheckpointReplayCatalog,
    "listSessions" | "openReplay" | "close"
  >;
  /**
   * Optional Host-owned Context/Resume authority. Renderer callers can reach
   * only its strictly decoded command contract through executeContextResume.
   */
  contextResumeCore?: Pick<
    ContextResumeCore,
    | "attachSession"
    | "captureCheckpoint"
    | "terminalCheckpointEnabled"
    | "execute"
      | "close"
  >;
  /**
   * Optional Host-owned local export side-effect boundary. Renderer input can
   * only reach it through the strict product command decoder.
   */
  localExportHost?: Pick<
    LocalSecureExportHost,
    "prepareIntent" | "confirm" | "close"
  >;
  /** Host-owned durable Thread store. No storage path crosses this boundary. */
  threadStore?: FileThreadStore;
  threadSummarizer?: ThreadSummarizer;
  threadContextLimits?: ThreadContextLimits;
  sessionFactory?: GuiSessionFactory;
  providerStatus?: () => GuiSnapshot["provider"];
  approvalNowFactory?: () => Date;
  approvalGrantIdFactory?: () => string;
}

export class GuiHostError extends Error {
  constructor(
    readonly code: GuiCoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "GuiHostError";
  }
}

/**
 * Trusted process-local GUI Host.
 *
 * It is the only G1B component allowed to resolve grant IDs to paths or create
 * AgentLoop, FakeModel, ToolRegistry, and AgentSession instances. Renderer
 * requests are decoded before dispatch and every project-scoped operation
 * revalidates the directory grant.
 */
export class LocalGuiCoreHost {
  private readonly runtimes = new Map<string, ProjectRuntime>();
  private readonly sessionFactory: GuiSessionFactory;
  private readonly lifecycleController = new AbortController();
  private selectedProjectId: string | undefined;
  private closePromise: Promise<void> | undefined;
  private readonly activeThreadRuns = new Map<
    string,
    { controller: AbortController; completion: Promise<void> }
  >();
  private closed = false;

  constructor(private readonly options: LocalGuiCoreHostOptions) {
    this.sessionFactory =
      options.sessionFactory ?? createDefaultOfflineSession;
  }

  async execute(raw: unknown): Promise<GuiCoreResponse> {
    let command: GuiCoreCommand;
    try {
      command = decodeGuiCoreCommand(raw);
    } catch (error) {
      const decodeError =
        error instanceof GuiContractDecodeError
          ? error
          : new GuiContractDecodeError(
              "INVALID_REQUEST",
              "Invalid GUI Core request.",
            );
      return failure(
        safeRequestId(raw),
        decodeError.code,
        decodeError.message,
      );
    }

    if (this.closed) {
      return failure(
        command.requestId,
        "HOST_UNAVAILABLE",
        "The GUI Core Host is closed.",
      );
    }

    try {
      const data = await this.dispatch(command);
      this.assertOpen();
      return {
        schemaVersion: GUI_CORE_SCHEMA_VERSION,
        requestId: command.requestId,
        ok: true,
        data,
      };
    } catch (error) {
      if (this.closed) {
        return failure(
          command.requestId,
          "HOST_UNAVAILABLE",
          "The GUI Core Host is closed.",
        );
      }
      const normalized = normalizeHostError(error);
      return failure(
        command.requestId,
        normalized.code,
        normalized.message,
      );
    }
  }

  async executeThread(raw: unknown): Promise<GuiThreadResponse> {
    let command: GuiThreadCommand;
    try {
      command = decodeGuiThreadCommand(raw);
    } catch (error) {
      const code =
        error instanceof GuiThreadContractError
          ? error.code
          : "INVALID_REQUEST";
      return threadFailure(safeRequestId(raw), code, "Invalid GUI Thread request.");
    }
    if (this.closed) {
      return threadFailure(
        command.requestId,
        "HOST_UNAVAILABLE",
        "The GUI Thread Host is closed.",
      );
    }
    if (
      this.options.threadStore === undefined ||
      this.options.threadSummarizer === undefined
    ) {
      return threadFailure(
        command.requestId,
        "THREAD_STORE_UNAVAILABLE",
        "Persistent Threads are unavailable.",
      );
    }
    try {
      const data = await this.dispatchThread(command);
      this.assertOpen();
      return {
        schemaVersion: GUI_THREAD_SCHEMA_VERSION,
        requestId: command.requestId,
        ok: true,
        data,
      };
    } catch (error) {
      if (this.closed) {
        return threadFailure(
          command.requestId,
          "HOST_UNAVAILABLE",
          "The GUI Thread Host is closed.",
        );
      }
      const normalized = normalizeThreadHostError(error);
      return threadFailure(
        command.requestId,
        normalized.code,
        normalized.message,
      );
    }
  }

  async executeApproval(raw: unknown): Promise<ApprovalCoreResponse> {
    let command: ApprovalCoreCommand;
    try {
      command = decodeApprovalCoreCommand(raw);
    } catch (error) {
      const decodeError =
        error instanceof ApprovalContractDecodeError
          ? error
          : new ApprovalContractDecodeError(
              "INVALID_REQUEST",
              "Invalid Approval Core request.",
            );
      return approvalFailure(
        safeApprovalRequestId(raw),
        decodeError.code,
        decodeError.message,
      );
    }
    if (this.closed) {
      return approvalFailure(
        command.requestId,
        "HOST_UNAVAILABLE",
        "The GUI Core Host is closed.",
      );
    }
    try {
      const data = await this.dispatchApproval(command);
      this.assertOpen();
      return {
        schemaVersion: APPROVAL_CORE_SCHEMA_VERSION,
        requestId: command.requestId,
        ok: true,
        data,
      };
    } catch (error) {
      if (this.closed) {
        return approvalFailure(
          command.requestId,
          "HOST_UNAVAILABLE",
          "The GUI Core Host is closed.",
        );
      }
      const normalized = normalizeApprovalHostError(error);
      return approvalFailure(
        command.requestId,
        normalized.code,
        normalized.message,
      );
    }
  }

  async executeGuiApproval(raw: unknown): Promise<ApprovalCoreResponse> {
    let command: ApprovalCoreCommand;
    try {
      command = decodeApprovalCoreCommand(raw);
    } catch (error) {
      const decodeError =
        error instanceof ApprovalContractDecodeError
          ? error
          : new ApprovalContractDecodeError(
              "INVALID_REQUEST",
              "Invalid renderer Approval Core request.",
            );
      return approvalFailure(
        safeApprovalRequestId(raw),
        decodeError.code,
        decodeError.message,
      );
    }
    if (
      ![
        "inspect_gui_approval_state",
        "gui_allow_approval",
        "gui_deny_approval",
        "gui_cancel_approval",
        "gui_revoke_session_grant",
      ].includes(command.command)
    ) {
      return approvalFailure(
        command.requestId,
        "UNKNOWN_COMMAND",
        "This Approval Core command is not exposed to the renderer.",
      );
    }
    return this.executeApproval(command);
  }

  async executeCheckpointReplay(
    raw: unknown,
  ): Promise<GuiCheckpointReplayResponse> {
    let command: GuiCheckpointReplayCommand;
    try {
      command = decodeGuiCheckpointReplayCommand(raw);
    } catch {
      return checkpointReplayFailure(
        safeRequestId(raw),
        "INVALID_REQUEST",
      );
    }
    if (this.closed) {
      return checkpointReplayFailure(
        command.requestId,
        "CATALOG_CLOSED",
      );
    }
    const catalog = this.options.checkpointReplayCatalog;
    if (catalog === undefined) {
      return checkpointReplayFailure(
        command.requestId,
        "STORE_UNAVAILABLE",
      );
    }
    try {
      await this.resolveProject(command.projectId, command.grantId);
      this.assertOpen();
      const data: GuiCheckpointReplayResponseData =
        command.command === "list_checkpoint_sessions"
          ? {
              kind: "checkpoint_session_catalog",
              catalog: await catalog.listSessions(command.projectId),
            }
          : {
              kind: "checkpoint_replay_opened",
              replay: await catalog.openReplay({
                projectId: command.projectId,
                sessionId: command.sessionId,
                checkpointId: command.checkpointId,
                payloadDigest: command.payloadDigest,
              }),
            };
      // Revalidate after the potentially slow file read so revocation wins the
      // race before sensitive checkpoint content crosses the Host boundary.
      await this.resolveProject(command.projectId, command.grantId);
      this.assertOpen();
      return {
        schemaVersion: GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION,
        requestId: command.requestId,
        ok: true,
        data,
      };
    } catch (error) {
      if (this.closed) {
        return checkpointReplayFailure(
          command.requestId,
          "CATALOG_CLOSED",
        );
      }
      if (error instanceof ProjectGrantError) {
        return checkpointReplayFailure(
          command.requestId,
          "PROJECT_GRANT_REQUIRED",
        );
      }
      if (error instanceof HostCheckpointReplayCatalogError) {
        return checkpointReplayFailure(command.requestId, error.code);
      }
      return checkpointReplayFailure(
        command.requestId,
        "STORE_UNAVAILABLE",
      );
    }
  }

  async executeContextResume(
    raw: unknown,
  ): Promise<ContextResumeCoreResponse> {
    const core = this.options.contextResumeCore;
    if (this.closed || core === undefined) {
      return contextResumeUnavailable(raw);
    }
    const response = await core.execute(raw);
    if (
      response.ok &&
      response.data.kind === "session_deleted"
    ) {
      this.removeDeletedSession(
        response.data.projectId,
        response.data.sessionId,
      );
    }
    return response;
  }

  async executeLocalExport(
    raw: unknown,
  ): Promise<GuiLocalExportResponse> {
    let command: GuiLocalExportCommand;
    try {
      command = decodeGuiLocalExportCommand(raw);
    } catch (error) {
      const code =
        error instanceof GuiLocalExportContractError &&
        error.code === "UNKNOWN_SCHEMA"
          ? "EXPORT_UNSUPPORTED_VERSION"
          : "EXPORT_INVALID_REQUEST";
      return localExportFailure(
        safeLocalExportRequestId(raw),
        code,
        code === "EXPORT_UNSUPPORTED_VERSION"
          ? "Unsupported local export schema version."
          : "Invalid local export request.",
      );
    }
    const exportHost = this.options.localExportHost;
    if (this.closed || exportHost === undefined) {
      return localExportFailure(
        command.requestId,
        "EXPORT_CLOSED",
        "Secure local export is unavailable.",
      );
    }
    try {
      const projection =
        command.command === "prepare_session_export"
          ? await exportHost.prepareIntent({
              schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
              binding: exportBinding(command),
              format: command.format,
              document: await this.createCurrentRunExportDocument(
                command,
              ),
            })
          : await exportHost.confirm({
              schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
              intentId: command.intentId,
              projectId: command.projectId,
              grantId: command.grantId,
              sessionId: command.sessionId,
              runId: command.runId,
              exportDigest: command.exportDigest,
              decision: command.decision,
              overwrite: command.overwrite,
            });
      this.assertOpen();
      return {
        schemaVersion: GUI_LOCAL_EXPORT_SCHEMA_VERSION,
        requestId: command.requestId,
        ok: true,
        data: {
          kind: "local_export",
          projection,
        },
      };
    } catch (error) {
      const normalized = normalizeLocalExportError(error);
      return localExportFailure(
        command.requestId,
        normalized.code,
        normalized.message,
      );
    }
  }

  /**
   * Trusted authority callback for LocalSecureExportHost. A prepared intent
   * becomes stale as soon as the grant, selected run, terminal state, or Host
   * lifecycle changes.
   */
  async isCurrentLocalExportBinding(
    binding: LocalExportBinding,
  ): Promise<boolean> {
    if (this.closed) return false;
    try {
      await this.resolveProject(binding.projectId, binding.grantId);
      const runtime = this.requireRuntime(
        binding.projectId,
        binding.grantId,
        binding.sessionId,
      );
      return isCurrentTerminalExportRun(runtime, binding.runId);
    } catch {
      return false;
    }
  }

  /**
   * Trusted callback target for a Session created by Context/Resume Core.
   * It accepts process objects, never renderer JSON, and is invoked only after
   * Core has validated the exact recovery binding and current project grant.
   */
  registerCoreResumedSession(input: {
    projectId: string;
    grantId: string;
    session: AgentSession;
    instruction: string;
    sourceRunId: string;
    runId: string;
    abortController: AbortController;
    approvals: SessionApprovalManager;
  }): void {
    this.assertOpen();
    const projectRuntime =
      this.runtimes.get(input.projectId) ?? {
        sessions: new Map<string, SessionRuntime>(),
        sessionOrder: [],
        archivedEvidence: [],
      };
    if (projectRuntime.sessions.has(input.session.id)) {
      throw new GuiHostError(
        "SESSION_BUSY",
        "The recovered session already exists in the GUI Host.",
      );
    }
    const runtime = this.runtimeFromSession(
      input.projectId,
      input.grantId,
      input.session,
      input.approvals,
    );
    runtime.pendingTask = {
      displayTask: input.instruction,
      sourceRunId: input.sourceRunId,
    };
    runtime.abortController = input.abortController;
    projectRuntime.sessions.set(input.session.id, runtime);
    projectRuntime.sessionOrder.push(input.session.id);
    projectRuntime.selectedSessionId = input.session.id;
    trimProjectSessions(projectRuntime);
    this.runtimes.set(input.projectId, projectRuntime);
    this.selectedProjectId = input.projectId;
  }

  close(): Promise<void> {
    if (this.closePromise !== undefined) {
      return this.closePromise;
    }
    this.closed = true;
    this.lifecycleController.abort(
      new Error("The GUI Core Host closed."),
    );
    this.closePromise = this.closeOwnedResources();
    return this.closePromise;
  }

  archivedEvidenceCount(projectId: string): number {
    return this.runtimes.get(projectId)?.archivedEvidence.length ?? 0;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new GuiHostError(
        "HOST_UNAVAILABLE",
        "The GUI Core Host is closed.",
      );
    }
  }

  private async closeOwnedResources(): Promise<void> {
    const errors: unknown[] = [];
    const threadCompletions = [...this.activeThreadRuns.values()].map(
      (run) => run.completion,
    );
    for (const run of this.activeThreadRuns.values()) {
      run.controller.abort(new Error("The GUI Core Host closed."));
    }
    try {
      await this.options.localExportHost?.close();
    } catch (error) {
      errors.push(error);
    }
    const contextCore = this.options.contextResumeCore;
    if (contextCore !== undefined) {
      for (const project of this.runtimes.values()) {
        for (const runtime of project.sessions.values()) {
          if (
            runtime.providerMode === "offline_fake" &&
            runtime.threadId === undefined &&
            runtime.session.status === "running"
          ) {
            try {
              await contextCore.captureCheckpoint(
                runtime.projectId,
                runtime.session.id,
                "crash_boundary",
              );
            } catch (error) {
              errors.push(error);
            }
          }
        }
      }
    }
    for (const project of this.runtimes.values()) {
      for (const runtime of project.sessions.values()) {
        runtime.approvals.close("host_closed");
        runtime.abortController?.abort(
          new Error("The GUI Core Host closed."),
        );
        runtime.unsubscribe();
      }
    }
    if (threadCompletions.length > 0) {
      const threadResults = await Promise.allSettled(threadCompletions);
      for (const result of threadResults) {
        if (result.status === "rejected") errors.push(result.reason);
      }
    }
    if (contextCore !== undefined) {
      try {
        await contextCore.close();
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      await this.options.checkpointReplayCatalog?.close();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        "The GUI Core Host could not close every owned resource.",
      );
    }
  }

  private async dispatchApproval(
    command: ApprovalCoreCommand,
  ): Promise<ApprovalCoreResponseData> {
    await this.resolveProject(command.projectId, command.grantId);
    this.assertOpen();
    const runtime = this.requireRuntime(
      command.projectId,
      command.grantId,
      command.sessionId,
    );
    switch (command.command) {
      case "inspect_approval_state":
        return {
          kind: "approval_state",
          state: runtime.approvals.snapshot(),
        };
      case "inspect_gui_approval_state":
        return {
          kind: "gui_approval_state",
          state: projectGuiApprovalState(
            runtime.approvals.snapshot(),
            (this.options.approvalNowFactory?.() ?? new Date())
              .toISOString(),
            (grant) =>
              this.projectGuiSessionGrant(runtime, grant),
          ),
        };
      case "resolve_approval": {
        return this.resolveApprovalCommand(command, runtime, false);
      }
      case "gui_allow_approval":
      case "gui_deny_approval":
      case "gui_cancel_approval":
        return this.resolveApprovalCommand(
          guiResolveCommand(command),
          runtime,
          true,
        );
      case "revoke_session_grant":
        return {
          kind: "session_grant_revoked",
          sessionId: command.sessionId,
          grant: runtime.approvals.revokeGrant(
            command.sessionGrantId,
          ),
        };
      case "gui_revoke_session_grant":
        {
          const sessionGrantId =
            runtime.approvalRevocations.get(command.revocationId);
          if (!sessionGrantId) {
            throw new SessionApprovalError(
              "SESSION_GRANT_NOT_FOUND",
              "The renderer revocation handle does not exist.",
            );
          }
        return {
          kind: "gui_session_grant_revoked",
          projectId: command.projectId,
          grantId: command.grantId,
          sessionId: command.sessionId,
          grant: this.projectGuiSessionGrant(
            runtime,
            runtime.approvals.revokeGrant(sessionGrantId),
          ),
        };
        }
      case "close_session":
        return this.closeSessionRuntime(command, runtime);
    }
  }

  private async createCurrentRunExportDocument(
    command: Extract<
      GuiLocalExportCommand,
      { command: "prepare_session_export" }
    >,
  ): Promise<CoreSessionExportV1> {
    await this.resolveProject(command.projectId, command.grantId);
    this.assertOpen();
    const runtime = this.requireRuntime(
      command.projectId,
      command.grantId,
      command.sessionId,
    );
    if (!isCurrentTerminalExportRun(runtime, command.runId)) {
      throw new CoreExportError(
        "EXPORT_BINDING_STALE",
        "Only the current terminal run can be exported.",
      );
    }
    const record = runtime.runRecords.get(command.runId)!;
    const terminal = [...runtime.events]
      .reverse()
      .find(
        (event) =>
          event.runId === command.runId &&
          isTerminalGuiEvent(event),
      )!;
    const messages: CoreSessionExportMessageV1[] = [];
    let retainedBytes = 0;
    for (const event of runtime.events) {
      if (
        event.runId !== command.runId ||
        (event.type !== "user_message" &&
          event.type !== "assistant_text") ||
        messages.length >= CORE_EXPORT_LIMITS.maxMessages
      ) {
        continue;
      }
      const content = boundExportText(
        event.text,
        CORE_EXPORT_LIMITS.maxMessageBytes,
      );
      const bytes = Buffer.byteLength(content, "utf8");
      if (
        retainedBytes + bytes >
        CORE_EXPORT_LIMITS.maxTotalTextBytes / 2
      ) {
        break;
      }
      messages.push({
        kind:
          event.type === "user_message" ? "request" : "response",
        content,
      });
      retainedBytes += bytes;
    }
    const summary =
      [...messages]
        .reverse()
        .find((message) => message.kind === "response")?.content ??
      "The terminal run did not retain an assistant response.";
    return {
      schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
      kind: "session_summary",
      createdAt: terminal.timestamp,
      references: {
        project: command.projectId,
        session: command.sessionId,
        run: command.runId,
      },
      status: exportStatus(record.stopReason!),
      title: boundExportText(
        record.task,
        CORE_EXPORT_LIMITS.maxTitleBytes,
      ),
      summary: boundExportText(
        summary,
        CORE_EXPORT_LIMITS.maxSummaryBytes,
      ),
      messages,
    };
  }

  private resolveApprovalCommand(
    command: Extract<
      ApprovalCoreCommand,
      { command: "resolve_approval" }
    >,
    runtime: SessionRuntime,
    guiProjection: boolean,
  ): ApprovalCoreResponseData {
    if (
      command.decision === "cancel" &&
      (runtime.session.status !== "running" ||
        runtime.currentRunId !== command.runId ||
        runtime.abortController === undefined ||
        runtime.abortController.signal.aborted)
    ) {
      throw new SessionApprovalError(
        "APPROVAL_STALE",
        "The approval cancel request does not match the active run.",
      );
    }
    const resolution = runtime.approvals.resolveApproval(command);
    if (command.decision === "cancel") {
      runtime.abortController!.abort(
        new Error("The GUI user cancelled the pending approval run."),
      );
    }
    if (guiProjection) {
      return {
        kind: "gui_approval_resolved",
        projectId: command.projectId,
        grantId: command.grantId,
        sessionId: command.sessionId,
        approvalId: resolution.approvalId,
        runId: command.runId,
        toolCallId: command.toolCallId,
        callDigest: command.callDigest,
        policyDigest: command.policyDigest,
        requestExpiresAt: command.requestExpiresAt,
        decision: resolution.decision,
        ...(resolution.sessionGrant
          ? {
              grant: this.projectGuiSessionGrant(
                runtime,
                resolution.sessionGrant,
              ),
            }
          : {}),
      };
    }
    return {
      kind: "approval_resolved",
      sessionId: command.sessionId,
      approvalId: resolution.approvalId,
      decision: resolution.decision,
      ...(resolution.sessionGrant
        ? { sessionGrant: resolution.sessionGrant }
        : {}),
    };
  }

  private projectGuiSessionGrant(
    runtime: SessionRuntime,
    grant: ApprovalCoreSessionGrant,
  ): ApprovalGuiSessionGrant {
    let revocationId = [...runtime.approvalRevocations.entries()]
      .find(([, sessionGrantId]) =>
        sessionGrantId === grant.sessionGrantId
      )?.[0];
    if (!revocationId) {
      const retainedGrantIds = new Set(
        runtime.approvals.snapshot().grants.map(
          (candidate) => candidate.sessionGrantId,
        ),
      );
      for (const [candidate, sessionGrantId] of
        runtime.approvalRevocations) {
        if (!retainedGrantIds.has(sessionGrantId)) {
          runtime.approvalRevocations.delete(candidate);
        }
      }
      if (
        runtime.approvalRevocations.size >=
        APPROVAL_CORE_LIMITS.maxSessionGrants
      ) {
        throw new SessionApprovalError(
          "SESSION_GRANT_LIMIT_REACHED",
          "The renderer revocation-handle limit has been reached.",
        );
      }
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const candidate = `approval-revocation-${randomUUID()}`;
        if (!runtime.approvalRevocations.has(candidate)) {
          revocationId = candidate;
          runtime.approvalRevocations.set(
            candidate,
            grant.sessionGrantId,
          );
          break;
        }
      }
    }
    if (!revocationId) {
      throw new SessionApprovalError(
        "SESSION_GRANT_LIMIT_REACHED",
        "A renderer revocation handle could not be allocated.",
      );
    }
    return projectGuiSessionGrant(grant, revocationId);
  }

  private async dispatchThread(
    command: GuiThreadCommand,
  ): Promise<GuiThreadResponseData> {
    const resolved = await this.resolveProject(
      command.projectId,
      command.grantId,
    );
    const store = this.options.threadStore!;
    switch (command.command) {
      case "list_threads": {
        const all = await store.list(command.projectId);
        await this.requireSameWorkspace(
          command.projectId,
          command.grantId,
          resolved.canonicalPath,
        );
        const retained = all.slice(0, GUI_THREAD_LIMITS.maxThreadsPerProject);
        return {
          kind: "thread_catalog",
          projectId: command.projectId,
          threads: retained.map((thread) => ({
            threadId: thread.id,
            title: thread.title,
            createdAt: thread.createdAt,
            updatedAt: thread.updatedAt,
            messageCount: thread.messageCount,
            runCount: thread.runCount,
          })),
          truncated: all.length > retained.length,
        };
      }
      case "create_thread": {
        const now = new Date().toISOString();
        const thread = await store.create(
          createPersistentThread({
            id: `thread-${randomUUID()}`,
            projectId: command.projectId,
            title: "New Thread",
            createdAt: now,
          }),
        );
        try {
          await this.requireSameWorkspace(
            command.projectId,
            command.grantId,
            resolved.canonicalPath,
          );
        } catch (error) {
          // The Thread remains inert and project-bound if a grant is revoked
          // after its atomic creation. It is not exposed through this response.
          throw error;
        }
        this.selectThread(command.projectId, thread.id);
        return {
          kind: "thread_created",
          projectId: command.projectId,
          thread: projectThread(thread),
        };
      }
      case "open_thread": {
        const thread = await this.requireProjectThread(
          command.projectId,
          command.threadId,
        );
        await this.requireSameWorkspace(
          command.projectId,
          command.grantId,
          resolved.canonicalPath,
        );
        this.selectThread(command.projectId, thread.id);
        return {
          kind: "thread_opened",
          projectId: command.projectId,
          thread: projectThread(thread),
        };
      }
      case "continue_thread":
        return this.startThreadInstruction(
          command,
          resolved.canonicalPath,
        );
    }
  }

  private async startThreadInstruction(
    command: Extract<GuiThreadCommand, { command: "continue_thread" }>,
    canonicalWorkspace: string,
  ): Promise<GuiThreadResponseData> {
    const store = this.options.threadStore!;
    const thread = await this.requireProjectThread(
      command.projectId,
      command.threadId,
    );
    if (this.activeThreadRuns.has(thread.id)) {
      throw new ThreadStoreError(
        "THREAD_RUN_ACTIVE",
        "Another run is already active for this Thread.",
      );
    }
    const validateGrant = () =>
      this.requireSameWorkspace(
        command.projectId,
        command.grantId,
        canonicalWorkspace,
      );
    const controller = new AbortController();
    let createdSession:
      | { session: AgentSession; providerMode: GuiProviderMode }
      | undefined;
    let registeredRuntime: SessionRuntime | undefined;
    let resolveAccepted!: (value: { sessionId: string; runId: string }) => void;
    let rejectAccepted!: (error: unknown) => void;
    let acceptedSettled = false;
    const accepted = new Promise<{ sessionId: string; runId: string }>(
      (resolve, reject) => {
        resolveAccepted = resolve;
        rejectAccepted = reject;
      },
    );
    const runtime = new PersistentThreadRuntime({
      store,
      threadId: thread.id,
      projectId: thread.projectId,
      summarizer: this.options.threadSummarizer!,
      contextLimits:
        this.options.threadContextLimits ?? DEFAULT_THREAD_CONTEXT_LIMITS,
      sessionIdFactory: () => `session-${randomUUID()}`,
      createSession: ({ sessionId, initialContext }) => {
        const created = this.sessionFactory(canonicalWorkspace, {
          sessionIdFactory: () => sessionId,
          runIdFactory: () => `run-${randomUUID()}`,
          validateGrant,
          readOnlyTools: createGrantValidatedTools(
            projectReadOnlyTools,
            validateGrant,
          ),
          initialContext,
        });
        createdSession = created instanceof AgentSession
          ? { session: created, providerMode: "offline_fake" }
          : created;
        return createdSession.session;
      },
      revalidateWorkspaceAndPermissions: async () => {
        await validateGrant();
      },
      createFreshRunAuthorization: async ({ sessionId }) => {
        if (!createdSession || createdSession.session.id !== sessionId) {
          throw new Error("Fresh Thread Session is unavailable.");
        }
        const approvals = this.createApprovalManager(sessionId);
        const sessionRuntime = this.runtimeFromSession(
          command.projectId,
          command.grantId,
          createdSession.session,
          approvals,
          createdSession.providerMode,
        );
        sessionRuntime.threadId = thread.id;
        sessionRuntime.pendingTask = { displayTask: command.instruction };
        sessionRuntime.abortController = controller;
        sessionRuntime.onRunStarted = (runId) => {
          if (acceptedSettled) return;
          acceptedSettled = true;
          resolveAccepted({ sessionId, runId });
        };
        registeredRuntime = sessionRuntime;
        this.registerThreadSession(sessionRuntime, thread.id);
        return {
          approvalCallback: approvals.callback,
          approvalAuthorizationValidator: approvals.validateAuthorization,
          close: () => {
            approvals.close("session_closed");
          },
        };
      },
    });
    let completion!: Promise<void>;
    const rawCompletion = runtime.runNewInstruction(command.instruction, {
      signal: controller.signal,
    });
    completion = rawCompletion
      .then(() => undefined)
      .catch((error) => {
        if (!acceptedSettled) {
          acceptedSettled = true;
          rejectAccepted(error);
        }
      })
      .finally(() => {
        if (this.activeThreadRuns.get(thread.id)?.completion === completion) {
          this.activeThreadRuns.delete(thread.id);
        }
        if (registeredRuntime?.runPromise === completion) {
          registeredRuntime.runPromise = undefined;
        }
      });
    this.activeThreadRuns.set(thread.id, { controller, completion });
    if (registeredRuntime) registeredRuntime.runPromise = completion;
    let ids: { sessionId: string; runId: string };
    try {
      ids = await accepted;
    } catch (error) {
      await completion;
      this.removeThreadSessionBeforeStart(registeredRuntime);
      throw error;
    }
    if (registeredRuntime) registeredRuntime.runPromise = completion;
    return {
      kind: "thread_instruction_accepted",
      projectId: command.projectId,
      threadId: thread.id,
      sessionId: ids.sessionId,
      runId: ids.runId,
      createsFreshSession: true,
      createsFreshRun: true,
      revalidatesWorkspaceAndPermissions: true,
      requiresFreshApproval: true,
      restoresProviderState: false,
      restoresToolCalls: false,
      restoresApprovals: false,
      restoresGrants: false,
    };
  }

  private registerThreadSession(runtime: SessionRuntime, threadId: string): void {
    const project =
      this.runtimes.get(runtime.projectId) ?? {
        sessions: new Map<string, SessionRuntime>(),
        sessionOrder: [],
        archivedEvidence: [],
      };
    project.sessions.set(runtime.session.id, runtime);
    project.sessionOrder.push(runtime.session.id);
    project.selectedSessionId = runtime.session.id;
    project.selectedThreadId = threadId;
    trimProjectSessions(project);
    this.runtimes.set(runtime.projectId, project);
    this.selectedProjectId = runtime.projectId;
  }

  private removeThreadSessionBeforeStart(runtime: SessionRuntime | undefined): void {
    if (!runtime || runtime.currentRunId !== undefined) return;
    const project = this.runtimes.get(runtime.projectId);
    runtime.unsubscribe();
    runtime.approvals.close("session_closed");
    project?.sessions.delete(runtime.session.id);
    if (project) {
      project.sessionOrder = project.sessionOrder.filter(
        (sessionId) => sessionId !== runtime.session.id,
      );
      if (project.selectedSessionId === runtime.session.id) {
        project.selectedSessionId = project.sessionOrder.at(-1);
      }
    }
  }

  private selectThread(projectId: string, threadId: string): void {
    const project =
      this.runtimes.get(projectId) ?? {
        sessions: new Map<string, SessionRuntime>(),
        sessionOrder: [],
        archivedEvidence: [],
      };
    project.selectedThreadId = threadId;
    this.runtimes.set(projectId, project);
    this.selectedProjectId = projectId;
  }

  private async requireProjectThread(
    projectId: string,
    threadId: string,
  ): Promise<PersistentThread> {
    const thread = await this.options.threadStore!.read(threadId);
    if (!thread || thread.projectId !== projectId) {
      throw new ThreadStoreError("THREAD_NOT_FOUND", "Thread was not found.");
    }
    return thread;
  }

  private async requireSameWorkspace(
    projectId: string,
    grantId: string,
    canonicalWorkspace: string,
  ): Promise<void> {
    const resolved = await this.resolveProject(projectId, grantId);
    if (resolved.canonicalPath !== canonicalWorkspace) {
      throw new ProjectGrantError(
        "GRANT_INVALID",
        "The granted directory identity has changed.",
      );
    }
  }

  private async dispatch(
    command: GuiCoreCommand,
  ): Promise<GuiCoreResponseData> {
    switch (command.command) {
      case "get_snapshot":
        return {
          kind: "snapshot",
          snapshot: await this.snapshot(),
        };
      case "request_project_grant": {
        let selected: string | undefined;
        try {
          this.assertOpen();
          selected = await this.options.directoryPicker.pickDirectory();
          this.assertOpen();
        } catch {
          this.assertOpen();
          throw new GuiHostError(
            "DIRECTORY_PICKER_UNAVAILABLE",
            "The trusted directory picker is unavailable.",
          );
        }
        if (selected === undefined) {
          throw new GuiHostError(
            "DIRECTORY_PICKER_CANCELLED",
            "Directory authorization was cancelled.",
          );
        }
        this.assertOpen();
        const receipt =
          await this.options.grantStore.grantDirectoryWithReceipt(
            selected,
            { signal: this.lifecycleController.signal },
          );
        if (this.closed) {
          try {
            if (receipt.created) {
              await this.options.grantStore.rollbackNewGrant(
                receipt.project.projectId,
                receipt.project.grantId,
              );
            }
          } finally {
            this.assertOpen();
          }
        }
        const project = receipt.project;
        this.selectedProjectId = project.projectId;
        return { kind: "project_granted", project };
      }
      case "select_project":
        await this.resolveProject(command.projectId, command.grantId);
        this.selectedProjectId = command.projectId;
        return {
          kind: "project_selected",
          projectId: command.projectId,
        };
      case "create_session":
        return this.createSession(command.projectId, command.grantId);
      case "select_session":
        return this.selectSession(command);
      case "reset_session":
        return this.resetSession(command);
      case "submit_task":
        return this.submitTask(command);
      case "cancel_run":
        return this.cancelRun(command);
      case "retry_task":
        return this.retryTask(command);
      case "poll_events":
        return this.pollEvents(command);
      case "sync_events":
        return this.syncEvents(command);
    }
  }

  private async snapshot(): Promise<GuiSnapshot> {
    const valid = [];
    for (const project of this.options.grantStore.list()) {
      try {
        await this.resolveProject(project.projectId, project.grantId);
        valid.push(project);
      } catch {
        this.assertOpen();
        // Invalid/revoked/moved grants are never represented as usable.
      }
    }
    this.assertOpen();
    if (
      this.selectedProjectId !== undefined &&
      !valid.some(
        (project) => project.projectId === this.selectedProjectId,
      )
    ) {
      this.selectedProjectId = undefined;
    }
    return {
      projects: valid.map((project) => {
        const projectRuntime = this.runtimes.get(project.projectId);
        const selectedRuntime =
          projectRuntime?.selectedSessionId === undefined
            ? undefined
            : projectRuntime.sessions.get(
                projectRuntime.selectedSessionId,
              );
        const sessions = projectRuntime?.sessionOrder
          .map((sessionId) => projectRuntime.sessions.get(sessionId))
          .filter(
            (runtime): runtime is SessionRuntime =>
              runtime !== undefined,
          )
          .map(runtimeView);
        return {
          ...project,
          selected: project.projectId === this.selectedProjectId,
          ...(selectedRuntime
            ? { session: runtimeView(selectedRuntime) }
            : {}),
          ...(sessions && sessions.length > 0 ? { sessions } : {}),
          ...(projectRuntime?.selectedSessionId
            ? {
                selectedSessionId:
                  projectRuntime.selectedSessionId,
              }
            : {}),
        };
      }),
      ...(this.selectedProjectId
        ? { selectedProjectId: this.selectedProjectId }
        : {}),
      ...(this.options.providerStatus?.()
        ? { provider: this.options.providerStatus!() }
        : {}),
    };
  }

  private async createSession(
    projectId: string,
    grantId: string,
  ): Promise<GuiCoreResponseData> {
    const resolved = await this.resolveProject(projectId, grantId);
    const projectRuntime =
      this.runtimes.get(projectId) ?? {
        sessions: new Map<string, SessionRuntime>(),
        sessionOrder: [],
        archivedEvidence: [],
      };
    const selected =
      projectRuntime.selectedSessionId === undefined
        ? undefined
        : projectRuntime.sessions.get(
            projectRuntime.selectedSessionId,
          );
    if (selected?.session.status === "running") {
      throw new GuiHostError(
        "SESSION_BUSY",
        "Cannot create a session while the current session is running.",
      );
    }
    if (selected) {
      archiveRuntime(selected, projectRuntime.archivedEvidence);
    }
    const runtime = await this.buildRuntime(
      projectId,
      grantId,
      resolved.canonicalPath,
    );
    projectRuntime.sessions.set(runtime.session.id, runtime);
    projectRuntime.sessionOrder.push(runtime.session.id);
    projectRuntime.selectedSessionId = runtime.session.id;
    trimProjectSessions(projectRuntime);
    this.runtimes.set(projectId, projectRuntime);
    this.selectedProjectId = projectId;
    return {
      kind: "session_created",
      projectId,
      session: runtimeView(runtime),
    };
  }

  private async selectSession(
    command: Extract<GuiCoreCommand, { command: "select_session" }>,
  ): Promise<GuiCoreResponseData> {
    await this.resolveProject(command.projectId, command.grantId);
    const runtime = this.requireRuntime(
      command.projectId,
      command.grantId,
      command.sessionId,
    );
    const projectRuntime = this.runtimes.get(command.projectId);
    if (!projectRuntime) {
      throw new GuiHostError(
        "SESSION_NOT_FOUND",
        "The requested session does not exist.",
      );
    }
    projectRuntime.selectedSessionId = runtime.session.id;
    return {
      kind: "session_selected",
      projectId: command.projectId,
      sessionId: command.sessionId,
    };
  }

  private async resetSession(
    command: Extract<GuiCoreCommand, { command: "reset_session" }>,
  ): Promise<GuiCoreResponseData> {
    if (command.confirmed !== true) {
      throw new GuiHostError(
        "RESET_CONFIRMATION_REQUIRED",
        "Session reset requires explicit confirmation.",
      );
    }
    const resolved = await this.resolveProject(
      command.projectId,
      command.grantId,
    );
    const previous = this.requireRuntime(
      command.projectId,
      command.grantId,
      command.sessionId,
    );
    if (previous.session.status === "running") {
      throw new GuiHostError(
        "SESSION_BUSY",
        "Cannot reset a running session.",
      );
    }
    const runtime = await this.buildRuntime(
      command.projectId,
      command.grantId,
      resolved.canonicalPath,
    );
    const projectRuntime = this.runtimes.get(command.projectId);
    if (!projectRuntime) {
      throw new GuiHostError(
        "SESSION_NOT_FOUND",
        "The requested session does not exist.",
      );
    }
    previous.approvals.close("session_closed");
    archiveRuntime(previous, projectRuntime.archivedEvidence);
    projectRuntime.sessions.set(runtime.session.id, runtime);
    projectRuntime.sessionOrder.push(runtime.session.id);
    projectRuntime.selectedSessionId = runtime.session.id;
    trimProjectSessions(projectRuntime);
    return {
      kind: "session_reset",
      projectId: command.projectId,
      previousSessionId: command.sessionId,
      session: runtimeView(runtime),
      previousEvidenceRetained: true,
    };
  }

  private async submitTask(
    command: Extract<GuiCoreCommand, { command: "submit_task" }>,
  ): Promise<GuiCoreResponseData> {
    await this.resolveProject(command.projectId, command.grantId);
    const runtime = this.requireRuntime(
      command.projectId,
      command.grantId,
      command.sessionId,
    );
    if (runtime.session.status === "running") {
      throw new GuiHostError(
        "SESSION_BUSY",
        "The session already has a running task.",
      );
    }

    const runId = this.startRun(runtime, command.task);
    return {
      kind: "task_accepted",
      projectId: command.projectId,
      sessionId: command.sessionId,
      runId,
    };
  }

  private async retryTask(
    command: Extract<GuiCoreCommand, { command: "retry_task" }>,
  ): Promise<GuiCoreResponseData> {
    if (command.confirmed !== true) {
      throw new GuiHostError(
        "RETRY_NOT_ALLOWED",
        "Retry requires explicit confirmation.",
      );
    }
    await this.resolveProject(command.projectId, command.grantId);
    const runtime = this.requireRuntime(
      command.projectId,
      command.grantId,
      command.sessionId,
    );
    if (runtime.session.status === "running") {
      throw new GuiHostError(
        "SESSION_BUSY",
        "Cannot retry while the session is running.",
      );
    }
    const source = runtime.runRecords.get(command.sourceRunId);
    if (!source) {
      throw new GuiHostError(
        "RUN_NOT_FOUND",
        "The source run is not retained by this session.",
      );
    }
    if (!source.terminal) {
      throw new GuiHostError(
        "RETRY_NOT_ALLOWED",
        "Only a terminal run can be retried.",
      );
    }
    if (source.stopReason === "completed") {
      throw new GuiHostError(
        "RETRY_NOT_ALLOWED",
        "A completed run is not eligible for error retry.",
      );
    }
    const recovery =
      runtime.session.recoveryCandidate()?.sourceRunId ===
      command.sourceRunId;
    const runId = this.startRun(
      runtime,
      source.task,
      command.sourceRunId,
      recovery,
    );
    return {
      kind: "task_retried",
      projectId: command.projectId,
      sessionId: command.sessionId,
      sourceRunId: command.sourceRunId,
      runId,
      replaysToolCalls: false,
      requiresRevalidation: true,
      requiresFreshApproval: true,
    };
  }

  private startRun(
    runtime: SessionRuntime,
    displayTask: string,
    sourceRunId?: string,
    recovery = false,
  ): string {
    const controller = new AbortController();
    runtime.abortController = controller;
    runtime.pendingTask = {
      displayTask,
      ...(sourceRunId ? { sourceRunId } : {}),
    };
    const runPromise = recovery && sourceRunId
      ? runtime.session.resume(displayTask, {
          sourceRunId,
          confirmed: true,
          signal: controller.signal,
          approvalCallback: runtime.approvals.callback,
          approvalAuthorizationValidator:
            runtime.approvals.validateAuthorization,
        })
      : runtime.session.run(
          sourceRunId
            ? `${RETRY_REVALIDATION_DIRECTIVE}\n${displayTask}`
            : displayTask,
          {
            signal: controller.signal,
            approvalCallback: runtime.approvals.callback,
            approvalAuthorizationValidator:
              runtime.approvals.validateAuthorization,
            allowSessionGrants: sourceRunId === undefined,
          },
        );
    const runId = runtime.currentRunId;
    if (runId === undefined || runId === sourceRunId) {
      controller.abort();
      runtime.pendingTask = undefined;
      throw new GuiHostError(
        "HOST_INTERNAL_ERROR",
        "The Core did not allocate a fresh run identifier.",
      );
    }
    const lifecyclePromise = runPromise
      .catch(() => {
        // AgentSession already emits a safe terminal failure/cancel event.
      })
      .then(async () => {
        const contextCore = this.options.contextResumeCore;
        if (
          !this.closed &&
          runtime.providerMode === "offline_fake" &&
          contextCore?.terminalCheckpointEnabled() === true
        ) {
          await contextCore.captureCheckpoint(
            runtime.projectId,
            runtime.session.id,
            "terminal",
          );
        }
      })
      .catch(() => {
        // A checkpoint failure never changes the completed Core run result or
        // fabricates recovery evidence. The next explicit list remains the
        // source of truth for what durably committed.
      })
      .finally(() => {
        if (runtime.currentRunId === runId) {
          runtime.abortController = undefined;
        }
        if (runtime.runPromise === lifecyclePromise) {
          runtime.runPromise = undefined;
        }
      });
    runtime.runPromise = lifecyclePromise;
    return runId;
  }

  private async cancelRun(
    command: Extract<GuiCoreCommand, { command: "cancel_run" }>,
  ): Promise<GuiCoreResponseData> {
    await this.resolveProject(command.projectId, command.grantId);
    const runtime = this.requireRuntime(
      command.projectId,
      command.grantId,
      command.sessionId,
    );
    if (
      runtime.session.status !== "running" ||
      runtime.currentRunId !== command.runId ||
      runtime.abortController === undefined
    ) {
      throw new GuiHostError(
        "STALE_RUN",
        "The requested run is not the active run.",
      );
    }
    runtime.abortController.abort();
    return {
      kind: "cancel_requested",
      projectId: command.projectId,
      sessionId: command.sessionId,
      runId: command.runId,
    };
  }

  private closeSessionRuntime(
    command: Extract<ApprovalCoreCommand, { command: "close_session" }>,
    runtime: SessionRuntime,
  ): ApprovalCoreResponseData {
    const projectRuntime = this.runtimes.get(command.projectId);
    if (!projectRuntime) {
      throw new GuiHostError(
        "SESSION_NOT_FOUND",
        "The requested session does not exist.",
      );
    }
    const result = runtime.approvals.close("session_closed");
    runtime.abortController?.abort(
      new Error("The GUI session was closed."),
    );
    runtime.unsubscribe();
    archiveRuntime(runtime, projectRuntime.archivedEvidence);
    projectRuntime.sessions.delete(command.sessionId);
    projectRuntime.sessionOrder = projectRuntime.sessionOrder.filter(
      (sessionId) => sessionId !== command.sessionId,
    );
    if (projectRuntime.selectedSessionId === command.sessionId) {
      projectRuntime.selectedSessionId =
        projectRuntime.sessionOrder.at(-1);
    }
    return {
      kind: "session_closed",
      sessionId: command.sessionId,
      ...result,
    };
  }

  private async pollEvents(
    command: Extract<GuiCoreCommand, { command: "poll_events" }>,
  ): Promise<GuiCoreResponseData> {
    await this.resolveProject(command.projectId, command.grantId);
    const runtime = this.requireRuntime(
      command.projectId,
      command.grantId,
      command.sessionId,
    );
    const first = runtime.events[0]?.sequence;
    const latest = runtime.events.at(-1)?.sequence ?? -1;
    if (
      first !== undefined &&
      command.afterSequence < first - 1
    ) {
      throw new GuiHostError(
        "EVENT_GAP",
        "The requested event cursor is no longer retained.",
      );
    }
    if (command.afterSequence > latest) {
      throw new GuiHostError(
        "EVENT_GAP",
        "The requested event cursor is ahead of the retained stream.",
      );
    }
    return {
      kind: "events",
      projectId: command.projectId,
      sessionId: command.sessionId,
      events: runtime.events
        .filter((event) => event.sequence > command.afterSequence)
        .slice(0, GUI_CORE_LIMITS.maxEventsPerPoll)
        .map((event) => structuredClone(event)),
    };
  }

  private async syncEvents(
    command: Extract<GuiCoreCommand, { command: "sync_events" }>,
  ): Promise<GuiCoreResponseData> {
    await this.resolveProject(command.projectId, command.grantId);
    const runtime = this.requireRuntime(
      command.projectId,
      command.grantId,
      command.sessionId,
    );
    const retainedFirstSequence =
      runtime.events[0]?.sequence ?? -1;
    const latestSequence =
      runtime.events.at(-1)?.sequence ?? -1;
    const candidates =
      command.beforeSequence === undefined
        ? runtime.events
        : runtime.events.filter(
            (event) => event.sequence < command.beforeSequence!,
          );
    if (runtime.events.length > 0 && candidates.length === 0) {
      throw new GuiHostError(
        "EVENT_GAP",
        "The requested history page is outside the retained stream.",
      );
    }
    const events = candidates
      .slice(-GUI_CORE_LIMITS.maxEventsPerPoll)
      .map((event) => structuredClone(event));
    const firstPageSequence = events[0]?.sequence;
    return {
      kind: "event_page",
      projectId: command.projectId,
      sessionId: command.sessionId,
      events,
      page: {
        retainedFirstSequence,
        latestSequence,
        hasOlder:
          firstPageSequence !== undefined &&
          firstPageSequence > retainedFirstSequence,
        historyComplete: retainedFirstSequence <= 0,
      },
    };
  }

  private async resolveProject(projectId: string, grantId: string) {
    this.assertOpen();
    const resolved =
      await this.options.grantStore.resolve(projectId, grantId);
    this.assertOpen();
    return resolved;
  }

  private requireRuntime(
    projectId: string,
    grantId: string,
    sessionId: string,
  ): SessionRuntime {
    const runtime = this.runtimes
      .get(projectId)
      ?.sessions.get(sessionId);
    if (
      runtime === undefined ||
      runtime.grantId !== grantId ||
      runtime.session.id !== sessionId
    ) {
      throw new GuiHostError(
        "SESSION_NOT_FOUND",
        "The requested session does not exist for this project grant.",
      );
    }
    return runtime;
  }

  private async buildRuntime(
    projectId: string,
    grantId: string,
    canonicalWorkspace: string,
  ): Promise<SessionRuntime> {
    const validateGrant = async () => {
      const resolved = await this.resolveProject(projectId, grantId);
      if (resolved.canonicalPath !== canonicalWorkspace) {
        throw new ProjectGrantError(
          "GRANT_INVALID",
          "The granted directory identity has changed.",
        );
      }
    };
    const created = this.sessionFactory(canonicalWorkspace, {
      sessionIdFactory: () => `session-${randomUUID()}`,
      runIdFactory: () => `run-${randomUUID()}`,
      validateGrant,
      readOnlyTools: createGrantValidatedTools(
        projectReadOnlyTools,
        validateGrant,
      ),
    });
    const session = created instanceof AgentSession
      ? created
      : created.session;
    const providerMode = created instanceof AgentSession
      ? "offline_fake"
      : created.providerMode;
    const approvals = this.createApprovalManager(session.id);
    const runtime = this.runtimeFromSession(
      projectId,
      grantId,
      session,
      approvals,
      providerMode,
    );
    try {
      if (providerMode === "offline_fake") {
        await this.options.contextResumeCore?.attachSession(
          projectId,
          grantId,
          session,
        );
      }
    } catch (error) {
      runtime.unsubscribe();
      approvals.close("session_closed");
      throw error;
    }
    return runtime;
  }

  private createApprovalManager(
    sessionId: string,
  ): SessionApprovalManager {
    return new SessionApprovalManager({
      sessionId,
      ...(this.options.approvalNowFactory
        ? { nowFactory: this.options.approvalNowFactory }
        : {}),
      ...(this.options.approvalGrantIdFactory
        ? { idFactory: this.options.approvalGrantIdFactory }
        : {}),
    });
  }

  private runtimeFromSession(
    projectId: string,
    grantId: string,
    session: AgentSession,
    approvals: SessionApprovalManager,
    providerMode: GuiProviderMode = "offline_fake",
  ): SessionRuntime {
    const runtime: SessionRuntime = {
      projectId,
      grantId,
      session,
      providerMode,
      events: [],
      createdAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
      nextSequence: 0,
      runRecords: new Map(),
      toolStartedAt: new Map(),
      approvals,
      approvalRevocations: new Map(),
      unsubscribe: () => {},
    };
    runtime.unsubscribe = session.subscribe((event) => {
      this.onAgentEvent(runtime, event);
    });
    return runtime;
  }

  private removeDeletedSession(
    projectId: string,
    sessionId: string,
  ): void {
    const project = this.runtimes.get(projectId);
    const runtime = project?.sessions.get(sessionId);
    if (!project || !runtime) return;
    runtime.approvals.close("session_closed");
    runtime.unsubscribe();
    project.sessions.delete(sessionId);
    project.sessionOrder = project.sessionOrder.filter(
      (candidate) => candidate !== sessionId,
    );
    if (project.selectedSessionId === sessionId) {
      project.selectedSessionId = project.sessionOrder.at(-1);
    }
  }

  private onAgentEvent(
    runtime: SessionRuntime,
    event: AgentEvent,
  ): void {
    if (event.type === "run_started") {
      runtime.currentRunId = event.runId;
      runtime.onRunStarted?.(event.runId);
      runtime.onRunStarted = undefined;
      const pendingTask = runtime.pendingTask;
      runtime.pendingTask = undefined;
      if (pendingTask !== undefined) {
        runtime.runRecords.set(event.runId, {
          task: pendingTask.displayTask,
          ...(pendingTask.sourceRunId
            ? { sourceRunId: pendingTask.sourceRunId }
            : {}),
          terminal: false,
        });
        while (runtime.runRecords.size > MAX_RETAINED_RUN_RECORDS) {
          const oldestRunId = runtime.runRecords.keys().next().value;
          if (typeof oldestRunId !== "string") {
            break;
          }
          runtime.runRecords.delete(oldestRunId);
        }
        this.appendEvent(runtime, {
          schemaVersion: GUI_CORE_SCHEMA_VERSION,
          sessionId: event.sessionId,
          runId: event.runId,
          sequence: 0,
          timestamp: event.timestamp,
          type: "user_message",
          text: pendingTask.displayTask,
          ...(pendingTask.sourceRunId
            ? { retryOfRunId: pendingTask.sourceRunId }
            : {}),
        });
      }
    }
    if (event.type === "tool_requested") {
      runtime.toolStartedAt.set(
        `${event.runId}:${event.toolCallId}`,
        Date.parse(event.timestamp),
      );
    }
    const projected = projectAgentEvent(
      event,
      runtime.runRecords.get(event.runId)?.sourceRunId,
      runtime.toolStartedAt.get(
        event.type === "tool_result"
          ? `${event.runId}:${event.toolCallId}`
          : "",
      ),
    );
    this.appendEvent(runtime, projected);
    if (event.type === "tool_result") {
      runtime.toolStartedAt.delete(
        `${event.runId}:${event.toolCallId}`,
      );
    }
    if (
      event.type === "run_completed" ||
      event.type === "run_stopped" ||
      event.type === "run_failed" ||
      event.type === "run_cancelled"
    ) {
      runtime.abortController = undefined;
      const record = runtime.runRecords.get(event.runId);
      if (record) {
        record.terminal = true;
        record.stopReason =
          event.type === "run_completed"
            ? "completed"
            : event.type === "run_stopped"
              ? "max_steps"
              : event.type === "run_failed"
                ? "failed"
                : "cancelled";
      }
      for (const key of runtime.toolStartedAt.keys()) {
        if (key.startsWith(`${event.runId}:`)) {
          runtime.toolStartedAt.delete(key);
        }
      }
    }
  }

  private appendEvent(
    runtime: SessionRuntime,
    event: GuiEventEnvelope,
  ): void {
    const complete = {
      ...event,
      sequence: runtime.nextSequence,
    } as GuiEventEnvelope;
    runtime.nextSequence += 1;
    runtime.events.push(complete);
    runtime.lastActivityAt = complete.timestamp;
    while (
      runtime.events.length > MAX_RETAINED_EVENTS ||
      Buffer.byteLength(JSON.stringify(runtime.events), "utf8") >
        MAX_RETAINED_EVENT_BYTES
    ) {
      runtime.events.shift();
    }
  }
}

function createDefaultOfflineSession(
  canonicalWorkspace: string,
  options: {
    sessionIdFactory: () => string;
    runIdFactory: () => string;
    readOnlyTools: Tool[];
    validateGrant: () => Promise<void>;
  },
): AgentSession {
  return new AgentSession(
    createDefaultOfflineAgent(
      canonicalWorkspace,
      options.readOnlyTools,
    ),
    options,
  );
}

export function createDefaultOfflineAgent(
  canonicalWorkspace: string,
  readOnlyTools: readonly Tool[],
): AgentLoop {
  const projectContext = new ProjectContextManager({ cwd: canonicalWorkspace });
  const model = new FakeModel(
    [
      {
        content: "FakeModel 已完成本地 GUI 任务。",
        toolCalls: [],
      },
    ],
    { repeatLastResponse: true },
  );
  const registry = new ToolRegistry([
    ...readOnlyTools,
    createInspectWorkspaceChangesTool(() => projectContext.snapshot()),
  ]);
  return new AgentLoop(
    model,
    registry,
    new InMemoryTrajectorySink(),
    {
      cwd: canonicalWorkspace,
      workspaceDiffTracker:
        new DeclaredReadOnlyWorkspaceDiffTracker(),
      projectContext,
      planCoordinator: createPlanCoordinator(registry),
    },
  );
}

export function createGrantValidatedReadOnlyTools(
  tools: readonly Tool[],
  validateGrant: () => Promise<void>,
): Tool[] {
  return createGrantValidatedTools(tools, validateGrant);
}

export function createGrantValidatedTools(
  tools: readonly Tool[],
  validateGrant: () => Promise<void>,
): Tool[] {
  return tools.map((tool) => ({
    definition: structuredClone(tool.definition),
    readOnly: tool.readOnly,
    workspaceEffect: tool.workspaceEffect,
    executionMode: tool.executionMode,
    permission: tool.permission,
    async preExecute(context) {
      if (context.signal?.aborted) {
        throw new ToolExecutionError(
          "TOOL_EXECUTION_ERROR",
          "Tool execution was cancelled before it started.",
        );
      }
      try {
        await tool.preExecute?.(context);
        await validateGrant();
      } catch {
        throw new ToolExecutionError(
          "TOOL_EXECUTION_ERROR",
          "The project grant is no longer valid.",
        );
      }
      if (context.signal?.aborted) {
        throw new ToolExecutionError(
          "TOOL_EXECUTION_ERROR",
          "Tool execution was cancelled before it started.",
        );
      }
    },
    async execute(input, context) {
      return tool.execute(input, context);
    },
  }));
}

function runtimeView(runtime: SessionRuntime): GuiSession {
  const snapshot = runtime.session.snapshot();
  const lastTerminal = [...runtime.events]
    .reverse()
    .find((event) =>
      [
        "run_completed",
        "run_stopped",
        "run_failed",
        "run_cancelled",
      ].includes(event.type),
    );
  return {
    sessionId: snapshot.id,
    status: snapshot.status,
    providerMode: runtime.providerMode,
    ...(snapshot.taskState ? { taskState: snapshot.taskState } : {}),
    ...(runtime.currentRunId
      ? { currentRunId: runtime.currentRunId }
      : {}),
    createdAt: runtime.createdAt,
    lastActivityAt: runtime.lastActivityAt,
    ...(lastTerminal
      ? { lastRun: terminalRunSummary(lastTerminal) }
      : {}),
  };
}

function archiveRuntime(
  runtime: SessionRuntime,
  target: ProjectRuntime["archivedEvidence"],
): void {
  if (target.some((entry) => entry.sessionId === runtime.session.id)) {
    return;
  }
  target.push({
    sessionId: runtime.session.id,
    terminalEvents: runtime.events
      .filter((event) =>
        [
          "run_completed",
          "run_stopped",
          "run_failed",
          "run_cancelled",
        ].includes(event.type),
      )
      .slice(-MAX_TERMINAL_EVENTS_PER_SESSION)
      .map((event) => structuredClone(event)),
  });
  while (
    target.length > MAX_ARCHIVED_SESSIONS ||
    Buffer.byteLength(JSON.stringify(target), "utf8") >
      MAX_ARCHIVED_EVIDENCE_BYTES
  ) {
    target.shift();
  }
}

function trimProjectSessions(project: ProjectRuntime): void {
  while (project.sessionOrder.length > MAX_RETAINED_SESSIONS) {
    const removable = project.sessionOrder.find(
      (sessionId) =>
        sessionId !== project.selectedSessionId &&
        project.sessions.get(sessionId)?.session.status !== "running",
    );
    if (!removable) {
      break;
    }
    project.sessions
      .get(removable)
      ?.approvals.close("session_closed");
    project.sessions.delete(removable);
    project.sessionOrder = project.sessionOrder.filter(
      (sessionId) => sessionId !== removable,
    );
  }
}

function terminalRunSummary(
  event: GuiEventEnvelope,
): NonNullable<GuiSession["lastRun"]> {
  const evidence =
    "evidence" in event && event.evidence
      ? event.evidence
      : evidenceFor(event.runId);
  switch (event.type) {
    case "run_completed":
      return {
        runId: event.runId,
        state: "completed",
        stopReason: "completed",
        evidence,
      };
    case "run_stopped":
      return {
        runId: event.runId,
        state: "interrupted",
        stopReason: "max_steps",
        evidence,
      };
    case "run_failed":
      return {
        runId: event.runId,
        state:
          event.errorCode === "VERIFICATION_BLOCKED"
            ? "blocked"
            : "failed",
        stopReason: "failed",
        errorCode: event.errorCode,
        evidence,
      };
    case "run_cancelled":
      return {
        runId: event.runId,
        state: "cancelled",
        stopReason: "cancelled",
        evidence,
      };
    default:
      throw new Error("Expected a terminal GUI event.");
  }
}

function evidenceFor(runId: string) {
  return {
    runRef: runId,
    trajectoryStatus: "not_exposed" as const,
    workspaceDiffStatus: "not_exposed" as const,
    evidenceIncomplete: true,
  };
}

function projectAgentEvent(
  event: AgentEvent,
  retryFromRunId?: string,
  toolStartedAt?: number,
): GuiEventEnvelope {
  const base = {
    schemaVersion: GUI_CORE_SCHEMA_VERSION,
    sessionId: event.sessionId,
    runId: event.runId,
    sequence: event.sequence,
    timestamp: event.timestamp,
  } as const;
  switch (event.type) {
    case "run_started":
      return {
        ...base,
        type: event.type,
        contextMessageCount: event.contextMessageCount,
        ...(event.recoveryFromRunId
          ? { recoveryFromRunId: event.recoveryFromRunId }
          : {}),
        ...(retryFromRunId
          ? { retryFromRunId }
          : {}),
      };
    case "tool_requested":
      return {
        ...base,
        type: event.type,
        step: event.step,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        summary: "工具请求已由 Core 接收。",
      };
    case "tool_result": {
      const completedAt = Date.parse(event.timestamp);
      const durationMs =
        toolStartedAt === undefined ||
        !Number.isFinite(completedAt) ||
        !Number.isFinite(toolStartedAt)
          ? undefined
          : Math.max(
              0,
              Math.min(
                Number.MAX_SAFE_INTEGER,
                Math.round(completedAt - toolStartedAt),
              ),
            );
      return {
        ...base,
        type: event.type,
        step: event.step,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        ok: event.ok,
        ...(event.errorCode ? { errorCode: event.errorCode } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        summary: event.ok
          ? "工具已完成；完整输出未跨 renderer 边界。"
          : `工具失败：${event.errorCode ?? "TOOL_ERROR"}`,
      };
    }
    case "model_responded":
    {
      const { usage, ...rest } = event;
      return {
        ...base,
        ...rest,
        ...(usage.inputTokens !== undefined
          ? { inputTokens: usage.inputTokens }
          : {}),
        ...(usage.outputTokens !== undefined
          ? { outputTokens: usage.outputTokens }
          : {}),
      } as GuiEventEnvelope;
    }
    case "run_completed":
    case "run_stopped": {
      const { usage, ...rest } = event;
      return {
        ...base,
        ...rest,
        ...(usage.inputTokens !== undefined
          ? { inputTokens: usage.inputTokens }
          : {}),
        ...(usage.outputTokens !== undefined
          ? { outputTokens: usage.outputTokens }
          : {}),
        evidence: evidenceFor(event.runId),
      } as GuiEventEnvelope;
    }
    case "run_failed":
      return {
        ...base,
        type: event.type,
        errorCode: event.errorCode,
        stopReason: "failed",
        evidence: evidenceFor(event.runId),
      };
    case "run_cancelled":
      return {
        ...base,
        type: event.type,
        steps: event.steps,
        stopReason: "cancelled",
        evidence: evidenceFor(event.runId),
      };
    default: {
      const {
        sessionId: _sessionId,
        runId: _runId,
        sequence: _sequence,
        timestamp: _timestamp,
        ...payload
      } = event;
      return { ...base, ...payload } as GuiEventEnvelope;
    }
  }
}

function projectThread(thread: PersistentThread): GuiThreadProjection {
  const messages: GuiThreadProjection["messages"] = [];
  let bytes = 2;
  let omitted = 0;
  for (let index = thread.messages.length - 1; index >= 0; index -= 1) {
    const source = thread.messages[index]!;
    const bounded = boundUtf8(
      source.content,
      GUI_THREAD_LIMITS.maxHistoryMessageBytes,
    );
    const message = {
      role: source.role,
      content: bounded.text,
      createdAt: source.createdAt,
      redacted: source.redacted,
      truncated: source.truncated || bounded.truncated,
    };
    const messageBytes = Buffer.byteLength(JSON.stringify(message), "utf8") + 1;
    if (
      messages.length >= GUI_THREAD_LIMITS.maxHistoryMessages ||
      bytes + messageBytes > GUI_THREAD_LIMITS.maxHistoryBytes
    ) {
      omitted = index + 1;
      break;
    }
    messages.unshift(message);
    bytes += messageBytes;
  }
  return {
    threadId: thread.id,
    title: thread.title,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    messageCount: thread.messages.length,
    runCount: thread.runs.length,
    messages,
    historyTruncated:
      omitted > 0 ||
      messages.length !== thread.messages.length ||
      messages.some((message) => message.truncated),
    continuation: {
      createsFreshSession: true,
      createsFreshRun: true,
      revalidatesWorkspaceAndPermissions: true,
      requiresFreshApproval: true,
      restoresProviderState: false,
      restoresToolCalls: false,
      restoresApprovals: false,
      restoresGrants: false,
    },
  };
}

function boundUtf8(
  value: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return { text: value, truncated: false };
  }
  let end = value.length;
  while (
    end > 0 &&
    Buffer.byteLength(value.slice(0, end), "utf8") > maxBytes
  ) {
    end -= 1;
  }
  while (
    end > 0 &&
    end < value.length &&
    value.charCodeAt(end) >= 0xdc00 &&
    value.charCodeAt(end) <= 0xdfff
  ) {
    end -= 1;
  }
  return { text: value.slice(0, end), truncated: true };
}

function normalizeThreadHostError(error: unknown): {
  code: GuiThreadErrorCode;
  message: string;
} {
  if (error instanceof ProjectGrantError) {
    return {
      code: "PROJECT_GRANT_REQUIRED",
      message: "The project grant is missing, revoked, or invalid.",
    };
  }
  if (error instanceof ThreadStoreError) {
    if (error.code === "THREAD_NOT_FOUND") {
      return { code: "THREAD_NOT_FOUND", message: "Thread was not found." };
    }
    if (error.code === "THREAD_RUN_ACTIVE") {
      return { code: "THREAD_BUSY", message: "Thread already has an active run." };
    }
    return {
      code: "THREAD_STORE_UNAVAILABLE",
      message: "Persistent Thread storage is unavailable.",
    };
  }
  if (error instanceof GuiHostError) {
    if (error.code === "LIVE_PROVIDER_UNAVAILABLE") {
      return { code: error.code, message: error.message };
    }
    if (error.code === "HOST_UNAVAILABLE") {
      return { code: error.code, message: "The GUI Thread Host is closed." };
    }
  }
  return {
    code: "HOST_INTERNAL_ERROR",
    message: "The GUI Thread Host could not complete the request.",
  };
}

function normalizeHostError(error: unknown): GuiHostError {
  if (error instanceof GuiHostError) {
    return error;
  }
  if (error instanceof ProjectGrantError) {
    return new GuiHostError(error.code, error.message);
  }
  return new GuiHostError(
    "HOST_INTERNAL_ERROR",
    "The local GUI Host could not complete the request.",
  );
}

function guiResolveCommand(
  command: Extract<
    ApprovalCoreCommand,
    {
      command:
        | "gui_allow_approval"
        | "gui_deny_approval"
        | "gui_cancel_approval";
    }
  >,
): Extract<ApprovalCoreCommand, { command: "resolve_approval" }> {
  const decision =
    command.command === "gui_allow_approval"
      ? command.allowMode === "session"
        ? "allow_session"
        : "allow_once"
      : command.command === "gui_cancel_approval"
        ? "cancel"
        : "deny";
  return {
    schemaVersion: command.schemaVersion,
    requestId: command.requestId,
    projectId: command.projectId,
    grantId: command.grantId,
    sessionId: command.sessionId,
    command: "resolve_approval",
    approvalId: command.approvalId,
    runId: command.runId,
    toolCallId: command.toolCallId,
    callDigest: command.callDigest,
    policyDigest: command.policyDigest,
    requestExpiresAt: command.requestExpiresAt,
    decision,
    ...(command.command === "gui_allow_approval" &&
    command.allowMode === "session"
      ? { grantDurationMs: command.grantDurationMs }
      : {}),
  };
}

function projectGuiApprovalState(
  state: ApprovalCoreState,
  observedAt: string,
  grantProjection: (
    grant: ApprovalCoreSessionGrant,
  ) => ApprovalGuiSessionGrant,
): ApprovalGuiState {
  return {
    sessionId: state.sessionId,
    closed: state.closed,
    observedAt,
    pending: state.pending.map((pending) => ({
      approvalId: pending.approvalId,
      sessionId: pending.sessionId,
      runId: pending.runId,
      toolCallId: pending.toolCallId,
      toolName: pending.toolName,
      category: approvalGuiCategoryForTool(pending.toolName),
      callDigest: pending.callDigest,
      policyDigest: pending.policyDigest,
      requestedAt: pending.requestedAt,
      expiresAt: pending.expiresAt,
      choices: ["allow_once", "allow_session", "deny", "cancel"],
    })),
    grants: state.grants.map(grantProjection),
  };
}

function projectGuiSessionGrant(
  grant: ApprovalCoreSessionGrant,
  revocationId: string,
): ApprovalGuiSessionGrant {
  return {
    revocationId,
    sessionId: grant.sessionId,
    toolName: grant.toolName,
    category: approvalGuiCategoryForTool(grant.toolName),
    callDigest: grant.callDigest,
    policyDigest: grant.policyDigest,
    scope: grant.scope,
    createdAt: grant.createdAt,
    expiresAt: grant.expiresAt,
    status: grant.status,
    ...(grant.terminalReason
      ? { terminalReason: grant.terminalReason }
      : {}),
  };
}

function normalizeApprovalHostError(error: unknown): {
  code: ApprovalCoreErrorCode;
  message: string;
} {
  if (error instanceof SessionApprovalError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof ProjectGrantError) {
    return { code: error.code, message: error.message };
  }
  if (
    error instanceof GuiHostError &&
    [
      "SESSION_NOT_FOUND",
      "HOST_UNAVAILABLE",
      "HOST_INTERNAL_ERROR",
    ].includes(error.code)
  ) {
    return {
      code: error.code as ApprovalCoreErrorCode,
      message: error.message,
    };
  }
  return {
    code: "HOST_INTERNAL_ERROR",
    message: "The local Approval Core could not complete the request.",
  };
}

function approvalFailure(
  requestId: string,
  code: ApprovalCoreErrorCode,
  message: string,
): ApprovalCoreResponse {
  return {
    schemaVersion: APPROVAL_CORE_SCHEMA_VERSION,
    requestId,
    ok: false,
    error: {
      code,
      message: message.slice(0, 1_000),
    },
  };
}

function failure(
  requestId: string,
  code: GuiCoreErrorCode,
  message: string,
): GuiCoreResponse {
  return {
    schemaVersion: GUI_CORE_SCHEMA_VERSION,
    requestId,
    ok: false,
    error: {
      code,
      message: message.slice(0, 1_000),
    },
  };
}

function threadFailure(
  requestId: string,
  code: GuiThreadErrorCode,
  message: string,
): GuiThreadResponse {
  return {
    schemaVersion: GUI_THREAD_SCHEMA_VERSION,
    requestId,
    ok: false,
    error: {
      code,
      message: message.slice(0, 1_000),
    },
  };
}

function checkpointReplayFailure(
  requestId: string,
  code: Extract<
    GuiCheckpointReplayResponse,
    { ok: false }
  >["error"]["code"],
): GuiCheckpointReplayResponse {
  return {
    schemaVersion: GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION,
    requestId,
    ok: false,
    error: { code },
  };
}

function contextResumeUnavailable(
  raw: unknown,
): ContextResumeCoreResponse {
  return {
    schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
    requestId: safeRequestId(raw),
    ok: false,
    error: {
      code: "CORE_FAILURE",
      message:
        "The Context/Resume Core request could not be completed.",
    },
  };
}

function localExportFailure(
  requestId: string,
  code: CoreExportErrorCode,
  message: string,
): GuiLocalExportResponse {
  return {
    schemaVersion: GUI_LOCAL_EXPORT_SCHEMA_VERSION,
    requestId,
    ok: false,
    error: {
      code,
      message: boundExportText(message, 1_000),
    },
  };
}

function normalizeLocalExportError(error: unknown): {
  code: CoreExportErrorCode;
  message: string;
} {
  if (error instanceof CoreExportError) {
    return { code: error.code, message: error.message };
  }
  if (
    error instanceof ProjectGrantError ||
    error instanceof GuiHostError
  ) {
    return {
      code:
        error instanceof GuiHostError &&
        error.code === "HOST_UNAVAILABLE"
          ? "EXPORT_CLOSED"
          : "EXPORT_BINDING_STALE",
      message:
        error instanceof GuiHostError &&
        error.code === "HOST_UNAVAILABLE"
          ? "Secure local export is unavailable."
          : "The export binding is no longer current.",
    };
  }
  return {
    code: "EXPORT_WRITE_FAILED",
    message: "Secure local export could not complete.",
  };
}

function exportBinding(
  command: GuiLocalExportCommand,
): LocalExportBinding {
  return {
    projectId: command.projectId,
    grantId: command.grantId,
    sessionId: command.sessionId,
    runId: command.runId,
  };
}

function isCurrentTerminalExportRun(
  runtime: SessionRuntime,
  runId: string,
): boolean {
  const record = runtime.runRecords.get(runId);
  return (
    runtime.session.status === "idle" &&
    runtime.currentRunId === runId &&
    record?.terminal === true &&
    record.stopReason !== undefined &&
    runtime.events.some(
      (event) =>
        event.runId === runId && isTerminalGuiEvent(event),
    )
  );
}

function isTerminalGuiEvent(
  event: GuiEventEnvelope,
): event is Extract<
  GuiEventEnvelope,
  {
    type:
      | "run_completed"
      | "run_stopped"
      | "run_failed"
      | "run_cancelled";
  }
> {
  return (
    event.type === "run_completed" ||
    event.type === "run_stopped" ||
    event.type === "run_failed" ||
    event.type === "run_cancelled"
  );
}

function exportStatus(
  stopReason: NonNullable<
    SessionRuntime["runRecords"] extends Map<string, infer R>
      ? R extends { stopReason?: infer S }
        ? S
        : never
      : never
  >,
): CoreExportStatus {
  switch (stopReason) {
    case "completed":
      return "completed";
    case "max_steps":
      return "interrupted";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
  }
}

function boundExportText(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const marker = "\n[TRUNCATED_FOR_LOCAL_EXPORT]";
  const contentLimit = Math.max(
    0,
    maxBytes - Buffer.byteLength(marker, "utf8"),
  );
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (
      Buffer.byteLength(value.slice(0, middle), "utf8") <=
      contentLimit
    ) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  while (
    low > 0 &&
    low < value.length &&
    value.charCodeAt(low) >= 0xdc00 &&
    value.charCodeAt(low) <= 0xdfff
  ) {
    low -= 1;
  }
  return `${value.slice(0, low)}${marker}`;
}

function safeLocalExportRequestId(raw: unknown): string {
  return safeRequestId(raw);
}

function safeRequestId(raw: unknown): string {
  if (
    typeof raw === "object" &&
    raw !== null &&
    "requestId" in raw &&
    typeof raw.requestId === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(raw.requestId)
  ) {
    return raw.requestId;
  }
  return "invalid-request";
}

function safeApprovalRequestId(raw: unknown): string {
  return safeRequestId(raw);
}
