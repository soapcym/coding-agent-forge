import {
  access,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AgentLoop } from "../src/agent/agent-loop.js";
import { FakeModel } from "../src/models/fake-model.js";
import {
  ShellRuntime,
  ShellRuntimeError,
  type ShellRunResult,
} from "../src/runtime/shell-runtime.js";
import {
  createRunCommandTool,
  READ_ONLY_COMMAND_POLICY,
  runCommandTool,
  SHELL_TOOL_LIMITS,
} from "../src/tools/shell-tool.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import { InMemoryTrajectorySink } from "../src/trajectory/trajectory.js";

describe("ShellRuntime", () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "studyAI-shell-"));
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it("captures stdout, stderr, and non-zero exit without treating it as a runtime failure", async () => {
    const result = await runNode(
      "process.stdout.write('out'); process.stderr.write('err'); process.exit(7)",
      workspace,
    );

    expect(result).toMatchObject({
      status: "completed",
      exitCode: 7,
      stdout: "out",
      stderr: "err",
      outputTruncated: false,
    });
  });

  it("passes shell metacharacters as literal arguments without invoking a shell", async () => {
    const marker = join(workspace, "must-not-exist");
    const result = await new ShellRuntime().run({
      executable: "/bin/echo",
      args: [`safe; touch ${marker}`],
      cwd: workspace,
      timeoutMs: 1_000,
      maxOutputBytes: 1_024,
    });

    expect(result.stdout).toContain(`safe; touch ${marker}`);
    await expect(access(marker)).rejects.toBeDefined();
  });

  it("caps combined stdout/stderr bytes, including a split UTF-8 sequence", async () => {
    const result = await runNode(
      "process.stdout.write('🙂'.repeat(100)); process.stderr.write('界'.repeat(100));",
      workspace,
      { maxOutputBytes: 126 },
    );

    expect(result.status).toBe("completed");
    expect(result.outputTruncated).toBe(true);
    expect(
      Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr),
    ).toBeLessThanOrEqual(126);
  });

  it("linearly bounds invalid UTF-8 and marks the decoding loss", async () => {
    const result = await runNode(
      "process.stdout.write(Buffer.alloc(4096, 0xff));",
      workspace,
      { maxOutputBytes: 8_192 },
    );

    expect(Buffer.byteLength(result.stdout, "utf8")).toBeLessThanOrEqual(4_096);
    expect(result.outputTruncated).toBe(true);
  });

  it("returns timed_out and signals ordinary descendants in the process group", async () => {
    const started = join(workspace, "descendant-started");
    const terminated = join(workspace, "descendant-terminated");
    const descendant = [
      "const fs = require('node:fs');",
      `process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(terminated)}, 'terminated'); process.exit(0); });`,
      `require('node:fs').writeFileSync(${JSON.stringify(started)}, 'started');`,
      "setInterval(() => {}, 5000);",
    ].join("");
    const parent = [
      "const { spawn } = require('node:child_process');",
      `spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: 'ignore' });`,
      "setTimeout(() => {}, 5000);",
    ].join("");
    const result = await runNode(parent, workspace, { timeoutMs: 3_000 });

    expect(result.status).toBe("timed_out");
    expect(result.exitCode).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await expect(access(started)).resolves.toBeUndefined();
    await expect(access(terminated)).resolves.toBeUndefined();
  });

  it("returns cancelled for both pre-abort and abort after start", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      runNode("setTimeout(() => {}, 5000)", workspace, {
        signal: preAborted.signal,
      }),
    ).resolves.toMatchObject({ status: "cancelled" });

    const controller = new AbortController();
    const pending = runNode("setTimeout(() => {}, 5000)", workspace, {
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).resolves.toMatchObject({ status: "cancelled" });
  });

  it("returns a structured runtime error when process startup fails", async () => {
    await expect(
      new ShellRuntime().run({
        executable: join(workspace, "missing-executable"),
        args: [],
        cwd: workspace,
        timeoutMs: 1_000,
        maxOutputBytes: 1_024,
      }),
    ).rejects.toBeInstanceOf(ShellRuntimeError);
  });

  it("rejects invalid runtime bounds before spawning", async () => {
    await expect(
      new ShellRuntime().run({
        executable: process.execPath,
        args: [],
        cwd: workspace,
        timeoutMs: 0,
        maxOutputBytes: 1,
      }),
    ).rejects.toBeInstanceOf(ShellRuntimeError);
  });
});

