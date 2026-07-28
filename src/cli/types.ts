import type { AgentResult } from "../core/types.js";

export interface CliRunOptions {
  signal: AbortSignal;
}

/**
 * UI-facing agent boundary. A live provider may be injected by a future host,
 * but the Action 9 CLI never discovers or constructs one implicitly.
 */
export interface CliAgentRunner {
  run(task: string, options: CliRunOptions): Promise<AgentResult>;
  reset?(): void | Promise<void>;
  newSession?(): void | Promise<void>;
}

export type CliReadResult =
  | { type: "line"; value: string }
  | { type: "interrupt" }
  | { type: "eof" };

/**
 * Small terminal port so the REPL can be tested without a real TTY and reused
 * by a future GUI adapter without importing readline.
 */
export interface CliTerminal {
  read(prompt: string): Promise<CliReadResult>;
  write(text: string): void;
  clear(): void;
  close(): void;
  setInterruptHandler(handler: (() => void) | undefined): void;
}
