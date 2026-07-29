import {
  clearScreenDown,
  createInterface,
  cursorTo,
  type Interface,
} from "node:readline";
import type { Readable, Writable } from "node:stream";

import type { CliReadResult, CliTerminal } from "./types.js";

export interface ReadlineTerminalOptions {
  input: Readable & { isTTY?: boolean };
  output: Writable & { isTTY?: boolean };
  terminal?: boolean;
}

export class ReadlineTerminal implements CliTerminal {
  readonly interactive: boolean;
  private readonly readline: Interface;
  private readonly queued: CliReadResult[] = [];
  private readonly waiters: Array<{
    resolve(value: CliReadResult): void;
    reject(reason: unknown): void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];
  private interruptHandler: (() => void) | undefined;
  private closed = false;

  constructor(private readonly options: ReadlineTerminalOptions) {
    this.interactive =
      (options.terminal ?? true) &&
      Boolean(options.input.isTTY) &&
      Boolean(options.output.isTTY);
    this.readline = createInterface({
      input: options.input,
      output: options.output,
      terminal: this.interactive,
      historySize: 0,
      removeHistoryDuplicates: true,
    });

    this.readline.on("line", (value) => {
      this.enqueue({ type: "line", value });
    });
    this.readline.on("SIGINT", () => {
      if (this.interruptHandler) {
        this.interruptHandler();
      } else {
        this.enqueue({ type: "interrupt" });
      }
    });
    this.readline.on("close", () => {
      this.closed = true;
      this.enqueue({ type: "eof" });
    });
  }

  async read(
    prompt: string,
    options: { signal?: AbortSignal; fresh?: boolean } = {},
  ): Promise<CliReadResult> {
    options.signal?.throwIfAborted();
    if (this.closed && this.queued.length === 0) {
      return { type: "eof" };
    }

    if (options.fresh) {
      for (let index = this.queued.length - 1; index >= 0; index -= 1) {
        if (this.queued[index]?.type === "line") {
          this.queued.splice(index, 1);
        }
      }
    }
    this.options.output.write(prompt);
    const queued = this.queued.shift();
    if (queued) {
      return queued;
    }

    return new Promise((resolve, reject) => {
      const waiter: (typeof this.waiters)[number] = {
        resolve,
        reject,
        signal: options.signal,
      };
      if (options.signal) {
        waiter.onAbort = () => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) {
            this.waiters.splice(index, 1);
          }
          reject(options.signal?.reason);
        };
        options.signal.addEventListener("abort", waiter.onAbort, {
          once: true,
        });
      }
      this.waiters.push(waiter);
    });
  }

  write(text: string): boolean {
    return this.options.output.write(`${text}\n`);
  }

  async waitForDrain(signal?: AbortSignal): Promise<void> {
    if (!this.options.output.writableNeedDrain) {
      return;
    }
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        this.options.output.off("drain", onDrain);
        this.options.output.off("close", onClose);
        this.options.output.off("error", onError);
        signal?.removeEventListener("abort", onAbort);
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        reject(new Error("Terminal output closed before drain."));
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onAbort = () => {
        cleanup();
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new Error("Terminal drain wait cancelled."),
        );
      };
      this.options.output.once("drain", onDrain);
      this.options.output.once("close", onClose);
      this.options.output.once("error", onError);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  clear(): void {
    if (this.options.output.isTTY) {
      cursorTo(this.options.output, 0, 0);
      clearScreenDown(this.options.output);
    }
  }

  close(): void {
    if (!this.closed) {
      this.readline.close();
    }
  }

  setInterruptHandler(handler: (() => void) | undefined): void {
    this.interruptHandler = handler;
  }

  private enqueue(value: CliReadResult): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      waiter.resolve(value);
    } else {
      this.queued.push(value);
    }
  }
}
