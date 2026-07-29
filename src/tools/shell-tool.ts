import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import {
  ShellRuntime,
  ShellRuntimeError,
  type ShellRunResult,
} from "../runtime/shell-runtime.js";
import type { Tool } from "./tool.js";
import { ToolExecutionError } from "./tool-error.js";

export const SHELL_TOOL_LIMITS = {
  defaultTimeoutMs: 10_000,
  maxTimeoutMs: 60_000,
  defaultOutputBytes: 32 * 1024,
  minOutputBytes: 256,
  maxOutputBytes: 64 * 1024,
  maxArgs: 8,
  maxArgumentCharacters: 256,
} as const;

export const READ_ONLY_COMMAND_POLICY = {
  pwd: {
    executableCandidates: ["/bin/pwd", "/usr/bin/pwd"],
    argumentVariants: [[]],
  },
  ls: {
    executableCandidates: ["/bin/ls", "/usr/bin/ls"],
    argumentVariants: [[], ["-a"], ["-l"], ["-la"]],
  },
} as const;

type ApprovedCommand = keyof typeof READ_ONLY_COMMAND_POLICY;

interface RunCommandInput {
  command: ApprovedCommand;
  args: string[];
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
}

interface ShellRunner {
  run(request: Parameters<ShellRuntime["run"]>[0]): Promise<ShellRunResult>;
}

export function createRunCommandTool(
  runtime: ShellRunner = new ShellRuntime(),
): Tool {
  return {
    readOnly: true,
    executionMode: "parallel",
    permission: {
      mode: "allow",
      reason: "exact_read_only_command_policy",
    },
    definition: {
      name: "run_command",
      description:
        "Run one exact approved read-only diagnostic command in the workspace, directly without a shell. The policy permits only pwd with no arguments and ls with no arguments or one of -a, -l, -la. Path operands, arbitrary options, writes, network access, package scripts, git, and shell expressions are denied.",
      inputSchema: {
        type: "object",
        properties: {
          command: {
            type: "string",
            enum: Object.keys(READ_ONLY_COMMAND_POLICY),
            description:
              "Exact approved command name resolved from trusted system paths.",
          },
          args: {
            type: "array",
            items: { type: "string" },
            maxItems: SHELL_TOOL_LIMITS.maxArgs,
            default: [],
            description:
              "Exact policy arguments only; path operands are not supported.",
          },
          cwd: {
            type: "string",
            description:
              "Workspace-relative or in-workspace absolute directory. Defaults to the workspace root.",
          },
          timeoutMs: {
            type: "integer",
            minimum: 1,
            maximum: SHELL_TOOL_LIMITS.maxTimeoutMs,
            default: SHELL_TOOL_LIMITS.defaultTimeoutMs,
          },
          maxOutputBytes: {
            type: "integer",
            minimum: SHELL_TOOL_LIMITS.minOutputBytes,
            maximum: SHELL_TOOL_LIMITS.maxOutputBytes,
            default: SHELL_TOOL_LIMITS.defaultOutputBytes,
            description:
              "Hard UTF-8 byte limit for the complete serialized tool result, including stdout and stderr.",
          },
        },
        required: ["command"],
        additionalProperties: false,
      },
    },

    async execute(input, context) {
      const parsed = parseRunCommandInput(input);
      assertReadOnlyCommand(parsed);
      const executable = await resolveApprovedExecutable(parsed.command);
      const cwd = await resolveWorkspaceDirectory(context.cwd, parsed.cwd);

      let result: ShellRunResult;
      try {
        result = await runtime.run({
          executable,
          args: parsed.args,
          cwd,
          timeoutMs: parsed.timeoutMs,
          maxOutputBytes: parsed.maxOutputBytes,
          signal: context.signal,
        });
      } catch (error) {
        throw new ToolExecutionError(
          "COMMAND_START_FAILED",
          `Unable to start approved command: ${errorMessage(error)}`,
          { cause: error instanceof ShellRuntimeError ? error : undefined },
        );
      }

      if (result.status === "timed_out") {
        throw new ToolExecutionError(
          "COMMAND_TIMEOUT",
          `Command timed out after ${parsed.timeoutMs}ms: ${parsed.command}`,
        );
      }
      if (result.status === "cancelled") {
        throw new ToolExecutionError(
          "COMMAND_CANCELLED",
          `Command was cancelled: ${parsed.command}`,
        );
      }

      return {
        output: serializeResult(result, parsed.maxOutputBytes),
      };
    },
  };
}

