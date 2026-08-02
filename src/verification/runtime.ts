import { constants } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import {
  ShellRuntime,
  ShellRuntimeError,
  type ShellRunResult,
} from "../runtime/shell-runtime.js";
import type { VerificationCommand } from "./contracts.js";

const MACOS_SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const NO_NETWORK_PROFILE = "(version 1) (allow default) (deny network*)";

export const VERIFICATION_MINIMAL_ENVIRONMENT = Object.freeze({
  CI: "1",
  NODE_ENV: "test",
  NO_COLOR: "1",
  PATH: "/usr/bin:/bin",
});

export type VerificationRuntimeErrorCode =
  | "ISOLATION_UNAVAILABLE"
  | "INVALID_COMMAND"
  | "COMMAND_START_FAILED";

export class VerificationRuntimeError extends Error {
  constructor(
    readonly code: VerificationRuntimeErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "VerificationRuntimeError";
  }
}

export interface VerificationProcessRunner {
  run(
    command: VerificationCommand,
    signal?: AbortSignal,
  ): Promise<ShellRunResult>;
}

interface ShellRunner {
  run(request: Parameters<ShellRuntime["run"]>[0]): Promise<ShellRunResult>;
}

/**
 * Runs only planner-owned Node argv under macOS Seatbelt with network denied.
 * No ambient environment variable is inherited. Other platforms fail closed
 * until a separately reviewed isolation adapter is supplied.
 */
export class MacOsSandboxedVerificationRunner
  implements VerificationProcessRunner
{
  constructor(private readonly runtime: ShellRunner = new ShellRuntime()) {}

  async run(
    command: VerificationCommand,
    signal?: AbortSignal,
  ): Promise<ShellRunResult> {
    const validated = await validateCommand(command);
    if (process.platform !== "darwin") {
      throw new VerificationRuntimeError(
        "ISOLATION_UNAVAILABLE",
        "A reviewed no-network verification sandbox is unavailable on this platform.",
      );
    }
    try {
      await access(MACOS_SANDBOX_EXEC, constants.X_OK);
    } catch (error) {
      throw new VerificationRuntimeError(
        "ISOLATION_UNAVAILABLE",
        "The macOS no-network verification sandbox is unavailable.",
        { cause: error },
      );
    }

    try {
      const result = await this.runtime.run({
        executable: MACOS_SANDBOX_EXEC,
        args: [
          "-p",
          NO_NETWORK_PROFILE,
          validated.executable,
          ...validated.argv,
        ],
        cwd: validated.cwd,
        timeoutMs: validated.timeoutMs,
        maxOutputBytes: validated.maxOutputBytes,
        environment: { ...VERIFICATION_MINIMAL_ENVIRONMENT },
        signal,
      });
      if (sandboxApplicationUnavailable(result)) {
        throw new VerificationRuntimeError(
          "ISOLATION_UNAVAILABLE",
          "The enclosing environment prevented the macOS no-network sandbox from being applied.",
        );
      }
      return result;
    } catch (error) {
      if (error instanceof VerificationRuntimeError) {
        throw error;
      }
      throw new VerificationRuntimeError(
        "COMMAND_START_FAILED",
        "The isolated verification command could not start.",
        { cause: error instanceof ShellRuntimeError ? error : undefined },
      );
    }
  }
}

function sandboxApplicationUnavailable(result: ShellRunResult): boolean {
  return (
    result.status === "completed" &&
    result.exitCode === 71 &&
    /sandbox-exec:\s+sandbox_apply:\s+Operation not permitted/iu.test(
      result.stderr,
    )
  );
}

async function validateCommand(
  command: VerificationCommand,
): Promise<VerificationCommand> {
  if (
    command.networkAccess !== "denied" ||
    command.environment !== "minimal_no_secrets" ||
    command.executable !== process.execPath ||
    !isAbsolute(command.cwd) ||
    !Number.isSafeInteger(command.timeoutMs) ||
    command.timeoutMs < 1 ||
    !Number.isSafeInteger(command.maxOutputBytes) ||
    command.maxOutputBytes < 256 ||
    command.argv.length === 0 ||
    !command.argv.every(
      (argument) =>
        typeof argument === "string" &&
        argument.length > 0 &&
        !argument.includes("\0"),
    )
  ) {
    throw new VerificationRuntimeError(
      "INVALID_COMMAND",
      "Verification command is not an exact planner-owned Node argv.",
    );
  }
  const cwd = await realpath(command.cwd).catch((error) => {
    throw new VerificationRuntimeError(
      "INVALID_COMMAND",
      "Verification cwd is unavailable.",
      { cause: error },
    );
  });
  const entry = command.argv[0]!;
  if (!isAbsolute(entry) || !inside(cwd, resolve(entry))) {
    throw new VerificationRuntimeError(
      "INVALID_COMMAND",
      "Verification entrypoint must remain inside the workspace.",
    );
  }
  const canonicalEntry = await realpath(entry).catch((error) => {
    throw new VerificationRuntimeError(
      "INVALID_COMMAND",
      "Verification entrypoint is unavailable.",
      { cause: error },
    );
  });
  if (!inside(cwd, canonicalEntry)) {
    throw new VerificationRuntimeError(
      "INVALID_COMMAND",
      "Verification entrypoint escapes the workspace.",
    );
  }
  return {
    ...command,
    cwd,
    argv: [canonicalEntry, ...command.argv.slice(1)],
  };
}

function inside(root: string, target: string): boolean {
  const path = relative(root, target);
  return !(path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path));
}
