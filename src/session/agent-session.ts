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
import type { ApprovalCallback } from "../approval/approval.js";
import {
  sanitizeAgentEventText,
  type AgentEvent,
  type AgentEventListener,
  type AgentEventPayload,
} from "./events.js";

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
}

const DEFAULT_MAX_CONTEXT_MESSAGES = 128;
const DEFAULT_MAX_CONTEXT_BYTES = 256 * 1024;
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
    this.sessionId = this.sessionIdFactory();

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
    };
  }

  subscribe(listener: AgentEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  reset(): void {
    this.assertIdle("reset");
    this.history = [];
    this.boundaries = [];
  }

  newSession(): string {
    this.assertIdle("start a new session");
    this.history = [];
    this.boundaries = [];
    this.eventSequence = 0;
    this.sessionId = this.sessionIdFactory();
    return this.sessionId;
  }

  async run(
    task: string,
    options: {
      signal?: AbortSignal;
      approvalCallback?: ApprovalCallback;
    } = {},
  ): Promise<AgentResult> {
    this.assertIdle("start another run");
    if (task.trim().length === 0) {
      throw new Error("Session task must not be blank.");
    }

    const runId = this.runIdFactory();
    this.sessionStatus = "running";
    this.emit(runId, {
      type: "run_started",
      contextMessageCount: this.history.length,
    });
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
      });

      if (
        result.stopReason === "completed" ||
        result.stopReason === "max_steps"
      ) {
        this.history = result.messages
          .filter((message) => message.role !== "system")
          .map((message) => structuredClone(message));
        this.sessionStatus = "idle";
        this.emit(runId, {
          type: "run_completed",
          stopReason: result.stopReason,
          steps: result.steps,
          usage: structuredClone(result.usage),
        });
      } else if (result.stopReason === "cancelled") {
        this.sessionStatus = "idle";
        this.emit(runId, {
          type: "run_cancelled",
          steps: result.steps,
        });
      } else {
        this.sessionStatus = "idle";
        this.emit(runId, {
          type: "run_failed",
          errorCode: "AGENT_RUN_FAILED",
        });
      }
      return result;
    } catch (error) {
      this.sessionStatus = "idle";
      this.emit(runId, {
        type: "run_failed",
        errorCode: "AGENT_RUN_FAILED",
      });
      throw error;
    }
  }

  private projectObservation(
    runId: string,
    observation: AgentLoopObservation,
  ): void {
    switch (observation.type) {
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
        return;
      default:
        this.emit(runId, observation);
    }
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
