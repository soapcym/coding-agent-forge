import type { AgentEvent } from "../session/events.js";
import type { TokenUsage } from "../core/types.js";

export type CliEventOutputMode = "plain" | "json";

export interface CliEventOutput {
  write(text: string): boolean | void;
  waitForDrain?(signal?: AbortSignal): Promise<void>;
}

export interface CliEventRenderer {
  enqueue(event: AgentEvent): void;
  flush(): Promise<void>;
  close(): Promise<void>;
  abandon?(): void;
}

export interface BufferedAgentEventRendererOptions {
  mode?: CliEventOutputMode;
  maxBufferedEvents?: number;
  schedule?: (task: () => void) => void;
}

const DEFAULT_MAX_BUFFERED_EVENTS = 256;
const BIDI_CONTROL = /\p{Bidi_Control}/u;

/**
 * Converts the safe shared AgentEvent contract into one stable terminal line.
 * Plain mode is intentionally colorless and width-independent, so TTY, narrow
 * terminals, resized terminals, and redirected output share the same fallback.
 */
export function formatAgentEvent(
  event: AgentEvent,
  mode: CliEventOutputMode = "plain",
): string {
  if (mode === "json") {
    return JSON.stringify(event, (_key, value: unknown) =>
      typeof value === "string"
        ? escapeUnsafeTerminalCodePoints(value)
        : value,
    );
  }

  const prefix = `[event ${event.sequence}]`;
  switch (event.type) {
    case "run_started":
      return (
        `${prefix} run started; context_messages=${event.contextMessageCount}` +
        (event.recoveryFromRunId
          ? `; recovery_from=${escapeUnsafeTerminalCodePoints(event.recoveryFromRunId)}`
          : "")
      );
    case "task_state_changed":
      return (
        `${prefix} task state; state=${event.state}; reason=${event.reason}` +
        (event.previousState
          ? `; previous=${event.previousState}`
          : "")
      );
    case "recovery_available":
      return (
        `${prefix} recovery available; source_run=${escapeUnsafeTerminalCodePoints(event.sourceRunId)}; ` +
        "persistence=process_local; confirmation=required; fresh_approval=required; revalidation=required; state_may_have_changed=true; replay_tool_calls=false"
      );
    case "context_boundary":
      return (
        `${prefix} context bounded; reason=${event.reason}; ` +
        `dropped_turns=${event.droppedTurns}; retained_messages=${event.retainedMessages}`
      );
    case "project_context_ready":
      return (
        `${prefix} project context rebuilt; reason=${event.context.rebuildReason}; ` +
        `rules=${event.context.rules.loaded}; deferred_rules=${event.context.rules.deferred}; ` +
        `repo_map=${event.context.repoMap.status}; selected=${event.context.repoMap.selectedEntries}; ` +
        `facts=${event.context.workingSet.confirmedFacts}; ` +
        `read_files=${event.context.workingSet.readFiles}; ` +
        `modified_files=${event.context.workingSet.modifiedFiles}; ` +
        `verification=${event.context.workingSet.verification}; ` +
        `budget_bytes=${event.context.budget.promptBytes}/${event.context.budget.maxPromptBytes}`
      );
    case "skill_context_ready":
      return (
        `${prefix} skill context routed; selected=${event.skills.selectedCount}; ` +
        `rejected=${event.skills.rejectedCount}; trimmed=${event.skills.trimmedCount}; ` +
        `budget_bytes=${event.skills.instructionBytes}/${event.skills.maxInstructionBytes}; freshness=fresh`
      );
    case "model_requested":
      return (
        `${prefix} model requested; step=${event.step}; ` +
        `messages=${event.messageCount}; tools=${event.toolCount}`
      );
    case "model_responded":
      return (
        `${prefix} model responded; step=${event.step}; ` +
        `tool_calls=${event.toolCallCount}${formatUsage(event.usage)}`
      );
    case "assistant_text": {
      const annotations = [
        event.redacted ? "redacted" : undefined,
        event.truncated ? "truncated" : undefined,
      ].filter((value): value is string => value !== undefined);
      return (
        `${prefix} assistant${annotations.length > 0 ? ` (${annotations.join(",")})` : ""}: ` +
        escapeUnsafeTerminalCodePoints(event.text)
      );
    }
    case "tool_requested":
      return (
        `${prefix} tool requested; id=${escapeUnsafeTerminalCodePoints(event.toolCallId)}; ` +
        `name=${escapeUnsafeTerminalCodePoints(event.toolName)}`
      );
    case "tool_result":
      return (
        `${prefix} tool ${event.ok ? "succeeded" : "failed"}; ` +
        `id=${escapeUnsafeTerminalCodePoints(event.toolCallId)}; ` +
        `name=${escapeUnsafeTerminalCodePoints(event.toolName)}` +
        (event.errorCode
          ? `; error_code=${escapeUnsafeTerminalCodePoints(event.errorCode)}`
          : "")
      );
    case "approval_requested":
      return (
        `${prefix} approval requested; ` +
        `id=${escapeUnsafeTerminalCodePoints(event.requestId)}; ` +
        `tool_id=${escapeUnsafeTerminalCodePoints(event.toolCallId)}; ` +
        `name=${escapeUnsafeTerminalCodePoints(event.toolName)}; ` +
        `reason=${escapeUnsafeTerminalCodePoints(event.reason)}; ` +
        `summary=${escapeUnsafeTerminalCodePoints(event.summary)}`
      );
    case "approval_resolved":
      return (
        `${prefix} approval ${event.decision}; ` +
        `id=${escapeUnsafeTerminalCodePoints(event.requestId)}; ` +
        `tool_id=${escapeUnsafeTerminalCodePoints(event.toolCallId)}; ` +
        `name=${escapeUnsafeTerminalCodePoints(event.toolName)}; ` +
        `reason=${escapeUnsafeTerminalCodePoints(event.reason)}`
      );
    case "verification_planned":
      return (
        `${prefix} verification planned; plan=${escapeUnsafeTerminalCodePoints(event.verification.planId)}; ` +
        `selection=${event.verification.selectionStatus}; revision=${event.verification.workspaceRevision}; ` +
        `changed_files=${event.verification.changedFileCount}; required_gates=${event.verification.requiredGates
          .map((gate) => escapeUnsafeTerminalCodePoints(gate.gateId))
          .join(",") || "none"}; fresh=${event.verification.fresh}`
      );
    case "verification_result":
      return (
        `${prefix} verification result; plan=${escapeUnsafeTerminalCodePoints(event.verification.planId)}; ` +
        `gate=${escapeUnsafeTerminalCodePoints(event.verification.gateId)}; status=${event.verification.status}; ` +
        `reason=${event.verification.reason}; fresh=${event.verification.fresh}`
      );
    case "plan_updated":
      return (
        `${prefix} plan updated; plan=${escapeUnsafeTerminalCodePoints(event.plan.planId)}; ` +
        `revision=${event.plan.revision}; status=${event.plan.status}; ` +
        `steps=${event.plan.completedCount}/${event.plan.stepCount}; ` +
        `awaiting_approval=${event.plan.awaitingApprovalCount}; verifying=${event.plan.verifyingCount}; ` +
        `blocked=${event.plan.blockedCount}; stale=${event.plan.staleCount}; ` +
        `replans_remaining=${event.plan.budget.replansRemaining}`
      );
    case "run_completed":
      return (
        `${prefix} run completed; stop_reason=${event.stopReason}; ` +
        `steps=${event.steps}${formatUsage(event.usage)}`
      );
    case "run_stopped":
      return (
        `${prefix} run stopped; stop_reason=${event.stopReason}; ` +
        `steps=${event.steps}${formatUsage(event.usage)}`
      );
    case "run_failed":
      return `${prefix} run failed; error_code=${event.errorCode}`;
    case "run_cancelled":
      return `${prefix} run cancelled; steps=${event.steps}`;
  }
}

