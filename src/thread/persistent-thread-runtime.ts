import { randomUUID } from "node:crypto";

import type {
  ApprovalAuthorizationValidator,
  ApprovalCallback,
} from "../approval/approval.js";
import type { AgentResult, AgentStopReason, Message } from "../core/types.js";
import {
  AgentSession,
  type AgentSessionInitialContext,
} from "../session/agent-session.js";
import type { AgentEvent } from "../session/events.js";
import { FileThreadStore } from "./file-thread-store.js";
import {
  planThreadContext,
  sanitizeThreadText,
  validatePersistentThread,
  type PersistentThread,
  type ThreadChatMessage,
  type ThreadContextLimits,
  type ThreadEventIndexEntry,
  type ThreadRunIndexEntry,
  type ThreadSummarizer,
} from "./thread.js";

export interface FreshThreadRunAuthorization {
  approvalCallback?: ApprovalCallback;
  approvalAuthorizationValidator?: ApprovalAuthorizationValidator;
  close(): void | Promise<void>;
}

export interface PersistentThreadRuntimeOptions {
  store: FileThreadStore;
  threadId: string;
  projectId: string;
  summarizer: ThreadSummarizer;
  contextLimits: ThreadContextLimits;
  createSession(input: {
    sessionId: string;
    initialContext: AgentSessionInitialContext;
  }): AgentSession;
  revalidateWorkspaceAndPermissions(input: {
    threadId: string;
    projectId: string;
    sessionId?: string;
    phase: "before_context" | "before_execution" | "after_execution";
  }): Promise<void>;
  createFreshRunAuthorization(input: {
    threadId: string;
    projectId: string;
    sessionId: string;
  }): Promise<FreshThreadRunAuthorization>;
  sessionIdFactory?: () => string;
  turnIdFactory?: () => string;
  messageIdFactory?: () => string;
  summaryIdFactory?: () => string;
  nowFactory?: () => Date;
}

/**
 * Bridges one long-lived Thread to short-lived AgentSession/Run instances.
 * Every instruction creates a new runtime Session, revalidates current
 * workspace/permission state, and obtains a fresh approval boundary. Stored
 * Thread data is never used to restore provider state, grants, approvals, raw
 * tool IO, checkpoints, trajectories, or old tool calls.
 */
export class PersistentThreadRuntime {
  private readonly sessionIdFactory: () => string;
  private readonly turnIdFactory: () => string;
  private readonly messageIdFactory: () => string;
  private readonly summaryIdFactory: () => string;
  private readonly nowFactory: () => Date;

  constructor(private readonly options: PersistentThreadRuntimeOptions) {
    this.sessionIdFactory = options.sessionIdFactory ?? randomUUID;
    this.turnIdFactory = options.turnIdFactory ?? randomUUID;
    this.messageIdFactory = options.messageIdFactory ?? randomUUID;
    this.summaryIdFactory = options.summaryIdFactory ?? randomUUID;
    this.nowFactory = options.nowFactory ?? (() => new Date());
  }

