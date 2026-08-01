export const GUI_THREAD_SCHEMA_VERSION = 1 as const;

export const GUI_THREAD_LIMITS = {
  maxThreadsPerProject: 100,
  maxTitleBytes: 512,
  maxHistoryMessages: 200,
  maxHistoryMessageBytes: 16 * 1024,
  maxHistoryBytes: 256 * 1024,
  maxInstructionBytes: 64 * 1024,
} as const;

export type GuiThreadErrorCode =
  | "INVALID_REQUEST"
  | "UNKNOWN_SCHEMA"
  | "PROJECT_GRANT_REQUIRED"
  | "THREAD_NOT_FOUND"
  | "THREAD_BUSY"
  | "THREAD_STORE_UNAVAILABLE"
  | "LIVE_PROVIDER_UNAVAILABLE"
  | "HOST_UNAVAILABLE"
  | "HOST_INTERNAL_ERROR";

export interface GuiThreadSummary {
  threadId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  runCount: number;
}

export interface GuiThreadHistoryMessage {
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  redacted: boolean;
  truncated: boolean;
}

export interface GuiThreadProjection extends GuiThreadSummary {
  messages: GuiThreadHistoryMessage[];
  historyTruncated: boolean;
  continuation: {
    createsFreshSession: true;
    createsFreshRun: true;
    revalidatesWorkspaceAndPermissions: true;
    requiresFreshApproval: true;
    restoresProviderState: false;
    restoresToolCalls: false;
    restoresApprovals: false;
    restoresGrants: false;
  };
}

interface CommandBase {
  schemaVersion: typeof GUI_THREAD_SCHEMA_VERSION;
  requestId: string;
  projectId: string;
  grantId: string;
}

export type GuiThreadCommand =
  | (CommandBase & { command: "list_threads" })
  | (CommandBase & { command: "create_thread" })
  | (CommandBase & { command: "open_thread"; threadId: string })
  | (CommandBase & {
      command: "continue_thread";
      threadId: string;
      instruction: string;
    });

export type GuiThreadResponseData =
  | {
      kind: "thread_catalog";
      projectId: string;
      threads: GuiThreadSummary[];
      truncated: boolean;
    }
  | {
      kind: "thread_created" | "thread_opened";
      projectId: string;
      thread: GuiThreadProjection;
    }
  | {
      kind: "thread_instruction_accepted";
      projectId: string;
      threadId: string;
      sessionId: string;
      runId: string;
      createsFreshSession: true;
      createsFreshRun: true;
      revalidatesWorkspaceAndPermissions: true;
      requiresFreshApproval: true;
      restoresProviderState: false;
      restoresToolCalls: false;
      restoresApprovals: false;
      restoresGrants: false;
    };

export type GuiThreadResponse =
  | {
      schemaVersion: typeof GUI_THREAD_SCHEMA_VERSION;
      requestId: string;
      ok: true;
      data: GuiThreadResponseData;
    }
  | {
      schemaVersion: typeof GUI_THREAD_SCHEMA_VERSION;
      requestId: string;
      ok: false;
      error: { code: GuiThreadErrorCode; message: string };
    };

export class GuiThreadContractError extends Error {
  constructor(readonly code: "INVALID_REQUEST" | "UNKNOWN_SCHEMA") {
    super(
      code === "UNKNOWN_SCHEMA"
        ? "Unsupported GUI Thread schema version."
        : "Invalid GUI Thread request.",
    );
    this.name = "GuiThreadContractError";
  }
}

