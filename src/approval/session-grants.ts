import { randomUUID } from "node:crypto";

import type {
  ApprovalAuthorizationValidator,
  ApprovalCallback,
  ApprovalCallbackOptions,
  ApprovalRequest,
  ApprovalResponse,
} from "./approval.js";
import {
  APPROVAL_CORE_LIMITS,
  type ApprovalCoreCommand,
  type ApprovalCoreDecision,
  type ApprovalCorePendingRequest,
  type ApprovalCoreSessionGrant,
  type ApprovalCoreState,
} from "./approval-contract.js";

type ResolveApprovalCommand = Extract<
  ApprovalCoreCommand,
  { command: "resolve_approval" }
>;

interface PendingApproval {
  view: ApprovalCorePendingRequest;
  request: ApprovalRequest;
  signal: AbortSignal;
  onAbort: () => void;
  timeout: NodeJS.Timeout;
  resolve: (response: ApprovalResponse) => void;
}

interface OneShotAuthorization {
  requestId: string;
  sessionId: string;
  runId: string;
  toolCallId: string;
  toolName: string;
  callDigest: string;
  policyDigest: string;
  expiresAt: string;
}

export interface SessionApprovalManagerOptions {
  sessionId: string;
  nowFactory?: () => Date;
  idFactory?: () => string;
  requestLifetimeMs?: number;
}

export interface SessionApprovalResolution {
  approvalId: string;
  decision: ApprovalCoreDecision;
  sessionGrant?: ApprovalCoreSessionGrant;
}

export interface SessionApprovalCloseResult {
  pendingDenied: number;
  grantsRevoked: number;
}

export class SessionApprovalError extends Error {
  constructor(
    readonly code:
      | "APPROVAL_NOT_FOUND"
      | "APPROVAL_STALE"
      | "APPROVAL_EXPIRED"
      | "APPROVAL_SESSION_CLOSED"
      | "SESSION_GRANT_NOT_FOUND"
      | "SESSION_GRANT_REVOKED"
      | "SESSION_GRANT_EXPIRED"
      | "SESSION_GRANT_LIMIT_REACHED",
    message: string,
  ) {
    super(message);
    this.name = "SessionApprovalError";
  }
}

/**
 * Process-local session authority for Approval Core v2.
 *
 * A grant is reusable only for the same session, tool name, and exact
 * workspace-bound Action 12 call digest. It is consulted for every ask call;
 * static deny and tool-internal policy checks remain outside and authoritative.
 */
export class SessionApprovalManager {
  private readonly sessionId: string;
  private readonly nowFactory: () => Date;
  private readonly idFactory: () => string;
  private readonly requestLifetimeMs: number;
  private readonly pending = new Map<string, PendingApproval>();
  private readonly grants = new Map<string, ApprovalCoreSessionGrant>();
  private readonly oneShotAuthorizations =
    new Map<string, OneShotAuthorization>();
  private readonly terminalApprovals = new Map<
    string,
    "resolved" | "expired" | "aborted" | "session_closed" | "host_closed"
  >();
  private closed = false;

  constructor(options: SessionApprovalManagerOptions) {
    this.sessionId = options.sessionId;
    this.nowFactory = options.nowFactory ?? (() => new Date());
    this.idFactory = options.idFactory ?? randomUUID;
    this.requestLifetimeMs =
      options.requestLifetimeMs ??
      APPROVAL_CORE_LIMITS.maxPendingLifetimeMs;
    if (!isIdentifier(this.sessionId)) {
      throw new Error("Approval session ID must be a safe identifier.");
    }
    if (
      !Number.isSafeInteger(this.requestLifetimeMs) ||
      this.requestLifetimeMs < 1 ||
      this.requestLifetimeMs >
        APPROVAL_CORE_LIMITS.maxPendingLifetimeMs
    ) {
      throw new Error("Approval request lifetime is outside the safe bound.");
    }
  }

