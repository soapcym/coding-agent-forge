import { randomUUID } from "node:crypto";
import { serialize as serializeStructuredClone } from "node:v8";

import type {
  AgentLoopObservation,
  AgentLoopObserver,
  AgentRunOptions,
} from "../agent/agent-loop.js";
import type {
  AgentResult,
  Message,
} from "../core/types.js";
import type {
  ApprovalAuthorizationValidator,
  ApprovalCallback,
} from "../approval/approval.js";
import {
  sanitizeAgentEventText,
  type AgentEvent,
  type AgentEventListener,
  type AgentEventPayload,
  type AgentTaskState,
  type AgentTaskStateReason,
} from "./events.js";
import type { ObservationListener } from "../observability/contracts.js";
import { ObservationProjector } from "../observability/projection.js";

type SessionAgent = {
  run(task: string, options?: AgentRunOptions): Promise<AgentResult>;
};

export type AgentSessionStatus = "idle" | "running";

export interface AgentSessionOptions {
  sessionIdFactory?: () => string;
  runIdFactory?: () => string;
  nowFactory?: () => Date;
  maxContextMessages?: number;
  maxContextBytes?: number;
  restoredContext?: AgentSessionRestoredContext;
  initialContext?: AgentSessionInitialContext;
}

export interface ContextBoundaryRecord {
  runId: string;
  timestamp: string;
  reason: "max_messages" | "max_bytes" | "max_messages_and_bytes";
  droppedMessages: number;
  droppedTurns: number;
  retainedMessages: number;
  estimatedBytes: number;
}

export interface AgentSessionSnapshot {
  id: string;
  status: AgentSessionStatus;
  messages: Message[];
  contextBoundaries: ContextBoundaryRecord[];
  taskState?: AgentTaskState;
  recoveryCandidate?: SessionRecoveryCandidate;
}

/**
 * Trusted provider-neutral context accepted only by a Core-owned restore
 * path. Tool messages/calls, provider continuation state, approvals, grants,
 * task state, and recovery authority are deliberately not restorable.
 */
export interface AgentSessionRestoredContext {
  sessionId: string;
  messages: Array<Pick<Message, "role" | "content">>;
  contextBoundaries: ContextBoundaryRecord[];
}

/**
 * Provider-neutral context for a brand-new runtime Session. Unlike
 * restoredContext this never restores a prior Session identity or interrupted
 * task state. It is intended for trusted Core coordinators such as a durable
 * Thread runtime, not for renderer-supplied state.
 */
export interface AgentSessionInitialContext {
  messages: Array<Pick<Message, "role" | "content">>;
  contextBoundaries?: ContextBoundaryRecord[];
}

export interface SessionRecoveryCandidate {
  sourceRunId: string;
  stopReason: "cancelled";
  createdAt: string;
  requiresConfirmation: true;
  requiresFreshApproval: true;
  requiresRevalidation: true;
  stateMayHaveChanged: true;
  replaysToolCalls: false;
  persistence: "process_local";
}

export interface AgentSessionRunOptions {
  signal?: AbortSignal;
  approvalCallback?: ApprovalCallback;
  approvalAuthorizationValidator?: ApprovalAuthorizationValidator;
  allowSessionGrants?: boolean;
}

export interface AgentSessionResumeOptions
  extends Omit<AgentSessionRunOptions, "allowSessionGrants"> {
  sourceRunId: string;
  confirmed: boolean;
}

