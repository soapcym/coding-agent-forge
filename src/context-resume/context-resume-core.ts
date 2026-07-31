import { randomUUID } from "node:crypto";
import { serialize as serializeStructuredClone } from "node:v8";

import type {
  AgentRunOptions,
} from "../agent/agent-loop.js";
import type {
  AgentResult,
} from "../core/types.js";
import {
  AgentSession,
  type AgentSessionSnapshot,
} from "../session/agent-session.js";
import type {
  AgentEvent,
} from "../session/events.js";
import {
  SESSION_CHECKPOINT_LIMITS,
  SESSION_CHECKPOINT_SCHEMA_VERSION,
  sealSessionCheckpoint,
  type CrashRecoveryCandidate,
  type SessionCheckpointPayload,
  type SessionCheckpointReplayIssueCode,
  type SessionCheckpointRunReference,
  type SessionCheckpointV1,
} from "../persistence/session-checkpoint.js";
import type {
  SessionCheckpointListFilter,
  SessionCheckpointWriteResult,
  StoredSessionCheckpointSummary,
} from "../persistence/file-session-checkpoint-store.js";
import {
  type FileSharedSettingsStore,
  type SharedAgentSettingsPatch,
  type SharedSettingsSnapshot,
  validateSharedAgentSettingsPatch,
} from "./shared-settings.js";

export const CONTEXT_RESUME_CORE_SCHEMA_VERSION = 1 as const;

export const CONTEXT_RESUME_CORE_LIMITS = {
  maxInstructionBytes: 64 * 1024,
  maxRecoveryCandidates: 20,
  maxTrackedRuns: SESSION_CHECKPOINT_LIMITS.maxRunReferences,
} as const;

const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const RESUME_DIRECTIVE = [
  "Cross-process recovery safety requirement:",
  "- Treat the checkpoint as bounded historical context, not executable state.",
  "- Re-read and revalidate the current workspace before any side effect.",
  "- Treat prior side effects as unknown.",
  "- Re-evaluate current permissions and request fresh approval.",
  "- Never replay prior tool calls or approvals.",
  "",
  "Fresh user recovery instruction:",
].join("\n");

type SessionAgent = {
  run(task: string, options?: AgentRunOptions): Promise<AgentResult>;
};

export interface ContextResumeCheckpointStore {
  list(
    filter?: SessionCheckpointListFilter,
  ): Promise<StoredSessionCheckpointSummary[]>;
  read(checkpointId: string): Promise<SessionCheckpointV1 | undefined>;
  write(
    checkpoint: SessionCheckpointV1,
  ): Promise<SessionCheckpointWriteResult>;
  delete(checkpointId: string): Promise<boolean>;
}

export interface ContextResumeAgentFactoryInput {
  projectId: string;
  grantId: string;
  validateCurrentWorkspaceGrant: () => Promise<void>;
}

export interface FreshApprovalSession {
  approvalCallback: NonNullable<AgentRunOptions["approvalCallback"]>;
  approvalAuthorizationValidator: NonNullable<
    AgentRunOptions["approvalAuthorizationValidator"]
  >;
  close(): void;
}

export interface ContextResumeAttachedResumeInput {
  projectId: string;
  grantId: string;
  session: AgentSession;
  instruction: string;
  sourceRunId: string;
  runId: string;
  abortController: AbortController;
}

export interface ContextResumeCoreOptions {
  checkpointStore: ContextResumeCheckpointStore;
  settingsStore: Pick<FileSharedSettingsStore, "read" | "update">;
  createAgent(
    input: ContextResumeAgentFactoryInput,
  ): SessionAgent | Promise<SessionAgent>;
  revalidateCurrentWorkspaceGrant(input: {
    projectId: string;
    grantId: string;
    phase:
      | "checkpoint_capture"
      | "recovery_list"
      | "resume_before_read"
      | "resume_after_read"
      | "resume_before_execute"
      | "resume_after_execute"
      | "delete_before_list"
      | "delete_before_commit";
  }): Promise<void>;
  createFreshApprovalSession(
    sessionId: string,
  ): FreshApprovalSession;
  /**
   * Trusted Host projection hook. It receives the Core-created Session and
   * controller only after exact recovery bindings and current grants have
   * passed validation, and before the fresh run starts. Renderer input can
   * never supply either object.
   */
  onResumeSessionAttached?(
    input: ContextResumeAttachedResumeInput,
  ): void | Promise<void>;
  checkpointIdFactory?: () => string;
  runIdFactory?: () => string;
  candidateIdFactory?: () => string;
  nowFactory?: () => Date;
}

export interface RecoveryCandidateProjection {
  projectId: string;
  sessionId: string;
  checkpointId: string;
  payloadDigest: string;
  candidateId: string;
  sourceRunId: string;
  createdAt: string;
  executionState: "blocked";
  requiresNewRun: true;
  requiresUserConfirmation: true;
  requiresFreshInstruction: true;
  requiresFreshApproval: true;
  requiresWorkspaceRevalidation: true;
  requiresGrantRevalidation: true;
  replaysToolCalls: false;
}