export function decodeGuiThreadCommand(raw: unknown): GuiThreadCommand {
  if (!isRecord(raw)) throw new GuiThreadContractError("INVALID_REQUEST");
  if (raw.schemaVersion !== GUI_THREAD_SCHEMA_VERSION) {
    throw new GuiThreadContractError("UNKNOWN_SCHEMA");
  }
  if (
    !isIdentifier(raw.requestId) ||
    !isIdentifier(raw.projectId) ||
    !isIdentifier(raw.grantId) ||
    typeof raw.command !== "string"
  ) {
    throw new GuiThreadContractError("INVALID_REQUEST");
  }
  const base = [
    "schemaVersion",
    "requestId",
    "projectId",
    "grantId",
    "command",
  ];
  if (raw.command === "list_threads" || raw.command === "create_thread") {
    if (!hasExactKeys(raw, base)) {
      throw new GuiThreadContractError("INVALID_REQUEST");
    }
    return raw as unknown as GuiThreadCommand;
  }
  if (raw.command === "open_thread") {
    if (!hasExactKeys(raw, [...base, "threadId"]) || !isIdentifier(raw.threadId)) {
      throw new GuiThreadContractError("INVALID_REQUEST");
    }
    return raw as unknown as GuiThreadCommand;
  }
  if (
    raw.command === "continue_thread" &&
    hasExactKeys(raw, [...base, "threadId", "instruction"]) &&
    isIdentifier(raw.threadId) &&
    isBoundedText(raw.instruction, GUI_THREAD_LIMITS.maxInstructionBytes) &&
    raw.instruction.trim().length > 0
  ) {
    return raw as unknown as GuiThreadCommand;
  }
  throw new GuiThreadContractError("INVALID_REQUEST");
}

export function decodeGuiThreadResponse(raw: unknown): GuiThreadResponse {
  if (
    !isRecord(raw) ||
    raw.schemaVersion !== GUI_THREAD_SCHEMA_VERSION ||
    !isIdentifier(raw.requestId) ||
    typeof raw.ok !== "boolean"
  ) {
    throw new Error("Invalid GUI Thread response.");
  }
  if (raw.ok === false) {
    if (
      !hasExactKeys(raw, ["schemaVersion", "requestId", "ok", "error"]) ||
      !isRecord(raw.error) ||
      !hasExactKeys(raw.error, ["code", "message"]) ||
      !isErrorCode(raw.error.code) ||
      !isBoundedText(raw.error.message, 1_000)
    ) {
      throw new Error("Invalid GUI Thread error response.");
    }
    return raw as unknown as GuiThreadResponse;
  }
  if (
    !hasExactKeys(raw, ["schemaVersion", "requestId", "ok", "data"]) ||
    !isResponseData(raw.data)
  ) {
    throw new Error("Invalid GUI Thread success response.");
  }
  return raw as unknown as GuiThreadResponse;
}

function isResponseData(value: unknown): value is GuiThreadResponseData {
  if (!isRecord(value) || !isIdentifier(value.projectId) || typeof value.kind !== "string") {
    return false;
  }
  if (value.kind === "thread_catalog") {
    return (
      hasExactKeys(value, ["kind", "projectId", "threads", "truncated"]) &&
      Array.isArray(value.threads) &&
      value.threads.length <= GUI_THREAD_LIMITS.maxThreadsPerProject &&
      value.threads.every(isThreadSummary) &&
      new Set(value.threads.map((thread) => (thread as GuiThreadSummary).threadId)).size ===
        value.threads.length &&
      typeof value.truncated === "boolean"
    );
  }
  if (value.kind === "thread_created" || value.kind === "thread_opened") {
    return (
      hasExactKeys(value, ["kind", "projectId", "thread"]) &&
      isThreadProjection(value.thread)
    );
  }
  if (value.kind === "thread_instruction_accepted") {
    return (
      hasExactKeys(value, [
        "kind",
        "projectId",
        "threadId",
        "sessionId",
        "runId",
        "createsFreshSession",
        "createsFreshRun",
        "revalidatesWorkspaceAndPermissions",
        "requiresFreshApproval",
        "restoresProviderState",
        "restoresToolCalls",
        "restoresApprovals",
        "restoresGrants",
      ]) &&
      isIdentifier(value.threadId) &&
      isIdentifier(value.sessionId) &&
      isIdentifier(value.runId) &&
      value.createsFreshSession === true &&
      value.createsFreshRun === true &&
      value.revalidatesWorkspaceAndPermissions === true &&
      value.requiresFreshApproval === true &&
      value.restoresProviderState === false &&
      value.restoresToolCalls === false &&
      value.restoresApprovals === false &&
      value.restoresGrants === false
    );
  }
  return false;
}

