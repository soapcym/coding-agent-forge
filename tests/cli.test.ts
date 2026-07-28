import { describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";

import { AgentLoop } from "../src/agent/agent-loop.js";
import {
  createAgentLoopRunner,
  createAgentSessionRunner,
} from "../src/cli/agent-runner.js";
import { ReadlineTerminal } from "../src/cli/readline-terminal.js";
import { runInteractiveCli, writeAgentResult } from "../src/cli/repl.js";
import type {
  CliAgentRunner,
  CliReadResult,
  CliTerminal,
} from "../src/cli/types.js";
import type { AgentResult } from "../src/core/types.js";
import { FakeModel } from "../src/models/fake-model.js";
import { AgentSession } from "../src/session/agent-session.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import { InMemoryTrajectorySink } from "../src/trajectory/trajectory.js";

class FakeTerminal implements CliTerminal {
  readonly writes: string[] = [];
  readonly prompts: string[] = [];
  clearCount = 0;
  closeCount = 0;
  private interruptHandler: (() => void) | undefined;

  constructor(private readonly inputs: CliReadResult[]) {}

  async read(prompt: string): Promise<CliReadResult> {
    this.prompts.push(prompt);
    return this.inputs.shift() ?? { type: "eof" };
  }

  write(text: string): void {
    this.writes.push(text);
  }

  clear(): void {
    this.clearCount += 1;
  }

  close(): void {
    this.closeCount += 1;
  }

  setInterruptHandler(handler: (() => void) | undefined): void {
    this.interruptHandler = handler;
  }

  interrupt(): void {
    this.interruptHandler?.();
  }
}

function result(overrides: Partial<AgentResult> = {}): AgentResult {
  return {
    runId: "cli-run",
    status: "completed",
    stopReason: "completed",
    finalAnswer: "Agent answer.",
    messages: [],
    steps: 2,
    usage: {},
    workspaceDiff: {
      status: "unavailable",
      source: "unconfigured",
      filesChanged: 0,
      files: [],
      truncation: { truncated: false, omittedFiles: 0 },
    },
    ...overrides,
  };
}

describe("interactive CLI", () => {
  it("adapts native readline line input and EOF without a real TTY", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let rendered = "";
    output.setEncoding("utf8");
    output.on("data", (chunk: string) => {
      rendered += chunk;
    });
    const terminal = new ReadlineTerminal({
      input,
      output,
      terminal: false,
    });

    const line = terminal.read("agent> ");
    input.write("offline task\n");
    await expect(line).resolves.toEqual({
      type: "line",
      value: "offline task",
    });

    const eof = terminal.read("agent> ");
    input.end();
    await expect(eof).resolves.toEqual({ type: "eof" });
    terminal.close();
    terminal.close();
    await expect(terminal.read("agent> ")).resolves.toEqual({ type: "eof" });
    expect(rendered).toBe("agent> agent> ");
  });

  it("handles help, clear, reset, invalid command arguments, and exit", async () => {
    const terminal = new FakeTerminal([
      { type: "line", value: " " },
      { type: "line", value: "help" },
      { type: "line", value: "clear" },
      { type: "line", value: "reset" },
      { type: "line", value: "new" },
      { type: "line", value: "/help extra" },
      { type: "line", value: "exit now" },
      { type: "line", value: "/missing" },
      { type: "line", value: "quit" },
    ]);
    const runner: CliAgentRunner = {
      run: vi.fn(),
      reset: vi.fn(),
      newSession: vi.fn(),
    };

    await runInteractiveCli({ runner, terminal, showBanner: false });

    expect(runner.run).not.toHaveBeenCalled();
    expect(runner.reset).toHaveBeenCalledOnce();
    expect(runner.newSession).toHaveBeenCalledOnce();
    expect(terminal.clearCount).toBe(1);
    expect(terminal.writes.join("\n")).toContain("Commands:");
    expect(terminal.writes).toContain(
      "Command /help does not accept arguments.",
    );
    expect(terminal.writes).toContain(
      "Command exit does not accept arguments.",
    );
    expect(terminal.writes).toContain(
      'Unknown command: /missing. Type "help" for usage.',
    );
    expect(terminal.writes.at(-1)).toBe("Goodbye.");
    expect(terminal.closeCount).toBe(1);
  });

  it("does not claim a new session when a compatible runner lacks that capability", async () => {
    const terminal = new FakeTerminal([
      { type: "line", value: "new" },
      { type: "line", value: "exit" },
    ]);
    const runner: CliAgentRunner = {
      run: vi.fn(),
      reset: vi.fn(),
    };

    await runInteractiveCli({ runner, terminal, showBanner: false });

    expect(runner.reset).not.toHaveBeenCalled();
    expect(terminal.writes).toContain(
      "Runner does not support new sessions.",
    );
    expect(terminal.writes).not.toContain(
      "Started a new process-local AgentSession.",
    );
  });

  it("uses a Session runner for consecutive tasks and clears context on reset/new", async () => {
    let sessionIndex = 0;
    const model = new FakeModel(
      [{ content: "offline answer", toolCalls: [] }],
      { repeatLastResponse: true },
    );
    const session = new AgentSession(
      new AgentLoop(
        model,
        new ToolRegistry(),
        new InMemoryTrajectorySink(),
      ),
      {
        sessionIdFactory: () => `cli-session-${++sessionIndex}`,
      },
    );
    const originalId = session.id;
    const terminal = new FakeTerminal([
      { type: "line", value: "first" },
      { type: "line", value: "second" },
      { type: "line", value: "reset" },
      { type: "line", value: "after reset" },
      { type: "line", value: "new" },
      { type: "line", value: "after new" },
      { type: "line", value: "exit" },
    ]);

    await runInteractiveCli({
      runner: createAgentSessionRunner(session),
      terminal,
      showBanner: false,
    });

    expect(model.requests[1]?.messages.map((message) => message.content)).toEqual([
      expect.any(String),
      "first",
      "offline answer",
      "second",
    ]);
    expect(model.requests[2]?.messages.map((message) => message.content)).toEqual([
      expect.any(String),
      "after reset",
    ]);
    expect(model.requests[3]?.messages.map((message) => message.content)).toEqual([
      expect.any(String),
      "after new",
    ]);
    expect(session.id).not.toBe(originalId);
    expect(terminal.writes).toContain("Current AgentSession context reset.");
    expect(terminal.writes).toContain(
      "Started a new process-local AgentSession.",
    );
  });

  it("sends ordinary text through an AgentLoop runner backed by FakeModel", async () => {
    const model = new FakeModel([
      {
        content: "Deterministic CLI answer.",
        toolCalls: [],
      },
    ]);
    const agent = new AgentLoop(
      model,
      new ToolRegistry(),
      new InMemoryTrajectorySink(),
      { runIdFactory: () => "fake-cli-run" },
    );
    const terminal = new FakeTerminal([
      { type: "line", value: "Inspect the repository." },
      { type: "line", value: "exit" },
    ]);

    await runInteractiveCli({
      runner: createAgentLoopRunner(agent),
      terminal,
      showBanner: false,
    });

    expect(model.requests[0]?.messages.at(-1)).toEqual({
      role: "user",
      content: "Inspect the repository.",
    });
    expect(terminal.writes).toContain(
      "Final answer: Deterministic CLI answer.",
    );
    expect(terminal.writes).toContain("Status: completed");
    expect(terminal.writes).toContain("Steps: 1");
    expect(terminal.writes).toContain("Run ID: fake-cli-run");
  });

  it("reports EOF and idle interrupt as clean exits", async () => {
    const runner: CliAgentRunner = { run: vi.fn() };
    const eofTerminal = new FakeTerminal([{ type: "eof" }]);
    const interruptTerminal = new FakeTerminal([{ type: "interrupt" }]);

    await runInteractiveCli({
      runner,
      terminal: eofTerminal,
      showBanner: false,
    });
    await runInteractiveCli({
      runner,
      terminal: interruptTerminal,
      showBanner: false,
    });

    expect(eofTerminal.writes).toEqual(["EOF received. Goodbye."]);
    expect(interruptTerminal.writes).toEqual(["Interrupted. Goodbye."]);
  });

  it("aborts the active runner when the terminal interrupts", async () => {
    const terminal = new FakeTerminal([
      { type: "line", value: "Long task" },
      { type: "line", value: "exit" },
    ]);
    const runner: CliAgentRunner = {
      run: vi.fn(
        async (_task, options): Promise<AgentResult> =>
          new Promise((resolve) => {
            options.signal.addEventListener(
              "abort",
              () =>
                resolve(
                  result({
                    status: "cancelled",
                    stopReason: "cancelled",
                    finalAnswer: undefined,
                  }),
                ),
              { once: true },
            );
          }),
      ),
    };

    const running = runInteractiveCli({
      runner,
      terminal,
      showBanner: false,
    });
    await vi.waitFor(() => expect(runner.run).toHaveBeenCalledOnce());
    terminal.interrupt();
    await running;

    expect(terminal.writes).toContain("Interrupt requested.");
    expect(terminal.writes).toContain("Task interrupted.");
    expect(terminal.writes).not.toContain("Status: cancelled");
    expect(terminal.writes.at(-1)).toBe("Goodbye.");
  });

  it("lets a second interrupt exit when a runner ignores cancellation", async () => {
    const terminal = new FakeTerminal([
      { type: "line", value: "Stuck task" },
    ]);
    const runner: CliAgentRunner = {
      run: vi.fn(async () => new Promise<AgentResult>(() => undefined)),
    };

    const running = runInteractiveCli({
      runner,
      terminal,
      showBanner: false,
    });
    await vi.waitFor(() => expect(runner.run).toHaveBeenCalledOnce());
    terminal.interrupt();
    terminal.interrupt();
    await running;

    expect(terminal.writes).toEqual([
      "Interrupt requested.",
      "Runner did not stop; exiting CLI.",
    ]);
    expect(terminal.closeCount).toBe(1);
  });

  it("does not echo task text or exception details when a runner throws", async () => {
    const terminal = new FakeTerminal([
      { type: "line", value: "private prompt text" },
      { type: "line", value: "exit" },
    ]);
    const runner: CliAgentRunner = {
      run: vi.fn(() => {
        throw new Error(
          "private prompt text API_KEY=secret-value /private/path",
        );
      }),
    };

    await runInteractiveCli({ runner, terminal, showBanner: false });

    expect(terminal.writes).toContain("Agent runner failed.");
    expect(terminal.writes.join("\n")).not.toContain("private prompt text");
    expect(terminal.writes.join("\n")).not.toContain("secret-value");
    expect(terminal.writes.join("\n")).not.toContain("/private/path");
  });

  it("prints bounded failure metadata without messages or raw errors", () => {
    const terminal = new FakeTerminal([]);
    writeAgentResult(
      result({
        status: "failed",
        stopReason: "failed",
        finalAnswer: undefined,
        error: "API_KEY=secret-value and prior prompt",
        messages: [{ role: "user", content: "prior prompt" }],
      }),
      terminal,
    );

    expect(terminal.writes).toEqual([
      "Final answer: (none)",
      "Status: failed",
      "Steps: 2",
      "Run ID: cli-run",
      "Error: Agent reported a failure.",
    ]);
  });
});