export type ContextResumeCoreCommand =
  | {
      schemaVersion: typeof CONTEXT_RESUME_CORE_SCHEMA_VERSION;
      requestId: string;
      command: "get_shared_settings";
    }
  | {
      schemaVersion: typeof CONTEXT_RESUME_CORE_SCHEMA_VERSION;
      requestId: string;
      command: "update_shared_settings";
      expectedRevision: number;
      patch: SharedAgentSettingsPatch;
    }
  | {
      schemaVersion: typeof CONTEXT_RESUME_CORE_SCHEMA_VERSION;
      requestId: string;
      command: "list_recovery_candidates";
      projectId: string;
      grantId: string;
    }
  | {
      schemaVersion: typeof CONTEXT_RESUME_CORE_SCHEMA_VERSION;
      requestId: string;
      command: "resume_checkpoint";
      projectId: string;
      grantId: string;
      sessionId: string;
      checkpointId: string;
      payloadDigest: string;
      candidateId: string;
      sourceRunId: string;
      instruction: string;
      confirmed: true;
    }
  | {
      schemaVersion: typeof CONTEXT_RESUME_CORE_SCHEMA_VERSION;
      requestId: string;
      command: "delete_session";
      projectId: string;
      grantId: string;
      sessionId: string;
      confirmed: true;
    };

export type ContextResumeCoreResponseData =
  | {
      kind: "shared_settings";
      snapshot: SharedSettingsSnapshot;
    }
  | {
      kind: "recovery_candidates";
      candidates: RecoveryCandidateProjection[];
    }
  | {
      kind: "resume_completed";
      projectId: string;
      sessionId: string;
      checkpointId: string;
      sourceRunId: string;
      runId: string;
      stopReason: AgentResult["stopReason"];
      replaysToolCalls: false;
      restoredProviderState: false;
      restoredApprovals: false;
      restoredWorkspaceGrant: false;
    }
  | {
      kind: "session_deleted";
      projectId: string;
      sessionId: string;
      deletedCheckpoints: number;
    };

export type ContextResumeCoreResponse =
  | {
      schemaVersion: typeof CONTEXT_RESUME_CORE_SCHEMA_VERSION;
      requestId: string;
      ok: true;
      data: ContextResumeCoreResponseData;
    }
  | {
      schemaVersion: typeof CONTEXT_RESUME_CORE_SCHEMA_VERSION;
      requestId: string;
      ok: false;
      error: {
        code:
          | "INVALID_REQUEST"
          | "GRANT_REVALIDATION_FAILED"
          | "CHECKPOINT_NOT_FOUND"
          | "RECOVERY_STALE"
          | "CONTEXT_BUDGET_EXCEEDED"
          | "SESSION_BUSY"
          | "DELETE_PARTIAL"
          | "SETTINGS_ERROR"
          | "CORE_FAILURE";
        message: string;
        details?: {
          committed: boolean;
          deletedCheckpoints: number;
        };
      };
    };

interface AttachedSession {
  projectId: string;
  grantId: string;
  session: AgentSession;
  sequence: number;
  activeRunId?: string;
  historyPredatesAttachment: boolean;
  runReferences: SessionCheckpointRunReference[];
  unsubscribe: () => void;
}

export class ContextResumeCore {
  private barrier: Promise<void> = Promise.resolve();
  private readonly attached = new Map<string, AttachedSession>();
  private readonly resumeReservations = new Set<string>();
  private readonly activeResumes = new Map<string, AbortController>();
  private closed = false;
  private readonly checkpointIdFactory: () => string;
  private readonly runIdFactory: () => string;
  private readonly candidateIdFactory: () => string;
  private readonly nowFactory: () => Date;

  constructor(private readonly options: ContextResumeCoreOptions) {
    this.checkpointIdFactory =
      options.checkpointIdFactory ??
      (() => `checkpoint-${randomUUID()}`);
    this.runIdFactory =
      options.runIdFactory ?? (() => `run-${randomUUID()}`);
    this.candidateIdFactory =
      options.candidateIdFactory ??
      (() => `recovery-${randomUUID()}`);
    this.nowFactory = options.nowFactory ?? (() => new Date());
  }

  async execute(raw: unknown): Promise<ContextResumeCoreResponse> {
    let command: ContextResumeCoreCommand;
    try {
      command = decodeContextResumeCoreCommand(raw);
    } catch {
      return failure(safeRequestId(raw), "INVALID_REQUEST");
    }
    try {
      this.assertOpen();
      const data = await this.dispatch(command);
      return {
        schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
        requestId: command.requestId,
        ok: true,
        data,
      };
    } catch (error) {
      return normalizeFailure(command.requestId, error);
    }
  }

  /**
   * Registers a trusted live Session object. No renderer payload can supply
   * messages, run references, task state, or checkpoint JSON.
   */
  async attachSession(
    projectId: string,
    grantId: string,
    session: AgentSession,
  ): Promise<void> {
    return this.withMutation(() =>
      this.attachSessionExclusive(projectId, grantId, session),
    );
  }

