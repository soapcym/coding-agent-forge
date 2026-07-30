/**
 * Approval Core v2 Host contract.
 *
 * This contract is intentionally separate from the current renderer/Core
 * schema-v1 bundle. G4 Host/Core can stabilize approval authority without
 * granting the existing renderer an approval capability or regenerating GUI
 * assets. A later renderer integration may consume this exact schema through a
 * narrow transport.
 */
export const APPROVAL_CORE_SCHEMA_VERSION = 2 as const;

export const APPROVAL_CORE_LIMITS = {
  maxRequestIdLength: 128,
  maxIdentifierLength: 128,
  maxDisplayTextBytes: 2 * 1024,
  maxPendingApprovals: 8,
  maxSessionGrants: 64,
  maxPendingLifetimeMs: 5 * 60 * 1000,
  allowedGrantDurationsMs: [
    5 * 60 * 1000,
    15 * 60 * 1000,
    30 * 60 * 1000,
  ],
} as const;

export type ApprovalCoreDecision =
  | "allow_once"
  | "allow_session"
  | "deny";

export type ApprovalCoreErrorCode =
  | "INVALID_REQUEST"
  | "UNKNOWN_SCHEMA"
  | "UNKNOWN_COMMAND"
  | "PROJECT_NOT_FOUND"
  | "GRANT_NOT_FOUND"
  | "GRANT_REVOKED"
  | "GRANT_INVALID"
  | "SESSION_NOT_FOUND"
  | "APPROVAL_NOT_FOUND"
  | "APPROVAL_STALE"
  | "APPROVAL_EXPIRED"
  | "APPROVAL_SESSION_CLOSED"
  | "SESSION_GRANT_NOT_FOUND"
  | "SESSION_GRANT_REVOKED"
  | "SESSION_GRANT_EXPIRED"
  | "SESSION_GRANT_LIMIT_REACHED"
  | "HOST_UNAVAILABLE"
  | "HOST_INTERNAL_ERROR";

export interface ApprovalCorePendingRequest {
  approvalId: string;
  sessionId: string;
  runId: string;
  toolCallId: string;
  toolName: string;
  callDigest: string;
  policyDigest: string;
  summary: string;
  reason: string;
  requestedAt: string;
  expiresAt: string;
  choices: readonly ["allow_once", "allow_session", "deny"];
}

export type ApprovalCoreGrantStatus = "active" | "revoked" | "expired";

export interface ApprovalCoreSessionGrant {
  sessionGrantId: string;
  sessionId: string;
  toolName: string;
  callDigest: string;
  policyDigest: string;
  scope: "exact_input";
  createdAt: string;
  expiresAt: string;
  status: ApprovalCoreGrantStatus;
  terminalReason?: "user_revoked" | "expired" | "session_closed" | "host_closed";
}

export interface ApprovalCoreState {
  sessionId: string;
  closed: boolean;
  pending: ApprovalCorePendingRequest[];
  grants: ApprovalCoreSessionGrant[];
}

interface ApprovalCoreCommandBase {
  schemaVersion: typeof APPROVAL_CORE_SCHEMA_VERSION;
  requestId: string;
  projectId: string;
  grantId: string;
  sessionId: string;
}

export type ApprovalCoreCommand =
  | (ApprovalCoreCommandBase & {
      command: "inspect_approval_state";
    })
  | (ApprovalCoreCommandBase & {
      command: "resolve_approval";
      approvalId: string;
      runId: string;
      toolCallId: string;
      callDigest: string;
      policyDigest: string;
      requestExpiresAt: string;
      decision: ApprovalCoreDecision;
      grantDurationMs?: number;
    })
  | (ApprovalCoreCommandBase & {
      command: "revoke_session_grant";
      sessionGrantId: string;
    })
  | (ApprovalCoreCommandBase & {
      command: "close_session";
      confirmed: true;
    });

export type ApprovalCoreResponseData =
  | {
      kind: "approval_state";
      state: ApprovalCoreState;
    }
  | {
      kind: "approval_resolved";
      sessionId: string;
      approvalId: string;
      decision: ApprovalCoreDecision;
      sessionGrant?: ApprovalCoreSessionGrant;
    }
  | {
      kind: "session_grant_revoked";
      sessionId: string;
      grant: ApprovalCoreSessionGrant;
    }
  | {
      kind: "session_closed";
      sessionId: string;
      pendingDenied: number;
      grantsRevoked: number;
    };