const DEFAULT_MAX_CONTEXT_MESSAGES = 128;
const DEFAULT_MAX_CONTEXT_BYTES = 256 * 1024;
const MAX_RESTORED_CONTEXT_BOUNDARIES = 128;
const RECOVERY_REVALIDATION_DIRECTIVE = [
  "Recovery safety requirement:",
  "- Re-read and revalidate current workspace state before deciding on any side effect.",
  "- Treat prior side effects as unknown.",
  "- Do not replay prior tool calls or approvals.",
  "",
  "User recovery instruction:",
].join("\n");
const SAFE_TOOL_ERROR_CODES = new Set([
  "INVALID_INPUT",
  "PATH_NOT_FOUND",
  "PATH_OUTSIDE_WORKSPACE",
  "PATH_NOT_DIRECTORY",
  "PATH_IS_DIRECTORY",
  "FILE_TOO_LARGE",
  "BINARY_FILE",
  "INVALID_TEXT_ENCODING",
  "INVALID_PATCH",
  "PATCH_CONFLICT",
  "PATCH_LIMIT_EXCEEDED",
  "PROTECTED_PATH",
  "SYMLINK_NOT_ALLOWED",
  "UNSUPPORTED_FILE_MODE",
  "PATCH_WRITE_FAILED",
  "PATCH_RECOVERY_FAILED",
  "SEARCH_NOT_FOUND",
  "SEARCH_AMBIGUOUS",
  "SEARCH_MATCH_COUNT_MISMATCH",
  "EDIT_CONFLICT",
  "EDIT_LIMIT_EXCEEDED",
  "EDIT_WRITE_FAILED",
  "EDIT_RECOVERY_FAILED",
  "COMMAND_DENIED",
  "COMMAND_TIMEOUT",
  "COMMAND_CANCELLED",
  "COMMAND_START_FAILED",
  "FILESYSTEM_ERROR",
  "MCP_PROTOCOL_ERROR",
  "MCP_SCHEMA_ERROR",
  "MCP_TIMEOUT",
  "MCP_CANCELLED",
  "MCP_OUTPUT_BUDGET",
  "MCP_POLICY_DENIED",
  "MCP_TRANSPORT_ERROR",
  "MCP_SERVER_ERROR",
  "UNKNOWN_TOOL",
  "TOOL_EXECUTION_ERROR",
  "PERMISSION_DENIED",
  "APPROVAL_REQUIRED",
  "APPROVAL_DENIED",
  "APPROVAL_CANCELLED",
  "APPROVAL_TIMEOUT",
  "APPROVAL_FAILED",
  "APPROVAL_STALE",
  "APPROVAL_INPUT_INVALID",
]);

export class ContextBudgetExceededError extends Error {
  constructor() {
    super("The new task exceeds the configured session context budget.");
    this.name = "ContextBudgetExceededError";
  }
}

/**
 * Process-local, provider-neutral multi-turn state shared by CLI/TUI/GUI
 * adapters. The AgentLoop remains the execution owner; this class owns
 * conversation state, event projection, context boundaries, and run exclusion.
 */
export class AgentSession {
  private readonly listeners = new Set<AgentEventListener>();
  private readonly observationListeners = new Set<ObservationListener>();
  private observationProjector = new ObservationProjector();
  private readonly sessionIdFactory: () => string;
  private readonly runIdFactory: () => string;
  private readonly nowFactory: () => Date;
  private readonly maxContextMessages: number;
  private readonly maxContextBytes: number;
  private sessionId: string;
  private sessionStatus: AgentSessionStatus = "idle";
  private history: Message[] = [];
  private boundaries: ContextBoundaryRecord[] = [];
  private eventSequence = 0;
  private currentTaskState: AgentTaskState | undefined;
  private recovery: SessionRecoveryCandidate | undefined;
  private idleExecutionLease = false;

