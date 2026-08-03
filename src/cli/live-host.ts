import { resolve } from "node:path";

import { AgentLoop } from "../agent/agent-loop.js";
import { createPlanCoordinator } from "../planning/coordinator.js";
import {
  type LiveModelConfig,
} from "../config/live-model-config.js";
export { loadLiveModelConfigFromEnvFile } from "../config/live-model-env-file.js";
import { loadLiveModelConfigFromEnvFile } from "../config/live-model-env-file.js";
import { AnthropicCompatibleModel } from "../models/anthropic-compatible-model.js";
import type { ModelAdapter } from "../models/model.js";
import { AgentSession } from "../session/agent-session.js";
import { createInteractiveCodingToolRegistry } from "../tools/coding-toolchain.js";
import { VerificationCoordinator } from "../verification/coordinator.js";
import type { VerificationProcessRunner } from "../verification/runtime.js";
import type { TrajectorySink } from "../trajectory/trajectory.js";
import { createAgentSessionRunner } from "./agent-runner.js";
import { runInteractiveCli } from "./repl.js";
import type { CliTerminal } from "./types.js";
import { ProjectContextManager } from "../context/project-context.js";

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
  /** Deterministic Host-only test seam; production uses the isolated runner. */
  verificationRunner?: VerificationProcessRunner;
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
    const projectContext = new ProjectContextManager({ cwd });
    const verificationCoordinator = new VerificationCoordinator({
      cwd,
      ...(options.verificationRunner
        ? { runner: options.verificationRunner }
        : {}),
    });
    const tools = createInteractiveCodingToolRegistry({
      verificationCoordinator,
      projectContext,
    });
    const planCoordinator = createPlanCoordinator(tools, verificationCoordinator);
    const agent = new AgentLoop(
      model,
      tools,
      new DiscardLiveTrajectorySink(),
      {
        cwd,
        verificationCoordinator,
        projectContext,
        planCoordinator,
      },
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
