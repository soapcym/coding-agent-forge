import type {
  ToolDefinition,
  ToolWorkspaceChange,
} from "../core/types.js";
import type {
  ApprovalAuthorizationValidator,
  ApprovalCallback,
  ApprovalExecutionBinding,
  ApprovalEventListener,
} from "../approval/approval.js";

export interface ToolApprovalBinding
  extends Omit<ApprovalExecutionBinding, "toolCallId"> {
  toolCallIds: string[];
}

export interface ToolContext {
  cwd: string;
  signal?: AbortSignal;
  approvalCallback?: ApprovalCallback;
  approvalAuthorizationValidator?: ApprovalAuthorizationValidator;
  approvalEventListener?: ApprovalEventListener;
  approvalTimeoutMs?: number;
  /**
   * Dispatcher-only binding. Tool handlers receive only cwd and signal.
   */
  approvalBinding?: ToolApprovalBinding;
}

export interface ToolExecutionResult {
  output: string;
  workspaceChange?: ToolWorkspaceChange;
}

export interface ToolRuntimeDescription {
  definition: ToolDefinition;
  safety: {
    readOnly: boolean;
    concurrentSafe: boolean;
    permission: "allow" | "ask" | "deny";
    reason: string;
  };
}

export interface Tool {
  readonly definition: ToolDefinition;
  /**
   * Opt-in classification. Omission is fail-closed: the registry treats the
   * tool as potentially mutating even if it is otherwise marked parallel.
   */
  readonly readOnly?: boolean;
  /**
   * Omission is fail-closed: non-read-only tools may modify the workspace.
   * Verification is distinct so running an exact gate does not masquerade as
   * a user edit when Core builds the next plan.
   */
  readonly workspaceEffect?: "none" | "may_modify" | "verification";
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
  /**
   * Trusted dispatcher preflight. It receives no approval capability or input
   * and completes before final authorization liveness is revalidated.
   */
  preExecute?(context: Pick<ToolContext, "cwd" | "signal">): Promise<void>;
  execute(input: unknown, context: ToolContext): Promise<ToolExecutionResult>;
}
