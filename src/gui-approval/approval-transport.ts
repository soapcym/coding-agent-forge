import {
  APPROVAL_CORE_LIMITS,
  APPROVAL_CORE_SCHEMA_VERSION,
  decodeApprovalCoreResponse,
  type ApprovalCoreCommand,
  type ApprovalCoreDecision,
  type ApprovalGuiSessionGrant,
  type ApprovalGuiState,
} from "../approval/approval-contract.js";
import type { ApprovalActionBinding } from "./approval-types.js";
import type { StudyAiDesktopCommandExecutor } from "../gui-prototype/desktop-bridge.js";

export const GUI_SESSION_GRANT_DURATION_MS =
  APPROVAL_CORE_LIMITS.allowedGrantDurationsMs[0];

export interface ApprovalProjectBinding {
  projectId: string;
  grantId: string;
  sessionId: string;
}

export interface ApprovalResolutionResult {
  approvalId: string;
  decision: ApprovalCoreDecision;
  grant?: ApprovalGuiSessionGrant;
}

export class ApprovalTransportError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApprovalTransportError";
  }
}

/**
 * Fixed same-origin Approval Core v2 transport.
 *
 * It intentionally exposes no generic command method: renderer callers can
 * only inspect the safe projection, answer one exact pending request, or
 * revoke a bounded session grant through its revocation-only handle.
 */
export class HttpGuiApprovalTransport {
  constructor(
    private readonly desktopExecutor?: StudyAiDesktopCommandExecutor,
  ) {}

  async inspect(
    binding: ApprovalProjectBinding,
    signal?: AbortSignal,
  ): Promise<ApprovalGuiState> {
    const data = await this.post({
      ...baseCommand(binding),
      command: "inspect_gui_approval_state",
    }, signal);
    if (
      data.kind !== "gui_approval_state" ||
      data.state.sessionId !== binding.sessionId
    ) {
      throw invalidTarget();
    }
    return data.state;
  }

  async allow(
    project: ApprovalProjectBinding,
    approval: ApprovalActionBinding,
    mode: "once" | "session",
    signal?: AbortSignal,
  ): Promise<ApprovalResolutionResult> {
    return this.resolve(
      project,
      approval,
      {
        ...baseCommand(project),
        command: "gui_allow_approval",
        ...approvalCommandBinding(approval),
        allowMode: mode,
        ...(mode === "session"
          ? { grantDurationMs: GUI_SESSION_GRANT_DURATION_MS }
          : {}),
      },
      mode === "session" ? "allow_session" : "allow_once",
      signal,
    );
  }

  async deny(
    project: ApprovalProjectBinding,
    approval: ApprovalActionBinding,
    signal?: AbortSignal,
  ): Promise<ApprovalResolutionResult> {
    return this.resolve(
      project,
      approval,
      {
        ...baseCommand(project),
        command: "gui_deny_approval",
        ...approvalCommandBinding(approval),
      },
      "deny",
      signal,
    );
  }

  async cancel(
    project: ApprovalProjectBinding,
    approval: ApprovalActionBinding,
    signal?: AbortSignal,
  ): Promise<ApprovalResolutionResult> {
    return this.resolve(
      project,
      approval,
      {
        ...baseCommand(project),
        command: "gui_cancel_approval",
        ...approvalCommandBinding(approval),
      },
      "cancel",
      signal,
    );
  }

  async revoke(
    project: ApprovalProjectBinding,
    revocationId: string,
    signal?: AbortSignal,
  ): Promise<ApprovalGuiSessionGrant> {
    const data = await this.post({
      ...baseCommand(project),
      command: "gui_revoke_session_grant",
      revocationId,
    }, signal);
    if (
      data.kind !== "gui_session_grant_revoked" ||
      data.projectId !== project.projectId ||
      data.grantId !== project.grantId ||
      data.sessionId !== project.sessionId ||
      data.grant.sessionId !== project.sessionId ||
      data.grant.revocationId !== revocationId ||
      data.grant.status !== "revoked"
    ) {
      throw invalidTarget();
    }
    return data.grant;
  }