export const runCommandTool = createRunCommandTool();

function parseRunCommandInput(input: unknown): RunCommandInput {
  if (!isRecord(input)) {
    throw new ToolExecutionError(
      "INVALID_INPUT",
      "run_command input must be an object.",
    );
  }
  const allowed = new Set([
    "command",
    "args",
    "cwd",
    "timeoutMs",
    "maxOutputBytes",
  ]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw new ToolExecutionError(
        "INVALID_INPUT",
        `run_command does not accept "${key}".`,
      );
    }
  }
  if (
    typeof input.command !== "string" ||
    input.command.length === 0 ||
    input.command.includes("/") ||
    input.command.includes("\\") ||
    input.command.includes("\0")
  ) {
    throw new ToolExecutionError(
      "COMMAND_DENIED",
      "Command is not approved.",
    );
  }
  const args = input.args ?? [];
  if (
    !Array.isArray(args) ||
    args.length > SHELL_TOOL_LIMITS.maxArgs ||
    !args.every(
      (argument) =>
        typeof argument === "string" &&
        argument.length <= SHELL_TOOL_LIMITS.maxArgumentCharacters &&
        !argument.includes("\0"),
    )
  ) {
    throw new ToolExecutionError(
      "INVALID_INPUT",
      "run_command.args must be a bounded array of strings.",
    );
  }
  return {
    command: input.command as ApprovedCommand,
    args,
    cwd: optionalPath(input.cwd),
    timeoutMs: boundedInteger(
      input.timeoutMs,
      SHELL_TOOL_LIMITS.defaultTimeoutMs,
      1,
      SHELL_TOOL_LIMITS.maxTimeoutMs,
      "timeoutMs",
    ),
    maxOutputBytes: boundedInteger(
      input.maxOutputBytes,
      SHELL_TOOL_LIMITS.defaultOutputBytes,
      SHELL_TOOL_LIMITS.minOutputBytes,
      SHELL_TOOL_LIMITS.maxOutputBytes,
      "maxOutputBytes",
    ),
  };
}

function assertReadOnlyCommand(input: RunCommandInput): void {
  if (!Object.hasOwn(READ_ONLY_COMMAND_POLICY, input.command)) {
    throw new ToolExecutionError(
      "COMMAND_DENIED",
      `Command is not approved: ${input.command}`,
    );
  }
  const policy = READ_ONLY_COMMAND_POLICY[input.command];
  if (
    !policy.argumentVariants.some((variant) =>
      sameArguments(variant, input.args),
    )
  ) {
    throw new ToolExecutionError(
      "COMMAND_DENIED",
      `Command arguments are not approved: ${input.command}`,
    );
  }
}

async function resolveApprovedExecutable(
  command: ApprovedCommand,
): Promise<string> {
  const policy = READ_ONLY_COMMAND_POLICY[command];
  for (const candidate of policy.executableCandidates) {
    try {
      await access(candidate, constants.X_OK);
      return await realpath(candidate);
    } catch {
      // Try the next fixed system path; PATH lookup is deliberately forbidden.
    }
  }
  throw new ToolExecutionError(
    "COMMAND_START_FAILED",
    `Approved system executable is unavailable: ${command}`,
  );
}

