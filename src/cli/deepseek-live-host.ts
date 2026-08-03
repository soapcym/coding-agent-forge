import { resolve } from "node:path";

import { AgentLoop } from "../agent/agent-loop.js";
import { createPlanCoordinator } from "../planning/coordinator.js";
import {
  assertDeepSeekResponsesConfig,
  type DeepSeekResponsesConfig,
} from "../config/deepseek-responses-config.js";
import { loadDeepSeekResponsesConfigFromEnvFile } from "../config/deepseek-responses-env-file.js";
import { DeepSeekResponsesModel } from "../models/deepseek-responses-model.js";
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

export const DEEPSEEK_LIVE_TUI_WARNING_LINES = [
  "LIVE DEEPSEEK RESPONSES MODE",
  "This command will make real DeepSeek V4 Flash requests that may incur charges.",
  "Your task text, selected conversation context, function definitions, and function outputs may be sent to https://api.deepseek.com.",
  "Controlled tools can inspect or change this workspace; write-capable calls still require one-call approval.",
  "Raw reasoning, Responses continuation items, request headers, and API keys stay in Host memory and are not written to checkpoints, terminal output, trajectories, or logs.",
  "DeepSeek server-side web_search is not enabled by this host.",
] as const;

export type DeepSeekLiveTuiHostStatus =
  | "completed"
  | "not_interactive"
  | "confirmation_refused"
  | "configuration_failed"
  | "bootstrap_failed";

export interface DeepSeekLiveTuiHostResult {
  status: DeepSeekLiveTuiHostStatus;
  exitCode: 0 | 1;
}

export interface DeepSeekLiveTuiHostOptions {
  terminal: CliTerminal;
  cwd?: string;
  envFilePath?: string;
  loadConfig?: (envFilePath: string) => Promise<DeepSeekResponsesConfig>;
  createModel?: (config: DeepSeekResponsesConfig) => ModelAdapter;
  /** Deterministic Host-only test seam; production uses the isolated runner. */
  verificationRunner?: VerificationProcessRunner;
}

class DiscardDeepSeekLiveTrajectorySink implements TrajectorySink {
  async append(): Promise<void> {
    // Live task/model/tool data and provider continuation are not persisted.
  }
}

export async function runDeepSeekLiveTuiHost(
  options: DeepSeekLiveTuiHostOptions,
): Promise<DeepSeekLiveTuiHostResult> {
  const terminal = options.terminal;
  const cwd = resolve(options.cwd ?? process.cwd());
  const envFilePath = resolve(cwd, options.envFilePath ?? ".env");
  const loadConfig =
    options.loadConfig ?? loadDeepSeekResponsesConfigFromEnvFile;
  const createModel =
    options.createModel ??
    ((config: DeepSeekResponsesConfig) =>
      new DeepSeekResponsesModel(config));

  for (const line of DEEPSEEK_LIVE_TUI_WARNING_LINES) {
    terminal.write(line);
  }
  if (terminal.interactive !== true) {
    terminal.write(
      "Live DeepSeek startup denied: both stdin and stdout must be interactive TTYs.",
    );
    terminal.close();
    return { status: "not_interactive", exitCode: 1 };
  }

  let confirmation;
  try {
    confirmation = await terminal.read(
      'Type "DEEPSEEK LIVE" to accept the disclosure and start: ',
      { fresh: true },
    );
  } catch {
    terminal.write("Live DeepSeek startup denied.");
    terminal.close();
    return { status: "confirmation_refused", exitCode: 1 };
  }
  if (
    confirmation.type !== "line" ||
    confirmation.value.trim() !== "DEEPSEEK LIVE"
  ) {
    terminal.write("Live DeepSeek startup denied.");
    terminal.close();
    return { status: "confirmation_refused", exitCode: 1 };
  }

  let config: DeepSeekResponsesConfig;
  try {
    config = await loadConfig(envFilePath);
    assertDeepSeekResponsesConfig(config);
  } catch {
    terminal.write(
      "Live DeepSeek configuration is missing or invalid. Check the project-root .env file.",
    );
    terminal.close();
    return { status: "configuration_failed", exitCode: 1 };
  }

  try {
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
      createModel(config),
      tools,
      new DiscardDeepSeekLiveTrajectorySink(),
      {
        cwd,
        verificationCoordinator,
        projectContext,
        planCoordinator,
      },
    );
    const runner = createAgentSessionRunner(new AgentSession(agent));
    terminal.write(
      "Live DeepSeek host initialized. Provider requests begin only when you submit a task.",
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
    terminal.write("Live DeepSeek host initialization failed safely.");
    terminal.close();
    return { status: "bootstrap_failed", exitCode: 1 };
  }
}
