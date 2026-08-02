import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export type ShellRunStatus = "completed" | "timed_out" | "cancelled";

export interface ShellRunRequest {
  executable: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
  /**
   * When supplied, this exact environment replaces ambient process.env.
   * Security-sensitive callers use it to avoid inheriting credentials.
   */
  environment?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
}

export interface ShellRunResult {
  status: ShellRunStatus;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  outputTruncated: boolean;
}

export class ShellRuntimeError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ShellRuntimeError";
  }
}

/**
 * Executes one already-authorized executable directly, never through a shell.
 *
 * Command policy and workspace authorization belong to the caller. On POSIX,
 * each command gets its own process group so timeout/cancellation can terminate
 * ordinary descendants as well as the direct child.
 */
export class ShellRuntime {
  async run(request: ShellRunRequest): Promise<ShellRunResult> {
    validateRequest(request);
    if (request.signal?.aborted) {
      return emptyResult("cancelled");
    }

    return new Promise((resolve, reject) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(request.executable, request.args, {
          cwd: request.cwd,
          detached: process.platform !== "win32",
          ...(request.environment
            ? { env: { ...request.environment } }
            : {}),
          shell: false,
          stdio: ["pipe", "pipe", "pipe"],
        });
        child.stdin.end();
      } catch (error) {
        reject(
          new ShellRuntimeError(`Unable to start command: ${errorMessage(error)}`, {
            cause: error,
          }),
        );
        return;
      }

      const output = new BoundedOutput(request.maxOutputBytes);
      let status: ShellRunStatus = "completed";
      let settled = false;
      let exited = false;
      let killTimer: NodeJS.Timeout | undefined;

      const cleanup = (): void => {
        clearTimeout(timeoutTimer);
        clearTimeout(killTimer);
        request.signal?.removeEventListener("abort", onAbort);
      };

      const finish = (result: ShellRunResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(result);
      };

      const fail = (error: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(error);
      };

      const terminate = (
        nextStatus: Exclude<ShellRunStatus, "completed">,
      ): void => {
        if (status !== "completed" || settled || exited) {
          return;
        }
        status = nextStatus;
        killProcessGroup(child, "SIGTERM");
        killTimer = setTimeout(
          () => killProcessGroup(child, "SIGKILL"),
          500,
        );
        killTimer.unref();
      };

      const onAbort = (): void => terminate("cancelled");
      const timeoutTimer = setTimeout(
        () => terminate("timed_out"),
        request.timeoutMs,
      );
      timeoutTimer.unref();

      request.signal?.addEventListener("abort", onAbort, { once: true });
      // Close the check/listener race: abort may occur after the initial check.
      if (request.signal?.aborted) {
        terminate("cancelled");
      }

      child.stdout.on("data", (chunk: Buffer | string) =>
        output.append("stdout", chunk),
      );
      child.stderr.on("data", (chunk: Buffer | string) =>
        output.append("stderr", chunk),
      );
      child.once("error", (error) =>
        fail(
          new ShellRuntimeError(`Unable to start command: ${error.message}`, {
            cause: error,
          }),
        ),
      );
      child.once("exit", () => {
        exited = true;
      });
      child.once("close", (exitCode, signal) => {
        const captured = output.result();
        finish({
          status,
          exitCode,
          signal,
          stdout: captured.stdout,
          stderr: captured.stderr,
          outputTruncated: captured.truncated,
        });
      });
    });
  }
}

class BoundedOutput {
  private readonly stdoutChunks: Buffer[] = [];
  private readonly stderrChunks: Buffer[] = [];
  private bytes = 0;
  truncated = false;

  constructor(private readonly maxBytes: number) {}

  append(stream: "stdout" | "stderr", chunk: Buffer | string): void {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const remaining = this.maxBytes - this.bytes;
    if (remaining <= 0) {
      this.truncated = true;
      return;
    }
    const accepted = value.subarray(0, remaining);
    (stream === "stdout" ? this.stdoutChunks : this.stderrChunks).push(accepted);
    this.bytes += accepted.length;
    if (accepted.length < value.length) {
      this.truncated = true;
    }
  }

  result(): { stdout: string; stderr: string; truncated: boolean } {
    const stdout = boundedUtf8(this.stdoutChunks);
    const stderr = boundedUtf8(this.stderrChunks);
    return {
      stdout: stdout.value,
      stderr: stderr.value,
      truncated: this.truncated || stdout.truncated || stderr.truncated,
    };
  }
}

function boundedUtf8(
  chunks: Buffer[],
): { value: string; truncated: boolean } {
  const bytes = Buffer.concat(chunks);
  let value = bytes.toString("utf8");
  if (Buffer.byteLength(value, "utf8") <= bytes.length) {
    return { value, truncated: false };
  }

  // Invalid or incomplete UTF-8 can expand into three-byte replacement
  // characters. Re-encode once, cap to the original byte budget, and remove at
  // most the final partial code point. This stays linear in captured output.
  value = Buffer.from(value, "utf8").subarray(0, bytes.length).toString("utf8");
  if (Buffer.byteLength(value, "utf8") > bytes.length) {
    value = Array.from(value).slice(0, -1).join("");
  }
  return { value, truncated: true };
}

function validateRequest(request: ShellRunRequest): void {
  if (
    typeof request.executable !== "string" ||
    request.executable.length === 0 ||
    request.executable.includes("\0") ||
    !Array.isArray(request.args) ||
    !request.args.every(
      (argument) =>
        typeof argument === "string" && !argument.includes("\0"),
    ) ||
    typeof request.cwd !== "string" ||
    request.cwd.length === 0 ||
    request.cwd.includes("\0") ||
    (request.environment !== undefined &&
      (!isPlainEnvironment(request.environment) ||
        Object.entries(request.environment).some(
          ([name, value]) =>
            !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) ||
            name.includes("\0") ||
            value.includes("\0"),
        ))) ||
    !Number.isInteger(request.timeoutMs) ||
    request.timeoutMs < 1 ||
    !Number.isInteger(request.maxOutputBytes) ||
    request.maxOutputBytes < 1
  ) {
    throw new ShellRuntimeError("Invalid ShellRuntime request.");
  }
}

function isPlainEnvironment(
  value: unknown,
): value is Readonly<Record<string, string>> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.values(value).every((entry) => typeof entry === "string")
  );
}

function killProcessGroup(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
): void {
  try {
    if (process.platform !== "win32" && child.pid !== undefined) {
      process.kill(-child.pid, signal);
    } else {
      child.kill(signal);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH") {
      child.kill(signal);
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function emptyResult(
  status: Exclude<ShellRunStatus, "completed">,
): ShellRunResult {
  return {
    status,
    exitCode: null,
    signal: null,
    stdout: "",
    stderr: "",
    outputTruncated: false,
  };
}