  private async attachSessionExclusive(
    projectId: string,
    grantId: string,
    session: AgentSession,
    allowReserved = false,
  ): Promise<void> {
    assertIdentifier(projectId);
    assertIdentifier(grantId);
    assertIdentifier(session.id);
    const key = sessionKey(projectId, session.id);
    if (
      this.attached.has(key) ||
      (!allowReserved && this.resumeReservations.has(key))
    ) {
      throw new Error("Session is already attached to Context/Resume Core.");
    }
    const existing = await this.options.checkpointStore.list({
      projectId,
      sessionId: session.id,
    });
    const attached: AttachedSession = {
      projectId,
      grantId,
      session,
      sequence:
        existing.reduce(
          (highest, item) => Math.max(highest, item.sequence),
          -1,
        ) + 1,
      runReferences: [],
      historyPredatesAttachment: session.snapshot().messages.length > 0,
      unsubscribe: () => {},
    };
    attached.unsubscribe = session.subscribe((event) => {
      this.trackEvent(attached, event);
    });
    this.attached.set(key, attached);
  }

  async captureCheckpoint(
    projectId: string,
    sessionId: string,
    reason: "terminal" | "periodic" | "crash_boundary",
  ): Promise<SessionCheckpointV1> {
    return this.withMutation(async () => {
      const attached = this.requireAttached(projectId, sessionId);
      return this.captureCheckpointExclusive(attached, reason);
    });
  }

  terminalCheckpointEnabled(): boolean {
    this.assertOpen();
    return this.options.settingsStore.read().settings.values
      .checkpointOnTerminal;
  }

  async listRecoveryCandidates(
    projectId: string,
    grantId: string,
  ): Promise<RecoveryCandidateProjection[]> {
    this.assertOpen();
    assertIdentifier(projectId);
    assertIdentifier(grantId);
    await this.options.revalidateCurrentWorkspaceGrant({
      projectId,
      grantId,
      phase: "recovery_list",
    });
    const summaries = await this.options.checkpointStore.list({
      projectId,
    });
    const candidates: RecoveryCandidateProjection[] = [];
    const seenSessions = new Set<string>();
    for (const summary of summaries) {
      if (candidates.length >= CONTEXT_RESUME_CORE_LIMITS.maxRecoveryCandidates) {
        break;
      }
      const checkpoint =
        await this.options.checkpointStore.read(summary.checkpointId);
      if (!checkpoint || checkpoint.projectId !== projectId) {
        continue;
      }
      if (seenSessions.has(checkpoint.sessionId)) {
        continue;
      }
      seenSessions.add(checkpoint.sessionId);
      for (const candidate of checkpoint.recoveryCandidates) {
        candidates.push(projectRecoveryCandidate(checkpoint, candidate));
        if (
          candidates.length >=
          CONTEXT_RESUME_CORE_LIMITS.maxRecoveryCandidates
        ) {
          break;
        }
      }
    }
    await this.options.revalidateCurrentWorkspaceGrant({
      projectId,
      grantId,
      phase: "recovery_list",
    });
    return candidates;
  }

  async deleteSession(
    projectId: string,
    grantId: string,
    sessionId: string,
    confirmed: boolean,
  ): Promise<number> {
    this.assertOpen();
    if (!confirmed) {
      throw new Error("Session deletion requires explicit confirmation.");
    }
    assertIdentifier(projectId);
    assertIdentifier(grantId);
    assertIdentifier(sessionId);
    return this.withMutation(async () => {
      const key = sessionKey(projectId, sessionId);
      const attached = this.attached.get(sessionKey(projectId, sessionId));
      if (
        this.resumeReservations.has(key) ||
        this.activeResumes.has(key)
      ) {
        throw new ContextResumeCoreError(
          "SESSION_BUSY",
          "A recovering session cannot be deleted.",
        );
      }
      if (attached && attached.grantId !== grantId) {
        throw new ContextResumeCoreError(
          "RECOVERY_STALE",
          "The session grant binding is stale.",
        );
      }
      if (attached?.session.status === "running") {
        throw new ContextResumeCoreError(
          "SESSION_BUSY",
          "A running session cannot be deleted.",
        );
      }
      const releaseExecutionLease =
        attached?.session.acquireIdleExecutionLease();
      try {
        await this.options.revalidateCurrentWorkspaceGrant({
          projectId,
          grantId,
          phase: "delete_before_list",
        });
        const summaries = await this.options.checkpointStore.list({
          projectId,
          sessionId,
        });
        await this.options.revalidateCurrentWorkspaceGrant({
          projectId,
          grantId,
          phase: "delete_before_commit",
        });
        let deleted = 0;
        for (const summary of summaries) {
          try {
            if (
              await this.options.checkpointStore.delete(
                summary.checkpointId,
              )
            ) {
              deleted += 1;
            }
          } catch (error) {
            if (isCommittedOperationError(error)) {
              deleted += 1;
            }
            throw new SessionDeleteError(deleted);
          }
        }
        if (attached) {
          attached.unsubscribe();
          attached.session.reset();
          this.attached.delete(sessionKey(projectId, sessionId));
        }
        return deleted;
      } finally {
        releaseExecutionLease?.();
      }
    });
  }