  private async resolve(
    project: ApprovalProjectBinding,
    approval: ApprovalActionBinding,
    command: ApprovalCoreCommand,
    expectedDecision: ApprovalCoreDecision,
    signal?: AbortSignal,
  ): Promise<ApprovalResolutionResult> {
    if (approval.sessionId !== project.sessionId) {
      throw invalidTarget();
    }
    const data = await this.post(command, signal);
    if (
      data.kind !== "gui_approval_resolved" ||
      data.projectId !== project.projectId ||
      data.grantId !== project.grantId ||
      data.sessionId !== project.sessionId ||
      data.approvalId !== approval.approvalId ||
      data.runId !== approval.runId ||
      data.toolCallId !== approval.toolCallId ||
      data.callDigest !== approval.callDigest ||
      data.policyDigest !== approval.policyDigest ||
      data.requestExpiresAt !== approval.requestExpiresAt ||
      data.decision !== expectedDecision ||
      (data.grant !== undefined &&
        (data.grant.sessionId !== project.sessionId ||
          data.grant.toolName !== approval.toolName ||
          data.grant.callDigest !== approval.callDigest ||
          data.grant.policyDigest !== approval.policyDigest ||
          data.grant.status !== "active")) ||
      (expectedDecision === "allow_session") !==
        (data.grant !== undefined)
    ) {
      throw invalidTarget();
    }
    return {
      approvalId: data.approvalId,
      decision: data.decision,
      ...(data.grant ? { grant: data.grant } : {}),
    };
  }

  private async post(
    command: ApprovalCoreCommand,
    signal?: AbortSignal,
  ) {
    const requestId = `approval-request-${crypto.randomUUID()}`;
    const request = {
      ...command,
      schemaVersion: APPROVAL_CORE_SCHEMA_VERSION,
      requestId,
    };
    if (signal?.aborted) {
      throw unavailable();
    }
    let raw: unknown;
    if (this.desktopExecutor) {
      try {
        raw = await this.desktopExecutor(request);
        if (signal?.aborted) {
          throw new Error("Desktop request was cancelled.");
        }
      } catch {
        throw unavailable();
      }
    } else {
      let response: Response;
      try {
        response = await fetch("/api/approval", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(request),
          signal,
        });
      } catch {
        throw unavailable();
      }
      if (!response.ok) {
        throw new ApprovalTransportError(
          "HOST_UNAVAILABLE",
          "本地 Approval Core 拒绝了连接。",
        );
      }
      try {
        raw = await response.json();
      } catch {
        throw new ApprovalTransportError(
          "UNKNOWN_SCHEMA",
          "Approval Core 响应无效或版本不受支持。",
        );
      }
    }
    let decoded;
    try {
      decoded = decodeApprovalCoreResponse(raw);
    } catch {
      throw new ApprovalTransportError(
        "UNKNOWN_SCHEMA",
        "Approval Core 响应无效或版本不受支持。",
      );
    }
    if (decoded.requestId !== requestId) {
      throw invalidTarget();
    }
    if (!decoded.ok) {
      throw new ApprovalTransportError(
        decoded.error.code,
        decoded.error.message,
      );
    }
    return decoded.data;
  }
}

function unavailable(): ApprovalTransportError {
  return new ApprovalTransportError(
    "HOST_UNAVAILABLE",
    "本地 Approval Core 不可用或请求已取消。",
  );
}

function baseCommand(binding: ApprovalProjectBinding) {
  return {
    schemaVersion: APPROVAL_CORE_SCHEMA_VERSION,
    requestId: "renderer-filled",
    projectId: binding.projectId,
    grantId: binding.grantId,
    sessionId: binding.sessionId,
  };
}

function approvalCommandBinding(binding: ApprovalActionBinding) {
  return {
    approvalId: binding.approvalId,
    runId: binding.runId,
    toolCallId: binding.toolCallId,
    callDigest: binding.callDigest,
    policyDigest: binding.policyDigest,
    requestExpiresAt: binding.requestExpiresAt,
  };
}

function invalidTarget(): ApprovalTransportError {
  return new ApprovalTransportError(
    "INVALID_REQUEST",
    "Approval Core 响应与当前精确绑定不匹配。",
  );
}
