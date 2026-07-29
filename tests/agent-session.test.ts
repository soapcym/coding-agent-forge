import { describe, expect, it, vi } from "vitest";

import { AgentLoop } from "../src/agent/agent-loop.js";
import type {
  AgentEvent,
} from "../src/session/events.js";
import {
  AgentSession,
  ContextBudgetExceededError,
} from "../src/session/agent-session.js";
import { FakeModel } from "../src/models/fake-model.js";
import type {
  ModelAdapter,
  ModelCallOptions,
} from "../src/models/model.js";
import { echoTool } from "../src/tools/echo-tool.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import type { Tool } from "../src/tools/tool.js";
import { InMemoryTrajectorySink } from "../src/trajectory/trajectory.js";

function createSession(
  model: ModelAdapter,
  options: ConstructorParameters<typeof AgentSession>[1] = {},
  tools = new ToolRegistry(),
): {
  session: AgentSession;
  trajectory: InMemoryTrajectorySink;
} {
  const trajectory = new InMemoryTrajectorySink();
  const agent = new AgentLoop(model, tools, trajectory);
  return {
    session: new AgentSession(agent, {
      sessionIdFactory: () => "session-1",
      runIdFactory: (() => {
        let index = 0;
        return () => `run-${++index}`;
      })(),
      ...options,
    }),
    trajectory,
  };
}