  constructor(
    private readonly agent: SessionAgent,
    options: AgentSessionOptions = {},
  ) {
    this.sessionIdFactory = options.sessionIdFactory ?? randomUUID;
    this.runIdFactory = options.runIdFactory ?? randomUUID;
    this.nowFactory = options.nowFactory ?? (() => new Date());
    this.maxContextMessages =
      options.maxContextMessages ?? DEFAULT_MAX_CONTEXT_MESSAGES;
    this.maxContextBytes =
      options.maxContextBytes ?? DEFAULT_MAX_CONTEXT_BYTES;
    if (
      !Number.isSafeInteger(this.maxContextMessages) ||
      this.maxContextMessages < 1
    ) {
      throw new Error("maxContextMessages must be a positive integer.");
    }
    if (
      !Number.isSafeInteger(this.maxContextBytes) ||
      this.maxContextBytes < 1
    ) {
      throw new Error("maxContextBytes must be a positive integer.");
    }
    if (options.restoredContext && options.initialContext) {
      throw new Error(
        "restoredContext and initialContext are mutually exclusive.",
      );
    }
    if (options.restoredContext) {
      const restored = validateRestoredContext(
        options.restoredContext,
        this.maxContextMessages,
        this.maxContextBytes,
      );
      this.sessionId = restored.sessionId;
      this.history = restored.messages;
      this.boundaries = restored.contextBoundaries;
      this.currentTaskState = "interrupted";
    } else {
      this.sessionId = this.sessionIdFactory();
      if (options.initialContext) {
        const initial = validateInitialContext(
          options.initialContext,
          this.maxContextMessages,
          this.maxContextBytes,
        );
        this.history = initial.messages;
        this.boundaries = initial.contextBoundaries;
      }
    }
  }

  get id(): string {
    return this.sessionId;
  }

  get status(): AgentSessionStatus {
    return this.sessionStatus;
  }

  snapshot(): AgentSessionSnapshot {
    return {
      id: this.sessionId,
      status: this.sessionStatus,
      messages: structuredClone(this.history),
      contextBoundaries: structuredClone(this.boundaries),
      ...(this.currentTaskState
        ? { taskState: this.currentTaskState }
        : {}),
      ...(this.recovery
        ? { recoveryCandidate: structuredClone(this.recovery) }
        : {}),
    };
  }

  recoveryCandidate(): SessionRecoveryCandidate | undefined {
    return this.recovery
      ? structuredClone(this.recovery)
      : undefined;
  }

