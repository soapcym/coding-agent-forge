import { randomUUID } from "node:crypto";

import { AgentLoop } from "../agent/agent-loop.js";
import type {
  ApprovalCallback,
  ApprovalRequest,
} from "../approval/approval.js";
import { FakeModel } from "../models/fake-model.js";
import { AgentSession } from "../session/agent-session.js";
import type { AgentEvent } from "../session/events.js";
import { readOnlyFilesystemTools } from "../tools/filesystem-tools.js";
import type { Tool } from "../tools/tool.js";
import { ToolExecutionError } from "../tools/tool-error.js";
import { ToolRegistry } from "../tools/tool-registry.js";
import { InMemoryTrajectorySink } from "../trajectory/trajectory.js";
import { DeclaredReadOnlyWorkspaceDiffTracker } from "../trajectory/workspace-diff.js";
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
  type GuiSession,
  type GuiSnapshot,
} from "../gui-prototype/core-contract.js";
import type { TrustedDirectoryPicker } from "./directory-picker.js";
import {
  ProjectGrantError,
  ProjectGrantStore,
} from "./project-grants.js";

const MAX_RETAINED_EVENTS = 500;
const MAX_RETAINED_EVENT_BYTES = 2 * 1024 * 1024;
const MAX_RETAINED_SESSIONS = 20;
const MAX_RETAINED_RUN_RECORDS = 100;
const MAX_ARCHIVED_SESSIONS = 50;
const MAX_TERMINAL_EVENTS_PER_SESSION = 64;
const MAX_ARCHIVED_EVIDENCE_BYTES = 256 * 1024;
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
  },
) => AgentSession;

interface SessionRuntime {
  projectId: string;
  grantId: string;
  session: AgentSession;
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
}

interface ProjectRuntime {
  sessions: Map<string, SessionRuntime>;
  sessionOrder: string[];
  archivedEvidence: Array<{
    sessionId: string;
    terminalEvents: GuiEventEnvelope[];
  }>;
  selectedSessionId?: string;
}

export interface LocalGuiCoreHostOptions {
  grantStore: ProjectGrantStore;
  directoryPicker: TrustedDirectoryPicker;
  sessionFactory?: GuiSessionFactory;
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
  private selectedProjectId: string | undefined;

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

    try {
      const data = await this.dispatch(command);
      return {
        schemaVersion: GUI_CORE_SCHEMA_VERSION,
        requestId: command.requestId,
        ok: true,
        data,
      };
    } catch (error) {
      const normalized = normalizeHostError(error);
      return failure(
        command.requestId,
        normalized.code,
        normalized.message,
      );
    }
  }

  archivedEvidenceCount(projectId: string): number {
    return this.runtimes.get(projectId)?.archivedEvidence.length ?? 0;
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
          selected = await this.options.directoryPicker.pickDirectory();
        } catch {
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
        const project =
          await this.options.grantStore.grantDirectory(selected);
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
        // Invalid/revoked/moved grants are never represented as usable.
      }
    }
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
    const runtime = this.buildRuntime(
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
    const runtime = this.buildRuntime(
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
          approvalCallback: denyApproval,
        })
      : runtime.session.run(
          sourceRunId
            ? `${RETRY_REVALIDATION_DIRECTIVE}\n${displayTask}`
            : displayTask,
          {
            signal: controller.signal,
            approvalCallback: denyApproval,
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
    void runPromise
      .catch(() => {
        // AgentSession already emits a safe terminal failure/cancel event.
      })
      .finally(() => {
        if (runtime.currentRunId === runId) {
          runtime.abortController = undefined;
        }
      });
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
    return this.options.grantStore.resolve(projectId, grantId);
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

  private buildRuntime(
    projectId: string,
    grantId: string,
    canonicalWorkspace: string,
  ): SessionRuntime {
    let runtime: SessionRuntime;
    const session = this.sessionFactory(canonicalWorkspace, {
      sessionIdFactory: () => `session-${randomUUID()}`,
      runIdFactory: () => `run-${randomUUID()}`,
      readOnlyTools: createGrantValidatedReadOnlyTools(
        readOnlyFilesystemTools,
        async () => {
          const resolved = await this.resolveProject(projectId, grantId);
          if (resolved.canonicalPath !== canonicalWorkspace) {
            throw new ProjectGrantError(
              "GRANT_INVALID",
              "The granted directory identity has changed.",
            );
          }
        },
      ),
    });
    runtime = {
      projectId,
      grantId,
      session,
      events: [],
      createdAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
      nextSequence: 0,
      runRecords: new Map(),
      toolStartedAt: new Map(),
    };
    session.subscribe((event) => {
      this.onAgentEvent(runtime, event);
    });
    return runtime;
  }

  private onAgentEvent(
    runtime: SessionRuntime,
    event: AgentEvent,
  ): void {
    if (event.type === "run_started") {
      runtime.currentRunId = event.runId;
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
  },
): AgentSession {
  const model = new FakeModel(
    [
      {
        content: "FakeModel 已完成本地 GUI 任务。",
        toolCalls: [],
      },
    ],
    { repeatLastResponse: true },
  );
  const registry = new ToolRegistry(options.readOnlyTools);
  const agent = new AgentLoop(
    model,
    registry,
    new InMemoryTrajectorySink(),
    {
      cwd: canonicalWorkspace,
      workspaceDiffTracker:
        new DeclaredReadOnlyWorkspaceDiffTracker(),
    },
  );
  return new AgentSession(agent, options);
}

export function createGrantValidatedReadOnlyTools(
  tools: readonly Tool[],
  validateGrant: () => Promise<void>,
): Tool[] {
  return tools.map((tool) => ({
    definition: structuredClone(tool.definition),
    readOnly: tool.readOnly,
    executionMode: tool.executionMode,
    permission: tool.permission,
    async execute(input, context) {
      try {
        await validateGrant();
      } catch {
        throw new ToolExecutionError(
          "TOOL_EXECUTION_ERROR",
          "The project grant is no longer valid.",
        );
      }
      return tool.execute(input, context);
    },
  }));
}

const denyApproval: ApprovalCallback = async (
  request: ApprovalRequest,
) => ({
  requestId: request.requestId,
  callDigest: request.callDigest,
  decision: "denied",
});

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
        state: "failed",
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
