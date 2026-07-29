import type { AgentResult } from "../core/types.js";
import { sanitizeAgentEventText } from "../session/events.js";
import {
  BufferedAgentEventRenderer,
  escapeUnsafeTerminalCodePoints,
  type CliEventOutputMode,
  type CliEventRenderer,
} from "./event-renderer.js";
import type {
  ApprovalCallback,
  ApprovalRequest,
} from "../approval/approval.js";
import { sanitizeApprovalSummary } from "../approval/approval.js";
import type { CliAgentRunner, CliTerminal } from "./types.js";

const DEFAULT_PROMPT = "agent> ";
const DEFAULT_RENDERER_FLUSH_TIMEOUT_MS = 100;
const MAX_DISPLAYED_TOOLS = 64;
const MAX_TOOL_DESCRIPTION_OUTPUT_BYTES = 32 * 1024;
const TOOL_DESCRIPTION_TRUNCATED =
  "\n[tool description output truncated]";
const HELP_TEXT = [
  "Commands:",
  "  help, /help       Show this help.",
  "  tools, /tools     Show registered tools and safety policy.",
  "  exit, quit        Exit the CLI.",
  "  clear             Clear the terminal.",
  "  new, reset        Reset only this REPL's in-memory runner state.",
  "  resume            Review a process-local cancelled-run candidate.",
  "",
  "Any other non-blank text is sent to the injected agent runner.",
  "Live model access is disabled unless a host explicitly injects a live runner.",
].join("\n");

export interface InteractiveCliOptions {
  runner: CliAgentRunner;
  terminal: CliTerminal;
  prompt?: string;
  showBanner?: boolean;
  eventOutputMode?: CliEventOutputMode;
  rendererFlushTimeoutMs?: number;
  createEventRenderer?: (
    terminal: Pick<CliTerminal, "write" | "waitForDrain">,
    mode: CliEventOutputMode,
  ) => CliEventRenderer;
}

export async function runInteractiveCli(
  options: InteractiveCliOptions,
): Promise<void> {
  const prompt = options.prompt ?? DEFAULT_PROMPT;
  const showBanner = options.showBanner ?? true;
  const rendererFlushTimeoutMs =
    options.rendererFlushTimeoutMs ?? DEFAULT_RENDERER_FLUSH_TIMEOUT_MS;
  if (
    !Number.isSafeInteger(rendererFlushTimeoutMs) ||
    rendererFlushTimeoutMs < 0
  ) {
    throw new Error("rendererFlushTimeoutMs must be a non-negative integer.");
  }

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
        if (command.name === "resume") {
          const shouldExit = await runRecovery(
            options.runner,
            options.terminal,
            options.eventOutputMode ?? "plain",
            options.createEventRenderer,
            rendererFlushTimeoutMs,
          );
          if (shouldExit) {
            return;
          }
          continue;
        }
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
        options.eventOutputMode ?? "plain",
        options.createEventRenderer,
        rendererFlushTimeoutMs,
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
  | {
      name:
        | "help"
        | "tools"
        | "exit"
        | "quit"
        | "clear"
        | "new"
        | "reset"
        | "resume";
    }
  | { name: "invalid"; message: string };

function parseCommand(input: string): ParsedCommand | undefined {
  const bareCommands = new Set([
    "help",
    "tools",
    "exit",
    "quit",
    "clear",
    "new",
    "reset",
    "resume",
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
    case "tools":
      if (!runner.describeTools) {
        terminal.write("Runner does not expose a tool description.");
        return false;
      }
      try {
        const descriptions = runner.describeTools();
        terminal.write(formatToolDescriptions(descriptions));
      } catch {
        terminal.write("Runner tool description failed.");
      }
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
    case "resume":
      return false;
    case "invalid":
      terminal.write(command.message);
      return false;
  }
}

function formatToolDescriptions(
  descriptions: ReturnType<NonNullable<CliAgentRunner["describeTools"]>>,
): string {
  if (!Array.isArray(descriptions)) {
    throw new Error("Tool descriptions must be an array.");
  }
  if (descriptions.length === 0) {
    return "No tools are registered.";
  }

  const lines = descriptions.slice(0, MAX_DISPLAYED_TOOLS).map((item) => {
    if (
      typeof item?.definition?.name !== "string" ||
      typeof item?.safety?.readOnly !== "boolean" ||
      typeof item.safety.concurrentSafe !== "boolean" ||
      !["allow", "ask", "deny"].includes(item.safety.permission) ||
      typeof item.safety.reason !== "string"
    ) {
      throw new Error("Runner returned an invalid tool description.");
    }
    return [
      `  ${item.definition.name}`,
      `read_only=${item.safety.readOnly}`,
      `concurrent_safe=${item.safety.concurrentSafe}`,
      `permission=${item.safety.permission}`,
      `reason=${item.safety.reason}`,
    ].join("; ");
  });
  if (descriptions.length > MAX_DISPLAYED_TOOLS) {
    lines.push(
      `  [${descriptions.length - MAX_DISPLAYED_TOOLS} additional tools omitted]`,
    );
  }
  const sanitized = sanitizeAgentEventText(
    ["Registered tools:", ...lines].join("\n"),
  );
  const escaped = escapeUnsafeTerminalCodePoints(sanitized.text);
  if (
    !sanitized.truncated &&
    Buffer.byteLength(escaped, "utf8") <= MAX_TOOL_DESCRIPTION_OUTPUT_BYTES
  ) {
    return escaped;
  }
  return `${truncateUtf8(
    escaped,
    MAX_TOOL_DESCRIPTION_OUTPUT_BYTES -
      Buffer.byteLength(TOOL_DESCRIPTION_TRUNCATED, "utf8"),
  )}${TOOL_DESCRIPTION_TRUNCATED}`;
}

function truncateUtf8(value: string, maxBytes: number): string {
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, middle), "utf8") <= maxBytes) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  while (
    low > 0 &&
    low < value.length &&
    value.charCodeAt(low) >= 0xdc00 &&
    value.charCodeAt(low) <= 0xdfff
  ) {
    low -= 1;
  }
  return value.slice(0, low);
}