  async close(): Promise<void> {
    await this.withMutation(async () => {
      if (this.closed) return;
      for (const controller of this.activeResumes.values()) {
        controller.abort(
          new Error("Context/Resume Core closed."),
        );
      }
      for (const attached of this.attached.values()) {
        attached.unsubscribe();
      }
      this.attached.clear();
      this.activeResumes.clear();
      this.resumeReservations.clear();
      this.closed = true;
    }, true);
  }

  private async dispatch(
    command: ContextResumeCoreCommand,
  ): Promise<ContextResumeCoreResponseData> {
    switch (command.command) {
      case "get_shared_settings":
        return {
          kind: "shared_settings",
          snapshot: this.options.settingsStore.read(),
        };
      case "update_shared_settings":
        await this.options.settingsStore.update(
          command.expectedRevision,
          command.patch,
        );
        return {
          kind: "shared_settings",
          snapshot: this.options.settingsStore.read(),
        };
      case "list_recovery_candidates":
        return {
          kind: "recovery_candidates",
          candidates: await this.listRecoveryCandidates(
            command.projectId,
            command.grantId,
          ),
        };
      case "delete_session":
        return {
          kind: "session_deleted",
          projectId: command.projectId,
          sessionId: command.sessionId,
          deletedCheckpoints: await this.deleteSession(
            command.projectId,
            command.grantId,
            command.sessionId,
            command.confirmed,
          ),
        };
      case "resume_checkpoint":
        return this.resumeCheckpoint(command);
    }
  }

  private async resumeCheckpoint(
    command: Extract<
      ContextResumeCoreCommand,
      { command: "resume_checkpoint" }
    >,
  ): Promise<ContextResumeCoreResponseData> {
    const prepared = await this.withMutation(async () => {
      await this.options.revalidateCurrentWorkspaceGrant({
        projectId: command.projectId,
        grantId: command.grantId,
        phase: "resume_before_read",
      });
      const latest = (
        await this.options.checkpointStore.list({
          projectId: command.projectId,
          sessionId: command.sessionId,
        })
      )[0];
      if (latest?.checkpointId !== command.checkpointId) {
        throw new ContextResumeCoreError(
          "RECOVERY_STALE",
          "Only the latest checkpoint for a session can authorize recovery.",
        );
      }
      const checkpoint =
        await this.options.checkpointStore.read(command.checkpointId);
      if (!checkpoint) {
        throw new ContextResumeCoreError(
          "CHECKPOINT_NOT_FOUND",
          "The recovery checkpoint does not exist.",
        );
      }
      const candidate = checkpoint.recoveryCandidates.find(
        (item) => item.candidateId === command.candidateId,
      );
      if (
        checkpoint.projectId !== command.projectId ||
        checkpoint.sessionId !== command.sessionId ||
        checkpoint.integrity.payloadDigest !== command.payloadDigest ||
        !candidate ||
        candidate.sourceRunId !== command.sourceRunId
      ) {
        throw new ContextResumeCoreError(
          "RECOVERY_STALE",
          "The recovery binding is stale or does not match.",
        );
      }
      await this.options.revalidateCurrentWorkspaceGrant({
        projectId: command.projectId,
        grantId: command.grantId,
        phase: "resume_after_read",
      });
      const key = sessionKey(command.projectId, command.sessionId);
      if (
        this.resumeReservations.has(key) ||
        this.activeResumes.has(key) ||
        this.attached.has(key)
      ) {
        throw new ContextResumeCoreError(
          "SESSION_BUSY",
          "The session already has a live or pending recovery.",
        );
      }
      const settings = this.options.settingsStore.read().settings.values;
      const runId = allocateFreshRunId(
        this.runIdFactory,
        checkpoint,
        command.sourceRunId,
      );
      this.resumeReservations.add(key);
      return { checkpoint, key, runId, settings };
    });

    const validateCurrentWorkspaceGrant = async () => {
      await this.options.revalidateCurrentWorkspaceGrant({
        projectId: command.projectId,
        grantId: command.grantId,
        phase: "resume_before_execute",
      });
    };
    let session: AgentSession | undefined;
    let approvals: FreshApprovalSession | undefined;
    let runStarted = false;
    try {
      await validateCurrentWorkspaceGrant();
      this.assertOpen();
      const restored = restoreProviderNeutralContext(
        prepared.checkpoint,
        prepared.settings.contextMaxMessages,
        prepared.settings.contextMaxBytes,
        command.instruction,
      );
      const agent = await this.options.createAgent({
        projectId: command.projectId,
        grantId: command.grantId,
        validateCurrentWorkspaceGrant,
      });
      session = new AgentSession(agent, {
        sessionIdFactory: () => prepared.checkpoint.sessionId,
        runIdFactory: () => prepared.runId,
        nowFactory: this.nowFactory,
        maxContextMessages: prepared.settings.contextMaxMessages,
        maxContextBytes: prepared.settings.contextMaxBytes,
        restoredContext: {
          sessionId: prepared.checkpoint.sessionId,
          messages: restored.messages,
          contextBoundaries: restored.contextBoundaries,
        },
      });
      approvals = this.options.createFreshApprovalSession(session.id);
      const controller = new AbortController();
      let runPromise: Promise<AgentResult> | undefined;
      await this.withMutation(async () => {
        await validateCurrentWorkspaceGrant();
        await this.attachSessionExclusive(
          command.projectId,
          command.grantId,
          session!,
          true,
        );
        this.activeResumes.set(prepared.key, controller);
        await this.options.onResumeSessionAttached?.({
          projectId: command.projectId,
          grantId: command.grantId,
          session: session!,
          instruction: command.instruction,
          sourceRunId: command.sourceRunId,
          runId: prepared.runId,
          abortController: controller,
        });
        runPromise = session!.run(restored.task, {
          signal: controller.signal,
          approvalCallback: approvals!.approvalCallback,
          approvalAuthorizationValidator:
            approvals!.approvalAuthorizationValidator,
          allowSessionGrants: false,
        });
        runStarted = true;
      });
      const result = await runPromise!;
      if (
        result.runId !== prepared.runId ||
        result.runId === command.sourceRunId
      ) {
        throw new Error("Resume did not use the Core-allocated fresh run.");
      }
      await this.options.revalidateCurrentWorkspaceGrant({
        projectId: command.projectId,
        grantId: command.grantId,
        phase: "resume_after_execute",
      });
      await this.withMutation(async () => {
        try {
          const attached = this.requireAttached(
            command.projectId,
            command.sessionId,
          );
          // This successor checkpoint durably makes the source crash
          // candidate non-latest and therefore non-executable.
          await this.captureCheckpointExclusive(attached, "terminal");
        } finally {
          this.activeResumes.delete(prepared.key);
          this.resumeReservations.delete(prepared.key);
        }
      });
      return {
        kind: "resume_completed",
        projectId: command.projectId,
        sessionId: command.sessionId,
        checkpointId: command.checkpointId,
        sourceRunId: command.sourceRunId,
        runId: prepared.runId,
        stopReason: result.stopReason,
        replaysToolCalls: false,
        restoredProviderState: false,
        restoredApprovals: false,
        restoredWorkspaceGrant: false,
      };
    } catch (error) {
      await this.withMutation(async () => {
        this.activeResumes.delete(prepared.key);
        this.resumeReservations.delete(prepared.key);
        const attached = this.attached.get(prepared.key);
        if (attached && attached.session === session) {
          if (runStarted && session.status === "idle") {
            try {
              await this.captureCheckpointExclusive(
                attached,
                "terminal",
              );
            } catch {
              // Preserve the execution failure. If this safety successor
              // commits, latest-only recovery consumes the source attempt; if
              // it does not, any retry still requires explicit confirmation,
              // a fresh instruction/approval, and current-state revalidation.
            }
          }
          attached.unsubscribe();
          this.attached.delete(prepared.key);
        }
      }, true);
      throw error;
    } finally {
      try {
        approvals?.close();
      } finally {
        if (this.resumeReservations.has(prepared.key)) {
          await this.withMutation(async () => {
            this.activeResumes.delete(prepared.key);
            this.resumeReservations.delete(prepared.key);
          }, true);
        }
      }
    }
  }

