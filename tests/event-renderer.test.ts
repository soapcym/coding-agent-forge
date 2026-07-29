import { describe, expect, it } from "vitest";

import {
  BufferedAgentEventRenderer,
  escapeUnsafeTerminalCodePoints,
  formatAgentEvent,
} from "../src/cli/event-renderer.js";
import type {
  AgentEvent,
  AgentEventPayload,
} from "../src/session/events.js";

const base = {
  sessionId: "session-1",
  runId: "run-1",
  timestamp: "2026-07-28T00:00:00.000Z",
};

type EventInput<T = AgentEventPayload> = T extends AgentEventPayload
  ? T & { sequence: number }
  : never;

function event(
  value: EventInput,
): AgentEvent {
  return { ...base, ...value } as AgentEvent;
}

describe("Action 11 terminal event renderer", () => {
  it("renders the shared event contract as stable colorless plain lines", () => {
    const events: AgentEvent[] = [
      event({ type: "run_started", sequence: 0, contextMessageCount: 2 }),
      event({
        type: "task_state_changed",
        sequence: 12,
        state: "waiting_approval",
        previousState: "running",
        reason: "approval_requested",
      }),
      event({
        type: "recovery_available",
        sequence: 13,
        sourceRunId: "run-1",
        stopReason: "cancelled",
        requiresConfirmation: true,
        requiresFreshApproval: true,
        requiresRevalidation: true,
        stateMayHaveChanged: true,
        replaysToolCalls: false,
      }),
      event({
        type: "context_boundary",
        sequence: 1,
        reason: "max_bytes",
        droppedMessages: 2,
        droppedTurns: 1,
        retainedMessages: 3,
        estimatedBytes: 128,
      }),
      event({
        type: "model_requested",
        sequence: 2,
        step: 1,
        messageCount: 4,
        toolCount: 2,
      }),
      event({
        type: "model_responded",
        sequence: 3,
        step: 1,
        toolCallCount: 1,
        usage: { inputTokens: 12, outputTokens: 3 },
      }),
      event({
        type: "assistant_text",
        sequence: 4,
        step: 1,
        text: "Inspecting files.",
        truncated: false,
        redacted: false,
      }),
      event({
        type: "tool_requested",
        sequence: 5,
        step: 1,
        toolCallId: "tool-call-1-1",
        toolName: "search_code",
      }),
      event({
        type: "tool_result",
        sequence: 6,
        step: 1,
        toolCallId: "tool-call-1-1",
        toolName: "search_code",
        ok: false,
        errorCode: "PATH_NOT_FOUND",
      }),
      event({
        type: "approval_requested",
        sequence: 7,
        step: 1,
        toolCallId: "tool-call-1-2",
        toolName: "apply_patch",
        requestId: "approval-1",
        summary: "apply one patch",
        reason: "write operation",
      }),
      event({
        type: "approval_resolved",
        sequence: 8,
        step: 1,
        toolCallId: "tool-call-1-2",
        toolName: "apply_patch",
        requestId: "approval-1",
        decision: "approved",
        reason: "explicit approval",
      }),
      event({
        type: "run_stopped",
        sequence: 9,
        stopReason: "max_steps",
        steps: 2,
        usage: {},
      }),
      event({
        type: "run_failed",
        sequence: 10,
        errorCode: "AGENT_RUN_FAILED",
      }),
      event({ type: "run_cancelled", sequence: 11, steps: 1 }),
    ];

    expect(events.map((item) => formatAgentEvent(item))).toEqual([
      "[event 0] run started; context_messages=2",
      "[event 12] task state; state=waiting_approval; reason=approval_requested; previous=running",
      "[event 13] recovery available; source_run=run-1; persistence=process_local; confirmation=required; fresh_approval=required; revalidation=required; state_may_have_changed=true; replay_tool_calls=false",
      "[event 1] context bounded; reason=max_bytes; dropped_turns=1; retained_messages=3",
      "[event 2] model requested; step=1; messages=4; tools=2",
      "[event 3] model responded; step=1; tool_calls=1; input_tokens=12; output_tokens=3",
      "[event 4] assistant: Inspecting files.",
      "[event 5] tool requested; id=tool-call-1-1; name=search_code",
      "[event 6] tool failed; id=tool-call-1-1; name=search_code; error_code=PATH_NOT_FOUND",
      "[event 7] approval requested; id=approval-1; tool_id=tool-call-1-2; name=apply_patch; reason=write operation; summary=apply one patch",
      "[event 8] approval approved; id=approval-1; tool_id=tool-call-1-2; name=apply_patch; reason=explicit approval",
      "[event 9] run stopped; stop_reason=max_steps; steps=2",
      "[event 10] run failed; error_code=AGENT_RUN_FAILED",
      "[event 11] run cancelled; steps=1",
    ]);
  });

  it("neutralizes unsafe approval metadata in plain and JSON output", () => {
    const unsafe = "write\n\u001b[31mdeny\u202e";
    const requested = event({
      type: "approval_requested",
      sequence: 7,
      step: 1,
      toolCallId: "tool-call-1-2",
      toolName: "apply_patch",
      requestId: "approval-1",
      summary: unsafe,
      reason: unsafe,
    });

    const plain = formatAgentEvent(requested);
    expect(plain).not.toContain("\n");
    expect(plain).not.toContain("\u001b");
    expect(plain).not.toContain("\u202e");
    expect(plain).toContain("write\\u{000a}\\u{001b}[31mdeny\\u{202e}");

    const json = formatAgentEvent(requested, "json");
    const parsed = JSON.parse(json) as { summary: string; reason: string };
    expect(parsed.summary).toBe(escapeUnsafeTerminalCodePoints(unsafe));
    expect(parsed.reason).toBe(escapeUnsafeTerminalCodePoints(unsafe));
  });

  it("neutralizes ANSI, C0/C1, line separators, and bidi controls in plain and JSON output", () => {
    const unsafe =
      "\u001b[31mforged\napproval\u009b31m\u061c\u200e\u200f\u202ereject";
    const assistant = event({
      type: "assistant_text",
      sequence: 4,
      step: 1,
      text: unsafe,
      truncated: false,
      redacted: true,
    });

    const plain = formatAgentEvent(assistant);
    expect(plain).not.toContain("\u001b");
    expect(plain).not.toContain("\n");
    expect(plain).not.toContain("\u009b");
    expect(plain).not.toContain("\u202e");
    expect(plain).toContain("\\u{001b}[31mforged\\u{000a}approval");
    expect(plain).toContain(
      "\\u{009b}31m\\u{061c}\\u{200e}\\u{200f}\\u{202e}reject",
    );

    const json = formatAgentEvent(assistant, "json");
    const parsed = JSON.parse(json) as { text: string };
    expect(parsed.text).toBe(escapeUnsafeTerminalCodePoints(unsafe));
    expect(json).not.toContain("\u001b");
    expect(json).not.toContain("\u009b");
    expect(escapeUnsafeTerminalCodePoints("family: 👨‍👩‍👧‍👦")).toBe(
      "family: 👨‍👩‍👧‍👦",
    );
  });

  it("drains later through a bounded queue and reports backpressure deterministically", async () => {
    const writes: string[] = [];
    const scheduled: Array<() => void> = [];
    const renderer = new BufferedAgentEventRenderer(
      {
        write(text) {
          writes.push(text);
        },
      },
      {
        maxBufferedEvents: 2,
        schedule: (task) => scheduled.push(task),
      },
    );

    renderer.enqueue(
      event({ type: "run_started", sequence: 0, contextMessageCount: 0 }),
    );
    renderer.enqueue(
      event({
        type: "assistant_text",
        sequence: 1,
        step: 1,
        text: "answer",
        truncated: false,
        redacted: false,
      }),
    );
    renderer.enqueue(
      event({
        type: "run_completed",
        sequence: 2,
        stopReason: "completed",
        steps: 1,
        usage: {},
      }),
    );

    expect(writes).toEqual([]);
    expect(scheduled).toHaveLength(1);
    scheduled.shift()?.();
    await renderer.flush();

    expect(writes).toEqual([
      "[renderer] omitted_events=1",
      "[event 1] assistant: answer",
      "[event 2] run completed; stop_reason=completed; steps=1",
    ]);
    await renderer.close();
  });

  it("contains scheduler failures without throwing into the event source", async () => {
    const renderer = new BufferedAgentEventRenderer(
      { write() {} },
      {
        schedule() {
          throw new Error("scheduler failed");
        },
      },
    );

    expect(() =>
      renderer.enqueue(
        event({ type: "run_started", sequence: 0, contextMessageCount: 0 }),
      ),
    ).not.toThrow();
    await expect(renderer.flush()).resolves.toBeUndefined();
    await expect(renderer.close()).resolves.toBeUndefined();
    expect(renderer.failures).toBeGreaterThan(0);
  });

  it("contains output failures after the scheduler successfully drains", async () => {
    const renderer = new BufferedAgentEventRenderer({
      write() {
        throw new Error("terminal failed");
      },
    });

    renderer.enqueue(
      event({ type: "run_started", sequence: 0, contextMessageCount: 0 }),
    );
    await expect(renderer.flush()).resolves.toBeUndefined();
    expect(renderer.failures).toBe(1);
    await renderer.close();
  });

  it("waits for writable drain without blocking event enqueue and bounds events accumulated meanwhile", async () => {
    const writes: string[] = [];
    let releaseDrain: (() => void) | undefined;
    let firstWrite = true;
    const renderer = new BufferedAgentEventRenderer(
      {
        write(text) {
          writes.push(text);
          if (firstWrite) {
            firstWrite = false;
            return false;
          }
          return true;
        },
        waitForDrain() {
          return new Promise<void>((resolve) => {
            releaseDrain = resolve;
          });
        },
      },
      { maxBufferedEvents: 2 },
    );

    renderer.enqueue(
      event({ type: "run_started", sequence: 0, contextMessageCount: 0 }),
    );
    await viWaitFor(() => releaseDrain !== undefined);
    renderer.enqueue(
      event({
        type: "assistant_text",
        sequence: 1,
        step: 1,
        text: "one",
        truncated: false,
        redacted: false,
      }),
    );
    renderer.enqueue(
      event({
        type: "assistant_text",
        sequence: 2,
        step: 1,
        text: "two",
        truncated: false,
        redacted: false,
      }),
    );
    renderer.enqueue(
      event({
        type: "run_completed",
        sequence: 3,
        stopReason: "completed",
        steps: 1,
        usage: {},
      }),
    );
    releaseDrain?.();
    await renderer.flush();

    expect(writes).toContain("[renderer] omitted_events=1");
    expect(writes.at(-1)).toBe(
      "[event 3] run completed; stop_reason=completed; steps=1",
    );
    await renderer.close();
  });

  it("stops accepting events before close drains and emits nothing after close resolves", async () => {
    const writes: string[] = [];
    const scheduled: Array<() => void> = [];
    const renderer = new BufferedAgentEventRenderer(
      {
        write(text) {
          writes.push(text);
        },
      },
      { schedule: (task) => scheduled.push(task) },
    );
    renderer.enqueue(
      event({ type: "run_started", sequence: 0, contextMessageCount: 0 }),
    );

    const closing = renderer.close();
    renderer.enqueue(
      event({ type: "run_cancelled", sequence: 1, steps: 0 }),
    );
    scheduled.shift()?.();
    await closing;
    const writesAtClose = writes.length;
    renderer.enqueue(
      event({ type: "run_cancelled", sequence: 2, steps: 0 }),
    );
    await Promise.resolve();

    expect(writes).toEqual([
      "[event 0] run started; context_messages=0",
    ]);
    expect(writes).toHaveLength(writesAtClose);
  });

  it("aborts a stuck writable drain so abandon and close settle without late output", async () => {
    const writes: string[] = [];
    let waiting = false;
    let drainAborted = false;
    const renderer = new BufferedAgentEventRenderer({
      write(text) {
        writes.push(text);
        return false;
      },
      waitForDrain(signal) {
        waiting = true;
        return new Promise<void>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              drainAborted = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    });

    renderer.enqueue(
      event({ type: "run_started", sequence: 0, contextMessageCount: 0 }),
    );
    await viWaitFor(() => waiting);
    const flushing = renderer.flush();
    renderer.abandon();

    await expect(flushing).resolves.toBeUndefined();
    await expect(renderer.close()).resolves.toBeUndefined();
    await viWaitFor(() => drainAborted);
    const writesAtClose = writes.length;
    renderer.enqueue(
      event({ type: "run_cancelled", sequence: 1, steps: 0 }),
    );
    await Promise.resolve();

    expect(writes).toHaveLength(writesAtClose);
    expect(writes).toEqual([
      "[event 0] run started; context_messages=0",
    ]);
  });
});

async function viWaitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (predicate()) {
      return;
    }
    await Promise.resolve();
  }
  throw new Error("condition was not reached");
}