async function runRecovery(
  runner: CliAgentRunner,
  terminal: CliTerminal,
  eventOutputMode: CliEventOutputMode,
  createEventRenderer: InteractiveCliOptions["createEventRenderer"],
  rendererFlushTimeoutMs: number,
): Promise<boolean> {
  let candidate;
  try {
    candidate = runner.recoveryCandidate?.();
  } catch {
    terminal.write("Recovery candidate could not be inspected safely.");
    return false;
  }
  if (!candidate || !runner.resume) {
    terminal.write("No process-local recovery candidate is available.");
    return false;
  }

  const safeSourceRunId = escapeUnsafeTerminalCodePoints(
    sanitizeAgentEventText(candidate.sourceRunId).text,
  );
  terminal.write(
    `Recovery candidate: cancelled run ${safeSourceRunId}.`,
  );
  terminal.write(
    "Recovery is process-local, starts a new run, requires fresh approvals and current-state revalidation, and never replays old tool calls. Prior side effects may already exist.",
  );
  const instruction = await terminal.read(
    "New recovery instruction (blank cancels): ",
    { fresh: true },
  );
  if (instruction.type === "eof") {
    terminal.write("EOF received. Goodbye.");
    return true;
  }
  if (instruction.type === "interrupt") {
    terminal.write("Recovery cancelled.");
    return false;
  }
  const task = instruction.value.trim();
  if (task.length === 0) {
    terminal.write("Recovery cancelled.");
    return false;
  }
  const confirmation = await terminal.read(
    "Start a new recovery run? [y/N] ",
    { fresh: true },
  );
  if (
    confirmation.type !== "line" ||
    !/^(?:y|yes)$/iu.test(confirmation.value.trim())
  ) {
    terminal.write("Recovery cancelled.");
    return confirmation.type === "eof";
  }

  const recoveryRunner: CliAgentRunner = {
    run(nextTask, options) {
      return runner.resume?.(nextTask, {
        ...options,
        sourceRunId: candidate.sourceRunId,
        confirmed: true,
      }) ?? Promise.reject(new Error("Recovery is unavailable."));
    },
    subscribe: runner.subscribe?.bind(runner),
  };
  return runTask(
    task,
    recoveryRunner,
    terminal,
    eventOutputMode,
    createEventRenderer,
    rendererFlushTimeoutMs,
  );
}