  private trackEvent(
    attached: AttachedSession,
    event: AgentEvent,
  ): void {
    if (event.type === "run_started") {
      attached.activeRunId = event.runId;
      return;
    }
    let stopReason: SessionCheckpointRunReference["stopReason"] | undefined;
    if (event.type === "run_completed") stopReason = "completed";
    if (event.type === "run_stopped") stopReason = "max_steps";
    if (event.type === "run_failed") stopReason = "failed";
    if (event.type === "run_cancelled") stopReason = "cancelled";
    if (!stopReason) return;
    attached.activeRunId = undefined;
    attached.runReferences.push({
      runId: event.runId,
      stopReason,
      terminalAt: event.timestamp,
      evidence: "not_exposed",
    });
    while (
      attached.runReferences.length >
      CONTEXT_RESUME_CORE_LIMITS.maxTrackedRuns
    ) {
      attached.runReferences.shift();
    }
  }

  private async captureCheckpointExclusive(
    attached: AttachedSession,
    reason: "terminal" | "periodic" | "crash_boundary",
  ): Promise<SessionCheckpointV1> {
    await this.revalidate(attached, "checkpoint_capture");
    const checkpoint = buildCheckpoint(
      attached,
      reason,
      this.checkpointIdFactory(),
      this.candidateIdFactory,
      this.nowFactory,
    );
    try {
      await this.options.checkpointStore.write(checkpoint);
      attached.sequence += 1;
    } catch (error) {
      if (isCommittedOperationError(error)) {
        attached.sequence += 1;
      }
      throw error;
    }
    return structuredClone(checkpoint);
  }

  private requireAttached(
    projectId: string,
    sessionId: string,
  ): AttachedSession {
    const attached = this.attached.get(sessionKey(projectId, sessionId));
    if (!attached) {
      throw new Error("The trusted Session is not attached.");
    }
    return attached;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("Context/Resume Core is closed.");
    }
  }

  private revalidate(
    attached: AttachedSession,
    phase: "checkpoint_capture",
  ): Promise<void> {
    return this.options.revalidateCurrentWorkspaceGrant({
      projectId: attached.projectId,
      grantId: attached.grantId,
      phase,
    });
  }

  private async withMutation<T>(
    operation: () => Promise<T>,
    allowClosed = false,
  ): Promise<T> {
    const previous = this.barrier;
    let release = () => {};
    this.barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      if (!allowClosed) this.assertOpen();
      return await operation();
    } finally {
      release();
    }
  }
}

