import type { ToolDefinition } from "../core/types.js";
import type {
  ApprovalCallback,
  ApprovalEventListener,
} from "../approval/approval.js";

export interface ToolContext {
  cwd: string;
  signal?: AbortSignal;
  approvalCallback?: ApprovalCallback;
  approvalEventListener?: ApprovalEventListener;
  approvalTimeoutMs?: number;
}

export interface ToolExecutionResult {
  output: string;
}

export interface Tool {
  readonly definition: ToolDefinition;
  readonly executionMode?: "parallel" | "serial";
  readonly permission:
    | {
        mode: "allow";
        reason: string;
      }
    | {
        mode: "deny";
        reason: string;
      }
    | {
        mode: "ask";
        reason: string;
        summarize(input: unknown): string;
      };
  execute(input: unknown, context: ToolContext): Promise<ToolExecutionResult>;
}
