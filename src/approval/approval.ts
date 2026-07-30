import { createHash } from "node:crypto";

export type ApprovalDecision = "approved" | "denied";

export interface ApprovalRequest {
  requestId: string;
  toolName: string;
  callDigest: string;
  /**
   * Approval Core v2 policy fingerprint. Legacy one-shot callers may omit it.
   */
  policyDigest?: string;
  summary: string;
  reason: string;
}

export interface ApprovalResponse {
  requestId: string;
  callDigest: string;
  decision: ApprovalDecision;
  authorization?: ApprovalAuthorization;
}

export type ApprovalAuthorization =
  | {
      mode: "one_shot";
    }
  | {
      mode: "session_grant";
      sessionGrantId: string;
    };

export interface ApprovalExecutionBinding {
  schemaVersion: 2;
  sessionId: string;
  runId: string;
  toolCallId: string;
  sessionGrantMode: "eligible" | "fresh_only";
}

export interface ApprovalCallbackOptions {
  signal: AbortSignal;
  /**
   * Host/Core-only execution binding. Legacy one-shot callbacks may ignore it;
   * reusable session-grant providers must require and validate every field.
   */
  binding?: ApprovalExecutionBinding;
}

export type ApprovalCallback = (
  request: ApprovalRequest,
  options: ApprovalCallbackOptions,
) => Promise<ApprovalResponse>;

export interface ApprovalAuthorizationValidation {
  request: ApprovalRequest;
  binding: ApprovalExecutionBinding;
  authorization: ApprovalAuthorization;
}

export type ApprovalAuthorizationValidator = (
  validation: ApprovalAuthorizationValidation,
) => boolean;

export type ApprovalResolutionReason =
  | "approved"
  | "session_grant"
  | "user_denied"
  | "missing_callback"
  | "cancelled"
  | "timed_out"
  | "callback_failed"
  | "stale_response"
  | "invalid_input";

export type ApprovalEvent =
  | {
      type: "approval_requested";
      callIndex: number;
      request: ApprovalRequest;
    }
  | {
      type: "approval_resolved";
      callIndex: number;
      requestId: string;
      toolName: string;
      decision: ApprovalDecision;
      reason: ApprovalResolutionReason;
    };

export type ApprovalEventListener = (event: ApprovalEvent) => void;

export interface ApprovalInputSnapshot {
  input: unknown;
  digest: string;
}

export interface ApprovalInputBinding {
  toolName: string;
  workspace: string;
}

const MAX_APPROVAL_INPUT_BYTES = 2 * 1024 * 1024;
const MAX_APPROVAL_SUMMARY_BYTES = 2 * 1024;
const REDACTED = "[REDACTED]";

export function snapshotApprovalInput(
  input: unknown,
  binding?: ApprovalInputBinding,
): ApprovalInputSnapshot {
  const normalized = normalizeJson(input);
  const canonical = canonicalJson(
    binding === undefined
      ? normalized
      : nullPrototypeRecord({
          version: 1,
          toolName: binding.toolName,
          workspace: binding.workspace,
          input: normalized,
        }),
  );
  if (Buffer.byteLength(canonical, "utf8") > MAX_APPROVAL_INPUT_BYTES) {
    throw new Error("Tool input exceeds the approval snapshot limit.");
  }
  return {
    input: normalized,
    digest: createHash("sha256").update(canonical).digest("hex"),
  };
}

export function sanitizeApprovalSummary(input: string): string {
  let text = input.replace(
    /[\u0000-\u001f\u007f-\u009f]/gu,
    (character) =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  for (const pattern of [
    /\bAuthorization\s*[:=]\s*[^\r\n]+/giu,
    /\bProxy-Authorization\s*[:=]\s*[^\r\n]+/giu,
    /\bSet-Cookie\s*[:=]\s*[^\r\n]+/giu,
    /\bCookie\s*[:=]\s*[^\r\n]+/giu,
    /\bBearer\s+[A-Za-z0-9._~+/=-]+/giu,
    /\b(api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|password|secret)\s*[:=]\s*["']?[^"'\s,;]+["']?/giu,
  ]) {
    text = text.replace(pattern, (match) => {
      const separator = match.search(/[:=]/u);
      return separator >= 0
        ? `${match.slice(0, separator + 1)} ${REDACTED}`
        : REDACTED;
    });
  }
  return truncateUtf8(text, MAX_APPROVAL_SUMMARY_BYTES);
}

function normalizeJson(value: unknown): unknown {
  const active = new Set<object>();

  const visit = (candidate: unknown): unknown => {
    if (
      candidate === null ||
      typeof candidate === "string" ||
      typeof candidate === "boolean"
    ) {
      return candidate;
    }
    if (typeof candidate === "number") {
      if (!Number.isFinite(candidate) || Object.is(candidate, -0)) {
        throw new Error(
          "Tool input must contain only finite, non-negative-zero JSON numbers.",
        );
      }
      return candidate;
    }
    if (Array.isArray(candidate)) {
      if (active.has(candidate)) {
        throw new Error("Tool input must not contain cycles.");
      }
      active.add(candidate);
      if (
        Object.getOwnPropertySymbols(candidate).length > 0 ||
        Object.keys(candidate).some(
          (key) => !/^(?:0|[1-9][0-9]*)$/u.test(key),
        )
      ) {
        throw new Error("Tool input arrays must contain only indexed items.");
      }
      const result: unknown[] = [];
      for (let index = 0; index < candidate.length; index += 1) {
        if (!Object.hasOwn(candidate, index)) {
          throw new Error("Tool input arrays must not be sparse.");
        }
        result.push(visit(candidate[index]));
      }
      active.delete(candidate);
      return result;
    }
    if (typeof candidate === "object") {
      if (active.has(candidate)) {
        throw new Error("Tool input must not contain cycles.");
      }
      const prototype = Object.getPrototypeOf(candidate);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new Error("Tool input must be a JSON object.");
      }
      if (Object.getOwnPropertySymbols(candidate).length > 0) {
        throw new Error("Tool input must not contain symbol keys.");
      }
      active.add(candidate);
      const record = candidate as Record<string, unknown>;
      const result: Record<string, unknown> = Object.create(null);
      for (const key of Object.keys(record).sort()) {
        const item = record[key];
        if (item === undefined) {
          throw new Error("Tool input must not contain undefined values.");
        }
        result[key] = visit(item);
      }
      active.delete(candidate);
      return result;
    }
    throw new Error("Tool input must be JSON-compatible.");
  };

  return visit(value);
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value);
}

function nullPrototypeRecord(
  input: Record<string, unknown>,
): Record<string, unknown> {
  const output: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(input)) {
    output[key] = value;
  }
  return output;
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return value;
  }
  let end = value.length;
  while (end > 0 && Buffer.byteLength(value.slice(0, end), "utf8") > maxBytes) {
    end -= 1;
  }
  if (end > 0 && isLowSurrogate(value.charCodeAt(end))) {
    end -= 1;
  }
  return value.slice(0, end);
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}