export function decodeContextResumeCoreCommand(
  value: unknown,
): ContextResumeCoreCommand {
  const object = expectPlainRecord(value);
  const common = ["schemaVersion", "requestId", "command"];
  if (
    object.schemaVersion !== CONTEXT_RESUME_CORE_SCHEMA_VERSION ||
    typeof object.command !== "string"
  ) {
    throw new Error("Invalid Context/Resume command.");
  }
  const requestId = requireIdentifier(object.requestId);
  switch (object.command) {
    case "get_shared_settings":
      expectExactKeys(object, common);
      return {
        schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
        requestId,
        command: object.command,
      };
    case "update_shared_settings":
      expectExactKeys(object, [
        ...common,
        "expectedRevision",
        "patch",
      ]);
      return {
        schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
        requestId,
        command: object.command,
        expectedRevision: requireSafeInteger(
          object.expectedRevision,
          0,
        ),
        patch: validateSharedAgentSettingsPatch(object.patch),
      };
    case "list_recovery_candidates":
      expectExactKeys(object, [...common, "projectId", "grantId"]);
      return {
        schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
        requestId,
        command: object.command,
        projectId: requireIdentifier(object.projectId),
        grantId: requireIdentifier(object.grantId),
      };
    case "delete_session":
      expectExactKeys(object, [
        ...common,
        "projectId",
        "grantId",
        "sessionId",
        "confirmed",
      ]);
      if (object.confirmed !== true) {
        throw new Error("Delete confirmation is required.");
      }
      return {
        schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
        requestId,
        command: object.command,
        projectId: requireIdentifier(object.projectId),
        grantId: requireIdentifier(object.grantId),
        sessionId: requireIdentifier(object.sessionId),
        confirmed: true,
      };
    case "resume_checkpoint": {
      expectExactKeys(object, [
        ...common,
        "projectId",
        "grantId",
        "sessionId",
        "checkpointId",
        "payloadDigest",
        "candidateId",
        "sourceRunId",
        "instruction",
        "confirmed",
      ]);
      if (object.confirmed !== true) {
        throw new Error("Resume confirmation is required.");
      }
      const instruction = requireInstruction(object.instruction);
      const payloadDigest =
        typeof object.payloadDigest === "string" &&
        SHA256_PATTERN.test(object.payloadDigest)
          ? object.payloadDigest
          : undefined;
      if (!payloadDigest) {
        throw new Error("Invalid checkpoint digest.");
      }
      return {
        schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
        requestId,
        command: object.command,
        projectId: requireIdentifier(object.projectId),
        grantId: requireIdentifier(object.grantId),
        sessionId: requireIdentifier(object.sessionId),
        checkpointId: requireIdentifier(object.checkpointId),
        payloadDigest,
        candidateId: requireIdentifier(object.candidateId),
        sourceRunId: requireIdentifier(object.sourceRunId),
        instruction,
        confirmed: true,
      };
    }
    default:
      throw new Error("Unknown Context/Resume command.");
  }
}

