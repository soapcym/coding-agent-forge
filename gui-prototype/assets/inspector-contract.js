export const GUI_INSPECTOR_SCHEMA_VERSION = 1;
export const GUI_INSPECTOR_LIMITS = {
    maxIdentifierLength: 128,
    maxEntriesPerPage: 100,
    maxEntryNameBytes: 4 * 1024,
    maxRelativePathBytes: 4 * 1024,
    maxPreviewBytes: 64 * 1024,
    maxDiffBytes: 64 * 1024,
    maxMessageLength: 1_000,
};
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const ERROR_CODES = [
    "INVALID_REQUEST",
    "UNKNOWN_SCHEMA",
    "UNKNOWN_COMMAND",
    "PROJECT_NOT_FOUND",
    "GRANT_NOT_FOUND",
    "GRANT_REVOKED",
    "GRANT_INVALID",
    "INSPECTION_NOT_FOUND",
    "INSPECTION_STALE",
    "ENTRY_NOT_FOUND",
    "ENTRY_STALE",
    "PROTECTED_PATH",
    "IGNORED_PATH",
    "IGNORE_RULES_INVALID",
    "SYMLINK_NOT_ALLOWED",
    "PREVIEW_NOT_FOUND",
    "PREVIEW_STALE",
    "LIMIT_EXCEEDED",
    "BINARY_FILE",
    "INVALID_UTF8",
    "HOST_INTERNAL_ERROR",
];
export class GuiInspectorDecodeError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = "GuiInspectorDecodeError";
    }
}
export function decodeGuiInspectorCommand(raw) {
    if (!isRecord(raw)) {
        throw new GuiInspectorDecodeError("INVALID_REQUEST", "Inspector request must be an object.");
    }
    if (raw.schemaVersion !== GUI_INSPECTOR_SCHEMA_VERSION) {
        throw new GuiInspectorDecodeError("UNKNOWN_SCHEMA", "Unsupported Inspector schema version.");
    }
    if (!isIdentifier(raw.requestId) ||
        !isIdentifier(raw.projectId) ||
        !isIdentifier(raw.grantId) ||
        typeof raw.command !== "string") {
        throw new GuiInspectorDecodeError("INVALID_REQUEST", "Inspector request identifiers are invalid.");
    }
    const base = ["schemaVersion", "requestId", "projectId", "grantId", "command"];
    if (raw.command === "open_workspace_inspector" &&
        hasExactKeys(raw, base)) {
        return raw;
    }
    if (raw.command === "inspect_entry" &&
        hasExactKeys(raw, [...base, "inspectionId", "entryId"]) &&
        isIdentifier(raw.inspectionId) &&
        isIdentifier(raw.entryId)) {
        return raw;
    }
    if (raw.command === "inspect_diff" &&
        hasExactKeys(raw, [...base, "inspectionId", "previewId"]) &&
        isIdentifier(raw.inspectionId) &&
        isIdentifier(raw.previewId)) {
        return raw;
    }
    if (!["open_workspace_inspector", "inspect_entry", "inspect_diff"].includes(raw.command)) {
        throw new GuiInspectorDecodeError("UNKNOWN_COMMAND", "Unknown Inspector command.");
    }
    throw new GuiInspectorDecodeError("INVALID_REQUEST", "Inspector request contains missing, invalid, or extra fields.");
}
export function decodeGuiInspectorResponse(raw) {
    if (!isRecord(raw) ||
        raw.schemaVersion !== GUI_INSPECTOR_SCHEMA_VERSION ||
        !isIdentifier(raw.requestId) ||
        typeof raw.ok !== "boolean") {
        throw new Error("Invalid Inspector response.");
    }
    if (raw.ok === false) {
        if (!hasExactKeys(raw, ["schemaVersion", "requestId", "ok", "error"]) ||
            !isRecord(raw.error) ||
            !hasExactKeys(raw.error, ["code", "message"]) ||
            !ERROR_CODES.includes(raw.error.code) ||
            !isBoundedString(raw.error.message, GUI_INSPECTOR_LIMITS.maxMessageLength)) {
            throw new Error("Invalid Inspector error response.");
        }
        return raw;
    }
    if (!hasExactKeys(raw, ["schemaVersion", "requestId", "ok", "data"]) ||
        !isRecord(raw.data) ||
        !isBoundedString(raw.data.kind, 64)) {
        throw new Error("Invalid Inspector success response.");
    }
    validateResponseData(raw.data);
    return raw;
}
function validateResponseData(data) {
    if (!isIdentifier(data.projectId))
        throw new Error("Invalid Inspector project.");
    if (data.kind === "workspace_inspector_opened" || data.kind === "directory_inspected") {
        if (!hasExactKeys(data, ["kind", "projectId", "directory"]) || !isDirectory(data.directory)) {
            throw new Error("Invalid Inspector directory response.");
        }
        return;
    }
    if (data.kind === "file_inspected") {
        if (!hasExactKeys(data, ["kind", "projectId", "preview"]) || !isPreview(data.preview)) {
            throw new Error("Invalid Inspector file response.");
        }
        return;
    }
    if (data.kind === "diff_inspected") {
        if (!hasExactKeys(data, ["kind", "projectId", "diff"]) || !isDiff(data.diff)) {
            throw new Error("Invalid Inspector diff response.");
        }
        return;
    }
    throw new Error("Unknown Inspector response kind.");
}
function isDirectory(value) {
    return (isRecord(value) &&
        hasExactKeys(value, [
            "inspectionId", "directoryId", "displayPath", "entries", "truncated",
            "omittedEntriesLowerBound", "limits",
        ]) &&
        isIdentifier(value.inspectionId) &&
        isIdentifier(value.directoryId) &&
        isDisplayString(value.displayPath, GUI_INSPECTOR_LIMITS.maxRelativePathBytes) &&
        Array.isArray(value.entries) &&
        value.entries.length <= GUI_INSPECTOR_LIMITS.maxEntriesPerPage &&
        value.entries.every(isEntry) &&
        typeof value.truncated === "boolean" &&
        isNonNegativeInteger(value.omittedEntriesLowerBound) &&
        isRecord(value.limits) &&
        hasExactKeys(value.limits, ["maxEntries"]) &&
        value.limits.maxEntries === GUI_INSPECTOR_LIMITS.maxEntriesPerPage);
}
function isEntry(value) {
    return (isRecord(value) &&
        hasExactKeys(value, ["entryId", "name", "kind", "access", "expandable"]) &&
        isIdentifier(value.entryId) &&
        isDisplayString(value.name, GUI_INSPECTOR_LIMITS.maxEntryNameBytes) &&
        ["file", "directory", "symlink", "other"].includes(value.kind) &&
        ["readable", "ignored", "protected", "blocked"].includes(value.access) &&
        typeof value.expandable === "boolean" &&
        value.expandable === (value.kind === "directory" && value.access === "readable"));
}
function isPreview(value) {
    if (!isRecord(value))
        return false;
    const baseValid = isIdentifier(value.inspectionId) &&
        isIdentifier(value.entryId) &&
        isDisplayString(value.displayPath, GUI_INSPECTOR_LIMITS.maxRelativePathBytes) &&
        isNonNegativeInteger(value.byteSize) &&
        value.evidence === "host_read";
    if (!baseValid)
        return false;
    if (value.availability === "available") {
        return (hasExactKeys(value, [
            "inspectionId", "entryId", "availability", "previewId", "displayPath",
            "encoding", "byteSize", "digest", "content", "truncated", "evidence",
        ]) &&
            isIdentifier(value.previewId) &&
            value.encoding === "utf-8" &&
            typeof value.digest === "string" &&
            /^[a-f0-9]{64}$/u.test(value.digest) &&
            isDisplayString(value.content, GUI_INSPECTOR_LIMITS.maxPreviewBytes, true) &&
            value.truncated === false);
    }
    return (value.availability === "unavailable" &&
        hasExactKeys(value, [
            "inspectionId", "entryId", "availability", "displayPath", "byteSize",
            "reason", "evidence",
        ]) &&
        ["too_large", "binary", "invalid_utf8"].includes(value.reason));
}
function isDiff(value) {
    if (!isRecord(value) ||
        !hasExactKeys(value, [
            "inspectionId", "previewId", "displayPath", "changed", "stalePreview", "evidence",
        ]) ||
        !isIdentifier(value.inspectionId) ||
        !isIdentifier(value.previewId) ||
        !isDisplayString(value.displayPath, GUI_INSPECTOR_LIMITS.maxRelativePathBytes) ||
        typeof value.changed !== "boolean" ||
        typeof value.stalePreview !== "boolean" ||
        !isRecord(value.evidence))
        return false;
    if (value.evidence.level === "unified_text") {
        return (hasExactKeys(value.evidence, ["level", "unifiedDiff", "truncated"]) &&
            isDisplayString(value.evidence.unifiedDiff, GUI_INSPECTOR_LIMITS.maxDiffBytes, true) &&
            typeof value.evidence.truncated === "boolean" &&
            value.changed === true &&
            value.stalePreview === true);
    }
    const contentFreeValid = (value.evidence.level === "content_free" &&
        hasExactKeys(value.evidence, [
            "level", "reason", "beforeBytes", "afterBytes",
        ], ["beforeDigest", "afterDigest"]) &&
        ["unchanged", "too_large", "binary", "invalid_utf8"].includes(value.evidence.reason) &&
        isNonNegativeInteger(value.evidence.beforeBytes) &&
        isNonNegativeInteger(value.evidence.afterBytes) &&
        (value.evidence.beforeDigest === undefined || /^[a-f0-9]{64}$/u.test(value.evidence.beforeDigest)) &&
        (value.evidence.afterDigest === undefined || /^[a-f0-9]{64}$/u.test(value.evidence.afterDigest)));
    if (!contentFreeValid)
        return false;
    return value.evidence.reason === "unchanged"
        ? value.changed === false && value.stalePreview === false
        : value.changed === true && value.stalePreview === true;
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function hasExactKeys(value, required, optional = []) {
    const allowed = new Set([...required, ...optional]);
    return required.every((key) => Object.hasOwn(value, key)) &&
        Object.keys(value).every((key) => allowed.has(key));
}
function isIdentifier(value) {
    return typeof value === "string" && IDENTIFIER.test(value);
}
function isBoundedString(value, maxCharacters, allowEmpty = false) {
    return typeof value === "string" && value.length <= maxCharacters && (allowEmpty || value.length > 0);
}
function isDisplayString(value, maxBytes, allowEmpty = false) {
    return typeof value === "string" &&
        (allowEmpty || value.length > 0) &&
        new TextEncoder().encode(value).byteLength <= maxBytes;
}
function isNonNegativeInteger(value) {
    return Number.isSafeInteger(value) && value >= 0;
}
