import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";

import type {
  ToolCall,
  ToolDefinition,
  ToolObservation,
} from "../core/types.js";
import {
  sanitizeApprovalSummary,
  snapshotApprovalInput,
  type ApprovalAuthorization,
  type ApprovalExecutionBinding,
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

interface AuthorizedApprovalPolicy {
  authorizedPolicyDigest: string;
  request: ApprovalRequest;
  binding?: ApprovalExecutionBinding;
  authorization?: ApprovalAuthorization;
}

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

  unregister(name: string): boolean {
    return this.tools.delete(name);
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

  workspaceEffect(
    name: string,
  ): "none" | "may_modify" | "verification" | "unknown" {
    const tool = this.tools.get(name);
    if (!tool) return "unknown";
    if (tool.workspaceEffect) return tool.workspaceEffect;
    return tool.readOnly === true ? "none" : "may_modify";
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
    let approvalResolutionNotified = false;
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
    if (
      permission !== undefined &&
      !("authorizedPolicyDigest" in permission)
    ) {
      return permission;
    }
    const authorized =
      permission !== undefined &&
      "authorizedPolicyDigest" in permission
        ? permission
        : undefined;
    if (permission === undefined) {
      if (tool.permission.mode !== "allow") {
        return approvalError(call, "PERMISSION_DENIED");
      }
    } else if (
      authorized &&
      !approvalPolicyMatches(
        tool,
        authorized.authorizedPolicyDigest,
      )
    ) {
      return approvalError(call, "APPROVAL_STALE");
    }

    try {
      await tool.preExecute?.({
        cwd: context.cwd,
        signal: context.signal,
      });
      if (context.signal?.aborted && authorized) {
        notifyResolution(
          context,
          callIndex,
          authorized.request,
          "denied",
          "cancelled",
        );
        return approvalError(call, "APPROVAL_CANCELLED");
      }
      if (authorized === undefined && tool.permission.mode !== "allow") {
        return approvalError(call, "PERMISSION_DENIED");
      }
      if (authorized) {
        if (
          !approvalPolicyMatches(
            tool,
            authorized.authorizedPolicyDigest,
          ) ||
          !authorizationIsCurrent(context, authorized)
        ) {
          notifyResolution(
            context,
            callIndex,
            authorized.request,
            "denied",
            "stale_response",
          );
          return approvalError(call, "APPROVAL_STALE");
        }
        notifyResolution(
          context,
          callIndex,
          authorized.request,
          "approved",
          authorized.authorization?.mode === "session_grant"
            ? "session_grant"
            : "approved",
        );
        approvalResolutionNotified = true;
        if (
          context.signal?.aborted ||
          !approvalPolicyMatches(
            tool,
            authorized.authorizedPolicyDigest,
          ) ||
          !authorizationIsCurrent(context, authorized)
        ) {
          return approvalError(call, "APPROVAL_STALE");
        }
      }
      const result = await tool.execute(executableCall.input, {
        cwd: context.cwd,
        signal: context.signal,
      });
      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: true,
        output: result.output,
        ...(result.workspaceChange
          ? { workspaceChange: structuredClone(result.workspaceChange) }
          : {}),
      };
    } catch (error) {
      if (authorized && !approvalResolutionNotified) {
        notifyResolution(
          context,
          callIndex,
          authorized.request,
          "approved",
          authorized.authorization?.mode === "session_grant"
            ? "session_grant"
            : "approved",
        );
      }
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
  ): Promise<
    ToolObservation | AuthorizedApprovalPolicy | undefined
  > {
    if (tool.permission.mode === "allow") {
      return undefined;
    }
    if (tool.permission.mode === "deny") {
      return approvalError(call, "PERMISSION_DENIED");
    }

    let snapshot;
    let summary: string;
    let reason: string;
    let policyDigest: string;
    try {
      snapshot = snapshotApprovalInput(call.input, {
        toolName: call.name,
        workspace: resolve(context.cwd),
      });
      summary = sanitizeApprovalSummary(tool.permission.summarize(snapshot.input));
      reason = sanitizeApprovalSummary(tool.permission.reason);
      policyDigest = approvalPolicyDigest(tool);
    } catch {
      return approvalError(call, "APPROVAL_INPUT_INVALID");
    }
    const request: ApprovalRequest = {
      requestId: randomUUID(),
      toolName: call.name,
      callDigest: snapshot.digest,
      policyDigest,
      summary,
      reason,
    };
    const executionBinding = approvalExecutionBinding(
      context,
      callIndex,
    );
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
            ...(executionBinding
              ? { binding: executionBinding }
              : {}),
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
        response.callDigest !== request.callDigest ||
        !validAuthorization(response.authorization)
      ) {
        notifyResolution(context, callIndex, request, "denied", "stale_response");
        return approvalError(call, "APPROVAL_STALE");
      }
      if (response.decision !== "approved") {
        notifyResolution(context, callIndex, request, "denied", "user_denied");
        return approvalError(call, "APPROVAL_DENIED");
      }
      if (!approvalPolicyMatches(tool, policyDigest)) {
        notifyResolution(context, callIndex, request, "denied", "stale_response");
        return approvalError(call, "APPROVAL_STALE");
      }
      return {
        authorizedPolicyDigest: policyDigest,
        request,
        ...(executionBinding ? { binding: executionBinding } : {}),
        ...(response.authorization
          ? { authorization: response.authorization }
          : {}),
      };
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

function approvalPolicyDigest(tool: Tool): string {
  const inputSchemaDigest = snapshotApprovalInput(
    tool.definition.inputSchema,
  ).digest;
  return createHash("sha256")
    .update(
      JSON.stringify({
        version: 2,
        toolName: tool.definition.name,
        permissionMode: tool.permission.mode,
        reason: tool.permission.reason,
        inputSchemaDigest,
        readOnly: tool.readOnly === true,
        executionMode: tool.executionMode ?? "serial",
      }),
    )
    .digest("hex");
}

function approvalPolicyMatches(
  tool: Tool,
  expectedDigest: string,
): boolean {
  return (
    tool.permission.mode === "ask" &&
    (() => {
      try {
        return approvalPolicyDigest(tool) === expectedDigest;
      } catch {
        return false;
      }
    })()
  );
}

function authorizationIsCurrent(
  context: ToolContext,
  authorized: AuthorizedApprovalPolicy,
): boolean {
  if (authorized.authorization === undefined) {
    return true;
  }
  if (
    authorized.binding === undefined ||
    context.approvalAuthorizationValidator === undefined
  ) {
    return false;
  }
  try {
    return (
      context.approvalAuthorizationValidator({
        request: authorized.request,
        binding: authorized.binding,
        authorization: authorized.authorization,
      }) === true
    );
  } catch {
    return false;
  }
}

function approvalExecutionBinding(
  context: ToolContext,
  callIndex: number,
): ApprovalExecutionBinding | undefined {
  const binding = context.approvalBinding;
  const toolCallId = binding?.toolCallIds[callIndex];
  if (
    binding?.schemaVersion !== 2 ||
    !isSafeIdentifier(binding.sessionId) ||
    !isSafeIdentifier(binding.runId) ||
    (binding.sessionGrantMode !== "eligible" &&
      binding.sessionGrantMode !== "fresh_only") ||
    !isSafeIdentifier(toolCallId)
  ) {
    return undefined;
  }
  return {
    schemaVersion: 2,
    sessionId: binding.sessionId,
    runId: binding.runId,
    toolCallId,
    sessionGrantMode: binding.sessionGrantMode,
  };
}

function validAuthorization(
  value: unknown,
): boolean {
  if (value === undefined) {
    return true;
  }
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value)
  ) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (
    record.mode === "one_shot" &&
    Object.keys(record).length === 1
  ) {
    return true;
  }
  return (
    record.mode === "session_grant" &&
    Object.keys(record).length === 2 &&
    isSafeIdentifier(record.sessionGrantId)
  );
}

function isSafeIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)
  );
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