function buildCheckpoint(
  attached: AttachedSession,
  reason: "terminal" | "periodic" | "crash_boundary",
  checkpointId: string,
  candidateIdFactory: () => string,
  nowFactory: () => Date,
): SessionCheckpointV1 {
  assertIdentifier(checkpointId);
  const snapshot = attached.session.snapshot();
  const interrupted = snapshot.status === "running";
  if (reason === "crash_boundary" && !interrupted) {
    throw new Error("Crash-boundary capture requires an active run.");
  }
  if (reason === "terminal" && interrupted) {
    throw new Error("Terminal checkpoint capture requires an idle session.");
  }
  const activeRunId = attached.activeRunId;
  if (interrupted && !activeRunId) {
    throw new Error("Active Core run identity is unavailable.");
  }
  const createdAt = checkpointTimestamp(
    nowFactory(),
    snapshot,
    attached.runReferences,
  );
  const bounded = checkpointMessages(snapshot);
  const issues = new Set<SessionCheckpointReplayIssueCode>(
    bounded.issues,
  );
  if (attached.historyPredatesAttachment || interrupted) {
    issues.add("evidence_unavailable");
  }
  const boundaries = snapshot.contextBoundaries.slice(
    -SESSION_CHECKPOINT_LIMITS.maxContextBoundaries,
  );
  if (boundaries.length < snapshot.contextBoundaries.length) {
    issues.add("evidence_unavailable");
  }
  const runReferences = attached.runReferences.slice(
    -SESSION_CHECKPOINT_LIMITS.maxRunReferences,
  );
  if (runReferences.length < attached.runReferences.length) {
    issues.add("evidence_unavailable");
  }
  const recoveryCandidates: CrashRecoveryCandidate[] = [];
  if (interrupted) {
    issues.add("unclean_shutdown");
    recoveryCandidates.push({
      kind: "crash_recovery",
      candidateId: candidateIdFactory(),
      sourceCheckpointId: checkpointId,
      sourceRunId: activeRunId!,
      createdAt,
      reason:
        reason === "crash_boundary"
          ? "unclean_shutdown"
          : "interrupted_checkpoint",
      executionState: "blocked",
      requiresNewRun: true,
      requiresUserConfirmation: true,
      requiresFreshInstruction: true,
      requiresFreshApproval: true,
      requiresWorkspaceRevalidation: true,
      requiresGrantRevalidation: true,
      restoresProviderState: false,
      restoresApprovals: false,
      restoresWorkspaceGrant: false,
      replaysToolCalls: false,
      stateMayHaveChanged: true,
    });
  }
  const replayIssues = [...issues].sort();
  const payload: SessionCheckpointPayload = {
    schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
    checkpointId,
    projectId: attached.projectId,
    sessionId: attached.session.id,
    sequence: attached.sequence,
    createdAt,
    reason,
    session: {
      lifecycle: interrupted ? "interrupted" : "idle",
      messages: bounded.messages,
      omittedMessageCount: bounded.omitted,
      contextBoundaries: boundaries,
      runReferences,
    },
    replay: {
      capability: "read_only_replay",
      source: "session_checkpoint",
      checkpointId,
      historyStatus: replayIssues.length > 0 ? "partial" : "complete",
      issues: replayIssues,
      executesModel: false,
      executesTools: false,
      mutatesWorkspace: false,
    },
    recoveryCandidates,
    privacy: {
      providerStatePersisted: false,
      toolCallInputsPersisted: false,
      approvalStatePersisted: false,
      workspaceGrantPersisted: false,
      environmentPersisted: false,
      contentMayContainSensitiveData: true,
    },
  };
  return sealSessionCheckpoint(payload);
}

function checkpointMessages(snapshot: AgentSessionSnapshot): {
  messages: SessionCheckpointPayload["session"]["messages"];
  omitted: number;
  issues: SessionCheckpointReplayIssueCode[];
} {
  const issues = new Set<SessionCheckpointReplayIssueCode>();
  const messages = [];
  let omitted = 0;
  for (const message of snapshot.messages) {
    if (message.providerState !== undefined) {
      issues.add("provider_state_omitted");
    }
    if (
      message.toolCalls !== undefined ||
      message.toolCallId !== undefined ||
      message.role === "tool"
    ) {
      issues.add("tool_calls_omitted");
    }
    if (
      Buffer.byteLength(message.content, "utf8") >
      SESSION_CHECKPOINT_LIMITS.maxStringBytes
    ) {
      omitted += 1;
      continue;
    }
    if (message.role === "system") {
      omitted += 1;
      continue;
    }
    messages.push({
      role: message.role,
      content: message.content,
      contentSafety: "sensitive_possible" as const,
    });
  }
  if (messages.length > SESSION_CHECKPOINT_LIMITS.maxMessages) {
    omitted += messages.length - SESSION_CHECKPOINT_LIMITS.maxMessages;
    messages.splice(
      0,
      messages.length - SESSION_CHECKPOINT_LIMITS.maxMessages,
    );
  }
  if (omitted > 0) {
    issues.add("history_truncated");
  }
  return { messages, omitted, issues: [...issues] };
}

function restoreProviderNeutralContext(
  checkpoint: SessionCheckpointV1,
  maxMessages: number,
  maxBytes: number,
  instruction: string,
): {
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  contextBoundaries: SessionCheckpointV1["session"]["contextBoundaries"];
  task: string;
} {
  const task = `${RESUME_DIRECTIVE}\n${instruction}`;
  const messages = checkpoint.session.messages
    .filter(
      (
        message,
      ): message is typeof message & {
        role: "user" | "assistant";
      } =>
        (message.role === "user" || message.role === "assistant") &&
        message.content.length > 0,
    )
    .map((message) => ({
      role: message.role,
      content: message.content,
    }));
  const newUser = { role: "user" as const, content: task };
  while (
    messages.length + 1 > maxMessages ||
    serializeStructuredClone([...messages, newUser]).byteLength >
      maxBytes
  ) {
    if (messages.length === 0) {
      throw new ContextResumeCoreError(
        "CONTEXT_BUDGET_EXCEEDED",
        "The fresh recovery instruction exceeds the current context budget.",
      );
    }
    messages.shift();
  }
  return {
    messages,
    contextBoundaries: checkpoint.session.contextBoundaries.slice(
      -SESSION_CHECKPOINT_LIMITS.maxContextBoundaries,
    ),
    task,
  };
}

function checkpointTimestamp(
  now: Date,
  snapshot: AgentSessionSnapshot,
  runReferences: readonly SessionCheckpointRunReference[],
): string {
  let timestamp = now.getTime();
  for (const boundary of snapshot.contextBoundaries) {
    timestamp = Math.max(timestamp, Date.parse(boundary.timestamp));
  }
  for (const reference of runReferences) {
    timestamp = Math.max(timestamp, Date.parse(reference.terminalAt));
  }
  return new Date(timestamp).toISOString();
}

