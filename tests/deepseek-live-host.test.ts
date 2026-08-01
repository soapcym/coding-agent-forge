import { mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  DEEPSEEK_LIVE_TUI_WARNING_LINES,
  runDeepSeekLiveTuiHost,
} from "../src/cli/deepseek-live-host.js";
import { createOfflineAgentRunner } from "../src/cli/agent-runner.js";
import type { CliReadResult, CliTerminal } from "../src/cli/types.js";
import type { DeepSeekResponsesConfig } from "../src/config/deepseek-responses-config.js";
import { loadDeepSeekResponsesConfigFromEnvFile } from "../src/config/deepseek-responses-env-file.js";
import type { ModelAdapter } from "../src/models/model.js";

const CONFIG: DeepSeekResponsesConfig = {
  apiKey: "deepseek-host-secret",
  baseUrl: "https://api.deepseek.com",
  modelId: "deepseek-v4-flash",
  maxOutputTokens: 8_000,
  timeoutMs: 30_000,
  reasoningEffort: "high",
};

class TestTerminal implements CliTerminal {
  readonly writes: string[] = [];
  readonly reads: Array<{
    prompt: string;
    options?: { signal?: AbortSignal; fresh?: boolean };
  }> = [];
  closed = false;
  private interruptHandler: (() => void) | undefined;

  constructor(
    private readonly inputs: CliReadResult[],
    readonly interactive = true,
  ) {}

  async read(
    prompt: string,
    options?: { signal?: AbortSignal; fresh?: boolean },
  ): Promise<CliReadResult> {
    this.reads.push({ prompt, options });
    return this.inputs.shift() ?? { type: "eof" };
  }

  write(text: string): void {
    this.writes.push(text);
  }

  clear(): void {}
  close(): void {
    this.closed = true;
  }
  setInterruptHandler(handler: (() => void) | undefined): void {
    this.interruptHandler = handler;
  }
}

