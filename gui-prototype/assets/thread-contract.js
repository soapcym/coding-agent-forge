export const GUI_THREAD_SCHEMA_VERSION = 1;
export const GUI_THREAD_LIMITS = {
    maxThreadsPerProject: 100,
    maxTitleBytes: 512,
    maxHistoryMessages: 200,
    maxHistoryMessageBytes: 16 * 1024,
    maxHistoryBytes: 256 * 1024,
    maxInstructionBytes: 64 * 1024,
};
export class GuiThreadContractError extends Error {
    code;
    constructor(code) {
        super(code === "UNKNOWN_SCHEMA"
            ? "Unsupported GUI Thread schema version."
            : "Invalid GUI Thread request.");
        this.code = code;
        this.name = "GuiThreadContractError";
    }
}
export function decodeGuiThreadCommand(raw) {
    if (!isRecord(raw))
        throw new GuiThreadContractError("INVALID_REQUEST");
    if (raw.schemaVersion !== GUI_THREAD_SCHEMA_VERSION) {
        throw new GuiThreadContractError("UNKNOWN_SCHEMA");
    }
    if (!isIdentifier(raw.requestId) ||
        !isIdentifier(raw.projectId) ||
        !isIdentifier(raw.grantId) ||
        typeof raw.command !== "string") {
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
        return raw;
    }
    if (raw.command === "open_thread") {
        if (!hasExactKeys(raw, [...base, "threadId"]) || !isIdentifier(raw.threadId)) {
            throw new GuiThreadContractError("INVALID_REQUEST");
        }
        return raw;
    }
    if (raw.command === "continue_thread" &&
        hasExactKeys(raw, [...base, "threadId", "instruction"]) &&
        isIdentifier(raw.threadId) &&
        isBoundedText(raw.instruction, GUI_THREAD_LIMITS.maxInstructionBytes) &&
        raw.instruction.trim().length > 0) {
        return raw;
    }
    throw new GuiThreadContractError("INVALID_REQUEST");
}
export function decodeGuiThreadResponse(raw) {
    if (!isRecord(raw) ||
        raw.schemaVersion !== GUI_THREAD_SCHEMA_VERSION ||
        !isIdentifier(raw.requestId) ||
        typeof raw.ok !== "boolean") {
        throw new Error("Invalid GUI Thread response.");
    }
    if (raw.ok === false) {
        if (!hasExactKeys(raw, ["schemaVersion", "requestId", "ok", "error"]) ||
            !isRecord(raw.error) ||
            !hasExactKeys(raw.error, ["code", "message"]) ||
            !isErrorCode(raw.error.code) ||
            !isBoundedText(raw.error.message, 1_000)) {
            throw new Error("Invalid GUI Thread error response.");
        }
        return raw;
    }
    if (!hasExactKeys(raw, ["schemaVersion", "requestId", "ok", "data"]) ||
        !isResponseData(raw.data)) {
        throw new Error("Invalid GUI Thread success response.");
    }
    return raw;
}
function isResponseData(value) {
    if (!isRecord(value) || !isIdentifier(value.projectId) || typeof value.kind !== "string") {
        return false;
    }
    if (value.kind === "thread_catalog") {
        return (hasExactKeys(value, ["kind", "projectId", "threads", "truncated"]) &&
            Array.isArray(value.threads) &&
            value.threads.length <= GUI_THREAD_LIMITS.maxThreadsPerProject &&
            value.threads.every(isThreadSummary) &&
            new Set(value.threads.map((thread) => thread.threadId)).size ===
                value.threads.length &&
            typeof value.truncated === "boolean");
    }
    if (value.kind === "thread_created" || value.kind === "thread_opened") {
        return (hasExactKeys(value, ["kind", "projectId", "thread"]) &&
            isThreadProjection(value.thread));
    }
    if (value.kind === "thread_instruction_accepted") {
        return (hasExactKeys(value, [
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
            value.restoresGrants === false);
    }
    return false;
}
function isThreadSummary(value) {
    return (isRecord(value) &&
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
        isNonNegativeInteger(value.runCount));
}
function isThreadProjection(value) {
    if (!isRecord(value) ||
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
        !isContinuation(value.continuation)) {
        return false;
    }
    return value.historyTruncated || value.messages.length === value.messageCount;
}
function isHistoryMessage(value) {
    return (isRecord(value) &&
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
        typeof value.truncated === "boolean");
}
function isContinuation(value) {
    return (isRecord(value) &&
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
        value.restoresGrants === false);
}
function isErrorCode(value) {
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
    ].includes(value);
}
function isRecord(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        return false;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null)
        return false;
    return Reflect.ownKeys(value).every((key) => {
        if (typeof key !== "string")
            return false;
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        return descriptor !== undefined && descriptor.enumerable && "value" in descriptor;
    });
}
function hasExactKeys(value, keys) {
    const actual = Object.keys(value);
    return actual.length === keys.length && keys.every((key) => actual.includes(key));
}
function isIdentifier(value) {
    return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value);
}
function isBoundedText(value, maxBytes) {
    return typeof value === "string" && !value.includes("\u0000") && utf8Bytes(value) <= maxBytes;
}
function isTimestamp(value) {
    if (typeof value !== "string")
        return false;
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}
function isNonNegativeInteger(value) {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function utf8Bytes(value) {
    return new TextEncoder().encode(value).byteLength;
}
