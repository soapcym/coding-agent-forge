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
const MAX_ARCHIVED_SESSIONS = 50;
const MAX_TERMINAL_EVENTS_PER_SESSION = 64;
const MAX_ARCHIVED_EVIDENCE_BYTES = 256 * 1024;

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
  archivedEvidence: Array<{
    sessionId: string;
    terminalEvents: GuiEventEnvelope[];
  }>;
  nextSequence: number;
  pendingTask?: string;
  currentRunId?: string;
  abortController?: AbortController;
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
  private readonly runtimes = new Map<string, SessionRuntime>();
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
      case "reset_session":
        return this.resetSession(command);
      case "submit_task":
        return this.submitTask(command);
      case "cancel_run":
        return this.cancelRun(command);
      case "poll_events":
        return this.pollEvents(command);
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
        const runtime = this.runtimes.get(project.projectId);
        return {
          ...project,
          selected: project.projectId === this.selectedProjectId,
          ...(runtime ? { session: runtimeView(runtime) } : {}),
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
    const existing = this.runtimes.get(projectId);
    if (existing?.session.status === "running") {
      throw new GuiHostError(
        "SESSION_BUSY",
        "Cannot create a session while the current session is running.",
      );
    }
    const runtime = this.buildRuntime(
      projectId,
      grantId,
      resolved.canonicalPath,
      existing?.archivedEvidence ?? [],
    );
    if (existing) {
      archiveRuntime(existing, runtime.archivedEvidence);
    }
    this.runtimes.set(projectId, runtime);
    this.selectedProjectId = projectId;
    return {
      kind: "session_created",
      projectId,
      session: runtimeView(runtime),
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
    const archivedEvidence = [...previous.archivedEvidence];
    archiveRuntime(previous, archivedEvidence);
    const runtime = this.buildRuntime(
      command.projectId,
      command.grantId,
      resolved.canonicalPath,
      archivedEvidence,
    );
    this.runtimes.set(command.projectId, runtime);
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

    const controller = new AbortController();
    runtime.abortController = controller;
    runtime.pendingTask = command.task;
    const runPromise = runtime.session.run(command.task, {
      signal: controller.signal,
      approvalCallback: denyApproval,
    });
    const runId = runtime.currentRunId;
    if (runId === undefined) {
      controller.abort();
      throw new GuiHostError(
        "HOST_INTERNAL_ERROR",
        "The Core did not allocate a run identifier.",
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
    return {
      kind: "task_accepted",
      projectId: command.projectId,
      sessionId: command.sessionId,
      runId,
    };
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

  private async resolveProject(projectId: string, grantId: string) {
    return this.options.grantStore.resolve(projectId, grantId);
  }

  private requireRuntime(
    projectId: string,
    grantId: string,
    sessionId: string,
  ): SessionRuntime {
    const runtime = this.runtimes.get(projectId);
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
    archivedEvidence: SessionRuntime["archivedEvidence"],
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
      archivedEvidence,
      nextSequence: 0,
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
        this.appendEvent(runtime, {
          schemaVersion: GUI_CORE_SCHEMA_VERSION,
          sessionId: event.sessionId,
          runId: event.runId,
          sequence: 0,
          timestamp: event.timestamp,
          type: "user_message",
          text: pendingTask,
        });
      }
    }
    this.appendEvent(runtime, projectAgentEvent(event));
    if (
      event.type === "run_completed" ||
      event.type === "run_stopped" ||
      event.type === "run_failed" ||
      event.type === "run_cancelled"
    ) {
      runtime.abortController = undefined;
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
    if (runtime.events.length > MAX_RETAINED_EVENTS) {
      runtime.events.splice(
        0,
        runtime.events.length - MAX_RETAINED_EVENTS,
      );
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
  return {
    sessionId: snapshot.id,
    status: snapshot.status,
    ...(snapshot.taskState ? { taskState: snapshot.taskState } : {}),
    ...(runtime.currentRunId
      ? { currentRunId: runtime.currentRunId }
      : {}),
  };
}

function archiveRuntime(
  runtime: SessionRuntime,
  target: SessionRuntime["archivedEvidence"],
): void {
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

function projectAgentEvent(event: AgentEvent): GuiEventEnvelope {
  const base = {
    schemaVersion: GUI_CORE_SCHEMA_VERSION,
    sessionId: event.sessionId,
    runId: event.runId,
    sequence: event.sequence,
    timestamp: event.timestamp,
  } as const;
  switch (event.type) {
    case "model_responded":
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
      } as GuiEventEnvelope;
    }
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