async function runTask(
  task: string,
  runner: CliAgentRunner,
  terminal: CliTerminal,
  eventOutputMode: CliEventOutputMode,
  createEventRenderer:
    | ((
        terminal: Pick<CliTerminal, "write" | "waitForDrain">,
        mode: CliEventOutputMode,
      ) => CliEventRenderer)
    | undefined,
  rendererFlushTimeoutMs: number,
): Promise<boolean> {
  const controller = new AbortController();
  let eventRenderer: CliEventRenderer | undefined;
  let unsubscribe: (() => void) | undefined;
  if (runner.subscribe) {
    try {
      eventRenderer =
        createEventRenderer?.(terminal, eventOutputMode) ??
        new BufferedAgentEventRenderer(terminal, { mode: eventOutputMode });
      unsubscribe = runner.subscribe((event) => {
        try {
          eventRenderer?.enqueue(event);
        } catch {
          // Rendering is an observer only; it cannot fail execution.
        }
      });
    } catch {
      closeRendererDetached(eventRenderer);
      eventRenderer = undefined;
      unsubscribe = undefined;
    }
  }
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
      .then(() =>
        runner.run(task, {
          signal: controller.signal,
          approvalCallback: createCliApprovalCallback(terminal),
        }),
      )
      .then(
        (result) => ({ type: "result" as const, result }),
        () => ({ type: "error" as const }),
      );
    const outcome = await Promise.race([runnerOutcome, forcedExit]);
    const rendererFlushed = await flushRendererWithin(
      eventRenderer,
      rendererFlushTimeoutMs,
    );
    if (!rendererFlushed) {
      try {
        eventRenderer?.abandon?.();
      } catch {
        // Presentation abandonment cannot replace the AgentLoop outcome.
      }
    }

    if (outcome === "forced-exit") {
      // runnerOutcome already has a rejection handler, so a late failure cannot
      // become an unhandled rejection. A second interrupt exits only the UI;
      // the Action 17 live host relies on the provider/tool cooperating with
      // the first AbortSignal, so a non-cooperative runner may still own
      // resources after this process-local boundary returns.
      return true;
    }

    if (interrupted) {
      if (
        outcome.type === "result" &&
        outcome.result.stopReason !== "cancelled"
      ) {
        terminal.write(
          "Cancellation was requested, but the runner settled with a non-cancelled result.",
        );
        writeAgentResult(outcome.result, terminal, eventOutputMode);
        return false;
      }
      terminal.write("Task interrupted.");
      return false;
    }
    if (outcome.type === "error") {
      terminal.write("Agent runner failed.");
      return false;
    }

    writeAgentResult(outcome.result, terminal, eventOutputMode);
    return false;
  } finally {
    try {
      unsubscribe?.();
    } catch {
      // Subscription cleanup is presentation-only and cannot fail the run.
    }
    closeRendererDetached(eventRenderer);
    terminal.setInterruptHandler(undefined);
  }
}

function createCliApprovalCallback(
  terminal: CliTerminal,
): ApprovalCallback {
  return async (
    request: ApprovalRequest,
    options,
  ) => {
    if (terminal.interactive !== true) {
      const toolName = safeApprovalToolName(request.toolName);
      terminal.write(
        `Approval denied for ${toolName}: interactive input is unavailable.`,
      );
      return {
        requestId: request.requestId,
        callDigest: request.callDigest,
        decision: "denied",
      };
    }

    const toolName = safeApprovalToolName(request.toolName);
    const summary = escapeUnsafeTerminalCodePoints(
      sanitizeApprovalSummary(request.summary),
    );
    terminal.write(`Approval required: ${toolName}`);
    terminal.write(`Scope: ${summary}`);
    const input = await terminal.read("Approve once? [y/N] ", {
      signal: options.signal,
      fresh: true,
    });
    const approved =
      input.type === "line" &&
      /^(?:y|yes)$/iu.test(input.value.trim());
    terminal.write(approved ? "Approved once." : "Denied.");
    return {
      requestId: request.requestId,
      callDigest: request.callDigest,
      decision: approved ? "approved" : "denied",
    };
  };
}

function safeApprovalToolName(value: string): string {
  return /^[A-Za-z0-9._-]{1,128}$/u.test(value)
    ? value
    : "unknown_tool";
}

export function writeAgentResult(
  result: AgentResult,
  terminal: Pick<CliTerminal, "write">,
  mode: CliEventOutputMode = "plain",
): void {
  const answer = sanitizeAgentEventText(result.finalAnswer ?? "(none)");
  const safeAnswer = escapeUnsafeTerminalCodePoints(answer.text);
  const safeRunId = escapeUnsafeTerminalCodePoints(
    sanitizeAgentEventText(result.runId).text,
  );
  if (mode === "json") {
    terminal.write(
      JSON.stringify({
        type: "result_summary",
        runId: safeRunId,
        status: result.status,
        stopReason: result.stopReason,
        finalAnswer: safeAnswer,
        finalAnswerTruncated: answer.truncated,
        finalAnswerRedacted: answer.redacted,
        steps: result.steps,
        error: result.error === undefined ? undefined : "AGENT_REPORTED_FAILURE",
      }),
    );
    return;
  }

  terminal.write(`Final answer: ${safeAnswer}`);
  terminal.write(`Status: ${result.status}`);
  terminal.write(`Steps: ${result.steps}`);
  terminal.write(`Run ID: ${safeRunId}`);
  if (result.error !== undefined) {
    terminal.write("Error: Agent reported a failure.");
  }
}

async function flushRendererWithin(
  renderer: CliEventRenderer | undefined,
  timeoutMs: number,
): Promise<boolean> {
  if (!renderer) {
    return true;
  }

  let flush: Promise<void>;
  try {
    flush = Promise.resolve(renderer.flush());
  } catch {
    return false;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
    timer.unref?.();
  });
  try {
    const outcome = await Promise.race([
      flush.then(
        () => "flushed" as const,
        () => "failed" as const,
      ),
      timeout,
    ]);
    return outcome === "flushed";
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function closeRendererDetached(renderer: CliEventRenderer | undefined): void {
  if (!renderer) {
    return;
  }
  try {
    void Promise.resolve(renderer.close()).catch(() => undefined);
  } catch {
    // Renderer cleanup failure cannot replace the AgentLoop outcome.
  }
}