/**
 * Event delivery never performs terminal I/O in the AgentSession observer
 * stack. A bounded queue is drained later, and output failures are contained
 * inside the renderer so they cannot change an AgentLoop result.
 */
export class BufferedAgentEventRenderer implements CliEventRenderer {
  private readonly mode: CliEventOutputMode;
  private readonly maxBufferedEvents: number;
  private readonly scheduleTask: (task: () => void) => void;
  private readonly queue: AgentEvent[] = [];
  private readonly flushWaiters: Array<() => void> = [];
  private scheduled = false;
  private draining = false;
  private closed = false;
  private abandoned = false;
  private droppedEvents = 0;
  private outputFailures = 0;
  private readonly drainController = new AbortController();

  constructor(
    private readonly output: CliEventOutput,
    options: BufferedAgentEventRendererOptions = {},
  ) {
    this.mode = options.mode ?? "plain";
    this.maxBufferedEvents =
      options.maxBufferedEvents ?? DEFAULT_MAX_BUFFERED_EVENTS;
    this.scheduleTask = options.schedule ?? queueMicrotask;

    if (
      !Number.isSafeInteger(this.maxBufferedEvents) ||
      this.maxBufferedEvents < 1
    ) {
      throw new Error("maxBufferedEvents must be a positive integer.");
    }
  }