  async runNewInstruction(
    instruction: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AgentResult> {
    if (typeof instruction !== "string" || instruction.trim().length === 0) {
      throw new Error("Thread continuation requires a fresh instruction.");
    }
    const lease = this.options.store.acquireRunLease(this.options.threadId);
    let authorization: FreshThreadRunAuthorization | undefined;
    let unsubscribe = () => {};
    try {
      const thread = await this.requireThread();
      await this.options.revalidateWorkspaceAndPermissions({
        threadId: thread.id,
        projectId: thread.projectId,
        phase: "before_context",
      });
      const context = await planThreadContext({
        thread,
        instruction,
        limits: this.options.contextLimits,
        summarizer: this.options.summarizer,
        summaryId: this.summaryIdFactory(),
        now: this.nowFactory().toISOString(),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const sessionId = this.sessionIdFactory();
      const session = this.options.createSession({
        sessionId,
        initialContext: { messages: context.messages },
      });
      if (session.id !== sessionId) {
        throw new Error("Thread Session factory returned an unexpected identity.");
      }
      const events: AgentEvent[] = [];
      unsubscribe = session.subscribe((event) => {
        events.push(event);
      });
      authorization = await this.options.createFreshRunAuthorization({
        threadId: thread.id,
        projectId: thread.projectId,
        sessionId,
      });
      await this.options.revalidateWorkspaceAndPermissions({
        threadId: thread.id,
        projectId: thread.projectId,
        sessionId,
        phase: "before_execution",
      });
      let result: AgentResult;
      try {
        result = await session.run(instruction, {
          ...(options.signal ? { signal: options.signal } : {}),
          ...(authorization.approvalCallback
            ? { approvalCallback: authorization.approvalCallback }
            : {}),
          ...(authorization.approvalAuthorizationValidator
            ? {
                approvalAuthorizationValidator:
                  authorization.approvalAuthorizationValidator,
              }
            : {}),
          allowSessionGrants: false,
        });
        await this.options.revalidateWorkspaceAndPermissions({
          threadId: thread.id,
          projectId: thread.projectId,
          sessionId,
          phase: "after_execution",
        });
      } catch (error) {
        await this.commitTerminalEvidence({
          thread,
          sessionId,
          events,
          status: terminalStatus(events, options.signal),
        });
        throw error;
      }
      await this.commitResult({
        thread,
        sessionId,
        instruction,
        contextMessageCount: context.messages.length,
        events,
        result,
        ...(result.stopReason === "completed" && context.summaryCandidate
          ? { summaryCandidate: context.summaryCandidate }
          : {}),
      });
      return result;
    } finally {
      unsubscribe();
      await authorization?.close();
      lease.release();
    }
  }

  private async requireThread(): Promise<PersistentThread> {
    const thread = await this.options.store.read(this.options.threadId);
    if (!thread || thread.projectId !== this.options.projectId) {
      throw new Error("Thread is missing or its project binding changed.");
    }
    return thread;
  }

  private async commitResult(input: {
    thread: PersistentThread;
    sessionId: string;
    instruction: string;
    contextMessageCount: number;
    events: AgentEvent[];
    result: AgentResult;
    summaryCandidate?: PersistentThread["contextSummary"];
  }): Promise<void> {
    const current = await this.requireUnchangedThread(input.thread);
    const eventStart = current.events.length;
    const projectedEvents = projectEvents(input.events);
    const run = buildRunIndex(
      input.sessionId,
      projectedEvents,
      input.result.stopReason,
      eventStart,
    );
    const messages = input.result.stopReason === "completed"
      ? projectCompletedTurn({
          instruction: input.instruction,
          result: input.result,
          contextMessageCount: input.contextMessageCount,
          turnId: this.turnIdFactory(),
          messageIdFactory: this.messageIdFactory,
          now: run.endedAt,
        })
      : [];
    const updated = validatePersistentThread({
      ...current,
      updatedAt: run.endedAt,
      revision: current.revision + 1,
      messages: [...current.messages, ...messages],
      events: [...current.events, ...projectedEvents],
      runs: [...current.runs, run],
      ...(input.summaryCandidate
        ? { contextSummary: input.summaryCandidate }
        : current.contextSummary
          ? { contextSummary: current.contextSummary }
          : {}),
    });
    await this.options.store.replace(updated, current.revision);
  }

  private async commitTerminalEvidence(input: {
    thread: PersistentThread;
    sessionId: string;
    events: AgentEvent[];
    status: "failed" | "cancelled";
  }): Promise<void> {
    if (input.events.length === 0) return;
    const current = await this.requireUnchangedThread(input.thread);
    const projectedEvents = projectEvents(input.events);
    const run = buildRunIndex(
      input.sessionId,
      projectedEvents,
      input.status,
      current.events.length,
    );
    const updated = validatePersistentThread({
      ...current,
      updatedAt: run.endedAt,
      revision: current.revision + 1,
      events: [...current.events, ...projectedEvents],
      runs: [...current.runs, run],
    });
    await this.options.store.replace(updated, current.revision);
  }

  private async requireUnchangedThread(
    expected: PersistentThread,
  ): Promise<PersistentThread> {
    const current = await this.requireThread();
    if (current.revision !== expected.revision) {
      throw new Error("Thread changed while its run was active.");
    }
    return current;
  }
}

function projectEvents(events: AgentEvent[]): ThreadEventIndexEntry[] {
  return events.map((event) => ({
    sessionId: event.sessionId,
    runId: event.runId,
    sequence: event.sequence,
    timestamp: event.timestamp,
    type: event.type,
  }));
}

function buildRunIndex(
  sessionId: string,
  events: ThreadEventIndexEntry[],
  stopReason: AgentStopReason | "failed" | "cancelled",
  eventStart: number,
): ThreadRunIndexEntry {
  const first = events[0];
  const last = events.at(-1);
  if (!first || !last || first.type !== "run_started") {
    throw new Error("Thread run is missing its safe lifecycle events.");
  }
  const status = stopReason === "max_steps"
    ? "max_steps"
    : stopReason === "cancelled"
      ? "cancelled"
      : stopReason === "completed"
        ? "completed"
        : "failed";
  return {
    runId: first.runId,
    sessionId,
    startedAt: first.timestamp,
    endedAt: last.timestamp,
    status,
    eventStart,
    eventEnd: eventStart + events.length,
    requiresFreshInstruction: true,
    requiresWorkspaceRevalidation: true,
    requiresFreshApproval: true,
    restoresProviderState: false,
    restoresApprovals: false,
    restoresGrants: false,
    replaysToolCalls: false,
  };
}

function projectCompletedTurn(input: {
  instruction: string;
  result: AgentResult;
  contextMessageCount: number;
  turnId: string;
  messageIdFactory: () => string;
  now: string;
}): ThreadChatMessage[] {
  const projected: ThreadChatMessage[] = [];
  const user = sanitizeThreadText(input.instruction);
  projected.push({
    messageId: input.messageIdFactory(),
    turnId: input.turnId,
    runId: input.result.runId,
    role: "user",
    content: user.text,
    createdAt: input.now,
    redacted: user.redacted,
    truncated: user.truncated,
  });
  const tailStart = 1 + input.contextMessageCount + 1;
  const assistantMessages = input.result.messages
    .slice(tailStart)
    .filter((message): message is Message & { role: "assistant" } =>
      message.role === "assistant" && message.content.length > 0,
    );
  for (const message of assistantMessages) {
    const safe = sanitizeThreadText(message.content);
    projected.push({
      messageId: input.messageIdFactory(),
      turnId: input.turnId,
      runId: input.result.runId,
      role: "assistant",
      content: safe.text,
      createdAt: input.now,
      redacted: safe.redacted,
      truncated: safe.truncated,
    });
  }
  if (projected.length === 1 && input.result.finalAnswer) {
    const safe = sanitizeThreadText(input.result.finalAnswer);
    projected.push({
      messageId: input.messageIdFactory(),
      turnId: input.turnId,
      runId: input.result.runId,
      role: "assistant",
      content: safe.text,
      createdAt: input.now,
      redacted: safe.redacted,
      truncated: safe.truncated,
    });
  }
  return projected;
}

function terminalStatus(
  events: AgentEvent[],
  signal?: AbortSignal,
): "failed" | "cancelled" {
  return signal?.aborted || events.at(-1)?.type === "run_cancelled"
    ? "cancelled"
    : "failed";
}
