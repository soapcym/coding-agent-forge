import { mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { LiveModelConfig } from "../src/config/live-model-config.js";
import {
  LIVE_TUI_WARNING_LINES,
  loadLiveModelConfigFromEnvFile,
  runLiveTuiHost,
} from "../src/cli/live-host.js";
import { createOfflineAgentRunner } from "../src/cli/agent-runner.js";
import type {
  CliReadResult,
  CliTerminal,
} from "../src/cli/types.js";
import type {
  ModelAdapter,
  ModelCallOptions,
} from "../src/models/model.js";
import type { ModelRequest } from "../src/core/types.js";
import type { VerificationProcessRunner } from "../src/verification/runtime.js";

const passingVerificationRunner: VerificationProcessRunner = {
  async run() {
    return {
      status: "completed",
      exitCode: 0,
      signal: null,
      stdout: "",
      stderr: "",
      outputTruncated: false,
    };
  },
};

const TEST_CONFIG: LiveModelConfig = {
  apiKey: "api-key-must-not-render",
  baseUrl: "https://api.minimaxi.com/anthropic",
  modelId: "MiniMax-M2.5",
  maxTokens: 8000,
  summaryMaxTokens: 2000,
  timeoutMs: 30_000,
};

class TestTerminal implements CliTerminal {
  readonly writes: string[] = [];
  readonly reads: Array<{
    prompt: string;
    options?: { signal?: AbortSignal; fresh?: boolean };
  }> = [];
  private interruptHandler: (() => void) | undefined;
  closed = false;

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

  interrupt(): void {
    this.interruptHandler?.();
  }
}

describe("Action 17 explicit live MiniMax TUI host", () => {
  it("does not let ambient MiniMax credentials switch the offline runner", async () => {
    const previous = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "ambient-key-must-be-ignored";
    try {
      const result = await createOfflineAgentRunner().run("offline task", {
        signal: new AbortController().signal,
      });
      expect(result.status).toBe("completed");
      expect(result.finalAnswer).toContain("Offline runner completed.");
    } finally {
      if (previous === undefined) {
        delete process.env.ANTHROPIC_API_KEY;
      } else {
        process.env.ANTHROPIC_API_KEY = previous;
      }
    }
  });

  it("loads only bounded MiniMax settings from a regular UTF-8 .env file", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "live-env-"));
    const envFile = join(workspace, ".env");
    await writeFile(
      envFile,
      [
        "ANTHROPIC_API_KEY=test-secret",
        "ANTHROPIC_BASE_URL=https://api.minimax.io/anthropic/",
        "MODEL_ID=MiniMax-Test",
        "MODEL_MAX_TOKENS=1234",
        "UNRELATED_SECRET=must-not-be-loaded",
      ].join("\n"),
      "utf8",
    );

    await expect(loadLiveModelConfigFromEnvFile(envFile)).resolves.toEqual({
      apiKey: "test-secret",
      baseUrl: "https://api.minimax.io/anthropic",
      modelId: "MiniMax-Test",
      maxTokens: 1234,
      summaryMaxTokens: 2000,
      timeoutMs: 300_000,
    });

    const symlinkPath = join(workspace, "linked.env");
    await symlink(envFile, symlinkPath);
    await expect(
      loadLiveModelConfigFromEnvFile(symlinkPath),
    ).rejects.toThrow();

    const oversizedPath = join(workspace, "oversized.env");
    await writeFile(oversizedPath, Buffer.alloc(64 * 1024 + 1, 0x41));
    await expect(
      loadLiveModelConfigFromEnvFile(oversizedPath),
    ).rejects.toThrow("size limit");

    const invalidUtf8Path = join(workspace, "invalid-utf8.env");
    await writeFile(invalidUtf8Path, Buffer.from([0xff]));
    await expect(
      loadLiveModelConfigFromEnvFile(invalidUtf8Path),
    ).rejects.toThrow();
  });

  it("fails closed before reading configuration when no TTY or confirmation exists", async () => {
    const loadConfig = vi.fn(async () => TEST_CONFIG);
    const createModel = vi.fn();
    const nonTty = new TestTerminal([], false);

    await expect(
      runLiveTuiHost({
        terminal: nonTty,
        loadConfig,
        createModel,
      }),
    ).resolves.toEqual({ status: "not_interactive", exitCode: 1 });
    expect(loadConfig).not.toHaveBeenCalled();
    expect(createModel).not.toHaveBeenCalled();
    expect(nonTty.closed).toBe(true);
    expect(nonTty.writes).toEqual(
      expect.arrayContaining([...LIVE_TUI_WARNING_LINES]),
    );

    const refused = new TestTerminal([
      { type: "line", value: "yes" },
    ]);
    await expect(
      runLiveTuiHost({
        terminal: refused,
        loadConfig,
        createModel,
      }),
    ).resolves.toEqual({
      status: "confirmation_refused",
      exitCode: 1,
    });
    expect(loadConfig).not.toHaveBeenCalled();
    expect(createModel).not.toHaveBeenCalled();
    expect(refused.reads[0]?.options).toEqual({ fresh: true });
  });

  it("does not reveal configuration or bootstrap failures", async () => {
    const missingWorkspace = await mkdtemp(
      join(tmpdir(), "live-missing-env-"),
    );
    const missingConfig = new TestTerminal([
      { type: "line", value: "LIVE" },
    ]);
    const missingCreateModel = vi.fn();
    await expect(
      runLiveTuiHost({
        terminal: missingConfig,
        cwd: missingWorkspace,
        createModel: missingCreateModel,
      }),
    ).resolves.toEqual({
      status: "configuration_failed",
      exitCode: 1,
    });
    expect(missingCreateModel).not.toHaveBeenCalled();

    const configFailure = new TestTerminal([
      { type: "line", value: "LIVE" },
    ]);
    const secretFailure =
      "api-key-secret headers providerState thinking signature";

    await expect(
      runLiveTuiHost({
        terminal: configFailure,
        loadConfig: async () => {
          throw new Error(secretFailure);
        },
      }),
    ).resolves.toEqual({
      status: "configuration_failed",
      exitCode: 1,
    });
    expect(configFailure.writes.join("\n")).not.toContain(secretFailure);

    const bootstrapFailure = new TestTerminal([
      { type: "line", value: "LIVE" },
    ]);
    await expect(
      runLiveTuiHost({
        terminal: bootstrapFailure,
        loadConfig: async () => TEST_CONFIG,
        createModel: () => {
          throw new Error(secretFailure);
        },
      }),
    ).resolves.toEqual({
      status: "bootstrap_failed",
      exitCode: 1,
    });
    expect(bootstrapFailure.writes.join("\n")).not.toContain(secretFailure);
  });

  it("injects MiniMax through Session, tools, approval, events, and a non-persisting trajectory", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "live-tui-"));
    const terminal = new TestTerminal([
      { type: "line", value: "LIVE" },
      { type: "line", value: "create a file" },
      { type: "line", value: "y" },
      { type: "line", value: "y" },
      { type: "line", value: "exit" },
    ]);
    const requests: ModelRequest[] = [];
    let call = 0;
    const model: ModelAdapter = {
      name: "mock-minimax",
      async complete(request) {
        requests.push(structuredClone(request));
        call += 1;
        if (call === 1) {
          return {
            content: "I will use the controlled writer.",
            toolCalls: [
              {
                id: "provider-tool-id-must-not-render",
                name: "write_file",
                input: {
                  path: "created.txt",
                  mode: "create",
                  content: "created by mocked MiniMax",
                },
              },
            ],
            providerState: {
              kind: "anthropic-content",
              content: [
                {
                  type: "thinking",
                  thinking: "private-thinking-must-not-render",
                  signature: "private-signature-must-not-render",
                },
              ],
            },
          };
        }
        const directive = [...request.messages]
          .reverse()
          .find(
            (message) =>
              message.role === "system" &&
              message.content.startsWith("Core verification requirement"),
          );
        const passed = request.messages.some((message) => {
          if (message.role !== "tool") return false;
          try {
            const result = JSON.parse(message.content) as {
              status?: string;
              freshness?: { fresh?: boolean };
            };
            return result.status === "passed" && result.freshness?.fresh === true;
          } catch {
            return false;
          }
        });
        if (directive && !passed) {
          const line = directive.content
            .split("\n")
            .find((entry) => entry.startsWith("- full: "));
          if (!line) throw new Error("Missing Core full-gate binding.");
          return {
            content: "Running the exact Core-selected verification gate.",
            toolCalls: [
              {
                id: "verification-tool-id-must-not-render",
                name: "run_verification",
                input: JSON.parse(line.slice(line.indexOf("{"))) as unknown,
              },
            ],
          };
        }
        return {
          content: "Created the requested file.",
          toolCalls: [],
          providerState: {
            headers: "private-header-must-not-render",
          },
        };
      },
    };

    await expect(
      runLiveTuiHost({
        terminal,
        cwd: workspace,
        loadConfig: async () => TEST_CONFIG,
        createModel: () => model,
        verificationRunner: passingVerificationRunner,
      }),
    ).resolves.toEqual({ status: "completed", exitCode: 0 });

    expect(requests).toHaveLength(4);
    expect(requests[0]?.tools.map((tool) => tool.name)).toEqual([
      "list_files",
      "read_file",
      "search_code",
      "inspect_workspace_changes",
      "run_command",
      "apply_patch",
      "search_replace",
      "write_file",
      "run_verification",
      "propose_plan",
    ]);
    await expect(
      readFile(join(workspace, "created.txt"), "utf8"),
    ).resolves.toBe("created by mocked MiniMax");

    const output = terminal.writes.join("\n");
    expect(output).toContain("approval requested");
    expect(output).toContain("Approved once.");
    expect(output).toContain("Created the requested file.");
    expect(output).toContain("verification planned");
    expect(output).toContain("verification result");
    for (const secret of [
      TEST_CONFIG.apiKey,
      "provider-tool-id-must-not-render",
      "verification-tool-id-must-not-render",
      "private-thinking-must-not-render",
      "private-signature-must-not-render",
      "private-header-must-not-render",
    ]) {
      expect(output).not.toContain(secret);
    }
    await expect(
      readFile(join(workspace, "trajectories", "live-minimax.jsonl"), "utf8"),
    ).rejects.toThrow();
  });

  it("propagates Ctrl+C into the live model and settles as cancelled", async () => {
    const terminal = new TestTerminal([
      { type: "line", value: "LIVE" },
      { type: "line", value: "wait for cancellation" },
      { type: "line", value: "exit" },
    ]);
    let observedAbort = false;
    const model: ModelAdapter = {
      name: "mock-cancellable-minimax",
      async complete(
        _request: ModelRequest,
        options: ModelCallOptions = {},
      ) {
        queueMicrotask(() => terminal.interrupt());
        await new Promise<void>((resolve) => {
          if (options.signal?.aborted) {
            observedAbort = true;
            resolve();
            return;
          }
          options.signal?.addEventListener(
            "abort",
            () => {
              observedAbort = true;
              resolve();
            },
            { once: true },
          );
        });
        throw new Error("cancelled-provider-secret");
      },
    };

    await expect(
      runLiveTuiHost({
        terminal,
        loadConfig: async () => TEST_CONFIG,
        createModel: () => model,
      }),
    ).resolves.toEqual({ status: "completed", exitCode: 0 });

    expect(observedAbort).toBe(true);
    expect(terminal.writes).toContain("Interrupt requested.");
    expect(terminal.writes).toContain("Task interrupted.");
    expect(terminal.writes.join("\n")).not.toContain(
      "cancelled-provider-secret",
    );
  });
});