  get failures(): number {
    return this.outputFailures;
  }

  get omittedEvents(): number {
    return this.droppedEvents;
  }

  enqueue(event: AgentEvent): void {
    if (this.closed) {
      return;
    }
    try {
      if (this.queue.length >= this.maxBufferedEvents) {
        this.queue.shift();
        this.droppedEvents += 1;
      }
      this.queue.push(structuredClone(event));
      this.ensureScheduled();
    } catch {
      this.outputFailures += 1;
    }
  }

  async flush(): Promise<void> {
    if (this.abandoned) {
      return;
    }
    if (!this.scheduled && !this.draining && this.queue.length === 0) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.flushWaiters.push(resolve);
      this.ensureScheduled();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.abandoned) {
      return;
    }
    await this.flush();
  }

  abandon(): void {
    this.closed = true;
    this.abandoned = true;
    this.drainController.abort("Renderer abandoned");
    this.queue.splice(0);
    this.droppedEvents = 0;
    this.resolveFlushWaiters();
  }

  private ensureScheduled(): void {
    if (this.scheduled || this.draining) {
      return;
    }
    this.scheduled = true;
    try {
      this.scheduleTask(() => {
        this.drain();
      });
    } catch {
      this.scheduled = false;
      this.outputFailures += 1;
      this.queue.splice(0);
      this.droppedEvents = 0;
      this.resolveFlushWaiters();
    }
  }

  private drain(): void {
    this.scheduled = false;
    this.draining = true;
    void this.drainPending()
      .catch(() => {
        this.outputFailures += 1;
      })
      .finally(() => {
        this.draining = false;
        if (this.queue.length > 0) {
          this.ensureScheduled();
        } else {
          this.resolveFlushWaiters();
        }
      });
  }

  private async drainPending(): Promise<void> {
    if (this.abandoned) {
      return;
    }
    if (this.closed && this.queue.length === 0) {
      return;
    }
    if (this.droppedEvents > 0) {
      const omittedEvents = this.droppedEvents;
      this.droppedEvents = 0;
      const accepted = await this.safeWrite(
          this.mode === "json"
            ? JSON.stringify({
                type: "renderer_backpressure",
                omittedEvents,
              })
            : `[renderer] omitted_events=${omittedEvents}`,
      );
      if (!accepted) {
        this.droppedEvents += this.queue.length;
        this.queue.splice(0);
        return;
      }
    }

    const pending = this.queue.splice(0);
    for (const [index, event] of pending.entries()) {
      if (
        this.abandoned ||
        (this.closed && this.flushWaiters.length === 0)
      ) {
        return;
      }
      const accepted = await this.safeWrite(formatAgentEvent(event, this.mode));
      if (!accepted) {
        this.droppedEvents += pending.length - index - 1;
        return;
      }
    }
  }

  private async safeWrite(text: string): Promise<boolean> {
    try {
      const accepted = this.output.write(text);
      if (accepted !== false) {
        return true;
      }
      if (!this.output.waitForDrain) {
        this.outputFailures += 1;
        return false;
      }
      await this.output.waitForDrain(this.drainController.signal);
      return true;
    } catch {
      if (this.drainController.signal.aborted) {
        return false;
      }
      this.outputFailures += 1;
      return false;
    }
  }

  private resolveFlushWaiters(): void {
    const waiters = this.flushWaiters.splice(0);
    for (const resolve of waiters) {
      resolve();
    }
  }
}

function formatUsage(usage: TokenUsage): string {
  const parts = [
    usage.inputTokens === undefined
      ? undefined
      : `input_tokens=${usage.inputTokens}`,
    usage.outputTokens === undefined
      ? undefined
      : `output_tokens=${usage.outputTokens}`,
  ].filter((value): value is string => value !== undefined);
  return parts.length > 0 ? `; ${parts.join("; ")}` : "";
}

/**
 * Makes terminal control, ANSI, line-separator, and Unicode bidi-control code
 * points visible instead of executable. Other printable Unicode is retained.
 */
export function escapeUnsafeTerminalCodePoints(value: string): string {
  let output = "";
  for (const codePoint of value) {
    const code = codePoint.codePointAt(0) ?? 0;
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      BIDI_CONTROL.test(codePoint)
    ) {
      output += `\\u{${code.toString(16).padStart(4, "0")}}`;
    } else {
      output += codePoint;
    }
  }
  return output;
}