export type ApprovalCoreResponse =
  | {
      schemaVersion: typeof APPROVAL_CORE_SCHEMA_VERSION;
      requestId: string;
      ok: true;
      data: ApprovalCoreResponseData;
    }
  | {
      schemaVersion: typeof APPROVAL_CORE_SCHEMA_VERSION;
      requestId: string;
      ok: false;
      error: {
        code: ApprovalCoreErrorCode;
        message: string;
      };
    };

type RecordValue = Record<string, unknown>;

export class ApprovalContractDecodeError extends Error {
  constructor(
    readonly code: Extract<
      ApprovalCoreErrorCode,
      "INVALID_REQUEST" | "UNKNOWN_SCHEMA" | "UNKNOWN_COMMAND"
    >,
    message: string,
  ) {
    super(message);
    this.name = "ApprovalContractDecodeError";
  }
}

export function decodeApprovalCoreCommand(raw: unknown): ApprovalCoreCommand {
  if (!isRecord(raw)) {
    throw new ApprovalContractDecodeError(
      "INVALID_REQUEST",
      "Approval Core request must be an object.",
    );
  }
  if (raw.schemaVersion !== APPROVAL_CORE_SCHEMA_VERSION) {
    throw new ApprovalContractDecodeError(
      "UNKNOWN_SCHEMA",
      "Unsupported Approval Core schema version.",
    );
  }
  if (
    !isIdentifier(raw.requestId) ||
    !isIdentifier(raw.projectId) ||
    !isIdentifier(raw.grantId) ||
    !isIdentifier(raw.sessionId) ||
    !isBoundedString(raw.command, 64)
  ) {
    throw new ApprovalContractDecodeError(
      "INVALID_REQUEST",
      "Approval Core request identifiers are invalid.",
    );
  }
  const base = [
    "schemaVersion",
    "requestId",
    "projectId",
    "grantId",
    "sessionId",
    "command",
  ];
  switch (raw.command) {
    case "inspect_approval_state":
      if (hasExactKeys(raw, base)) {
        return raw as unknown as ApprovalCoreCommand;
      }
      break;
    case "resolve_approval": {
      const decision = raw.decision;
      const grantDurationAllowed =
        decision === "allow_session"
          ? isAllowedGrantDuration(raw.grantDurationMs)
          : raw.grantDurationMs === undefined;
      if (
        hasExactKeys(
          raw,
          [
            ...base,
            "approvalId",
            "runId",
            "toolCallId",
            "callDigest",
            "policyDigest",
            "requestExpiresAt",
            "decision",
          ],
          ["grantDurationMs"],
        ) &&
        isIdentifier(raw.approvalId) &&
        isIdentifier(raw.runId) &&
        isIdentifier(raw.toolCallId) &&
        isDigest(raw.callDigest) &&
        isDigest(raw.policyDigest) &&
        isIsoTimestamp(raw.requestExpiresAt) &&
        isDecision(decision) &&
        grantDurationAllowed
      ) {
        return raw as unknown as ApprovalCoreCommand;
      }
      break;
    }
    case "revoke_session_grant":
      if (
        hasExactKeys(raw, [...base, "sessionGrantId"]) &&
        isIdentifier(raw.sessionGrantId)
      ) {
        return raw as unknown as ApprovalCoreCommand;
      }
      break;
    case "close_session":
      if (
        hasExactKeys(raw, [...base, "confirmed"]) &&
        raw.confirmed === true
      ) {
        return raw as unknown as ApprovalCoreCommand;
      }
      break;
    default:
      throw new ApprovalContractDecodeError(
        "UNKNOWN_COMMAND",
        "Unknown Approval Core command.",
      );
  }
  throw new ApprovalContractDecodeError(
    "INVALID_REQUEST",
    "Approval Core request contains missing, invalid, or extra fields.",
  );
}

