import { describe, expect, it, vi } from "vitest";

import { AgentLoop } from "../src/agent/agent-loop.js";
import type { LiveModelConfig } from "../src/config/live-model-config.js";
import { AnthropicCompatibleModel } from "../src/models/anthropic-compatible-model.js";
import { echoTool } from "../src/tools/echo-tool.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import { InMemoryTrajectorySink } from "../src/trajectory/trajectory.js";

const config: LiveModelConfig = {
  apiKey: "test-api-key",
  baseUrl: "https://api.minimaxi.com/anthropic",
  modelId: "MiniMax-M2.5",
  maxTokens: 8_000,
  summaryMaxTokens: 2_000,
  timeoutMs: 30_000,
};

describe("AnthropicCompatibleModel", () => {
  it("uses the MiniMax endpoint and preserves thinking blocks across a tool turn", async () => {
    const requests: Array<{ url: string; headers: Headers; body: unknown }> = [];
    const responses = [
      {
        id: "msg-tool",
        type: "message",
        role: "assistant",
        model: "MiniMax-M2.5",
        content: [
          {
            type: "thinking",
            thinking: "I should call echo.",
            signature: "signed-thinking",
          },
          { type: "text", text: "Calling echo." },
          {
            type: "tool_use",
            id: "tool-1",
            name: "echo",
            input: { text: "from MiniMax" },
          },
        ],
        stop_reason: "tool_use",
        stop_sequence: null,
        usage: { input_tokens: 12, output_tokens: 18 },
      },
      {
        id: "msg-final",
        type: "message",
        role: "assistant",
        model: "MiniMax-M2.5",
        content: [{ type: "text", text: "Observed the echo result." }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 30, output_tokens: 8 },
      },
    ];

    const mockFetch: typeof fetch = async (input, init) => {
      const response = responses[requests.length];
      if (!response) {
        throw new Error("Unexpected extra HTTP request.");
      }

      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      requests.push({
        url,
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)),
      });

      return new Response(JSON.stringify(response), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "request-id": response.id,
        },
      });
    };

    const model = new AnthropicCompatibleModel(config, { fetch: mockFetch });
    const trajectory = new InMemoryTrajectorySink();
    const agent = new AgentLoop(
      model,
      new ToolRegistry([echoTool]),
      trajectory,
      { runIdFactory: () => "minimax-mock-run" },
    );

    const result = await agent.run("Use the echo tool.");

    expect(result.status).toBe("completed");
    expect(result.finalAnswer).toBe("Observed the echo result.");
    expect(requests).toHaveLength(2);
    expect(requests[0]?.url).toBe(
      "https://api.minimaxi.com/anthropic/v1/messages",
    );
    expect(requests[0]?.headers.get("x-api-key")).toBe("test-api-key");
    expect(requests[0]?.body).toMatchObject({
      model: "MiniMax-M2.5",
      max_tokens: 8_000,
    });

    const secondBody = requests[1]?.body as {
      messages: Array<{ role: string; content: unknown }>;
    };
    expect(secondBody.messages[1]).toMatchObject({
      role: "assistant",
      content: [
        {
          type: "thinking",
          thinking: "I should call echo.",
          signature: "signed-thinking",
        },
        { type: "text", text: "Calling echo." },
        {
          type: "tool_use",
          id: "tool-1",
          name: "echo",
          input: { text: "from MiniMax" },
        },
      ],
    });
    expect(secondBody.messages[2]).toMatchObject({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "tool-1",
          content: "from MiniMax",
        },
      ],
    });
    expect(trajectory.steps).toHaveLength(2);
  });

  it("keeps SDK logging off when ambient ANTHROPIC_LOG requests debug output", async () => {
    const previousLogLevel = process.env.ANTHROPIC_LOG;
    process.env.ANTHROPIC_LOG = "debug";
    const consoleSpies = [
      vi.spyOn(console, "debug").mockImplementation(() => undefined),
      vi.spyOn(console, "info").mockImplementation(() => undefined),
      vi.spyOn(console, "warn").mockImplementation(() => undefined),
      vi.spyOn(console, "error").mockImplementation(() => undefined),
    ];
    let requestCount = 0;
    const mockFetch: typeof fetch = async () => {
      requestCount += 1;
      const response =
        requestCount === 1
          ? {
              id: "msg-private-thinking",
              type: "message",
              role: "assistant",
              model: "MiniMax-M2.5",
              content: [
                {
                  type: "thinking",
                  thinking: "private reasoning",
                  signature: "private signature",
                },
                {
                  type: "tool_use",
                  id: "tool-private",
                  name: "echo",
                  input: { text: "private tool result" },
                },
              ],
              stop_reason: "tool_use",
              stop_sequence: null,
              usage: { input_tokens: 1, output_tokens: 1 },
            }
          : {
              id: "msg-final",
              type: "message",
              role: "assistant",
              model: "MiniMax-M2.5",
              content: [{ type: "text", text: "done" }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: { input_tokens: 1, output_tokens: 1 },
            };
      return new Response(JSON.stringify(response), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    try {
      const agent = new AgentLoop(
        new AnthropicCompatibleModel(config, { fetch: mockFetch }),
        new ToolRegistry([echoTool]),
        new InMemoryTrajectorySink(),
      );
      const result = await agent.run("private task");

      expect(result.status).toBe("completed");
      expect(requestCount).toBe(2);
      for (const spy of consoleSpies) {
        expect(spy).not.toHaveBeenCalled();
      }
    } finally {
      for (const spy of consoleSpies) {
        spy.mockRestore();
      }
      if (previousLogLevel === undefined) {
        delete process.env.ANTHROPIC_LOG;
      } else {
        process.env.ANTHROPIC_LOG = previousLogLevel;
      }
    }
  });
});