describe("run_command exact read-only policy", () => {
  let workspace: string;
  let outside: string;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "studyAI-shell-tool-"));
    outside = await mkdtemp(join(tmpdir(), "studyAI-shell-outside-"));
    await mkdir(join(workspace, "nested"));
    await writeFile(join(workspace, "plain.txt"), "fixture\n", "utf8");
  });

  afterEach(async () => {
    await Promise.all([
      rm(workspace, { recursive: true, force: true }),
      rm(outside, { recursive: true, force: true }),
    ]);
  });

  it("publishes a small explicit policy and runs approved exact variants", async () => {
    expect(READ_ONLY_COMMAND_POLICY).toEqual({
      pwd: {
        executableCandidates: ["/bin/pwd", "/usr/bin/pwd"],
        argumentVariants: [[]],
      },
      ls: {
        executableCandidates: ["/bin/ls", "/usr/bin/ls"],
        argumentVariants: [[], ["-a"], ["-l"], ["-la"]],
      },
    });

    const pwd = await runCommandTool.execute(
      { command: "pwd" },
      { cwd: workspace },
    );
    const ls = await runCommandTool.execute(
      { command: "ls", args: ["-la"] },
      { cwd: workspace },
    );

    expect(JSON.parse(pwd.output)).toMatchObject({
      exitCode: 0,
      stdout: `${await realpath(workspace)}\n`,
      outputTruncated: false,
    });
    expect(JSON.parse(ls.output).stdout).toContain("plain.txt");
  });

  it.each([
    ["rm", ["-rf"]],
    ["npm", ["test"]],
    ["rg", ["--pre=touch outside", "."]],
    ["git", ["branch", "write-ref"]],
    ["ls", ["."]],
    ["ls", ["../outside"]],
    ["ls", ["dir/../../outside"]],
    ["ls", ["--help"]],
    ["pwd", ["extra"]],
    ["__proto__", []],
    ["constructor", []],
  ])("denies command or argument variant %s %j", async (command, args) => {
    await expect(
      runCommandTool.execute({ command, args }, { cwd: workspace }),
    ).rejects.toMatchObject({ code: "COMMAND_DENIED" });
  });

  it("accepts relative and absolute in-workspace cwd", async () => {
    const relativeResult = await runCommandTool.execute(
      { command: "pwd", cwd: "nested" },
      { cwd: workspace },
    );
    const absoluteResult = await runCommandTool.execute(
      { command: "pwd", cwd: join(workspace, "nested") },
      { cwd: workspace },
    );

    expect(JSON.parse(relativeResult.output).stdout.trim()).toBe(
      await realpath(join(workspace, "nested")),
    );
    expect(JSON.parse(absoluteResult.output).stdout.trim()).toBe(
      await realpath(join(workspace, "nested")),
    );
  });

  it("rejects lexical, absolute, and static symlink cwd escapes", async () => {
    await symlink(outside, join(workspace, "outside-link"));

    for (const cwd of ["..", outside, "outside-link"]) {
      await expect(
        runCommandTool.execute({ command: "pwd", cwd }, { cwd: workspace }),
      ).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
    }
  });

  it("returns distinct errors for missing and non-directory cwd", async () => {
    await expect(
      runCommandTool.execute(
        { command: "pwd", cwd: "missing" },
        { cwd: workspace },
      ),
    ).rejects.toMatchObject({ code: "PATH_NOT_FOUND" });
    await expect(
      runCommandTool.execute(
        { command: "pwd", cwd: "plain.txt" },
        { cwd: workspace },
      ),
    ).rejects.toMatchObject({ code: "PATH_NOT_DIRECTORY" });
  });

  it("propagates caller cancellation and maps runtime terminal states to structured codes", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      runCommandTool.execute(
        { command: "pwd" },
        { cwd: workspace, signal: controller.signal },
      ),
    ).rejects.toMatchObject({ code: "COMMAND_CANCELLED" });

    const timedOutTool = createRunCommandTool({
      run: async () => shellResult("timed_out"),
    });
    await expect(
      timedOutTool.execute({ command: "pwd" }, { cwd: workspace }),
    ).rejects.toMatchObject({ code: "COMMAND_TIMEOUT" });

    const failedTool = createRunCommandTool({
      run: async () => {
        throw new ShellRuntimeError("fixture start failure");
      },
    });
    await expect(
      failedTool.execute({ command: "pwd" }, { cwd: workspace }),
    ).rejects.toMatchObject({ code: "COMMAND_START_FAILED" });
  });

  it("hard-bounds the complete serialized output for control and multibyte text", async () => {
    const boundedTool = createRunCommandTool({
      run: async () => ({
        ...shellResult("completed"),
        stdout: "\u0000🙂".repeat(10_000),
        stderr: "界\n".repeat(10_000),
      }),
    });
    const result = await boundedTool.execute(
      {
        command: "pwd",
        maxOutputBytes: SHELL_TOOL_LIMITS.minOutputBytes,
      },
      { cwd: workspace },
    );

    expect(Buffer.byteLength(result.output, "utf8")).toBeLessThanOrEqual(
      SHELL_TOOL_LIMITS.minOutputBytes,
    );
    expect(JSON.parse(result.output).outputTruncated).toBe(true);
  });

  it("returns structured ToolRegistry observations and exposes public limits", async () => {
    const cases: Array<{
      expectedCode: string;
      tool: typeof runCommandTool;
      input: unknown;
      signal?: AbortSignal;
    }> = [
      {
        expectedCode: "COMMAND_DENIED",
        tool: runCommandTool,
        input: { command: "git", args: ["branch", "write-ref"] },
      },
      {
        expectedCode: "COMMAND_TIMEOUT",
        tool: createRunCommandTool({
          run: async () => shellResult("timed_out"),
        }),
        input: { command: "pwd" },
      },
      {
        expectedCode: "COMMAND_CANCELLED",
        tool: createRunCommandTool({
          run: async () => shellResult("cancelled"),
        }),
        input: { command: "pwd" },
      },
      {
        expectedCode: "COMMAND_START_FAILED",
        tool: createRunCommandTool({
          run: async () => {
            throw new ShellRuntimeError("fixture start failure");
          },
        }),
        input: { command: "pwd" },
      },
    ];

    for (const [index, testCase] of cases.entries()) {
      const observation = await new ToolRegistry([testCase.tool]).execute(
        {
          id: `structured-${index}`,
          name: "run_command",
          input: testCase.input,
        },
        { cwd: workspace, signal: testCase.signal },
      );
      expect(observation).toMatchObject({
        ok: false,
        errorCode: testCase.expectedCode,
        output: "",
      });
    }
    expect(runCommandTool.definition.inputSchema).toMatchObject({
      additionalProperties: false,
      properties: {
        timeoutMs: { maximum: SHELL_TOOL_LIMITS.maxTimeoutMs },
        maxOutputBytes: {
          minimum: SHELL_TOOL_LIMITS.minOutputBytes,
          maximum: SHELL_TOOL_LIMITS.maxOutputBytes,
        },
      },
    });
  });

  it("feeds a cancelled command back through AgentLoop as an error tool message", async () => {
    const controller = new AbortController();
    controller.abort();
    const model = new FakeModel([
      {
        content: "Checking.",
        toolCalls: [
          { id: "command-1", name: "run_command", input: { command: "pwd" } },
        ],
      },
      { content: "Cancellation observed.", toolCalls: [] },
    ]);
    const trajectory = new InMemoryTrajectorySink();
    const agent = new AgentLoop(
      model,
      new ToolRegistry([runCommandTool]),
      trajectory,
      { cwd: workspace, runIdFactory: () => "cancelled-command-run" },
    );

    const result = await agent.run("Run a diagnostic.", {
      signal: controller.signal,
    });

    expect(result).toMatchObject({
      status: "completed",
      finalAnswer: "Cancellation observed.",
    });
    expect(model.requests[1]?.messages.at(-1)).toMatchObject({
      role: "tool",
      toolCallId: "command-1",
      isError: true,
      content:
        '{"errorCode":"COMMAND_CANCELLED","error":"Command was cancelled: pwd"}',
    });
    expect(trajectory.steps[0]?.observations[0]).toMatchObject({
      ok: false,
      errorCode: "COMMAND_CANCELLED",
    });
  });

  it("rejects malformed fields and output budgets below the envelope minimum", async () => {
    for (const input of [
      { command: "pwd", extra: true },
      { command: "pwd", timeoutMs: 0 },
      { command: "pwd", maxOutputBytes: 1 },
      { command: "pwd", args: "not-an-array" },
      { command: "/bin/pwd" },
    ]) {
      await expect(
        runCommandTool.execute(input, { cwd: workspace }),
      ).rejects.toMatchObject({
        code:
          "command" in input && input.command === "/bin/pwd"
            ? "COMMAND_DENIED"
            : "INVALID_INPUT",
      });
    }
  });
});

function runNode(
  source: string,
  cwd: string,
  options: {
    timeoutMs?: number;
    maxOutputBytes?: number;
    signal?: AbortSignal;
  } = {},
): Promise<ShellRunResult> {
  return new ShellRuntime().run({
    executable: process.execPath,
    args: ["-e", source],
    cwd,
    timeoutMs: options.timeoutMs ?? 5_000,
    maxOutputBytes: options.maxOutputBytes ?? 1_024,
    signal: options.signal,
  });
}

function shellResult(
  status: ShellRunResult["status"],
): ShellRunResult {
  return {
    status,
    exitCode: status === "completed" ? 0 : null,
    signal: null,
    stdout: "",
    stderr: "",
    outputTruncated: false,
  };
}