export function decodeApprovalCoreResponse(raw: unknown): ApprovalCoreResponse {
  if (
    !isRecord(raw) ||
    raw.schemaVersion !== APPROVAL_CORE_SCHEMA_VERSION ||
    !isIdentifier(raw.requestId) ||
    typeof raw.ok !== "boolean"
  ) {
    throw new Error("Invalid or unsupported Approval Core response.");
  }
  if (raw.ok === false) {
    if (
      !hasExactKeys(raw, ["schemaVersion", "requestId", "ok", "error"]) ||
      !isRecord(raw.error) ||
      !hasExactKeys(raw.error, ["code", "message"]) ||
      !APPROVAL_CORE_ERROR_CODES.includes(
        raw.error.code as ApprovalCoreErrorCode,
      ) ||
      !isBoundedString(raw.error.message, 1_000)
    ) {
      throw new Error("Invalid Approval Core error response.");
    }
    return raw as unknown as ApprovalCoreResponse;
  }
  if (
    !hasExactKeys(raw, ["schemaVersion", "requestId", "ok", "data"]) ||
    !isRecord(raw.data)
  ) {
    throw new Error("Invalid Approval Core success response.");
  }
  validateResponseData(raw.data);
  return raw as unknown as ApprovalCoreResponse;
}

export function isApprovalIdentifier(value: unknown): value is string {
  return isIdentifier(value);
}

export function isApprovalDigest(value: unknown): value is string {
  return isDigest(value);
}

function validateResponseData(data: RecordValue): void {
  switch (data.kind) {
    case "approval_state":
      if (
        !hasExactKeys(data, ["kind", "state"]) ||
        !isApprovalState(data.state)
      ) {
        throw new Error("Invalid Approval Core state response.");
      }
      return;
    case "approval_resolved":
      if (
        !hasExactKeys(
          data,
          ["kind", "sessionId", "approvalId", "decision"],
          ["sessionGrant"],
        ) ||
        !isIdentifier(data.sessionId) ||
        !isIdentifier(data.approvalId) ||
        !isDecision(data.decision) ||
        (data.sessionGrant !== undefined &&
          !isSessionGrant(data.sessionGrant)) ||
        (data.decision === "allow_session") !==
          (data.sessionGrant !== undefined) ||
        (isRecord(data.sessionGrant) &&
          (data.sessionGrant.sessionId !== data.sessionId ||
            data.sessionGrant.status !== "active"))
      ) {
        throw new Error("Invalid Approval Core resolution response.");
      }
      return;
    case "session_grant_revoked":
      if (
        !hasExactKeys(data, ["kind", "sessionId", "grant"]) ||
        !isIdentifier(data.sessionId) ||
        !isSessionGrant(data.grant) ||
        data.grant.sessionId !== data.sessionId ||
        data.grant.status !== "revoked"
      ) {
        throw new Error("Invalid Approval Core revocation response.");
      }
      return;
    case "session_closed":
      if (
        !hasExactKeys(data, [
          "kind",
          "sessionId",
          "pendingDenied",
          "grantsRevoked",
        ]) ||
        !isIdentifier(data.sessionId) ||
        !isNonNegativeInteger(data.pendingDenied) ||
        !isNonNegativeInteger(data.grantsRevoked)
      ) {
        throw new Error("Invalid Approval Core session-close response.");
      }
      return;
    default:
      throw new Error("Unknown Approval Core response kind.");
  }
}

function isApprovalState(value: unknown): value is ApprovalCoreState {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["sessionId", "closed", "pending", "grants"]) &&
    isIdentifier(value.sessionId) &&
    typeof value.closed === "boolean" &&
    Array.isArray(value.pending) &&
    value.pending.length <= APPROVAL_CORE_LIMITS.maxPendingApprovals &&
    value.pending.every(
      (pending) =>
        isPendingRequest(pending) && pending.sessionId === value.sessionId,
    ) &&
    new Set(
      value.pending
        .filter(isRecord)
        .map((pending) => pending.approvalId),
    ).size === value.pending.length &&
    Array.isArray(value.grants) &&
    value.grants.length <= APPROVAL_CORE_LIMITS.maxSessionGrants &&
    value.grants.every(
      (grant) =>
        isSessionGrant(grant) && grant.sessionId === value.sessionId,
    ) &&
    new Set(
      value.grants
        .filter(isRecord)
        .map((grant) => grant.sessionGrantId),
    ).size === value.grants.length &&
    (!value.closed ||
      (value.pending.length === 0 &&
        value.grants.every(
          (grant) =>
            isRecord(grant) && grant.status !== "active",
        )))
  );
}

