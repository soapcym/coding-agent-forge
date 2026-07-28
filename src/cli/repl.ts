import type { AgentResult } from "../core/types.js";
import type { CliAgentRunner, CliTerminal } from "./types.js";

const DEFAULT_PROMPT = "agent> ";
const HELP_TEXT = [
  "Commands:",
  "  help, /help       Show this help.",
  "  exit, quit        Exit the CLI.",
  "  clear             Clear the terminal.",
  "  new, reset        Reset only this REPL's in-memory runner state.",
  "",
  "Any other non-blank text is sent to the injected agent runner.",
  "Live model access is disabled unless a host explicitly injects a live runner.",
].join("\n");

export interface InteractiveCliOptions {
  runner: CliAgentRunner;
  terminal: CliTerminal;
  prompt?: string;
  showBanner?: boolean;
}

export async function runInteractiveCli(
  options: InteractiveCliOptions,
): Promise<void> {
  const prompt = options.prompt ?? DEFAULT_PROMPT;
  const showBanner = options.showBanner ?? true;

  if (showBanner) {
    options.terminal.write(
      "Coding Agent CLI (offline by default; live model access is disabled).",
    );
    options.terminal.write(
      "This REPL uses a process-local multi-turn AgentSession.",
    );
    options.terminal.write('Type "help" for commands.');
  }

  try {
    while (true) {
      let input;
      try {
        input = await options.terminal.read(prompt);
      } catch {
        options.terminal.write("Input error. Exiting safely.");
        return;
      }

      if (input.type === "eof") {
        options.terminal.write("EOF received. Goodbye.");
        return;
      }

      if (input.type === "interrupt") {
        options.terminal.write("Interrupted. Goodbye.");
        return;
      }

      const task = input.value.trim();
      if (task.length === 0) {
        continue;
      }

      const command = parseCommand(task);
      if (command !== undefined) {
        const shouldExit = await handleCommand(
          command,
          options.runner,
          options.terminal,
        );
        if (shouldExit) {
          return;
        }
        continue;
      }

      const shouldExit = await runTask(
        task,
        options.runner,
        options.terminal,
      );
      if (shouldExit) {
        return;
      }
    }
  } finally {
    options.terminal.setInterruptHandler(undefined);
    options.terminal.close();
  }
}

type ParsedCommand =
  | { name: "help" | "exit" | "quit" | "clear" | "new" | "reset" }
  | { name: "invalid"; message: string };

function parseCommand(input: string): ParsedCommand | undefined {
  const bareCommands = new Set([
    "help",
    "exit",
    "quit",
    "clear",
    "new",
    "reset",
  ]);
  const normalized = input.toLowerCase();

  if (bareCommands.has(normalized)) {
    return { name: normalized as Exclude<ParsedCommand["name"], "invalid"> };
  }

  if (!input.startsWith("/")) {
    const [rawName = "", ...args] = input.split(/\s+/);
    const name = rawName.toLowerCase();
    if (bareCommands.has(name) && args.length > 0) {
      return {
        name: "invalid",
        message: `Command ${name} does not accept arguments.`,
      };
    }
    return undefined;
  }

  const [rawName = "", ...args] = input.slice(1).trim().split(/\s+/);
  const name = rawName.toLowerCase();
  if (!bareCommands.has(name)) {
    return {
      name: "invalid",
      message: `Unknown command: /${rawName || "(empty)"}. Type "help" for usage.`,
    };
  }
  if (args.length > 0) {
    return {
      name: "invalid",
      message: `Command /${name} does not accept arguments.`,
    };
  }

  return { name: name as Exclude<ParsedCommand["name"], "invalid"> };
}

async function handleCommand(
  command: ParsedCommand,
  runner: CliAgentRunner,
  terminal: CliTerminal,
): Promise<boolean> {
  switch (command.name) {
    case "help":
      terminal.write(HELP_TEXT);
      return false;
    case "exit":
    case "quit":
      terminal.write("Goodbye.");
      return true;
    case "clear":
      terminal.clear();
      terminal.write("Terminal cleared.");
      return false;
    case "new":
      try {
        if (!runner.newSession) {
          terminal.write("Runner does not support new sessions.");
          return false;
        }
        await runner.newSession();
        terminal.write("Started a new process-local AgentSession.");
      } catch {
        terminal.write("Runner new-session request failed.");
      }
      return false;
    case "reset":
      try {
        await runner.reset?.();
        terminal.write("Current AgentSession context reset.");
      } catch {
        terminal.write("Runner reset failed.");
      }
      return false;
    case "invalid":
      terminal.write(command.message);
      return false;
  }
}

async function runTask(
  task: string,
  runner: CliAgentRunner,
  terminal: CliTerminal,
): Promise<boolean> {
  const controller = new AbortController();
  let interrupted = false;
  let forceExit: (() => void) | undefined;
  const forcedExit = new Promise<"forced-exit">((resolve) => {
    forceExit = () => resolve("forced-exit");
  });

  terminal.setInterruptHandler(() => {
    if (interrupted) {
      terminal.write("Runner did not stop; exiting CLI.");
      forceExit?.();
      return;
    }
    interrupted = true;
    controller.abort("CLI interrupt");
    terminal.write("Interrupt requested.");
  });

  try {
    const runnerOutcome = Promise.resolve()
      .then(() => runner.run(task, { signal: controller.signal }))
      .then(
        (result) => ({ type: "result" as const, result }),
        () => ({ type: "error" as const }),
      );
    const outcome = await Promise.race([runnerOutcome, forcedExit]);

    if (outcome === "forced-exit") {
      // runnerOutcome already has a rejection handler, so a late failure cannot
      // become an unhandled rejection. The runner may still own resources; a
      // future live host must provide a stronger process/provider cancellation
      // contract before enabling live mode.
      return true;
    }

    if (interrupted) {
      terminal.write("Task interrupted.");
      return false;
    }
    if (outcome.type === "error") {
      terminal.write("Agent runner failed.");
      return false;
    }

    writeAgentResult(outcome.result, terminal);
    return false;
  } finally {
    terminal.setInterruptHandler(undefined);
  }
}

export function writeAgentResult(
  result: AgentResult,
  terminal: Pick<CliTerminal, "write">,
): void {
  terminal.write(`Final answer: ${result.finalAnswer ?? "(none)"}`);
  terminal.write(`Status: ${result.status}`);
  terminal.write(`Steps: ${result.steps}`);
  terminal.write(`Run ID: ${result.runId}`);
  if (result.error !== undefined) {
    terminal.write("Error: Agent reported a failure.");
  }
}