function projectRecoveryCandidate(
  checkpoint: SessionCheckpointV1,
  candidate: CrashRecoveryCandidate,
): RecoveryCandidateProjection {
  return {
    projectId: checkpoint.projectId,
    sessionId: checkpoint.sessionId,
    checkpointId: checkpoint.checkpointId,
    payloadDigest: checkpoint.integrity.payloadDigest,
    candidateId: candidate.candidateId,
    sourceRunId: candidate.sourceRunId,
    createdAt: candidate.createdAt,
    executionState: "blocked",
    requiresNewRun: true,
    requiresUserConfirmation: true,
    requiresFreshInstruction: true,
    requiresFreshApproval: true,
    requiresWorkspaceRevalidation: true,
    requiresGrantRevalidation: true,
    replaysToolCalls: false,
  };
}

function allocateFreshRunId(
  factory: () => string,
  checkpoint: SessionCheckpointV1,
  sourceRunId: string,
): string {
  const forbidden = new Set([
    sourceRunId,
    ...checkpoint.session.runReferences.map((item) => item.runId),
  ]);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = factory();
    assertIdentifier(candidate);
    if (!forbidden.has(candidate)) return candidate;
  }
  throw new Error("A unique fresh run ID could not be allocated.");
}

class ContextResumeCoreError extends Error {
  constructor(
    readonly code:
      | "CHECKPOINT_NOT_FOUND"
      | "RECOVERY_STALE"
      | "CONTEXT_BUDGET_EXCEEDED"
      | "SESSION_BUSY",
    message: string,
  ) {
    super(message);
    this.name = "ContextResumeCoreError";
  }
}

class SessionDeleteError extends Error {
  constructor(readonly deletedCheckpoints: number) {
    super("Session deletion did not remove every checkpoint.");
    this.name = "SessionDeleteError";
  }
}

function normalizeFailure(
  requestId: string,
  error: unknown,
): ContextResumeCoreResponse {
  if (error instanceof ContextResumeCoreError) {
    return failure(requestId, error.code);
  }
  if (error instanceof SessionDeleteError) {
    return failure(requestId, "DELETE_PARTIAL", {
      committed: error.deletedCheckpoints > 0,
      deletedCheckpoints: error.deletedCheckpoints,
    });
  }
  if (
    error instanceof Error &&
    /grant|workspace/iu.test(error.message)
  ) {
    return failure(requestId, "GRANT_REVALIDATION_FAILED");
  }
  if (
    error instanceof Error &&
    /settings|migration|revision/iu.test(error.message)
  ) {
    return failure(requestId, "SETTINGS_ERROR");
  }
  return failure(requestId, "CORE_FAILURE");
}

function failure(
  requestId: string,
  code: Extract<
    ContextResumeCoreResponse,
    { ok: false }
  >["error"]["code"],
  details?: {
    committed: boolean;
    deletedCheckpoints: number;
  },
): ContextResumeCoreResponse {
  return {
    schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
    requestId,
    ok: false,
    error: {
      code,
      message: "The Context/Resume Core request could not be completed.",
      ...(details ? { details } : {}),
    },
  };
}

function safeRequestId(value: unknown): string {
  try {
    const object = expectPlainRecord(value);
    return requireIdentifier(object.requestId);
  } catch {
    return "invalid-request";
  }
}

function expectPlainRecord(value: unknown): Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw new Error("Expected a plain command object.");
  }
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      typeof key !== "string" ||
      descriptor === undefined ||
      !descriptor.enumerable ||
      !("value" in descriptor)
    ) {
      throw new Error("Commands require enumerable data fields.");
    }
  }
  return value as Record<string, unknown>;
}

function expectExactKeys(
  object: Record<string, unknown>,
  keys: readonly string[],
): void {
  if (
    Object.keys(object).length !== keys.length ||
    keys.some(
      (key) => !Object.prototype.hasOwnProperty.call(object, key),
    )
  ) {
    throw new Error("Command fields do not match the schema.");
  }
}

function requireIdentifier(value: unknown): string {
  if (
    typeof value !== "string" ||
    !IDENTIFIER_PATTERN.test(value)
  ) {
    throw new Error("Invalid opaque identifier.");
  }
  return value;
}

function assertIdentifier(value: string): void {
  requireIdentifier(value);
}

function requireInstruction(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.includes("\u0000") ||
    Buffer.byteLength(value, "utf8") >
      CONTEXT_RESUME_CORE_LIMITS.maxInstructionBytes
  ) {
    throw new Error("Invalid fresh recovery instruction.");
  }
  return value;
}

function requireSafeInteger(value: unknown, minimum: number): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    Object.is(value, -0) ||
    value < minimum
  ) {
    throw new Error("Expected a safe integer.");
  }
  return value;
}

function sessionKey(projectId: string, sessionId: string): string {
  return `${projectId}\u0000${sessionId}`;
}

function isCommittedOperationError(
  error: unknown,
): error is { committed: true } {
  return (
    typeof error === "object" &&
    error !== null &&
    Object.prototype.hasOwnProperty.call(error, "committed") &&
    (error as { committed?: unknown }).committed === true
  );
}