  /**
   * Reserves an idle Session for a Core-owned lifecycle mutation such as
   * durable deletion. While held, callers cannot start a run or replace the
   * Session identity. The release callback is idempotent.
   */
  acquireIdleExecutionLease(): () => void {
    this.assertIdle("acquire an idle execution lease");
    if (this.idleExecutionLease) {
      throw new Error("Session already has an idle execution lease.");
    }
    this.idleExecutionLease = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.idleExecutionLease = false;
    };
  }

  subscribe(listener: AgentEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Subscribes to the minimal Core-owned observability stream. Unlike
   * AgentEvent, this projection contains no free text and is suitable for a
   * TUI/GUI metrics consumer without granting execution authority.
   */
  subscribeObservations(listener: ObservationListener): () => void {
    this.observationListeners.add(listener);
    return () => {
      this.observationListeners.delete(listener);
    };
  }

  reset(): void {
    this.assertIdle("reset");
    this.history = [];
    this.boundaries = [];
    this.currentTaskState = undefined;
    this.recovery = undefined;
  }

  newSession(): string {
    this.assertIdle("start a new session");
    this.assertExecutionLeaseAvailable();
    this.history = [];
    this.boundaries = [];
    this.eventSequence = 0;
    this.observationProjector = new ObservationProjector();
    this.currentTaskState = undefined;
    this.recovery = undefined;
    this.sessionId = this.sessionIdFactory();
    return this.sessionId;
  }

  async run(
    task: string,
    options: AgentSessionRunOptions = {},
  ): Promise<AgentResult> {
    this.assertIdle("start another run");
    this.assertExecutionLeaseAvailable();
    if (task.trim().length === 0) {
      throw new Error("Session task must not be blank.");
    }
    return this.runInternal(task, options);
  }

  async resume(
    task: string,
    options: AgentSessionResumeOptions,
  ): Promise<AgentResult> {
    this.assertIdle("resume a run");
    this.assertExecutionLeaseAvailable();
    if (!options.confirmed) {
      throw new Error("Recovery requires explicit confirmation.");
    }
    if (task.trim().length === 0) {
      throw new Error("Recovery task must not be blank.");
    }
    if (
      !this.recovery ||
      this.recovery.sourceRunId !== options.sourceRunId
    ) {
      throw new Error("Recovery candidate is missing or stale.");
    }
    const sourceRunId = this.recovery.sourceRunId;
    return this.runInternal(
      `${RECOVERY_REVALIDATION_DIRECTIVE}\n${task}`,
      options,
      sourceRunId,
    );
  }

  private async runInternal(
    task: string,
    options: AgentSessionRunOptions,
    recoveryFromRunId?: string,
  ): Promise<AgentResult> {
    this.assertIdle("start another run");
    this.assertExecutionLeaseAvailable();
    if (task.trim().length === 0) {
      throw new Error("Session task must not be blank.");
    }

    const runId = this.runIdFactory();
    if (recoveryFromRunId && runId === recoveryFromRunId) {
      throw new Error("Recovery must allocate a new run ID.");
    }
    if (!recoveryFromRunId) {
      this.recovery = undefined;
    }
    this.sessionStatus = "running";
    this.emit(runId, {
      type: "run_started",
      contextMessageCount: this.history.length,
      ...(recoveryFromRunId ? { recoveryFromRunId } : {}),
    });
    this.transitionTask(runId, "running", "run_started");
    const onAbort = () => {
      if (
        this.currentTaskState === "running" ||
        this.currentTaskState === "waiting_approval"
      ) {
        this.transitionTask(runId, "cancelling", "cancel_requested");
      }
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) {
      onAbort();
    }
    let context;
    try {
      context = planContext(
        this.history,
        task,
        this.maxContextMessages,
        this.maxContextBytes,
      );
    } catch (error) {
      this.sessionStatus = "idle";
      this.transitionTask(runId, "failed", "run_failed");
      options.signal?.removeEventListener("abort", onAbort);
      if (error instanceof ContextBudgetExceededError) {
        this.emit(runId, {
          type: "run_failed",
          errorCode: "CONTEXT_BUDGET_EXCEEDED",
        });
      } else {
        this.emit(runId, {
          type: "run_failed",
          errorCode: "AGENT_RUN_FAILED",
        });
      }
      throw error;
    }

    if (context.boundary) {
      const record: ContextBoundaryRecord = {
        runId,
        timestamp: this.nowFactory().toISOString(),
        ...context.boundary,
      };
      this.boundaries.push(record);
      this.emit(runId, {
        type: "context_boundary",
        ...context.boundary,
      });
    }
    if (recoveryFromRunId) {
      this.recovery = undefined;
    }

    const observer: AgentLoopObserver = {
      observe: (observation) => {
        this.projectObservation(runId, observation);
      },
    };

    try {
      const result = await this.agent.run(task, {
        signal: options.signal,
        stopOnAbort: true,
        runId,
        contextMessages: context.retained,
        observer,
        approvalCallback: options.approvalCallback,
        approvalAuthorizationValidator:
          options.approvalAuthorizationValidator,
        approvalSessionId: this.sessionId,
        allowSessionGrants:
          recoveryFromRunId === undefined &&
          options.allowSessionGrants === true,
        verificationMode:
          recoveryFromRunId === undefined
            ? "normal"
            : "fresh_only_recovery",
      });

      if (
        result.stopReason === "completed" &&
        result.verification?.required === true &&
        result.verification.status !== "verified"
      ) {
        const guarded: AgentResult = {
          ...result,
          status: "failed",
          stopReason: "failed",
          finalAnswer: "Verification blocked: missing_fresh_evidence.",
          error: "Verification blocked.",
        };
        this.sessionStatus = "idle";
        this.transitionTask(runId, "blocked", "verification_blocked");
        this.emit(runId, {
          type: "run_failed",
          errorCode: "VERIFICATION_BLOCKED",
        });
        return guarded;
      }

      if (result.stopReason === "completed") {
        this.history = result.messages
          .filter((message) => message.role !== "system")
          .map((message) => structuredClone(message));
        this.sessionStatus = "idle";
        this.transitionTask(runId, "completed", "run_completed");
        this.emit(runId, {
          type: "run_completed",
          stopReason: result.stopReason,
          steps: result.steps,
          usage: structuredClone(result.usage),
        });
      } else if (result.stopReason === "max_steps") {
        this.history = result.messages
          .filter((message) => message.role !== "system")
          .map((message) => structuredClone(message));
        this.sessionStatus = "idle";
        this.transitionTask(runId, "interrupted", "max_steps");
        this.emit(runId, {
          type: "run_stopped",
          stopReason: result.stopReason,
          steps: result.steps,
          usage: structuredClone(result.usage),
        });
      } else if (result.stopReason === "cancelled") {
        this.sessionStatus = "idle";
        this.transitionTask(runId, "cancelled", "run_cancelled");
        this.emit(runId, {
          type: "run_cancelled",
          steps: result.steps,
        });
        this.publishRecoveryCandidate(runId);
      } else {
        this.sessionStatus = "idle";
        if (result.verification?.status === "blocked") {
          this.transitionTask(runId, "blocked", "verification_blocked");
          this.emit(runId, {
            type: "run_failed",
            errorCode: "VERIFICATION_BLOCKED",
          });
        } else {
          this.transitionTask(runId, "failed", "run_failed");
          this.emit(runId, {
            type: "run_failed",
            errorCode: "AGENT_RUN_FAILED",
          });
        }
      }
      return result;
    } catch (error) {
      this.sessionStatus = "idle";
      if (options.signal?.aborted) {
        this.transitionTask(runId, "cancelled", "run_cancelled");
        this.emit(runId, { type: "run_cancelled", steps: 0 });
        this.publishRecoveryCandidate(runId);
      } else {
        this.transitionTask(runId, "failed", "run_failed");
        this.emit(runId, {
          type: "run_failed",
          errorCode: "AGENT_RUN_FAILED",
        });
      }
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  private assertExecutionLeaseAvailable(): void {
    if (this.idleExecutionLease) {
      throw new Error(
        "Session execution is reserved by a Core-owned lifecycle operation.",
      );
    }
  }

  private projectObservation(
    runId: string,
    observation: AgentLoopObservation,
  ): void {
    switch (observation.type) {
      case "project_context_ready":
      case "skill_context_ready":
        this.emit(runId, observation);
        return;
      case "assistant_text": {
        const sanitized = sanitizeAgentEventText(observation.text);
        this.emit(runId, {
          type: "assistant_text",
          step: observation.step,
          ...sanitized,
        });
        return;
      }
      case "tool_result":
        this.emit(runId, {
          ...observation,
          toolCallId: safeIdentifier(observation.toolCallId, "tool-call"),
          toolName: safeIdentifier(observation.toolName, "unknown_tool"),
          ...(observation.errorCode
            ? { errorCode: safeErrorCode(observation.errorCode) }
            : {}),
        });
        return;
      case "tool_requested":
        this.emit(runId, {
          ...observation,
          toolCallId: safeIdentifier(observation.toolCallId, "tool-call"),
          toolName: safeIdentifier(observation.toolName, "unknown_tool"),
        });
        return;
      case "approval_requested": {
        if (this.currentTaskState !== "cancelling") {
          this.transitionTask(
            runId,
            "waiting_approval",
            "approval_requested",
          );
        }
        const sanitized = sanitizeAgentEventText(observation.summary);
        this.emit(runId, {
          ...observation,
          toolCallId: safeIdentifier(observation.toolCallId, "tool-call"),
          toolName: safeIdentifier(observation.toolName, "unknown_tool"),
          requestId: safeIdentifier(observation.requestId, "approval"),
          summary: sanitized.text,
          reason: safeIdentifier(observation.reason, "approval_required"),
        });
        return;
      }
      case "approval_resolved":
        this.emit(runId, {
          ...observation,
          toolCallId: safeIdentifier(observation.toolCallId, "tool-call"),
          toolName: safeIdentifier(observation.toolName, "unknown_tool"),
          requestId: safeIdentifier(observation.requestId, "approval"),
          reason: safeIdentifier(observation.reason, "approval_failed"),
        });
        if (this.currentTaskState === "waiting_approval") {
          this.transitionTask(runId, "running", "approval_resolved");
        }
        return;
      case "verification_planned":
        if (this.currentTaskState !== "cancelling") {
          this.transitionTask(
            runId,
            "verifying",
            "verification_required",
          );
        }
        this.emit(runId, observation);
        return;
      case "verification_result":
        this.emit(runId, observation);
        if (this.currentTaskState === "cancelling") return;
        if (observation.verification.status === "passed") {
          if (this.currentTaskState !== "verifying") {
            this.transitionTask(
              runId,
              "verifying",
              "verification_passed",
            );
          }
        } else if (this.currentTaskState === "verifying") {
          this.transitionTask(
            runId,
            "running",
            "verification_failed",
          );
        }
        return;
      default:
        this.emit(runId, observation);
    }
  }

  private transitionTask(
    runId: string,
    state: AgentTaskState,
    reason: AgentTaskStateReason,
  ): void {
    const previousState = this.currentTaskState;
    if (previousState === state) {
      return;
    }
    if (!isTaskTransitionAllowed(previousState, state)) {
      throw new Error(
        `Illegal task-state transition: ${previousState ?? "none"} -> ${state}.`,
      );
    }
    this.currentTaskState = state;
    this.emit(runId, {
      type: "task_state_changed",
      state,
      ...(previousState ? { previousState } : {}),
      reason,
    });
  }

  private publishRecoveryCandidate(sourceRunId: string): void {
    this.recovery = {
      sourceRunId,
      stopReason: "cancelled",
      createdAt: this.nowFactory().toISOString(),
      requiresConfirmation: true,
      requiresFreshApproval: true,
      requiresRevalidation: true,
      stateMayHaveChanged: true,
      replaysToolCalls: false,
      persistence: "process_local",
    };
    this.emit(sourceRunId, {
      type: "recovery_available",
      sourceRunId,
      stopReason: "cancelled",
      requiresConfirmation: true,
      requiresFreshApproval: true,
      requiresRevalidation: true,
      stateMayHaveChanged: true,
      replaysToolCalls: false,
    });
  }

  private emit(
    runId: string,
    event: AgentEventPayload,
  ): void {
    const complete = {
      ...event,
      sessionId: this.sessionId,
      runId,
      sequence: this.eventSequence,
      timestamp: this.nowFactory().toISOString(),
    } as AgentEvent;
    this.eventSequence += 1;
    for (const listener of this.listeners) {
      try {
        listener(structuredClone(complete));
      } catch {
        // A rendering or telemetry consumer cannot fail the agent run.
      }
    }
    for (const observation of this.observationProjector.project(complete)) {
      for (const listener of this.observationListeners) {
        try {
          listener(structuredClone(observation));
        } catch {
          // Metrics/rendering consumers never control Core execution.
        }
      }
    }
  }

  private assertIdle(action: string): void {
    if (this.sessionStatus !== "idle") {
      throw new Error(`Cannot ${action} while the session is running.`);
    }
  }
}

function planContext(
  history: Message[],
  task: string,
  maxMessages: number,
  maxBytes: number,
): {
  retained: Message[];
  boundary?: Omit<ContextBoundaryRecord, "runId" | "timestamp">;
} {
  const newUser: Message = { role: "user", content: task };
  let retained = structuredClone(history);
  const initialMessages = retained.length + 1;
  const initialBytes = estimateMessageBytes([...retained, newUser]);
  const exceededMessages = initialMessages > maxMessages;
  const exceededBytes = initialBytes > maxBytes;

  if (!exceededMessages && !exceededBytes) {
    return { retained };
  }

  const turns = splitTurns(retained);
  let droppedTurns = 0;
  let droppedMessages = 0;
  while (
    turns.length > 0 &&
    (retained.length + 1 > maxMessages ||
      estimateMessageBytes([...retained, newUser]) > maxBytes)
  ) {
    const dropped = turns.shift() ?? [];
    droppedTurns += 1;
    droppedMessages += dropped.length;
    retained = turns.flat();
  }

  const estimatedBytes = estimateMessageBytes([...retained, newUser]);
  if (retained.length + 1 > maxMessages || estimatedBytes > maxBytes) {
    throw new ContextBudgetExceededError();
  }

  return {
    retained,
    boundary: {
      reason:
        exceededMessages && exceededBytes
          ? "max_messages_and_bytes"
          : exceededMessages
            ? "max_messages"
            : "max_bytes",
      droppedMessages,
      droppedTurns,
      retainedMessages: retained.length,
      estimatedBytes,
    },
  };
}

function splitTurns(messages: Message[]): Message[][] {
  const turns: Message[][] = [];
  for (const message of messages) {
    if (message.role === "user" || turns.length === 0) {
      turns.push([]);
    }
    turns.at(-1)?.push(structuredClone(message));
  }
  return turns;
}

function estimateMessageBytes(messages: Message[]): number {
  return serializeStructuredClone(messages).byteLength;
}

function safeErrorCode(value: string): string {
  return SAFE_TOOL_ERROR_CODES.has(value) ? value : "TOOL_ERROR";
}

function safeIdentifier(value: string, fallback: string): string {
  return /^[A-Za-z0-9._-]{1,128}$/u.test(value) ? value : fallback;
}

function isTaskTransitionAllowed(
  previous: AgentTaskState | undefined,
  next: AgentTaskState,
): boolean {
  if (previous === undefined) {
    return next === "running";
  }
  if (
    previous === "completed" ||
    previous === "failed" ||
    previous === "cancelled" ||
    previous === "interrupted" ||
    previous === "blocked"
  ) {
    return next === "running";
  }
  const allowed: Record<
    Exclude<
      AgentTaskState,
      "completed" | "failed" | "cancelled" | "interrupted" | "blocked"
    >,
    readonly AgentTaskState[]
  > = {
    running: [
      "waiting_approval",
      "verifying",
      "cancelling",
      "completed",
      "failed",
      "cancelled",
      "interrupted",
      "blocked",
    ],
    waiting_approval: [
      "running",
      "verifying",
      "cancelling",
      "failed",
      "cancelled",
      "interrupted",
      "blocked",
    ],
    verifying: [
      "running",
      "waiting_approval",
      "cancelling",
      "completed",
      "failed",
      "cancelled",
      "interrupted",
      "blocked",
    ],
    cancelling: [
      "completed",
      "failed",
      "cancelled",
      "interrupted",
      "blocked",
    ],
  };
  return allowed[previous].includes(next);
}

function validateRestoredContext(
  value: AgentSessionRestoredContext,
  maxMessages: number,
  maxBytes: number,
): {
  sessionId: string;
  messages: Message[];
  contextBoundaries: ContextBoundaryRecord[];
} {
  if (
    !isPlainDataObject(value, [
      "sessionId",
      "messages",
      "contextBoundaries",
    ]) ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value.sessionId) ||
    !Array.isArray(value.messages) ||
    !Array.isArray(value.contextBoundaries) ||
    !isDenseDataArray(
      value.messages,
      Math.min(maxMessages, DEFAULT_MAX_CONTEXT_MESSAGES),
    ) ||
    !isDenseDataArray(
      value.contextBoundaries,
      MAX_RESTORED_CONTEXT_BOUNDARIES,
    )
  ) {
    throw new Error("Restored session context is invalid.");
  }
  const messages: Message[] = [];
  for (const message of value.messages) {
    if (
      !isPlainDataObject(message, ["role", "content"]) ||
      (message.role !== "user" && message.role !== "assistant") ||
      typeof message.content !== "string" ||
      message.content.includes("\u0000")
    ) {
      throw new Error(
        "Restored context may contain only user and assistant text.",
      );
    }
    messages.push({
      role: message.role,
      content: message.content,
    });
  }
  if (
    messages.length > maxMessages ||
    estimateMessageBytes(messages) > maxBytes
  ) {
    throw new Error("Restored session context exceeds the configured budget.");
  }
  const boundaries: ContextBoundaryRecord[] = [];
  for (const boundary of value.contextBoundaries) {
    if (
      !isPlainDataObject(boundary, [
        "runId",
        "timestamp",
        "reason",
        "droppedMessages",
        "droppedTurns",
        "retainedMessages",
        "estimatedBytes",
      ])
    ) {
      throw new Error("Restored context boundary is invalid.");
    }
    if (
      typeof boundary.timestamp !== "string" ||
      typeof boundary.runId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(boundary.runId)
    ) {
      throw new Error("Restored context boundary is invalid.");
    }
    const parsedTimestamp = new Date(boundary.timestamp);
    if (
      !Number.isFinite(parsedTimestamp.getTime()) ||
      parsedTimestamp.toISOString() !== boundary.timestamp ||
      typeof boundary.reason !== "string" ||
      ![
        "max_messages",
        "max_bytes",
        "max_messages_and_bytes",
      ].includes(boundary.reason) ||
      typeof boundary.droppedMessages !== "number" ||
      !Number.isSafeInteger(boundary.droppedMessages) ||
      boundary.droppedMessages < 1 ||
      typeof boundary.droppedTurns !== "number" ||
      !Number.isSafeInteger(boundary.droppedTurns) ||
      boundary.droppedTurns < 1 ||
      typeof boundary.retainedMessages !== "number" ||
      !Number.isSafeInteger(boundary.retainedMessages) ||
      boundary.retainedMessages < 0 ||
      typeof boundary.estimatedBytes !== "number" ||
      !Number.isSafeInteger(boundary.estimatedBytes) ||
      boundary.estimatedBytes < 0
    ) {
      throw new Error("Restored context boundary is invalid.");
    }
    boundaries.push({
      runId: boundary.runId,
      timestamp: boundary.timestamp,
      reason: boundary.reason as ContextBoundaryRecord["reason"],
      droppedMessages: boundary.droppedMessages,
      droppedTurns: boundary.droppedTurns,
      retainedMessages: boundary.retainedMessages,
      estimatedBytes: boundary.estimatedBytes,
    });
  }
  return {
    sessionId: value.sessionId,
    messages,
    contextBoundaries: boundaries,
  };
}

function validateInitialContext(
  value: AgentSessionInitialContext,
  maxMessages: number,
  maxBytes: number,
): {
  messages: Message[];
  contextBoundaries: ContextBoundaryRecord[];
} {
  if (
    !isPlainDataObject(
      value,
      value.contextBoundaries === undefined
        ? ["messages"]
        : ["messages", "contextBoundaries"],
    )
  ) {
    throw new Error("Initial session context is invalid.");
  }
  const restored = validateRestoredContext(
    {
      sessionId: "initial-context",
      messages: value.messages,
      contextBoundaries: value.contextBoundaries ?? [],
    },
    maxMessages,
    maxBytes,
  );
  return {
    messages: restored.messages,
    contextBoundaries: restored.contextBoundaries,
  };
}

function isPlainDataObject(
  value: unknown,
  exactKeys: readonly string[],
): value is Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).length !== exactKeys.length ||
    exactKeys.some(
      (key) => !Object.prototype.hasOwnProperty.call(value, key),
    )
  ) {
    return false;
  }
  return Reflect.ownKeys(value).every((key) => {
    if (typeof key !== "string") return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return (
      descriptor !== undefined &&
      descriptor.enumerable &&
      "value" in descriptor
    );
  });
}

function isDenseDataArray(
  value: unknown[],
  maximumLength: number,
): boolean {
  if (
    Object.getPrototypeOf(value) !== Array.prototype ||
    value.length > maximumLength
  ) {
    return false;
  }
  if (
    Reflect.ownKeys(value).some((key) => {
      if (key === "length") return false;
      if (typeof key !== "string" || !/^(0|[1-9][0-9]*)$/u.test(key)) {
        return true;
      }
      return Number(key) >= value.length;
    })
  ) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(
      value,
      String(index),
    );
    if (
      descriptor === undefined ||
      !descriptor.enumerable ||
      !("value" in descriptor)
    ) {
      return false;
    }
  }
  return true;
}
