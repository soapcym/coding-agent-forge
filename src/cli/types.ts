import type { AgentResult } from "../core/types.js";
import type { AgentEventListener } from "../session/events.js";
import type { ApprovalCallback } from "../approval/approval.js";
import type { ToolRuntimeDescription } from "../tools/tool.js";
import type { SessionRecoveryCandidate } from "../session/agent-session.js";

export interface CliRunOptions {
  signal: AbortSignal;
  approvalCallback?: ApprovalCallback;
}

export interface CliResumeOptions extends CliRunOptions {
  sourceRunId: string;
  confirmed: true;
}

/**
 * UI-facing agent boundary. A live provider may be injected by a future host,
 * but the Action 9 CLI never discovers or constructs one implicitly.
 */
export interface CliAgentRunner {
  run(task: string, options: CliRunOptions): Promise<AgentResult>;
  recoveryCandidate?(): SessionRecoveryCandidate | undefined;
  resume?(task: string, options: CliResumeOptions): Promise<AgentResult>;
  reset?(): void | Promise<void>;
  newSession?(): void | Promise<void>;
  subscribe?(listener: AgentEventListener): () => void;
  describeTools?(): ToolRuntimeDescription[];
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
  readonly interactive?: boolean;
  read(
    prompt: string,
    options?: { signal?: AbortSignal; fresh?: boolean },
  ): Promise<CliReadResult>;
  write(text: string): boolean | void;
  waitForDrain?(signal?: AbortSignal): Promise<void>;
  clear(): void;
  close(): void;
  setInterruptHandler(handler: (() => void) | undefined): void;
}