describe("AgentSession", () => {
  it("carries messages and private provider continuation state across turns", async () => {
    const model = new FakeModel([
      {
        content: "First answer.",
        toolCalls: [],
        providerState: {
          kind: "anthropic-content",
          content: [
            { type: "thinking", thinking: "private", signature: "sig" },
            { type: "text", text: "First answer." },
          ],
        },
      },
      { content: "Second answer.", toolCalls: [] },
    ]);
    const { session, trajectory } = createSession(model);

    await session.run("First task.");
    await session.run("Second task.");

    expect(model.requests[1]?.messages).toEqual([
      expect.objectContaining({ role: "system" }),
      { role: "user", content: "First task." },
      expect.objectContaining({
        role: "assistant",
        content: "First answer.",
        providerState: expect.objectContaining({
          kind: "anthropic-content",
        }),
      }),
      { role: "user", content: "Second task." },
    ]);
    expect(session.snapshot().messages.map((message) => message.content)).toEqual([
      "First task.",
      "First answer.",
      "Second task.",
      "Second answer.",
    ]);
    expect(trajectory.steps[1]?.requestMessages).toEqual([
      expect.objectContaining({ role: "system" }),
      { role: "user", content: "First task." },
      {
        role: "assistant",
        content: "First answer.",
        toolCalls: [],
      },
      { role: "user", content: "Second task." },
    ]);
    expect(JSON.stringify(trajectory.steps[1]?.requestMessages)).not.toContain(
      "providerState",
    );
  });

  it("budgets opaque BigInt and circular provider state without breaking continuation", async () => {
    const providerState: Record<string, unknown> = {
      counter: 1n,
    };
    providerState.self = providerState;
    const model = new FakeModel([
      {
        content: "First answer.",
        toolCalls: [],
        providerState,
      },
      { content: "Second answer.", toolCalls: [] },
    ]);
    const { session } = createSession(model);

    await session.run("first");
    await session.run("second");

    const continuedState = model.requests[1]?.messages[2]
      ?.providerState as Record<string, unknown>;
    expect(continuedState.counter).toBe(1n);
    expect(continuedState.self).toBe(continuedState);
  });

  it("distinguishes reset from a new session and clears context for both", async () => {
    let sessionIndex = 0;
    const model = new FakeModel(
      [{ content: "answer", toolCalls: [] }],
      { repeatLastResponse: true },
    );
    const { session } = createSession(model, {
      sessionIdFactory: () => `session-${++sessionIndex}`,
    });
    const firstId = session.id;

    await session.run("before reset");
    session.reset();
    expect(session.id).toBe(firstId);
    expect(session.snapshot().messages).toEqual([]);
    await session.run("after reset");
    expect(model.requests[1]?.messages.map((message) => message.content)).toEqual([
      expect.any(String),
      "after reset",
    ]);

    const secondId = session.newSession();
    expect(secondId).not.toBe(firstId);
    expect(session.snapshot()).toMatchObject({
      id: secondId,
      status: "idle",
      messages: [],
      contextBoundaries: [],
    });
  });

  it("emits ordered metadata-only tool events and redacts assistant credentials", async () => {
    const model = new FakeModel([
      {
        content:
          "Calling tool. Authorization: Bearer super-secret\napi_key=also-secret",
        toolCalls: [
          {
            id: "call-1",
            name: "echo",
            input: {
              headers: { Authorization: "Bearer tool-secret" },
              text: "safe",
            },
          },
        ],
        providerState: {
          thinking: "provider thinking",
          signature: "provider signature",
        },
      },
      { content: "Done.", toolCalls: [] },
    ]);
    const { session } = createSession(
      model,
      {},
      new ToolRegistry([echoTool]),
    );
    const events: AgentEvent[] = [];
    session.subscribe((event) => events.push(event));

    await session.run("Use the tool.");

    expect(events.map((event) => event.type)).toEqual([
      "run_started",
      "model_requested",
      "model_responded",
      "assistant_text",
      "tool_requested",
      "tool_result",
      "model_requested",
      "model_responded",
      "assistant_text",
      "run_completed",
    ]);
    expect(events.map((event) => event.sequence)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9,
    ]);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("super-secret");
    expect(serialized).not.toContain("also-secret");
    expect(serialized).not.toContain("tool-secret");
    expect(serialized).not.toContain("provider thinking");
    expect(serialized).not.toContain("provider signature");
    expect(serialized).not.toContain('"input"');
    expect(serialized).not.toContain('"output"');
    expect(
      events.find((event) => event.type === "assistant_text"),
    ).toMatchObject({
      type: "assistant_text",
      redacted: true,
    });
    expect(
      events.find((event) => event.type === "tool_requested"),
    ).toMatchObject({
      toolCallId: "tool-1-1",
      toolName: "echo",
    });
  });

  it("enters idle before publishing every terminal event", async () => {
    const completedModel = new FakeModel([
      { content: "done", toolCalls: [] },
    ]);
    const { session: completedSession } = createSession(completedModel);
    const completedStatuses: string[] = [];
    completedSession.subscribe((event) => {
      if (event.type === "run_completed") {
        completedStatuses.push(completedSession.snapshot().status);
      }
    });
    await completedSession.run("complete");

    const cancelledModel: ModelAdapter = {
      name: "cancelled",
      async complete(_request, options = {}) {
        options.signal?.throwIfAborted();
        return { content: "unused", toolCalls: [] };
      },
    };
    const { session: cancelledSession } = createSession(cancelledModel);
    const cancelledStatuses: string[] = [];
    cancelledSession.subscribe((event) => {
      if (event.type === "run_cancelled") {
        cancelledStatuses.push(cancelledSession.snapshot().status);
      }
    });
    const controller = new AbortController();
    controller.abort("cancel");
    await cancelledSession.run("cancelled", {
      signal: controller.signal,
    });

    const failedSession = new AgentSession({
      async run() {
        throw new Error("private failure");
      },
    });
    const failedStatuses: string[] = [];
    failedSession.subscribe((event) => {
      if (event.type === "run_failed") {
        failedStatuses.push(failedSession.snapshot().status);
      }
    });
    await expect(failedSession.run("fail")).rejects.toThrow(
      "private failure",
    );

    expect(completedStatuses).toEqual(["idle"]);
    expect(cancelledStatuses).toEqual(["idle"]);
    expect(failedStatuses).toEqual(["idle"]);
  });

  it("does not expose provider-controlled tool IDs or unknown names in events", async () => {
    const model = new FakeModel([
      {
        content: "Trying unknown tool.",
        toolCalls: [
          {
            id: "Authorization: Bearer call-secret",
            name: "provider-signature-secret",
            input: {},
          },
        ],
      },
      { content: "Recovered.", toolCalls: [] },
    ]);
    const { session } = createSession(model);
    const events: AgentEvent[] = [];
    session.subscribe((event) => events.push(event));

    await session.run("exercise unknown event metadata");

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("call-secret");
    expect(serialized).not.toContain("provider-signature-secret");
    expect(
      events.filter(
        (event) =>
          event.type === "tool_requested" ||
          event.type === "tool_result",
      ),
    ).toEqual([
      expect.objectContaining({
        type: "tool_requested",
        toolCallId: "tool-1-1",
        toolName: "unknown_tool",
      }),
      expect.objectContaining({
        type: "tool_result",
        toolCallId: "tool-1-1",
        toolName: "unknown_tool",
      }),
    ]);
  });

  it("allowlists tool error codes at the public event boundary", async () => {
    const maliciousAgent = {
      async run(
        _task: string,
        options: Parameters<AgentLoop["run"]>[1] = {},
      ) {
        options.observer?.observe({
          type: "tool_result",
          step: 1,
          toolCallId: "safe-id",
          toolName: "safe_name",
          ok: false,
          errorCode: "API_KEY_SUPERSECRET",
        });
        return {
          runId: options.runId ?? "run",
          status: "failed" as const,
          stopReason: "failed" as const,
          messages: [],
          steps: 1,
          usage: {},
          workspaceDiff: {
            status: "unavailable" as const,
            source: "unconfigured" as const,
            filesChanged: 0,
            files: [],
            truncation: { truncated: false, omittedFiles: 0 },
          },
          error: "private raw error",
        };
      },
    };
    const session = new AgentSession(maliciousAgent, {
      sessionIdFactory: () => "session",
      runIdFactory: () => "run",
    });
    const events: AgentEvent[] = [];
    session.subscribe((event) => events.push(event));

    await session.run("task");

    expect(JSON.stringify(events)).not.toContain("SUPERSECRET");
    expect(
      events.find((event) => event.type === "tool_result"),
    ).toMatchObject({
      errorCode: "TOOL_ERROR",
    });
    expect(events.at(-1)).toMatchObject({
      type: "run_failed",
      errorCode: "AGENT_RUN_FAILED",
    });
  });

  it("drops complete oldest turns at a deterministic message boundary", async () => {
    const model = new FakeModel(
      [{ content: "answer", toolCalls: [] }],
      { repeatLastResponse: true },
    );
    const { session } = createSession(model, { maxContextMessages: 3 });
    const events: AgentEvent[] = [];
    session.subscribe((event) => events.push(event));

    await session.run("turn one");
    await session.run("turn two");
    await session.run("turn three");

    expect(model.requests[2]?.messages.map((message) => message.content)).toEqual([
      expect.any(String),
      "turn two",
      "answer",
      "turn three",
    ]);
    expect(session.snapshot().contextBoundaries).toEqual([
      expect.objectContaining({
        runId: "run-3",
        reason: "max_messages",
        droppedMessages: 2,
        droppedTurns: 1,
        retainedMessages: 2,
      }),
    ]);
    expect(
      events.find((event) => event.type === "context_boundary"),
    ).toMatchObject({
      reason: "max_messages",
      droppedMessages: 2,
    });
  });

  it("records byte-only and combined context boundaries", async () => {
    const byteModel = new FakeModel(
      [{ content: "answer", toolCalls: [] }],
      { repeatLastResponse: true },
    );
    const { session: byteSession } = createSession(byteModel, {
      maxContextBytes: 80,
    });
    await byteSession.run("old");
    await byteSession.run("new");
    expect(byteSession.snapshot().contextBoundaries).toEqual([
      expect.objectContaining({
        reason: "max_bytes",
        droppedMessages: 2,
        droppedTurns: 1,
      }),
    ]);

    const combinedModel = new FakeModel(
      [{ content: "answer", toolCalls: [] }],
      { repeatLastResponse: true },
    );
    const { session: combinedSession } = createSession(combinedModel, {
      maxContextMessages: 1,
      maxContextBytes: 80,
    });
    await combinedSession.run("old");
    await combinedSession.run("new");
    expect(combinedSession.snapshot().contextBoundaries).toEqual([
      expect.objectContaining({
        reason: "max_messages_and_bytes",
        droppedMessages: 2,
        droppedTurns: 1,
      }),
    ]);
  });

  it("evicts a whole tool turn without orphaning tool messages", async () => {
    const model = new FakeModel([
      {
        content: "Calling echo.",
        toolCalls: [
          { id: "call-1", name: "echo", input: { text: "observed" } },
        ],
      },
      { content: "First done.", toolCalls: [] },
      { content: "Second done.", toolCalls: [] },
    ]);
    const { session } = createSession(
      model,
      { maxContextMessages: 2 },
      new ToolRegistry([echoTool]),
    );

    await session.run("tool turn");
    await session.run("next turn");

    expect(model.requests[2]?.messages).toEqual([
      expect.objectContaining({ role: "system" }),
      { role: "user", content: "next turn" },
    ]);
    expect(session.snapshot().contextBoundaries).toEqual([
      expect.objectContaining({
        droppedMessages: 4,
        droppedTurns: 1,
      }),
    ]);
  });

  it("rejects concurrent run, reset, and newSession while running", async () => {
    let release: (() => void) | undefined;
    const model: ModelAdapter = {
      name: "held-model",
      async complete() {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { content: "done", toolCalls: [] };
      },
    };
    const { session } = createSession(model);

    const running = session.run("first");
    await vi.waitFor(() => expect(session.status).toBe("running"));
    await expect(session.run("second")).rejects.toThrow(
      "Cannot start another run while the session is running.",
    );
    expect(() => session.reset()).toThrow(
      "Cannot reset while the session is running.",
    );
    expect(() => session.newSession()).toThrow(
      "Cannot start a new session while the session is running.",
    );

    release?.();
    await expect(running).resolves.toMatchObject({
      stopReason: "completed",
    });
  });

  it("fails before model execution when the new task alone exceeds max bytes", async () => {
    const model = new FakeModel([{ content: "unused", toolCalls: [] }]);
    const { session } = createSession(model, { maxContextBytes: 32 });
    const events: AgentEvent[] = [];
    session.subscribe((event) => events.push(event));

    await expect(session.run("x".repeat(100))).rejects.toBeInstanceOf(
      ContextBudgetExceededError,
    );
    expect(model.requests).toHaveLength(0);
    expect(session.status).toBe("idle");
    expect(events).toEqual([
      expect.objectContaining({
        type: "run_started",
      }),
      expect.objectContaining({
        type: "run_failed",
        errorCode: "CONTEXT_BUDGET_EXCEEDED",
      }),
    ]);
  });

  it("propagates model cancellation and does not commit a cancelled turn", async () => {
    const model: ModelAdapter = {
      name: "cooperative-model",
      complete: vi.fn(
        async (_request, options: ModelCallOptions = {}) =>
          new Promise<never>((_, reject) => {
            options.signal?.addEventListener(
              "abort",
              () => reject(options.signal?.reason),
              { once: true },
            );
          }),
      ),
    };
    const { session, trajectory } = createSession(model);
    const events: AgentEvent[] = [];
    session.subscribe((event) => events.push(event));
    const controller = new AbortController();

    const running = session.run("cancel model", {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(model.complete).toHaveBeenCalledOnce());
    controller.abort("test cancellation");
    const result = await running;

    expect(result.stopReason).toBe("cancelled");
    expect(session.snapshot().messages).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "run_cancelled" });
    expect(trajectory.records.at(-1)).toMatchObject({
      recordType: "run_finished",
      stopReason: "cancelled",
    });
  });

  it("keeps prior history on failure and commits a complete max_steps turn", async () => {
    const failingModel = new FakeModel([
      { content: "kept answer", toolCalls: [] },
    ]);
    const { session: failingSession } = createSession(failingModel);
    await failingSession.run("kept task");
    const beforeFailure = failingSession.snapshot().messages;

    const failed = await failingSession.run("failed task");
    expect(failed.stopReason).toBe("failed");
    expect(failingSession.snapshot().messages).toEqual(beforeFailure);

    const maxModel = new FakeModel([
      {
        content: "one bounded tool step",
        toolCalls: [
          { id: "call-1", name: "echo", input: { text: "observed" } },
        ],
      },
    ]);
    const maxAgent = new AgentLoop(
      maxModel,
      new ToolRegistry([echoTool]),
      new InMemoryTrajectorySink(),
      { maxSteps: 1 },
    );
    const maxSession = new AgentSession(maxAgent, {
      sessionIdFactory: () => "max-session",
      runIdFactory: () => "max-run",
    });

    const maxResult = await maxSession.run("bounded task");
    expect(maxResult.stopReason).toBe("max_steps");
    expect(maxSession.snapshot().messages).toEqual([
      { role: "user", content: "bounded task" },
      {
        role: "assistant",
        content: "one bounded tool step",
        toolCalls: [
          { id: "call-1", name: "echo", input: { text: "observed" } },
        ],
      },
      {
        role: "tool",
        toolCallId: "call-1",
        content: "observed",
      },
    ]);
  });

  it("propagates tool cancellation through the existing tool boundary", async () => {
    let toolStarted = false;
    const cancellableTool: Tool = {
      permission: {
        mode: "allow",
        reason: "deterministic_test_tool",
      },
      definition: {
        name: "wait",
        description: "Wait for cancellation.",
        inputSchema: { type: "object" },
      },
      async execute(_input, context) {
        toolStarted = true;
        return new Promise((_, reject) => {
          context.signal?.addEventListener(
            "abort",
            () => reject(context.signal?.reason),
            { once: true },
          );
        });
      },
    };
    const model = new FakeModel([
      {
        content: "Waiting.",
        toolCalls: [{ id: "wait-1", name: "wait", input: {} }],
      },
    ]);
    const { session } = createSession(
      model,
      {},
      new ToolRegistry([cancellableTool]),
    );
    const controller = new AbortController();

    const running = session.run("cancel tool", {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(toolStarted).toBe(true));
    controller.abort("stop tool");
    const result = await running;

    expect(result.stopReason).toBe("cancelled");
    expect(result.messages).toContainEqual(
      expect.objectContaining({
        role: "tool",
        toolCallId: "wait-1",
        isError: true,
      }),
    );
    expect(session.snapshot().messages).toEqual([]);
  });

  it("does not pretend abort can kill a non-cooperative model", async () => {
    let release: (() => void) | undefined;
    const model: ModelAdapter = {
      name: "non-cooperative-model",
      async complete() {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { content: "late response", toolCalls: [] };
      },
    };
    const { session } = createSession(model);
    const controller = new AbortController();

    let settled = false;
    const running = session
      .run("non-cooperative", { signal: controller.signal })
      .finally(() => {
        settled = true;
      });
    await vi.waitFor(() => expect(session.status).toBe("running"));
    controller.abort("requested");
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(session.status).toBe("running");

    release?.();
    const result = await running;
    expect(result.stopReason).toBe("cancelled");
    expect(session.status).toBe("idle");
  });
});