async function resolveWorkspaceDirectory(
  workspace: string,
  requested: string,
): Promise<string> {
  const lexicalRoot = resolve(workspace);
  const canonicalRoot = await realpath(workspace).catch((error) => {
    throw new ToolExecutionError(
      "FILESYSTEM_ERROR",
      `Cannot resolve workspace: ${errorMessage(error)}`,
    );
  });
  const rootStat = await stat(canonicalRoot).catch((error) => {
    throw new ToolExecutionError(
      "FILESYSTEM_ERROR",
      `Cannot inspect workspace: ${errorMessage(error)}`,
    );
  });
  if (!rootStat.isDirectory()) {
    throw new ToolExecutionError(
      "PATH_NOT_DIRECTORY",
      `ToolContext.cwd is not a directory: ${workspace}`,
    );
  }

  const candidate = isAbsolute(requested)
    ? resolve(requested)
    : resolve(lexicalRoot, requested);
  if (!inside(lexicalRoot, candidate) && !inside(canonicalRoot, candidate)) {
    throw new ToolExecutionError(
      "PATH_OUTSIDE_WORKSPACE",
      `Path escapes workspace: ${requested}`,
    );
  }
  const canonicalTarget = await realpath(candidate).catch(() => {
    throw new ToolExecutionError(
      "PATH_NOT_FOUND",
      `Directory does not exist: ${requested}`,
    );
  });
  if (!inside(canonicalRoot, canonicalTarget)) {
    throw new ToolExecutionError(
      "PATH_OUTSIDE_WORKSPACE",
      `Path escapes workspace: ${requested}`,
    );
  }
  const targetStat = await stat(canonicalTarget).catch((error) => {
    throw new ToolExecutionError(
      "FILESYSTEM_ERROR",
      `Cannot inspect directory: ${errorMessage(error)}`,
    );
  });
  if (!targetStat.isDirectory()) {
    throw new ToolExecutionError(
      "PATH_NOT_DIRECTORY",
      `Path is not a directory: ${requested}`,
    );
  }
  return canonicalTarget;
}

function serializeResult(result: ShellRunResult, maxBytes: number): string {
  let stdout = result.stdout;
  let stderr = result.stderr;
  let outputTruncated = result.outputTruncated;
  let output = stringifyResult(result, stdout, stderr, outputTruncated);

  while (Buffer.byteLength(output, "utf8") > maxBytes) {
    outputTruncated = true;
    if (stdout.length === 0 && stderr.length === 0) {
      throw new ToolExecutionError(
        "TOOL_EXECUTION_ERROR",
        "Output budget is too small for the structured command result.",
      );
    }
    if (Buffer.byteLength(stdout, "utf8") >= Buffer.byteLength(stderr, "utf8")) {
      stdout = firstHalf(stdout);
    } else {
      stderr = firstHalf(stderr);
    }
    output = stringifyResult(result, stdout, stderr, outputTruncated);
  }
  return output;
}

function stringifyResult(
  result: ShellRunResult,
  stdout: string,
  stderr: string,
  outputTruncated: boolean,
): string {
  return JSON.stringify({
    exitCode: result.exitCode,
    signal: result.signal,
    stdout,
    stderr,
    outputTruncated,
  });
}

function firstHalf(value: string): string {
  const codePoints = Array.from(value);
  return codePoints.slice(0, Math.floor(codePoints.length / 2)).join("");
}

function sameArguments(
  expected: readonly string[],
  actual: readonly string[],
): boolean {
  return (
    expected.length === actual.length &&
    expected.every((argument, index) => argument === actual[index])
  );
}

function inside(root: string, target: string): boolean {
  const path = relative(root, target);
  return !(path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalPath(value: unknown): string {
  if (value === undefined) {
    return ".";
  }
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\0")
  ) {
    throw new ToolExecutionError(
      "INVALID_INPUT",
      "cwd must be a non-empty path string.",
    );
  }
  return value;
}

function boundedInteger(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
  name: string,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (
    !Number.isInteger(value) ||
    (value as number) < minimum ||
    (value as number) > maximum
  ) {
    throw new ToolExecutionError(
      "INVALID_INPUT",
      `${name} must be an integer from ${minimum} to ${maximum}.`,
    );
  }
  return value as number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
