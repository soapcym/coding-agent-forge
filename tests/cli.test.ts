import { describe, expect, it, vi } from "vitest";
import { PassThrough, Writable } from "node:stream";

import { AgentLoop } from "../src/agent/agent-loop.js";
import {
  createAgentLoopRunner,
  createAgentSessionRunner,
  createOfflineAgentRunner,
} from "../src/cli/agent-runner.js";
import { ReadlineTerminal } from "../src/cli/readline-terminal.js";
import { runInteractiveCli, writeAgentResult } from "../src/cli/repl.js";
import type { CliEventRenderer } from "../src/cli/event-renderer.js";
import type {
  CliAgentRunner,
  CliReadResult,
  CliTerminal,
} from "../src/cli/types.js";
import type { AgentResult } from "../src/core/types.js";
import { FakeModel } from "../src/models/fake-model.js";
import { AgentSession } from "../src/session/agent-session.js";
import { echoTool } from "../src/tools/echo-tool.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import type { Tool } from "../src/tools/tool.js";
import { InMemoryTrajectorySink } from "../src/trajectory/trajectory.js";

class FakeTerminal implements CliTerminal {
  readonly interactive: boolean;
  readonly writes: string[] = [];
  readonly prompts: string[] = [];
  clearCount = 0;
  closeCount = 0;
  private interruptHandler: (() => void) | undefined;

  constructor(
    private readonly inputs: CliReadResult[],
    options: { interactive?: boolean } = {},
  ) {
    this.interactive = options.interactive ?? false;
  }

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

