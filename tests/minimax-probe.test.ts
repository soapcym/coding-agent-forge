import { describe, expect, it } from "vitest";

import type { LiveModelConfig } from "../src/config/live-model-config.js";
import { probeMiniMax } from "../src/models/minimax-probe.js";

const config: LiveModelConfig = {
  apiKey: "test-api-key",
  baseUrl: "https://api.minimaxi.com/anthropic",
  modelId: "MiniMax-M2.5",
  maxTokens: 8_000,
  summaryMaxTokens: 2_000,
  timeoutMs: 30_000,
};

describe("probeMiniMax", () => {
  it("checks model availability without making a generation request", async () => {
    let capturedUrl = "";
    let capturedKey = "";
    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedKey = new Headers(init?.headers).get("x-api-key") ?? "";
      return new Response(
        JSON.stringify({
          data: [{ id: "MiniMax-M2.7" }, { id: "MiniMax-M2.5" }],
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    };

    const result = await probeMiniMax(config, mockFetch);

    expect(capturedUrl).toBe(
      "https://api.minimaxi.com/anthropic/v1/models",
    );
    expect(capturedKey).toBe("test-api-key");
    expect(result.modelAvailable).toBe(true);
    expect(result.availableModels).toContain("MiniMax-M2.5");
  });

  it("reports HTTP failures without including the API key", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response('{"error":"unauthorized"}', { status: 401 });

    await expect(probeMiniMax(config, mockFetch)).rejects.toThrow(
      "HTTP 401",
    );
    await expect(probeMiniMax(config, mockFetch)).rejects.not.toThrow(
      config.apiKey,
    );
  });
});
