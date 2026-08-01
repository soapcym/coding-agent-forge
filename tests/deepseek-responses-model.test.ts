import { describe, expect, it } from "vitest";

import { AgentLoop } from "../src/agent/agent-loop.js";
import type { DeepSeekResponsesConfig } from "../src/config/deepseek-responses-config.js";
import type { ModelRequest } from "../src/core/types.js";
import {
  DeepSeekResponsesError,
  DeepSeekResponsesModel,
  toDeepSeekInputItems,
} from "../src/models/deepseek-responses-model.js";
import { FakeModel } from "../src/models/fake-model.js";
import { AgentSession } from "../src/session/agent-session.js";
import { echoTool } from "../src/tools/echo-tool.js";
import type { Tool } from "../src/tools/tool.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import { InMemoryTrajectorySink } from "../src/trajectory/trajectory.js";

const CONFIG: DeepSeekResponsesConfig = {
  apiKey: "deepseek-test-secret",
  baseUrl: "https://api.deepseek.com",
  modelId: "deepseek-v4-flash",
  maxOutputTokens: 8_000,
  timeoutMs: 30_000,
  reasoningEffort: "high",
};

function response(output: unknown[], inputTokens = 1, outputTokens = 1) {
  return {
    id: "resp-test",
    object: "response",
    status: "completed",
    output,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
    },
    store: false,
    previous_response_id: null,
    parallel_tool_calls: true,
  };
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("DeepSeekResponsesModel", () => {
  it("maps generic history to stateless input items without provider state", () => {
    expect(
      toDeepSeekInputItems([
        { role: "system", content: "system" },
        { role: "user", content: "use echo" },
        {
          role: "assistant",
          content: "calling",
          toolCalls: [
            { id: "call-1", name: "echo", input: { text: "hello" } },
          ],
          providerState: { privateReasoning: "must be ignored" },
        },
        { role: "tool", toolCallId: "call-1", content: "hello" },
      ]),
    ).toEqual([
      { type: "message", role: "system", content: "system" },
      { type: "message", role: "user", content: "use echo" },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "calling" }],
      },
      {
        type: "function_call",
        call_id: "call-1",
        name: "echo",
        arguments: '{"text":"hello"}',
      },
      { type: "function_call_output", call_id: "call-1", output: "hello" },
    ]);
  });

  it("replays ordered reasoning and function items across multiple tool rounds only in adapter memory", async () => {
    const requests: Array<{
      url: string;
      headers: Headers;
      body: Record<string, unknown>;
    }> = [];
    const scripted = [
      response(
        [
          {
            type: "reasoning",
            id: "rs-1",
            status: "completed",
            content: [
              { type: "reasoning_text", text: "private first reasoning" },
            ],
          },
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Calling two tools." }],
          },
          {
            type: "function_call",
            id: "fc-1",
            call_id: "call-1",
            name: "echo",
            arguments: '{"text":"one"}',
            status: "completed",
          },
          {
            type: "function_call",
            id: "fc-2",
            call_id: "call-2",
            name: "echo",
            arguments: '{"text":"two"}',
            status: "completed",
          },
        ],
        10,
        20,
      ),
      response(
        [
          {
            type: "reasoning",
            id: "rs-2",
            status: "completed",
            content: [
              { type: "reasoning_text", text: "private second reasoning" },
            ],
          },
          {
            type: "function_call",
            id: "fc-3",
            call_id: "call-3",
            name: "echo",
            arguments: '{"text":"three"}',
            status: "completed",
          },
        ],
        30,
        40,
      ),
      response(
        [
          {
            type: "reasoning",
            id: "rs-3",
            status: "completed",
            content: [{ type: "reasoning_text", text: "private final reasoning" }],
          },
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "All tools observed." }],
          },
        ],
        50,
        60,
      ),
    ];
    const mockFetch: typeof fetch = async (input, init) => {
      const next = scripted[requests.length];
      if (!next) throw new Error("unexpected request");
      requests.push({
        url: input instanceof Request ? input.url : String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return jsonResponse(next);
    };
    const trajectory = new InMemoryTrajectorySink();
    const agent = new AgentLoop(
      new DeepSeekResponsesModel(CONFIG, { fetch: mockFetch }),
      new ToolRegistry([echoTool]),
      trajectory,
      { runIdFactory: () => "deepseek-run" },
    );
    const session = new AgentSession(agent);
    const result = await session.run("Use echo repeatedly.");

    expect(result.status).toBe("completed");
    expect(result.finalAnswer).toBe("All tools observed.");
    expect(result.usage).toEqual({ inputTokens: 90, outputTokens: 120 });
    expect(requests).toHaveLength(3);
    expect(requests[0]?.url).toBe("https://api.deepseek.com/responses");
    expect(requests[0]?.headers.get("authorization")).toBe(
      "Bearer deepseek-test-secret",
    );
    expect(requests[0]?.body).toMatchObject({
      model: "deepseek-v4-flash",
      stream: false,
      max_output_tokens: 8_000,
      reasoning: { effort: "high" },
      tools: [
        {
          type: "function",
          name: "echo",
          parameters: expect.objectContaining({ type: "object" }),
        },
      ],
    });
    for (const unsupported of [
      "web_search",
      "previous_response_id",
      "store",
      "parallel_tool_calls",
    ]) {
      expect(requests[0]?.body).not.toHaveProperty(unsupported);
    }
    expect(JSON.stringify(requests[0]?.body)).not.toContain(CONFIG.apiKey);

    const secondInput = requests[1]?.body.input as Array<Record<string, unknown>>;
    expect(secondInput.slice(2)).toEqual([
      {
        type: "reasoning",
        id: "rs-1",
        status: "completed",
        content: [
          { type: "reasoning_text", text: "private first reasoning" },
        ],
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Calling two tools." }],
      },
      {
        type: "function_call",
        id: "fc-1",
        status: "completed",
        call_id: "call-1",
        name: "echo",
        arguments: '{"text":"one"}',
      },
      {
        type: "function_call",
        id: "fc-2",
        status: "completed",
        call_id: "call-2",
        name: "echo",
        arguments: '{"text":"two"}',
      },
      { type: "function_call_output", call_id: "call-1", output: "one" },
      { type: "function_call_output", call_id: "call-2", output: "two" },
    ]);
    const thirdInput = requests[2]?.body.input as Array<Record<string, unknown>>;
    expect(thirdInput).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "reasoning", id: "rs-1" }),
        expect.objectContaining({ type: "reasoning", id: "rs-2" }),
        expect.objectContaining({ type: "function_call", call_id: "call-3" }),
        { type: "function_call_output", call_id: "call-3", output: "three" },
      ]),
    );

    expect(
      result.messages.some((message) => message.providerState !== undefined),
    ).toBe(false);
    expect(
      trajectory.steps.some(
        (step) => step.modelResponse?.providerState !== undefined,
      ),
    ).toBe(false);
    expect(JSON.stringify(result)).not.toContain("private first reasoning");
    expect(JSON.stringify(session.snapshot())).not.toContain(
      "private final reasoning",
    );
    expect(JSON.stringify(trajectory.records)).not.toContain(
      "private second reasoning",
    );
  });

  it("propagates cancellation through fetch as a cancelled AgentLoop result", async () => {
    let started!: () => void;
    const requestStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const mockFetch: typeof fetch = async (_input, init) => {
      started();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason),
          { once: true },
        );
      });
    };
    const controller = new AbortController();
    const run = new AgentLoop(
      new DeepSeekResponsesModel(CONFIG, { fetch: mockFetch }),
      new ToolRegistry(),
      new InMemoryTrajectorySink(),
    ).run("wait", { signal: controller.signal, stopOnAbort: true });
    await requestStarted;
    controller.abort(new Error("user cancelled"));

    await expect(run).resolves.toMatchObject({
      status: "cancelled",
      stopReason: "cancelled",
      error: "user cancelled",
    });
  });

  it("returns fixed structured provider errors without leaking response bodies", async () => {
    const secretBody = "authorization=deepseek-test-secret private diagnostics";
    const model = new DeepSeekResponsesModel(CONFIG, {
      fetch: async () => new Response(secretBody, { status: 429 }),
    });
    const request: ModelRequest = {
      messages: [{ role: "user", content: "hello" }],
      tools: [],
    };

    let caught: unknown;
    try {
      await model.complete(request);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DeepSeekResponsesError);
    expect(caught).toMatchObject({
      code: "RATE_LIMITED",
      status: 429,
      retryable: true,
      message: "DeepSeek rate-limited the request.",
    });
    expect(JSON.stringify(caught)).not.toContain(secretBody);
    expect(String(caught)).not.toContain(CONFIG.apiKey);
  });

  it("rejects unrequested server tools and credential-bearing tool input", async () => {
    const serverTool = new DeepSeekResponsesModel(CONFIG, {
      fetch: async () =>
        jsonResponse(
          response([
            {
              type: "web_search_call",
              id: "search-1",
              status: "completed",
              action: { type: "search", query: "must not run" },
            },
          ]),
        ),
    });
    await expect(
      serverTool.complete({
        messages: [{ role: "user", content: "search" }],
        tools: [],
      }),
    ).rejects.toMatchObject({ code: "UNEXPECTED_SERVER_TOOL" });

    const credentialTool = new DeepSeekResponsesModel(CONFIG, {
      fetch: async () =>
        jsonResponse(
          response([
            {
              type: "function_call",
              id: "fc-secret",
              call_id: "call-secret",
              name: "echo",
              arguments: JSON.stringify({ text: CONFIG.apiKey }),
              status: "completed",
            },
          ]),
        ),
    });
    await expect(
      credentialTool.complete({
        messages: [{ role: "user", content: "echo" }],
        tools: [echoTool.definition],
      }),
    ).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
      message: "DeepSeek returned an unsafe tool-call identity.",
    });
  });

  it("keeps ToolRegistry parallel and serial batch semantics unchanged", async () => {
    async function runBatch(tools: Tool[]): Promise<number> {
      let active = 0;
      let maxActive = 0;
      const instrumented = tools.map((tool) => ({
        ...tool,
        async execute(input: unknown, context: Parameters<Tool["execute"]>[1]) {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 0));
          active -= 1;
          return tool.execute(input, context);
        },
      }));
      let calls = 0;
      const model = new DeepSeekResponsesModel(CONFIG, {
        fetch: async () => {
          calls += 1;
          return jsonResponse(
            calls === 1
              ? response(
                  instrumented.map((tool, index) => ({
                    type: "function_call",
                    id: `item-${index}`,
                    call_id: `call-${index}`,
                    name: tool.definition.name,
                    arguments: '{"text":"ok"}',
                    status: "completed",
                  })),
                )
              : response([
                  {
                    type: "message",
                    role: "assistant",
                    content: [{ type: "output_text", text: "done" }],
                  },
                ]),
          );
        },
      });
      const result = await new AgentLoop(
        model,
        new ToolRegistry(instrumented),
        new InMemoryTrajectorySink(),
      ).run("batch");
      expect(result.status).toBe("completed");
      return maxActive;
    }

    const parallelSecond: Tool = {
      ...echoTool,
      definition: { ...echoTool.definition, name: "echo_second" },
    };
    expect(await runBatch([echoTool, parallelSecond])).toBe(2);

    const serialSecond: Tool = {
      ...parallelSecond,
      executionMode: "serial",
    };
    expect(await runBatch([echoTool, serialSecond])).toBe(1);
  });

  it("does not regress deterministic FakeModel behavior after provider failure", async () => {
    const failing = new AgentLoop(
      new DeepSeekResponsesModel(CONFIG, {
        fetch: async () => new Response("unavailable", { status: 503 }),
      }),
      new ToolRegistry(),
      new InMemoryTrajectorySink(),
    );
    await expect(failing.run("live task")).resolves.toMatchObject({
      status: "failed",
      error: "DeepSeek Responses is temporarily unavailable.",
    });

    const offline = new AgentLoop(
      new FakeModel([{ content: "offline remains deterministic", toolCalls: [] }]),
      new ToolRegistry(),
      new InMemoryTrajectorySink(),
    );
    await expect(offline.run("offline task")).resolves.toMatchObject({
      status: "completed",
      finalAnswer: "offline remains deterministic",
    });
  });
});