function isThreadSummary(value: unknown): value is GuiThreadSummary {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      "threadId",
      "title",
      "createdAt",
      "updatedAt",
      "messageCount",
      "runCount",
    ]) &&
    isIdentifier(value.threadId) &&
    isBoundedText(value.title, GUI_THREAD_LIMITS.maxTitleBytes) &&
    isTimestamp(value.createdAt) &&
    isTimestamp(value.updatedAt) &&
    isNonNegativeInteger(value.messageCount) &&
    isNonNegativeInteger(value.runCount)
  );
}

function isThreadProjection(value: unknown): value is GuiThreadProjection {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      "threadId",
      "title",
      "createdAt",
      "updatedAt",
      "messageCount",
      "runCount",
      "messages",
      "historyTruncated",
      "continuation",
    ]) ||
    !isThreadSummary({
      threadId: value.threadId,
      title: value.title,
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
      messageCount: value.messageCount,
      runCount: value.runCount,
    }) ||
    !Array.isArray(value.messages) ||
    value.messages.length > GUI_THREAD_LIMITS.maxHistoryMessages ||
    !value.messages.every(isHistoryMessage) ||
    utf8Bytes(JSON.stringify(value.messages)) > GUI_THREAD_LIMITS.maxHistoryBytes ||
    typeof value.historyTruncated !== "boolean" ||
    !isContinuation(value.continuation)
  ) {
    return false;
  }
  return value.historyTruncated || value.messages.length === value.messageCount;
}

function isHistoryMessage(value: unknown): value is GuiThreadHistoryMessage {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      "role",
      "content",
      "createdAt",
      "redacted",
      "truncated",
    ]) &&
    (value.role === "user" || value.role === "assistant") &&
    isBoundedText(value.content, GUI_THREAD_LIMITS.maxHistoryMessageBytes) &&
    isTimestamp(value.createdAt) &&
    typeof value.redacted === "boolean" &&
    typeof value.truncated === "boolean"
  );
}

function isContinuation(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      "createsFreshSession",
      "createsFreshRun",
      "revalidatesWorkspaceAndPermissions",
      "requiresFreshApproval",
      "restoresProviderState",
      "restoresToolCalls",
      "restoresApprovals",
      "restoresGrants",
    ]) &&
    value.createsFreshSession === true &&
    value.createsFreshRun === true &&
    value.revalidatesWorkspaceAndPermissions === true &&
    value.requiresFreshApproval === true &&
    value.restoresProviderState === false &&
    value.restoresToolCalls === false &&
    value.restoresApprovals === false &&
    value.restoresGrants === false
  );
}

function isErrorCode(value: unknown): value is GuiThreadErrorCode {
  return [
    "INVALID_REQUEST",
    "UNKNOWN_SCHEMA",
    "PROJECT_GRANT_REQUIRED",
    "THREAD_NOT_FOUND",
    "THREAD_BUSY",
    "THREAD_STORE_UNAVAILABLE",
    "LIVE_PROVIDER_UNAVAILABLE",
    "HOST_UNAVAILABLE",
    "HOST_INTERNAL_ERROR",
  ].includes(value as string);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Reflect.ownKeys(value).every((key) => {
    if (typeof key !== "string") return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor !== undefined && descriptor.enumerable && "value" in descriptor;
  });
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => actual.includes(key));
}

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value);
}

function isBoundedText(value: unknown, maxBytes: number): value is string {
  return typeof value === "string" && !value.includes("\u0000") && utf8Bytes(value) <= maxBytes;
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