describe("DeepSeek live Host boundary", () => {
  it("loads only bounded allowlisted DeepSeek settings from a regular file", async () => {
    const root = await mkdtemp(join(tmpdir(), "deepseek-config-"));
    const envFile = join(root, ".env");
    await writeFile(
      envFile,
      [
        "DEEPSEEK_API_KEY=host-secret",
        "DEEPSEEK_BASE_URL=https://api.deepseek.com/",
        "DEEPSEEK_MODEL_ID=deepseek-v4-flash",
        "DEEPSEEK_MAX_OUTPUT_TOKENS=1234",
        "DEEPSEEK_TIMEOUT_MS=5678",
        "DEEPSEEK_REASONING_EFFORT=max",
        "UNRELATED_SECRET=must-not-load",
        "ANTHROPIC_API_KEY=must-not-load",
      ].join("\n"),
      "utf8",
    );

    await expect(
      loadDeepSeekResponsesConfigFromEnvFile(envFile),
    ).resolves.toEqual({
      apiKey: "host-secret",
      baseUrl: "https://api.deepseek.com",
      modelId: "deepseek-v4-flash",
      maxOutputTokens: 1234,
      timeoutMs: 5678,
      reasoningEffort: "max",
    });
    const linked = join(root, "linked.env");
    await symlink(envFile, linked);
    await expect(
      loadDeepSeekResponsesConfigFromEnvFile(linked),
    ).rejects.toThrow();

    const oversized = join(root, "oversized.env");
    await writeFile(oversized, Buffer.alloc(64 * 1024 + 1, 0x41));
    await expect(
      loadDeepSeekResponsesConfigFromEnvFile(oversized),
    ).rejects.toThrow("size limit");

    const invalidUtf8 = join(root, "invalid.env");
    await writeFile(invalidUtf8, Buffer.from([0xff]));
    await expect(
      loadDeepSeekResponsesConfigFromEnvFile(invalidUtf8),
    ).rejects.toThrow();
  });

  it.each([
    ["unlisted endpoint", { DEEPSEEK_BASE_URL: "https://attacker.invalid" }],
    ["wrong model", { DEEPSEEK_MODEL_ID: "deepseek-v4-pro" }],
    ["invalid effort", { DEEPSEEK_REASONING_EFFORT: "xhigh" }],
    ["oversized output", { DEEPSEEK_MAX_OUTPUT_TOKENS: "384001" }],
    ["oversized timeout", { DEEPSEEK_TIMEOUT_MS: "600001" }],
  ])("rejects %s before model construction", async (_label, patch) => {
    const terminal = new TestTerminal([
      { type: "line", value: "DEEPSEEK LIVE" },
    ]);
    const createModel = vi.fn();
    await expect(
      runDeepSeekLiveTuiHost({
        terminal,
        loadConfig: async () => {
          const { loadDeepSeekResponsesConfig } = await import(
            "../src/config/deepseek-responses-config.js"
          );
          return loadDeepSeekResponsesConfig({
            DEEPSEEK_API_KEY: "secret",
            ...patch,
          });
        },
        createModel,
      }),
    ).resolves.toEqual({ status: "configuration_failed", exitCode: 1 });
    expect(createModel).not.toHaveBeenCalled();
  });

  it("requires an interactive exact fresh confirmation before reading secrets", async () => {
    const loadConfig = vi.fn(async () => CONFIG);
    const createModel = vi.fn();
    const nonInteractive = new TestTerminal([], false);
    await expect(
      runDeepSeekLiveTuiHost({
        terminal: nonInteractive,
        loadConfig,
        createModel,
      }),
    ).resolves.toEqual({ status: "not_interactive", exitCode: 1 });
    expect(loadConfig).not.toHaveBeenCalled();
    expect(createModel).not.toHaveBeenCalled();
    expect(nonInteractive.writes).toEqual(
      expect.arrayContaining([...DEEPSEEK_LIVE_TUI_WARNING_LINES]),
    );

    const refused = new TestTerminal([{ type: "line", value: "LIVE" }]);
    await expect(
      runDeepSeekLiveTuiHost({ terminal: refused, loadConfig, createModel }),
    ).resolves.toEqual({ status: "confirmation_refused", exitCode: 1 });
    expect(loadConfig).not.toHaveBeenCalled();
    expect(refused.reads[0]?.options).toEqual({ fresh: true });
  });

  it("defaults to the existing project-root .env after confirmation", async () => {
    const root = await mkdtemp(join(tmpdir(), "deepseek-default-env-"));
    const terminal = new TestTerminal([
      { type: "line", value: "DEEPSEEK LIVE" },
      { type: "line", value: "exit" },
    ]);
    const loadConfig = vi.fn(async () => CONFIG);

    await expect(
      runDeepSeekLiveTuiHost({
        terminal,
        cwd: root,
        loadConfig,
        createModel: () => ({
          name: "unused-mock-deepseek",
          async complete() {
            throw new Error("A provider request was not expected.");
          },
        }),
      }),
    ).resolves.toEqual({ status: "completed", exitCode: 0 });
    expect(loadConfig).toHaveBeenCalledWith(join(root, ".env"));
  });

  it("runs an injected live session without exposing or persisting private state", async () => {
    const root = await mkdtemp(join(tmpdir(), "deepseek-live-host-"));
    const terminal = new TestTerminal([
      { type: "line", value: "DEEPSEEK LIVE" },
      { type: "line", value: "safe task" },
      { type: "line", value: "exit" },
    ]);
    const model: ModelAdapter = {
      name: "mock-deepseek-responses",
      async complete() {
        return {
          content: "DeepSeek mock completed.",
          toolCalls: [],
          providerState: {
            reasoning: "private reasoning",
            authorization: CONFIG.apiKey,
          },
        };
      },
    };

    await expect(
      runDeepSeekLiveTuiHost({
        terminal,
        cwd: root,
        loadConfig: async () => CONFIG,
        createModel: () => model,
      }),
    ).resolves.toEqual({ status: "completed", exitCode: 0 });
    const output = terminal.writes.join("\n");
    expect(output).toContain("DeepSeek mock completed.");
    expect(output).not.toContain(CONFIG.apiKey);
    expect(output).not.toContain("private reasoning");
    await expect(
      readFile(join(root, "trajectories", "live-deepseek.jsonl"), "utf8"),
    ).rejects.toThrow();
  });

  it("fails closed on provider config failure while explicit offline mode remains available", async () => {
    const secret = "deepseek-secret-private-error";
    const terminal = new TestTerminal([
      { type: "line", value: "DEEPSEEK LIVE" },
    ]);
    await expect(
      runDeepSeekLiveTuiHost({
        terminal,
        loadConfig: async () => {
          throw new Error(secret);
        },
      }),
    ).resolves.toEqual({ status: "configuration_failed", exitCode: 1 });
    expect(terminal.writes.join("\n")).not.toContain(secret);

    const offline = await createOfflineAgentRunner().run("offline", {
      signal: new AbortController().signal,
    });
    expect(offline).toMatchObject({ status: "completed" });
    expect(offline.finalAnswer).toContain("Offline runner completed.");
  });
});
