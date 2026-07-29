import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import type {
  ToolCall,
  ToolDefinition,
  ToolObservation,
} from "../core/types.js";
import {
  sanitizeApprovalSummary,
  snapshotApprovalInput,
  type ApprovalRequest,
  type ApprovalResolutionReason,
} from "../approval/approval.js";
import type {
  Tool,
  ToolContext,
  ToolRuntimeDescription,
} from "./tool.js";
import { ToolExecutionError } from "./tool-error.js";

const DEFAULT_APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  constructor(tools: Tool[] = []) {
    for (const tool of tools) {
      this.register(tool);
    }
  }

  register(tool: Tool): void {
    const { name } = tool.definition;
    if (!/^[A-Za-z0-9._-]{1,128}$/u.test(name)) {
      throw new Error(`Tool name is not a safe identifier: "${name}".`);
    }
    if (this.tools.has(name)) {
      throw new Error(`Tool "${name}" is already registered.`);
    }
    this.tools.set(name, tool);
  }

  definitions(): ToolDefinition[] {
    return [...this.tools.values()].map((tool) =>
      structuredClone(tool.definition),
    );
  }

  descriptions(): ToolRuntimeDescription[] {
    return [...this.tools.values()].map((tool) => ({
      definition: structuredClone(tool.definition),
      safety: {
        readOnly: tool.readOnly === true,
        concurrentSafe:
          tool.readOnly === true &&
          tool.executionMode === "parallel" &&
          tool.permission.mode === "allow",
        permission: tool.permission.mode,
        reason: sanitizeApprovalSummary(tool.permission.reason),
      },
    }));
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  async execute(
    call: ToolCall,
    context: ToolContext,
    callIndex = 0,
  ): Promise<ToolObservation> {
    const tool = this.tools.get(call.name);
    if (!tool) {
      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: false,
        output: "",
        errorCode: "UNKNOWN_TOOL",
        error: `Unknown tool: ${call.name}`,
      };
    }

    let executableCall: ToolCall;
    try {
      executableCall = {
        id: call.id,
        name: call.name,
        input: snapshotApprovalInput(call.input).input,
      };
    } catch {
      return approvalError(call, "APPROVAL_INPUT_INVALID");
    }

    const permission = await this.authorize(
      executableCall,
      tool,
      context,
      callIndex,
    );
    if (permission) {
      return permission;
    }

    try {
      const result = await tool.execute(executableCall.input, {
        cwd: context.cwd,
        signal: context.signal,
      });
      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: true,
        output: result.output,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: false,
        output: "",
        errorCode:
          error instanceof ToolExecutionError
            ? error.code
            : "TOOL_EXECUTION_ERROR",
        error: message,
        ...(error instanceof ToolExecutionError && error.details
          ? { errorDetails: structuredClone(error.details) }
          : {}),
      };
    }
  }

  async executeCalls(
    calls: ToolCall[],
    context: ToolContext,
  ): Promise<ToolObservation[]> {
    const requiresSerialExecution = calls.some(
      (call) => {
        const tool = this.tools.get(call.name);
        return (
          tool?.readOnly !== true ||
          tool?.executionMode !== "parallel" ||
          tool.permission.mode !== "allow"
        );
      },
    );
    if (!requiresSerialExecution) {
      return Promise.all(
        calls.map((call, index) => this.execute(call, context, index)),
      );
    }

    const observations: ToolObservation[] = [];
    for (const [index, call] of calls.entries()) {
      observations.push(await this.execute(call, context, index));
    }
    return observations;
  }

  private async authorize(
    call: ToolCall,
    tool: Tool,
    context: ToolContext,
    callIndex: number,
  ): Promise<ToolObservation | undefined> {
    if (tool.permission.mode === "allow") {
      return undefined;
    }
    if (tool.permission.mode === "deny") {
      return approvalError(call, "PERMISSION_DENIED");
    }

    let snapshot;
    let summary: string;
    try {
      snapshot = snapshotApprovalInput(call.input, {
        toolName: call.name,
        workspace: resolve(context.cwd),
      });
      summary = sanitizeApprovalSummary(tool.permission.summarize(snapshot.input));
    } catch {
      return approvalError(call, "APPROVAL_INPUT_INVALID");
    }
    const request: ApprovalRequest = {
      requestId: randomUUID(),
      toolName: call.name,
      callDigest: snapshot.digest,
      summary,
      reason: sanitizeApprovalSummary(tool.permission.reason),
    };
    notifyApproval(context, {
      type: "approval_requested",
      callIndex,
      request,
    });

    if (!context.approvalCallback) {
      notifyResolution(context, callIndex, request, "denied", "missing_callback");
      return approvalError(call, "APPROVAL_REQUIRED");
    }
    if (context.signal?.aborted) {
      notifyResolution(context, callIndex, request, "denied", "cancelled");
      return approvalError(call, "APPROVAL_CANCELLED");
    }

    const controller = new AbortController();
    const onAbort = () => controller.abort(context.signal?.reason);
    context.signal?.addEventListener("abort", onAbort, { once: true });
    const timeout = setTimeout(
      () => controller.abort(new Error("Approval timed out.")),
      approvalTimeout(context.approvalTimeoutMs),
    );
    timeout.unref?.();

    try {
      const callbackOutcome = Promise.resolve()
        .then(() =>
          context.approvalCallback?.(request, {
            signal: controller.signal,
          }),
        )
        .then(
          (response) => ({ type: "response" as const, response }),
          () => ({ type: "failed" as const }),
        );
      const abortedOutcome = new Promise<{ type: "aborted" }>((resolve) => {
        controller.signal.addEventListener(
          "abort",
          () => resolve({ type: "aborted" }),
          { once: true },
        );
      });
      const outcome = await Promise.race([callbackOutcome, abortedOutcome]);
      if (context.signal?.aborted) {
        notifyResolution(context, callIndex, request, "denied", "cancelled");
        return approvalError(call, "APPROVAL_CANCELLED");
      }
      if (outcome.type === "aborted" || controller.signal.aborted) {
        notifyResolution(context, callIndex, request, "denied", "timed_out");
        return approvalError(call, "APPROVAL_TIMEOUT");
      }
      if (outcome.type === "failed" || !outcome.response) {
        notifyResolution(context, callIndex, request, "denied", "callback_failed");
        return approvalError(call, "APPROVAL_FAILED");
      }
      const response = outcome.response;
      if (
        response.requestId !== request.requestId ||
        response.callDigest !== request.callDigest
      ) {
        notifyResolution(context, callIndex, request, "denied", "stale_response");
        return approvalError(call, "APPROVAL_STALE");
      }
      if (response.decision !== "approved") {
        notifyResolution(context, callIndex, request, "denied", "user_denied");
        return approvalError(call, "APPROVAL_DENIED");
      }
      notifyResolution(context, callIndex, request, "approved", "approved");
      return undefined;
    } catch {
      const reason: ApprovalResolutionReason = context.signal?.aborted
        ? "cancelled"
        : controller.signal.aborted
          ? "timed_out"
          : "callback_failed";
      notifyResolution(context, callIndex, request, "denied", reason);
      return approvalError(
        call,
        reason === "cancelled"
          ? "APPROVAL_CANCELLED"
          : reason === "timed_out"
            ? "APPROVAL_TIMEOUT"
            : "APPROVAL_FAILED",
      );
    } finally {
      clearTimeout(timeout);
      context.signal?.removeEventListener("abort", onAbort);
    }
  }
}

function approvalTimeout(value: number | undefined): number {
  return Number.isSafeInteger(value) && (value ?? 0) > 0
    ? Math.min(value ?? DEFAULT_APPROVAL_TIMEOUT_MS, DEFAULT_APPROVAL_TIMEOUT_MS)
    : DEFAULT_APPROVAL_TIMEOUT_MS;
}

function approvalError(
  call: ToolCall,
  errorCode: string,
): ToolObservation {
  return {
    toolCallId: call.id,
    toolName: call.name,
    ok: false,
    output: "",
    errorCode,
    error: "Tool execution was not authorized.",
  };
}

function notifyApproval(
  context: ToolContext,
  event: Parameters<NonNullable<ToolContext["approvalEventListener"]>>[0],
): void {
  try {
    context.approvalEventListener?.(structuredClone(event));
  } catch {
    // Approval telemetry cannot alter the permission decision.
  }
}

function notifyResolution(
  context: ToolContext,
  callIndex: number,
  request: ApprovalRequest,
  decision: "approved" | "denied",
  reason: ApprovalResolutionReason,
): void {
  notifyApproval(context, {
    type: "approval_resolved",
    callIndex,
    requestId: request.requestId,
    toolName: request.toolName,
    decision,
    reason,
  });
}