  readonly callback: ApprovalCallback = async (
    request,
    options,
  ): Promise<ApprovalResponse> => {
    this.expireNow();
    if (this.closed || options.signal.aborted) {
      return deniedResponse(request);
    }
    if (!validRequest(request)) {
      return deniedResponse(request);
    }
    const binding = validBinding(options, this.sessionId);
    if (!binding) {
      return deniedResponse(request);
    }
    const matchingGrant = [...this.grants.values()].find(
      (grant) =>
        binding.sessionGrantMode === "eligible" &&
        grant.status === "active" &&
        grant.sessionId === binding.sessionId &&
        grant.toolName === request.toolName &&
        grant.callDigest === request.callDigest &&
        grant.policyDigest === request.policyDigest,
    );
    if (matchingGrant) {
      return {
        requestId: request.requestId,
        callDigest: request.callDigest,
        decision: "approved",
        authorization: {
          mode: "session_grant",
          sessionGrantId: matchingGrant.sessionGrantId,
        },
      };
    }
    if (
      this.pending.size >= APPROVAL_CORE_LIMITS.maxPendingApprovals ||
      this.pending.has(request.requestId)
    ) {
      return deniedResponse(request);
    }

    const requestedAt = this.nowFactory();
    const expiresAt = new Date(
      requestedAt.getTime() + this.requestLifetimeMs,
    );
    return new Promise<ApprovalResponse>((resolve) => {
      const onAbort = () => {
        const pending = this.pending.get(request.requestId);
        if (pending) {
          this.finishPending(
            pending,
            deniedResponse(request),
            "aborted",
          );
        }
      };
      const timeout = setTimeout(() => {
        const pending = this.pending.get(request.requestId);
        if (pending) {
          this.finishPending(
            pending,
            deniedResponse(request),
            "expired",
          );
        }
      }, this.requestLifetimeMs);
      timeout.unref?.();
      const pending: PendingApproval = {
        view: {
          approvalId: request.requestId,
          sessionId: binding.sessionId,
          runId: binding.runId,
          toolCallId: binding.toolCallId,
          toolName: request.toolName,
          callDigest: request.callDigest,
          policyDigest: request.policyDigest!,
          summary: request.summary,
          reason: request.reason,
          requestedAt: requestedAt.toISOString(),
          expiresAt: expiresAt.toISOString(),
          choices: ["allow_once", "allow_session", "deny", "cancel"],
        },
        request,
        signal: options.signal,
        onAbort,
        timeout,
        resolve,
      };
      this.pending.set(request.requestId, pending);
      options.signal.addEventListener("abort", onAbort, { once: true });
      if (options.signal.aborted) {
        onAbort();
      }
    });
  };

  readonly validateAuthorization: ApprovalAuthorizationValidator = ({
    request,
    binding,
    authorization,
  }): boolean => {
    this.expireNow();
    if (
      this.closed ||
      !validRequest(request) ||
      !validExecutionBinding(binding, this.sessionId)
    ) {
      return false;
    }
    if (authorization.mode === "one_shot") {
      const oneShot = this.oneShotAuthorizations.get(request.requestId);
      if (
        !oneShot ||
        Date.parse(oneShot.expiresAt) <= this.nowFactory().getTime() ||
        oneShot.sessionId !== binding.sessionId ||
        oneShot.runId !== binding.runId ||
        oneShot.toolCallId !== binding.toolCallId ||
        oneShot.toolName !== request.toolName ||
        oneShot.callDigest !== request.callDigest ||
        oneShot.policyDigest !== request.policyDigest
      ) {
        return false;
      }
      return true;
    }
    const grant = this.grants.get(authorization.sessionGrantId);
    return (
      grant?.status === "active" &&
      grant.sessionId === binding.sessionId &&
      grant.toolName === request.toolName &&
      grant.callDigest === request.callDigest &&
      grant.policyDigest === request.policyDigest
    );
  };

  snapshot(): ApprovalCoreState {
    this.expireNow();
    return {
      sessionId: this.sessionId,
      closed: this.closed,
      pending: [...this.pending.values()].map((pending) =>
        structuredClone(pending.view),
      ),
      grants: [...this.grants.values()].map((grant) =>
        structuredClone(grant),
      ),
    };
  }

  resolveApproval(
    command: ResolveApprovalCommand,
  ): SessionApprovalResolution {
    this.expireNow();
    if (this.closed) {
      throw new SessionApprovalError(
        "APPROVAL_SESSION_CLOSED",
        "The approval session is closed.",
      );
    }
    const pending = this.pending.get(command.approvalId);
    if (!pending) {
      const terminal = this.terminalApprovals.get(command.approvalId);
      throw new SessionApprovalError(
        terminal === "expired" ? "APPROVAL_EXPIRED" : "APPROVAL_NOT_FOUND",
        terminal === "expired"
          ? "The approval request has expired."
          : "The approval request is not pending.",
      );
    }
    if (
      command.sessionId !== pending.view.sessionId ||
      command.runId !== pending.view.runId ||
      command.toolCallId !== pending.view.toolCallId ||
      command.callDigest !== pending.view.callDigest ||
      command.policyDigest !== pending.view.policyDigest ||
      command.requestExpiresAt !== pending.view.expiresAt
    ) {
      throw new SessionApprovalError(
        "APPROVAL_STALE",
        "The approval response does not match the pending request.",
      );
    }
    if (Date.parse(pending.view.expiresAt) <= this.nowFactory().getTime()) {
      this.finishPending(
        pending,
        deniedResponse(pending.request),
        "expired",
      );
      throw new SessionApprovalError(
        "APPROVAL_EXPIRED",
        "The approval request has expired.",
      );
    }

    let sessionGrant: ApprovalCoreSessionGrant | undefined;
    if (command.decision === "allow_session") {
      sessionGrant = this.createGrant(
        pending,
        command.grantDurationMs!,
      );
    }
    const approved =
      command.decision === "allow_once" ||
      command.decision === "allow_session";
    if (command.decision === "allow_once") {
      this.rememberOneShotAuthorization(pending);
    }
    this.finishPending(
      pending,
      approved
        ? {
            requestId: pending.request.requestId,
            callDigest: pending.request.callDigest,
            decision: "approved",
            authorization: sessionGrant
              ? {
                  mode: "session_grant",
                  sessionGrantId: sessionGrant.sessionGrantId,
                }
              : { mode: "one_shot" },
          }
        : deniedResponse(pending.request),
      "resolved",
    );
    return {
      approvalId: command.approvalId,
      decision: command.decision,
      ...(sessionGrant
        ? { sessionGrant: structuredClone(sessionGrant) }
        : {}),
    };
  }

