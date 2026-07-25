import { describe, expect, it } from "vitest";

import {
  DEFAULT_MAX_TOKENS,
  DEFAULT_MODEL_ID,
  DEFAULT_SUMMARY_MAX_TOKENS,
  MINIMAX_CN_ANTHROPIC_BASE_URL,
  loadLiveModelConfig,
} from "../src/config/live-model-config.js";

describe("loadLiveModelConfig", () => {
  it("loads the user-provided MiniMax defaults without exposing the key", () => {
    const config = loadLiveModelConfig({
      ANTHROPIC_API_KEY: "test-secret",
    });

    expect(config).toMatchObject({
      apiKey: "test-secret",
      baseUrl: MINIMAX_CN_ANTHROPIC_BASE_URL,
      modelId: DEFAULT_MODEL_ID,
      maxTokens: DEFAULT_MAX_TOKENS,
      summaryMaxTokens: DEFAULT_SUMMARY_MAX_TOKENS,
    });
  });

  it("rejects a missing or placeholder API key", () => {
    expect(() => loadLiveModelConfig({})).toThrow("ANTHROPIC_API_KEY");
    expect(() =>
      loadLiveModelConfig({
        ANTHROPIC_API_KEY: "replace_with_your_minimax_key",
      }),
    ).toThrow("ANTHROPIC_API_KEY");
  });

  it("rejects invalid limits and non-HTTPS base URLs", () => {
    expect(() =>
      loadLiveModelConfig({
        ANTHROPIC_API_KEY: "test-secret",
        MODEL_MAX_TOKENS: "0",
      }),
    ).toThrow("MODEL_MAX_TOKENS");

    expect(() =>
      loadLiveModelConfig({
        ANTHROPIC_API_KEY: "test-secret",
        ANTHROPIC_BASE_URL: "http://localhost:8080",
      }),
    ).toThrow("HTTPS");
  });
});