  it("removes writable drain listeners when renderer backpressure is cancelled", async () => {
    const input = new PassThrough();
    let finishWrite: (() => void) | undefined;
    const output = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, callback) {
        finishWrite = callback;
      },
    }) as Writable & { isTTY?: boolean };
    const terminal = new ReadlineTerminal({
      input,
      output,
      terminal: false,
    });
    const controller = new AbortController();

    expect(terminal.write("blocked output")).toBe(false);
    const waiting = terminal.waitForDrain(controller.signal);
    expect(output.listenerCount("drain")).toBe(1);
    expect(output.listenerCount("close")).toBe(1);
    expect(output.listenerCount("error")).toBe(1);
    controller.abort(new Error("renderer abandoned"));

    await expect(waiting).rejects.toThrow("renderer abandoned");
    expect(output.listenerCount("drain")).toBe(0);
    expect(output.listenerCount("close")).toBe(0);
    expect(output.listenerCount("error")).toBe(0);
    finishWrite?.();
    terminal.close();
    input.destroy();
    output.destroy();
  });

  it("requires both TTY ends and discards lines buffered before an approval prompt", async () => {
    const input = new PassThrough() as PassThrough & { isTTY?: boolean };
    const output = new PassThrough() as PassThrough & { isTTY?: boolean };
    input.isTTY = true;
    output.isTTY = true;
    const terminal = new ReadlineTerminal({
      input,
      output,
      terminal: true,
    });
    expect(terminal.interactive).toBe(true);

    const task = terminal.read("agent> ");
    input.write("task\ny\n");
    await expect(task).resolves.toEqual({ type: "line", value: "task" });
    await new Promise<void>((resolve) => setImmediate(resolve));

    const approval = terminal.read("Approve once? [y/N] ", {
      fresh: true,
    });
    input.write("yes\n");
    await expect(approval).resolves.toEqual({
      type: "line",
      value: "yes",
    });
    terminal.close();

    const pipedInput = new PassThrough() as PassThrough & { isTTY?: boolean };
    const ttyOutput = new PassThrough() as PassThrough & { isTTY?: boolean };
    pipedInput.isTTY = false;
    ttyOutput.isTTY = true;
    const piped = new ReadlineTerminal({
      input: pipedInput,
      output: ttyOutput,
      terminal: true,
    });
    expect(piped.interactive).toBe(false);
    piped.close();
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

  it("shows the offline coding toolchain and its approval/concurrency policy", async () => {
    const terminal = new FakeTerminal([
      { type: "line", value: "tools" },
      { type: "line", value: "exit" },
    ]);
    const runner = createOfflineAgentRunner();

    expect(runner.describeTools?.()).toHaveLength(9);
    expect(runner.recoveryCandidate).toEqual(expect.any(Function));
    expect(runner.resume).toEqual(expect.any(Function));

    await runInteractiveCli({
      runner,
      terminal,
      showBanner: false,
    });

    const rendered = terminal.writes.join("\n");
    expect(rendered).toContain("Registered tools:");
    expect(rendered).toContain(
      "list_files; read_only=true; concurrent_safe=true; permission=allow",
    );
    expect(rendered).toContain(
      "inspect_workspace_changes; read_only=true; concurrent_safe=true; permission=allow",
    );
    expect(rendered).toContain(
      "run_command; read_only=true; concurrent_safe=true; permission=allow",
    );
    expect(rendered).toContain(
      "apply_patch; read_only=false; concurrent_safe=false; permission=ask",
    );
    expect(rendered).toContain(
      "search_replace; read_only=false; concurrent_safe=false; permission=ask",
    );
    expect(rendered).toContain(
      "write_file; read_only=false; concurrent_safe=false; permission=ask",
    );
    expect(rendered).toContain(
      "run_verification; read_only=false; concurrent_safe=false; permission=ask",
    );
  });

  it("bounds and terminal-escapes tool descriptions from an injected runner", async () => {
    const terminal = new FakeTerminal([
      { type: "line", value: "/tools" },
      { type: "line", value: "exit" },
    ]);
    const runner: CliAgentRunner = {
      async run() {
        return result();
      },
      describeTools: () =>
        Array.from({ length: 70 }, (_, index) => ({
          definition: {
            name:
              index === 0
                ? "unsafe\u001b[2J\u202e"
                : `tool-${index}`,
            description: "",
            inputSchema: {},
          },
          safety: {
            readOnly: true,
            concurrentSafe: true,
            permission: "allow" as const,
            reason:
              index === 0
                ? "api_key=display-secret\u2028"
                : "bounded_read",
          },
        })),
    };

    await runInteractiveCli({ runner, terminal, showBanner: false });

    const rendered = terminal.writes.join("\n");
    expect(rendered).toContain("\\u{001b}[2J\\u{202e}");
    expect(rendered).toContain("api_key= [REDACTED]\\u{2028}");
    expect(rendered).toContain("[6 additional tools omitted]");
    expect(rendered).not.toContain("display-secret");
    expect(rendered).not.toContain("\u001b");
    expect(rendered).not.toContain("\u202e");
    expect(rendered).not.toContain("tool-69");
  });

  it("enforces the final byte limit after terminal escaping expands text", async () => {
    const terminal = new FakeTerminal([
      { type: "line", value: "tools" },
      { type: "line", value: "exit" },
    ]);
    const runner: CliAgentRunner = {
      async run() {
        return result();
      },
      describeTools: () => [
        {
          definition: {
            name: "expanded",
            description: "",
            inputSchema: {},
          },
          safety: {
            readOnly: true,
            concurrentSafe: true,
            permission: "allow",
            reason: "\u202e".repeat(32 * 1024),
          },
        },
      ],
    };

    await runInteractiveCli({ runner, terminal, showBanner: false });

    const toolOutput = terminal.writes[0] ?? "";
    expect(Buffer.byteLength(toolOutput, "utf8")).toBeLessThanOrEqual(
      32 * 1024,
    );
    expect(toolOutput).toContain("[tool description output truncated]");
    expect(toolOutput).not.toContain("\u202e");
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

  it("streams shared Session events and removes the presentation subscription after the task", async () => {
    const model = new FakeModel(
      [
        {
          content: "checking with a tool",
          toolCalls: [
            {
              id: "provider-controlled-id",
              name: "echo",
              input: { text: "private tool output" },
            },
          ],
        },
        { content: "streamed offline answer", toolCalls: [] },
        { content: "later answer", toolCalls: [] },
      ],
      { repeatLastResponse: true },
    );
    const session = new AgentSession(
      new AgentLoop(
        model,
        new ToolRegistry([echoTool]),
        new InMemoryTrajectorySink(),
      ),
      {
        sessionIdFactory: () => "stream-session",
        runIdFactory: () => "stream-run",
        nowFactory: () => new Date("2026-07-28T00:00:00.000Z"),
      },
    );
    const terminal = new FakeTerminal([
      { type: "line", value: "stream this" },
      { type: "line", value: "exit" },
    ]);

    await runInteractiveCli({
      runner: createAgentSessionRunner(session),
      terminal,
      showBanner: false,
    });

    expect(terminal.writes).toContain(
      "[event 0] run started; context_messages=0",
    );
    expect(terminal.writes).toContain(
      "[event 5] tool requested; id=tool-1-1; name=echo",
    );
    expect(terminal.writes).toContain(
      "[event 6] tool succeeded; id=tool-1-1; name=echo",
    );
    expect(terminal.writes).toContain(
      "[event 9] assistant: streamed offline answer",
    );
    expect(terminal.writes).toContain(
      "[event 11] run completed; stop_reason=completed; steps=2",
    );
    expect(terminal.writes).toContain(
      "Final answer: streamed offline answer",
    );
    expect(terminal.writes.join("\n")).not.toContain("private tool output");
    expect(terminal.writes.join("\n")).not.toContain("provider-controlled-id");

    const writesAfterCli = terminal.writes.length;
    await session.run("run after the CLI unsubscribed");
    expect(terminal.writes).toHaveLength(writesAfterCli);
  });

  it("keeps Session results unchanged when an injected renderer fails", async () => {
    const model = new FakeModel([
      { content: "committed answer", toolCalls: [] },
    ]);
    const session = new AgentSession(
      new AgentLoop(
        model,
        new ToolRegistry(),
        new InMemoryTrajectorySink(),
      ),
    );
    const terminal = new FakeTerminal([
      { type: "line", value: "complete despite renderer" },
      { type: "line", value: "exit" },
    ]);
    const failingRenderer: CliEventRenderer = {
      enqueue() {
        throw new Error("renderer failure");
      },
      async flush() {
        throw new Error("renderer flush failure");
      },
      async close() {
        throw new Error("renderer close failure");
      },
    };

    await runInteractiveCli({
      runner: createAgentSessionRunner(session),
      terminal,
      showBanner: false,
      createEventRenderer: () => failingRenderer,
    });

    expect(session.snapshot().messages.at(-1)).toMatchObject({
      role: "assistant",
      content: "committed answer",
    });
    expect(terminal.writes).toContain("Final answer: committed answer");
    expect(terminal.writes.at(-1)).toBe("Goodbye.");
  });

  it("falls back to the bounded result summary when an event source omits a terminal event", async () => {
    const terminal = new FakeTerminal([
      { type: "line", value: "compatibility task" },
      { type: "line", value: "exit" },
    ]);
    const runner: CliAgentRunner = {
      async run() {
        return result({ finalAnswer: "compatibility answer" });
      },
      subscribe() {
        return () => undefined;
      },
    };

    await runInteractiveCli({ runner, terminal, showBanner: false });

    expect(terminal.writes).toContain(
      "Final answer: compatibility answer",
    );
    expect(terminal.writes).toContain("Status: completed");
  });

  it("does not wait indefinitely for renderer flush or close", async () => {
    const terminal = new FakeTerminal([
      { type: "line", value: "bounded renderer lifecycle" },
      { type: "line", value: "exit" },
    ]);
    const renderer: CliEventRenderer = {
      enqueue() {},
      async flush() {
        return new Promise<void>(() => undefined);
      },
      async close() {
        return new Promise<void>(() => undefined);
      },
      abandon: vi.fn(),
    };
    const runner: CliAgentRunner = {
      async run() {
        return result({ finalAnswer: "safe result" });
      },
      subscribe() {
        return () => undefined;
      },
    };

    await runInteractiveCli({
      runner,
      terminal,
      showBanner: false,
      rendererFlushTimeoutMs: 1,
      createEventRenderer: () => renderer,
    });

    expect(renderer.abandon).toHaveBeenCalledOnce();
    expect(terminal.writes).toContain("Final answer: safe result");
    expect(terminal.writes.at(-1)).toBe("Goodbye.");
  });

  it("closes a created renderer when event subscription setup fails", async () => {
    const terminal = new FakeTerminal([
      { type: "line", value: "subscription failure" },
      { type: "line", value: "exit" },
    ]);
    const close = vi.fn(async () => undefined);
    const renderer: CliEventRenderer = {
      enqueue() {},
      async flush() {},
      close,
    };
    const runner: CliAgentRunner = {
      async run() {
        return result({ finalAnswer: "fallback result" });
      },
      subscribe() {
        throw new Error("subscription failed");
      },
    };

    await runInteractiveCli({
      runner,
      terminal,
      showBanner: false,
      createEventRenderer: () => renderer,
    });

    expect(close).toHaveBeenCalledOnce();
    expect(terminal.writes).toContain("Final answer: fallback result");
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

  it("approves only an explicit interactive y/yes response", async () => {
    const decisions: string[] = [];
    const runner: CliAgentRunner = {
      async run(_task, options) {
        const request = {
          requestId: `approval-${decisions.length + 1}`,
          toolName: "write_file",
          callDigest: "a".repeat(64),
          summary: "Request a whole-file write for README.md.",
          reason: "workspace_write",
        };
        const approval = await options.approvalCallback?.(request, {
          signal: options.signal,
        });
        decisions.push(approval?.decision ?? "missing");
        return result();
      },
    };
    const terminal = new FakeTerminal(
      [
        { type: "line", value: "first task" },
        { type: "line", value: "y" },
        { type: "line", value: "second task" },
        { type: "line", value: "anything else" },
        { type: "line", value: "exit" },
      ],
      { interactive: true },
    );

    await runInteractiveCli({ runner, terminal, showBanner: false });

    expect(decisions).toEqual(["approved", "denied"]);
    expect(terminal.writes).toContain("Approval required: write_file");
    expect(terminal.writes).toContain("Approved once.");
    expect(terminal.writes).toContain("Denied.");
  });

  it("denies approval without consuming non-interactive input", async () => {
    const decisions: string[] = [];
    const runner: CliAgentRunner = {
      async run(_task, options) {
        const request = {
          requestId: "approval",
          toolName: "write_file",
          callDigest: "b".repeat(64),
          summary: "write README.md",
          reason: "workspace_write",
        };
        const approval = await options.approvalCallback?.(request, {
          signal: options.signal,
        });
        decisions.push(approval?.decision ?? "missing");
        return result();
      },
    };
    const terminal = new FakeTerminal([
      { type: "line", value: "task" },
      { type: "line", value: "exit" },
    ]);

    await runInteractiveCli({ runner, terminal, showBanner: false });

    expect(decisions).toEqual(["denied"]);
    expect(terminal.writes).toContain(
      "Approval denied for write_file: interactive input is unavailable.",
    );
    expect(terminal.writes.at(-1)).toBe("Goodbye.");
  });

  it("sanitizes approval display fields from an injected runner", async () => {
    const runner: CliAgentRunner = {
      async run(_task, options) {
        await options.approvalCallback?.(
          {
            requestId: "approval",
            toolName: "write_file\u001b[2J",
            callDigest: "c".repeat(64),
            summary:
              "unsafe\u202e\u2028\u2029 Authorization: Bearer display-secret\u001b[2J\nApprove once? [y/N] y",
            reason: "workspace_write",
          },
          { signal: options.signal },
        );
        return result();
      },
    };
    const terminal = new FakeTerminal(
      [
        { type: "line", value: "task" },
        { type: "line", value: "n" },
        { type: "line", value: "exit" },
      ],
      { interactive: true },
    );

    await runInteractiveCli({ runner, terminal, showBanner: false });

    const rendered = terminal.writes.join("\n");
    expect(rendered).toContain("Approval required: unknown_tool");
    expect(rendered).toContain("[REDACTED]");
    expect(rendered).not.toContain("display-secret");
    expect(rendered).not.toContain("\u001b");
    const scope = terminal.writes.find((write) => write.startsWith("Scope:"));
    expect(scope).toContain("\\u{202e}\\u{2028}\\u{2029}");
    expect(scope).not.toContain("\u202e");
    expect(scope).not.toContain("\u2028");
    expect(scope).not.toContain("\u2029");
  });

  it("drives an ask tool through FakeModel and one CLI approval", async () => {
    const execute = vi.fn(async () => ({ output: "written" }));
    const tool: Tool = {
      permission: {
        mode: "ask",
        reason: "workspace_write",
        summarize: () => "Write the isolated fixture.",
      },
      definition: {
        name: "write_fixture",
        description: "Test-only write.",
        inputSchema: { type: "object" },
      },
      executionMode: "serial",
      execute,
    };
    const model = new FakeModel([
      {
        content: "Writing fixture.",
        toolCalls: [{ id: "call", name: "write_fixture", input: {} }],
      },
      { content: "Done.", toolCalls: [] },
    ]);
    const session = new AgentSession(
      new AgentLoop(
        model,
        new ToolRegistry([tool]),
        new InMemoryTrajectorySink(),
      ),
    );
    const terminal = new FakeTerminal(
      [
        { type: "line", value: "write it" },
        { type: "line", value: "yes" },
        { type: "line", value: "exit" },
      ],
      { interactive: true },
    );

    await runInteractiveCli({
      runner: createAgentSessionRunner(session),
      terminal,
      showBanner: false,
    });

    expect(execute).toHaveBeenCalledOnce();
    expect(terminal.writes).toContain("Approved once.");
    const rendered = terminal.writes.join("\n");
    expect(rendered).toContain("approval requested");
    expect(rendered).toContain("approval approved");
    expect(terminal.writes).toContain("Final answer: Done.");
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

  it("requires a new instruction and explicit confirmation for process-local recovery", async () => {
    const resume = vi.fn(async (_task: string) =>
      result({ runId: "new-recovery-run", finalAnswer: "recovered" }),
    );
    const runner: CliAgentRunner = {
      run: vi.fn(),
      recoveryCandidate: () => ({
        sourceRunId: "cancelled-run",
        stopReason: "cancelled",
        createdAt: "2026-07-29T00:00:00.000Z",
        requiresConfirmation: true,
        requiresFreshApproval: true,
        requiresRevalidation: true,
        stateMayHaveChanged: true,
        replaysToolCalls: false,
        persistence: "process_local",
      }),
      resume,
    };
    const terminal = new FakeTerminal([
      { type: "line", value: "resume" },
      { type: "line", value: "Re-read current state and continue safely." },
      { type: "line", value: "yes" },
      { type: "line", value: "exit" },
    ]);

    await runInteractiveCli({ runner, terminal, showBanner: false });

    expect(runner.run).not.toHaveBeenCalled();
    expect(resume).toHaveBeenCalledWith(
      "Re-read current state and continue safely.",
      expect.objectContaining({
        sourceRunId: "cancelled-run",
        confirmed: true,
        signal: expect.any(AbortSignal),
        approvalCallback: expect.any(Function),
      }),
    );
    expect(terminal.writes).toContain(
      "Recovery is process-local, starts a new run, requires fresh approvals and current-state revalidation, and never replays old tool calls. Prior side effects may already exist.",
    );
    expect(terminal.writes).toContain("Run ID: new-recovery-run");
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

  it("does not label a non-cancelled settlement as cancelled after Ctrl+C", async () => {
    const terminal = new FakeTerminal([
      { type: "line", value: "Race task" },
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
                    status: "completed",
                    stopReason: "completed",
                    finalAnswer: "settled before cancellation",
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

    expect(terminal.writes).toContain(
      "Cancellation was requested, but the runner settled with a non-cancelled result.",
    );
    expect(terminal.writes).toContain("Status: completed");
    expect(terminal.writes).not.toContain("Task interrupted.");
  });

  it("propagates Ctrl+C through streamed state and an active approval wait", async () => {
    class ApprovalWaitTerminal implements CliTerminal {
      readonly interactive = true;
      readonly writes: string[] = [];
      readonly prompts: string[] = [];
      private interruptHandler: (() => void) | undefined;
      private reads = 0;

      async read(
        prompt: string,
        options: { signal?: AbortSignal } = {},
      ): Promise<CliReadResult> {
        this.prompts.push(prompt);
        this.reads += 1;
        if (this.reads === 1) {
          return { type: "line", value: "write after approval" };
        }
        if (prompt.startsWith("Approve once?")) {
          return new Promise((_resolve, reject) => {
            options.signal?.addEventListener(
              "abort",
              () => reject(options.signal?.reason),
              { once: true },
            );
          });
        }
        return { type: "line", value: "exit" };
      }

      write(text: string): void {
        this.writes.push(text);
      }

      clear(): void {}
      close(): void {}

      setInterruptHandler(handler: (() => void) | undefined): void {
        this.interruptHandler = handler;
      }

      interrupt(): void {
        this.interruptHandler?.();
      }
    }

    const execute = vi.fn(async () => ({ output: "must not run" }));
    const tool: Tool = {
      permission: {
        mode: "ask",
        reason: "workspace_write",
        summarize: () => "Write the fixture.",
      },
      definition: {
        name: "write_fixture",
        description: "Test-only write.",
        inputSchema: { type: "object" },
      },
      executionMode: "serial",
      execute,
    };
    const session = new AgentSession(
      new AgentLoop(
        new FakeModel([
          {
            content: "Waiting.",
            toolCalls: [
              { id: "write-1", name: "write_fixture", input: {} },
            ],
          },
        ]),
        new ToolRegistry([tool]),
        new InMemoryTrajectorySink(),
      ),
      {
        sessionIdFactory: () => "approval-cancel-session",
        runIdFactory: () => "approval-cancel-run",
      },
    );
    const terminal = new ApprovalWaitTerminal();
    const running = runInteractiveCli({
      runner: createAgentSessionRunner(session),
      terminal,
      showBanner: false,
    });
    await vi.waitFor(() =>
      expect(terminal.prompts).toContain("Approve once? [y/N] "),
    );
    terminal.interrupt();
    await running;

    expect(execute).not.toHaveBeenCalled();
    expect(terminal.writes).toContain("Interrupt requested.");
    expect(terminal.writes).toContain("Task interrupted.");
    expect(terminal.writes.join("\n")).toContain(
      "task state; state=waiting_approval",
    );
    expect(terminal.writes.join("\n")).toContain(
      "task state; state=cancelling",
    );
    expect(terminal.writes.join("\n")).toContain(
      "task state; state=cancelled",
    );
    expect(terminal.writes.join("\n")).toContain(
      "recovery available",
    );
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

  it("sanitizes plain and JSON result summaries without exposing raw model controls or credentials", () => {
    const malicious = result({
      runId: "run\u001b[2J\u200f-id",
      finalAnswer: "Authorization: Bearer SUPERSECRET\n\u009b31mforged",
    });
    const plainTerminal = new FakeTerminal([]);
    const jsonTerminal = new FakeTerminal([]);

    writeAgentResult(malicious, plainTerminal);
    writeAgentResult(malicious, jsonTerminal, "json");

    const plain = plainTerminal.writes.join("\n");
    expect(plain).not.toContain("SUPERSECRET");
    expect(plain).not.toContain("\u001b");
    expect(plain).not.toContain("\u009b");
    expect(plain).toContain("\\u{001b}[2J\\u{200f}-id");

    expect(jsonTerminal.writes).toHaveLength(1);
    const parsed = JSON.parse(jsonTerminal.writes[0] ?? "") as {
      type: string;
      finalAnswer: string;
      finalAnswerRedacted: boolean;
      runId: string;
    };
    expect(parsed.type).toBe("result_summary");
    expect(parsed.finalAnswer).not.toContain("SUPERSECRET");
    expect(parsed.finalAnswer).toContain("\\u{000a}\\u{009b}31mforged");
    expect(parsed.finalAnswerRedacted).toBe(true);
    expect(parsed.runId).toBe("run\\u{001b}[2J\\u{200f}-id");
  });
});