  revokeGrant(sessionGrantId: string): ApprovalCoreSessionGrant {
    this.expireNow();
    if (this.closed) {
      throw new SessionApprovalError(
        "APPROVAL_SESSION_CLOSED",
        "The approval session is closed.",
      );
    }
    const grant = this.grants.get(sessionGrantId);
    if (!grant) {
      throw new SessionApprovalError(
        "SESSION_GRANT_NOT_FOUND",
        "The session grant does not exist.",
      );
    }
    if (grant.status === "expired") {
      throw new SessionApprovalError(
        "SESSION_GRANT_EXPIRED",
        "The session grant has expired.",
      );
    }
    if (grant.status === "revoked") {
      throw new SessionApprovalError(
        "SESSION_GRANT_REVOKED",
        "The session grant is already revoked.",
      );
    }
    grant.status = "revoked";
    grant.terminalReason = "user_revoked";
    return structuredClone(grant);
  }

  close(
    reason: "session_closed" | "host_closed" = "session_closed",
  ): SessionApprovalCloseResult {
    if (this.closed) {
      return { pendingDenied: 0, grantsRevoked: 0 };
    }
    this.closed = true;
    let pendingDenied = 0;
    for (const pending of [...this.pending.values()]) {
      pendingDenied += 1;
      this.finishPending(
        pending,
        deniedResponse(pending.request),
        reason,
      );
    }
    let grantsRevoked = 0;
    for (const grant of this.grants.values()) {
      if (grant.status === "active") {
        grantsRevoked += 1;
        grant.status = "revoked";
        grant.terminalReason = reason;
      }
    }
    this.oneShotAuthorizations.clear();
    return { pendingDenied, grantsRevoked };
  }

  private rememberOneShotAuthorization(
    pending: PendingApproval,
  ): void {
    this.oneShotAuthorizations.set(pending.view.approvalId, {
      requestId: pending.view.approvalId,
      sessionId: pending.view.sessionId,
      runId: pending.view.runId,
      toolCallId: pending.view.toolCallId,
      toolName: pending.view.toolName,
      callDigest: pending.view.callDigest,
      policyDigest: pending.view.policyDigest,
      expiresAt: pending.view.expiresAt,
    });
    while (
      this.oneShotAuthorizations.size >
      APPROVAL_CORE_LIMITS.maxPendingApprovals
    ) {
      const oldest = this.oneShotAuthorizations.keys().next().value;
      if (typeof oldest !== "string") {
        break;
      }
      this.oneShotAuthorizations.delete(oldest);
    }
  }

  private createGrant(
    pending: PendingApproval,
    durationMs: number,
  ): ApprovalCoreSessionGrant {
    if (
      !APPROVAL_CORE_LIMITS.allowedGrantDurationsMs.includes(
        durationMs as (typeof APPROVAL_CORE_LIMITS.allowedGrantDurationsMs)[number],
      )
    ) {
      throw new SessionApprovalError(
        "APPROVAL_STALE",
        "The requested session-grant duration is not allowed.",
      );
    }
    this.trimTerminalGrants();
    if (this.grants.size >= APPROVAL_CORE_LIMITS.maxSessionGrants) {
      throw new SessionApprovalError(
        "SESSION_GRANT_LIMIT_REACHED",
        "The session grant limit has been reached.",
      );
    }
    const createdAt = this.nowFactory();
    const sessionGrantId = this.nextUniqueId(this.grants);
    const grant: ApprovalCoreSessionGrant = {
      sessionGrantId,
      sessionId: this.sessionId,
      toolName: pending.request.toolName,
      callDigest: pending.request.callDigest,
      policyDigest: pending.view.policyDigest,
      scope: "exact_input",
      createdAt: createdAt.toISOString(),
      expiresAt: new Date(
        createdAt.getTime() + durationMs,
      ).toISOString(),
      status: "active",
    };
    this.grants.set(sessionGrantId, grant);
    return grant;
  }