function isPendingRequest(
  value: unknown,
): value is ApprovalCorePendingRequest {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      "approvalId",
      "sessionId",
      "runId",
      "toolCallId",
      "toolName",
      "callDigest",
      "policyDigest",
      "summary",
      "reason",
      "requestedAt",
      "expiresAt",
      "choices",
    ]) &&
    isIdentifier(value.approvalId) &&
    isIdentifier(value.sessionId) &&
    isIdentifier(value.runId) &&
    isIdentifier(value.toolCallId) &&
    isIdentifier(value.toolName) &&
    isDigest(value.callDigest) &&
    isDigest(value.policyDigest) &&
    isDisplayText(value.summary) &&
    isDisplayText(value.reason) &&
    isIsoTimestamp(value.requestedAt) &&
    isIsoTimestamp(value.expiresAt) &&
    Date.parse(value.expiresAt) > Date.parse(value.requestedAt) &&
    Date.parse(value.expiresAt) - Date.parse(value.requestedAt) <=
      APPROVAL_CORE_LIMITS.maxPendingLifetimeMs &&
    Array.isArray(value.choices) &&
    value.choices.length === 3 &&
    value.choices[0] === "allow_once" &&
    value.choices[1] === "allow_session" &&
    value.choices[2] === "deny"
  );
}

function isSessionGrant(
  value: unknown,
): value is ApprovalCoreSessionGrant {
  if (
    !isRecord(value) ||
    !hasExactKeys(
      value,
      [
        "sessionGrantId",
        "sessionId",
        "toolName",
        "callDigest",
        "policyDigest",
        "scope",
        "createdAt",
        "expiresAt",
        "status",
      ],
      ["terminalReason"],
    ) ||
    !isIdentifier(value.sessionGrantId) ||
    !isIdentifier(value.sessionId) ||
    !isIdentifier(value.toolName) ||
    !isDigest(value.callDigest) ||
    !isDigest(value.policyDigest) ||
    value.scope !== "exact_input" ||
    !isIsoTimestamp(value.createdAt) ||
    !isIsoTimestamp(value.expiresAt) ||
    Date.parse(value.expiresAt) <= Date.parse(value.createdAt) ||
    !isAllowedGrantDuration(
      Date.parse(value.expiresAt) - Date.parse(value.createdAt),
    ) ||
    !["active", "revoked", "expired"].includes(value.status as string)
  ) {
    return false;
  }
  if (value.status === "active") {
    return value.terminalReason === undefined;
  }
  return (
    (value.status === "expired" && value.terminalReason === "expired") ||
    (value.status === "revoked" &&
      ["user_revoked", "session_closed", "host_closed"].includes(
        value.terminalReason as string,
      ))
  );
}

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: RecordValue,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set([...required, ...optional]);
  return (
    required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => allowed.has(key))
  );
}

function isIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= APPROVAL_CORE_LIMITS.maxIdentifierLength &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(value)
  );
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength
  );
}

function isDisplayText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    new TextEncoder().encode(value).byteLength <=
      APPROVAL_CORE_LIMITS.maxDisplayTextBytes
  );
}

function isIsoTimestamp(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 64
  ) {
    return false;
  }
  const parsed = Date.parse(value);
  return !Number.isNaN(parsed) && new Date(parsed).toISOString() === value;
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isDecision(value: unknown): value is ApprovalCoreDecision {
  return (
    value === "allow_once" ||
    value === "allow_session" ||
    value === "deny"
  );
}

function isAllowedGrantDuration(value: unknown): value is number {
  return APPROVAL_CORE_LIMITS.allowedGrantDurationsMs.includes(
    value as (typeof APPROVAL_CORE_LIMITS.allowedGrantDurationsMs)[number],
  );
}

const APPROVAL_CORE_ERROR_CODES: readonly ApprovalCoreErrorCode[] = [
  "INVALID_REQUEST",
  "UNKNOWN_SCHEMA",
  "UNKNOWN_COMMAND",
  "PROJECT_NOT_FOUND",
  "GRANT_NOT_FOUND",
  "GRANT_REVOKED",
  "GRANT_INVALID",
  "SESSION_NOT_FOUND",
  "APPROVAL_NOT_FOUND",
  "APPROVAL_STALE",
  "APPROVAL_EXPIRED",
  "APPROVAL_SESSION_CLOSED",
  "SESSION_GRANT_NOT_FOUND",
  "SESSION_GRANT_REVOKED",
  "SESSION_GRANT_EXPIRED",
  "SESSION_GRANT_LIMIT_REACHED",
  "HOST_UNAVAILABLE",
  "HOST_INTERNAL_ERROR",
];
