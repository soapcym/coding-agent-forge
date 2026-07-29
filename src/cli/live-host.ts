import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { parseEnv } from "node:util";

import { AgentLoop } from "../agent/agent-loop.js";
import {
  loadLiveModelConfig,
  type LiveModelConfig,
} from "../config/live-model-config.js";
import { AnthropicCompatibleModel } from "../models/anthropic-compatible-model.js";
import type { ModelAdapter } from "../models/model.js";
import { AgentSession } from "../session/agent-session.js";
import { createInteractiveCodingToolRegistry } from "../tools/coding-toolchain.js";
import type { TrajectorySink } from "../trajectory/trajectory.js";
import { createAgentSessionRunner } from "./agent-runner.js";
import { runInteractiveCli } from "./repl.js";
import type { CliTerminal } from "./types.js";

const MAX_ENV_FILE_BYTES = 64 * 1024;
const LIVE_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "MODEL_ID",
  "MODEL_MAX_TOKENS",
  "SUMMARY_MAX_TOKENS",
  "MODEL_TIMEOUT_MS",
] as const;

export const LIVE_TUI_WARNING_LINES = [
  "LIVE MINIMAX MODE",
  "This command will make real MiniMax model requests that may incur charges.",
  "Your task text, selected conversation context, tool definitions, and tool results may be sent to the configured MiniMax endpoint.",
  "Controlled tools can inspect or change this workspace; write-capable calls still require one-call approval.",
  "No provider state, thinking blocks, request headers, or API keys will be written to terminal output, trajectories, or logs.",
] as const;

export type LiveTuiHostStatus =
  | "completed"
  | "not_interactive"
  | "confirmation_refused"
  | "configuration_failed"
  | "bootstrap_failed";

export interface LiveTuiHostResult {
  status: LiveTuiHostStatus;
  exitCode: 0 | 1;
}

export interface LiveTuiHostOptions {
  terminal: CliTerminal;
  cwd?: string;
  envFilePath?: string;
  loadConfig?: (envFilePath: string) => Promise<LiveModelConfig>;
  createModel?: (config: LiveModelConfig) => ModelAdapter;
}

/**
 * Intentionally records nothing. The live interactive host needs provider
 * continuation state in AgentSession memory, but must not persist it through
 * the AgentLoop trajectory boundary.
 */
class DiscardLiveTrajectorySink implements TrajectorySink {
  async append(): Promise<void> {
    // Deliberately empty.
  }
}

export async function loadLiveModelConfigFromEnvFile(
  envFilePath: string,
): Promise<LiveModelConfig> {
  const handle = await open(
    envFilePath,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
  );
  let bytes: Buffer;
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) {
      throw new Error("The live configuration path must be a regular file.");
    }
    if (metadata.size > MAX_ENV_FILE_BYTES) {
      throw new Error("The live configuration file exceeds its size limit.");
    }
    const buffer = Buffer.alloc(MAX_ENV_FILE_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (bytesRead === 0) {
        break;
      }
      offset += bytesRead;
    }
    if (offset > MAX_ENV_FILE_BYTES) {
      throw new Error("The live configuration file exceeds its size limit.");
    }
    bytes = buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
  const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const parsed = parseEnv(content);
  const liveEnv: NodeJS.ProcessEnv = {};
  for (const key of LIVE_ENV_KEYS) {
    const value = parsed[key];
    if (value !== undefined) {
      liveEnv[key] = value;
    }
  }
  return loadLiveModelConfig(liveEnv);
}

export async function runLiveTuiHost(
  options: LiveTuiHostOptions,
): Promise<LiveTuiHostResult> {
  const terminal = options.terminal;
  const cwd = resolve(options.cwd ?? process.cwd());
  const envFilePath = resolve(cwd, options.envFilePath ?? ".env");
  const loadConfig =
    options.loadConfig ?? loadLiveModelConfigFromEnvFile;
  const createModel =
    options.createModel ??
    ((config: LiveModelConfig) => new AnthropicCompatibleModel(config));

  for (const line of LIVE_TUI_WARNING_LINES) {
    terminal.write(line);
  }

  if (terminal.interactive !== true) {
    terminal.write(
      "Live MiniMax startup denied: both stdin and stdout must be interactive TTYs.",
    );
    terminal.close();
    return { status: "not_interactive", exitCode: 1 };
  }

  let confirmation;
  try {
    confirmation = await terminal.read(
      'Type "LIVE" to accept the disclosure and start: ',
      { fresh: true },
    );
  } catch {
    terminal.write("Live MiniMax startup denied.");
    terminal.close();
    return { status: "confirmation_refused", exitCode: 1 };
  }
  if (
    confirmation.type !== "line" ||
    confirmation.value.trim() !== "LIVE"
  ) {
    terminal.write("Live MiniMax startup denied.");
    terminal.close();
    return { status: "confirmation_refused", exitCode: 1 };
  }

  let config: LiveModelConfig;
  try {
    config = await loadConfig(envFilePath);
  } catch {
    terminal.write(
      "Live MiniMax configuration is missing or invalid. Check the local .env file.",
    );
    terminal.close();
    return { status: "configuration_failed", exitCode: 1 };
  }

  try {
    const model = createModel(config);
    const tools = createInteractiveCodingToolRegistry();
    const agent = new AgentLoop(
      model,
      tools,
      new DiscardLiveTrajectorySink(),
      { cwd },
    );
    const session = new AgentSession(agent);
    const runner = createAgentSessionRunner(session);

    terminal.write(
      "Live MiniMax host initialized. Provider requests begin only when you submit a task.",
    );
    await runInteractiveCli({
      runner: {
        ...runner,
        describeTools: () => tools.descriptions(),
      },
      terminal,
      showBanner: false,
    });
    return { status: "completed", exitCode: 0 };
  } catch {
    terminal.write("Live MiniMax host initialization failed safely.");
    terminal.close();
    return { status: "bootstrap_failed", exitCode: 1 };
  }
}