  private expireNow(): void {
    const now = this.nowFactory().getTime();
    for (const [requestId, oneShot] of this.oneShotAuthorizations) {
      if (Date.parse(oneShot.expiresAt) <= now) {
        this.oneShotAuthorizations.delete(requestId);
      }
    }
    for (const pending of [...this.pending.values()]) {
      if (Date.parse(pending.view.expiresAt) <= now) {
        this.finishPending(
          pending,
          deniedResponse(pending.request),
          "expired",
        );
      }
    }
    for (const grant of this.grants.values()) {
      if (
        grant.status === "active" &&
        Date.parse(grant.expiresAt) <= now
      ) {
        grant.status = "expired";
        grant.terminalReason = "expired";
      }
    }
  }

  private finishPending(
    pending: PendingApproval,
    response: ApprovalResponse,
    terminal:
      | "resolved"
      | "expired"
      | "aborted"
      | "session_closed"
      | "host_closed",
  ): void {
    if (!this.pending.delete(pending.view.approvalId)) {
      return;
    }
    clearTimeout(pending.timeout);
    pending.signal.removeEventListener("abort", pending.onAbort);
    this.rememberTerminalApproval(pending.view.approvalId, terminal);
    pending.resolve(response);
  }

  private rememberTerminalApproval(
    approvalId: string,
    terminal:
      | "resolved"
      | "expired"
      | "aborted"
      | "session_closed"
      | "host_closed",
  ): void {
    this.terminalApprovals.set(approvalId, terminal);
    while (
      this.terminalApprovals.size >
      APPROVAL_CORE_LIMITS.maxSessionGrants
    ) {
      const oldest = this.terminalApprovals.keys().next().value;
      if (typeof oldest !== "string") {
        break;
      }
      this.terminalApprovals.delete(oldest);
    }
  }

  private trimTerminalGrants(): void {
    while (this.grants.size >= APPROVAL_CORE_LIMITS.maxSessionGrants) {
      const terminal = [...this.grants.values()].find(
        (grant) => grant.status !== "active",
      );
      if (!terminal) {
        return;
      }
      this.grants.delete(terminal.sessionGrantId);
    }
  }

  private nextUniqueId(
    existing: Map<string, unknown>,
  ): string {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = `approval-grant-${this.idFactory()}`;
      if (isIdentifier(candidate) && !existing.has(candidate)) {
        return candidate;
      }
    }
    throw new SessionApprovalError(
      "SESSION_GRANT_LIMIT_REACHED",
      "A unique bounded session grant identifier could not be allocated.",
    );
  }
}

function validBinding(
  options: ApprovalCallbackOptions,
  expectedSessionId: string,
) {
  return validExecutionBinding(options.binding, expectedSessionId);
}

function validExecutionBinding(
  binding: ApprovalCallbackOptions["binding"],
  expectedSessionId: string,
) {
  return (
    binding?.schemaVersion === 2 &&
    binding.sessionId === expectedSessionId &&
    isIdentifier(binding.sessionId) &&
    isIdentifier(binding.runId) &&
    isIdentifier(binding.toolCallId) &&
    (binding.sessionGrantMode === "eligible" ||
      binding.sessionGrantMode === "fresh_only")
  )
    ? binding
    : undefined;
}

function deniedResponse(request: ApprovalRequest): ApprovalResponse {
  return {
    requestId: request.requestId,
    callDigest: request.callDigest,
    decision: "denied",
  };
}

function isIdentifier(value: string): boolean {
  return (
    value.length <= APPROVAL_CORE_LIMITS.maxIdentifierLength &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(value)
  );
}

function validRequest(request: ApprovalRequest): boolean {
  return (
    isIdentifier(request.requestId) &&
    isIdentifier(request.toolName) &&
    /^[a-f0-9]{64}$/u.test(request.callDigest) &&
    typeof request.policyDigest === "string" &&
    /^[a-f0-9]{64}$/u.test(request.policyDigest) &&
    new TextEncoder().encode(request.summary).byteLength <=
      APPROVAL_CORE_LIMITS.maxDisplayTextBytes &&
    new TextEncoder().encode(request.reason).byteLength <=
      APPROVAL_CORE_LIMITS.maxDisplayTextBytes
  );
}
