export const GUI_INSPECTOR_SCHEMA_VERSION = 1 as const;

export const GUI_INSPECTOR_LIMITS = {
  maxIdentifierLength: 128,
  maxEntriesPerPage: 100,
  maxEntryNameBytes: 4 * 1024,
  maxRelativePathBytes: 4 * 1024,
  maxPreviewBytes: 64 * 1024,
  maxDiffBytes: 64 * 1024,
  maxMessageLength: 1_000,
} as const;

export type GuiInspectorErrorCode =
  | "INVALID_REQUEST"
  | "UNKNOWN_SCHEMA"
  | "UNKNOWN_COMMAND"
  | "PROJECT_NOT_FOUND"
  | "GRANT_NOT_FOUND"
  | "GRANT_REVOKED"
  | "GRANT_INVALID"
  | "INSPECTION_NOT_FOUND"
  | "INSPECTION_STALE"
  | "ENTRY_NOT_FOUND"
  | "ENTRY_STALE"
  | "PROTECTED_PATH"
  | "IGNORED_PATH"
  | "IGNORE_RULES_INVALID"
  | "SYMLINK_NOT_ALLOWED"
  | "PREVIEW_NOT_FOUND"
  | "PREVIEW_STALE"
  | "LIMIT_EXCEEDED"
  | "BINARY_FILE"
  | "INVALID_UTF8"
  | "HOST_INTERNAL_ERROR";

interface InspectorCommandBase {
  schemaVersion: typeof GUI_INSPECTOR_SCHEMA_VERSION;
  requestId: string;
  projectId: string;
  grantId: string;
}

export type GuiInspectorCommand =
  | (InspectorCommandBase & { command: "open_workspace_inspector" })
  | (InspectorCommandBase & {
      command: "inspect_entry";
      inspectionId: string;
      entryId: string;
    })
  | (InspectorCommandBase & {
      command: "inspect_diff";
      inspectionId: string;
      previewId: string;
    });

export type GuiInspectorEntryKind =
  | "file"
  | "directory"
  | "symlink"
  | "other";
export type GuiInspectorEntryAccess =
  | "readable"
  | "ignored"
  | "protected"
  | "blocked";

export interface GuiInspectorEntry {
  entryId: string;
  name: string;
  kind: GuiInspectorEntryKind;
  access: GuiInspectorEntryAccess;
  expandable: boolean;
}

export interface GuiInspectorDirectory {
  inspectionId: string;
  directoryId: string;
  displayPath: string;
  entries: GuiInspectorEntry[];
  truncated: boolean;
  omittedEntriesLowerBound: number;
  limits: {
    maxEntries: number;
  };
}

interface GuiInspectorFilePreviewBase {
  inspectionId: string;
  entryId: string;
  displayPath: string;
  byteSize: number;
  evidence: "host_read";
}

export type GuiInspectorFilePreview =
  | (GuiInspectorFilePreviewBase & {
  availability: "available";
  previewId: string;
  encoding: "utf-8";
  digest: string;
  content: string;
  truncated: false;
})
  | (GuiInspectorFilePreviewBase & {
      availability: "unavailable";
      reason: "too_large" | "binary" | "invalid_utf8";
    });

export interface GuiInspectorDiff {
  inspectionId: string;
  previewId: string;
  displayPath: string;
  changed: boolean;
  stalePreview: boolean;
  evidence:
    | {
        level: "unified_text";
        unifiedDiff: string;
        truncated: boolean;
      }
    | {
        level: "content_free";
        reason: "unchanged" | "too_large" | "binary" | "invalid_utf8";
        beforeBytes: number;
        afterBytes: number;
        beforeDigest?: string;
        afterDigest?: string;
      };
}

export type GuiInspectorResponseData =
  | {
      kind: "workspace_inspector_opened";
      projectId: string;
      directory: GuiInspectorDirectory;
    }
  | {
      kind: "directory_inspected";
      projectId: string;
      directory: GuiInspectorDirectory;
    }
  | {
      kind: "file_inspected";
      projectId: string;
      preview: GuiInspectorFilePreview;
    }
  | {
      kind: "diff_inspected";
      projectId: string;
      diff: GuiInspectorDiff;
    };

export type GuiInspectorResponse =
  | {
      schemaVersion: typeof GUI_INSPECTOR_SCHEMA_VERSION;
      requestId: string;
      ok: true;
      data: GuiInspectorResponseData;
    }
  | {
      schemaVersion: typeof GUI_INSPECTOR_SCHEMA_VERSION;
      requestId: string;
      ok: false;
      error: { code: GuiInspectorErrorCode; message: string };
    };

type RecordValue = Record<string, unknown>;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const ERROR_CODES: readonly GuiInspectorErrorCode[] = [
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
  constructor(
    readonly code: "INVALID_REQUEST" | "UNKNOWN_SCHEMA" | "UNKNOWN_COMMAND",
    message: string,
  ) {
    super(message);
    this.name = "GuiInspectorDecodeError";
  }
}

export function decodeGuiInspectorCommand(raw: unknown): GuiInspectorCommand {
  if (!isRecord(raw)) {
    throw new GuiInspectorDecodeError("INVALID_REQUEST", "Inspector request must be an object.");
  }
  if (raw.schemaVersion !== GUI_INSPECTOR_SCHEMA_VERSION) {
    throw new GuiInspectorDecodeError("UNKNOWN_SCHEMA", "Unsupported Inspector schema version.");
  }
  if (
    !isIdentifier(raw.requestId) ||
    !isIdentifier(raw.projectId) ||
    !isIdentifier(raw.grantId) ||
    typeof raw.command !== "string"
  ) {
    throw new GuiInspectorDecodeError("INVALID_REQUEST", "Inspector request identifiers are invalid.");
  }
  const base = ["schemaVersion", "requestId", "projectId", "grantId", "command"];
  if (
    raw.command === "open_workspace_inspector" &&
    hasExactKeys(raw, base)
  ) {
    return raw as unknown as GuiInspectorCommand;
  }
  if (
    raw.command === "inspect_entry" &&
    hasExactKeys(raw, [...base, "inspectionId", "entryId"]) &&
    isIdentifier(raw.inspectionId) &&
    isIdentifier(raw.entryId)
  ) {
    return raw as unknown as GuiInspectorCommand;
  }
  if (
    raw.command === "inspect_diff" &&
    hasExactKeys(raw, [...base, "inspectionId", "previewId"]) &&
    isIdentifier(raw.inspectionId) &&
    isIdentifier(raw.previewId)
  ) {
    return raw as unknown as GuiInspectorCommand;
  }
  if (!["open_workspace_inspector", "inspect_entry", "inspect_diff"].includes(raw.command)) {
    throw new GuiInspectorDecodeError("UNKNOWN_COMMAND", "Unknown Inspector command.");
  }
  throw new GuiInspectorDecodeError("INVALID_REQUEST", "Inspector request contains missing, invalid, or extra fields.");
}

export function decodeGuiInspectorResponse(raw: unknown): GuiInspectorResponse {
  if (
    !isRecord(raw) ||
    raw.schemaVersion !== GUI_INSPECTOR_SCHEMA_VERSION ||
    !isIdentifier(raw.requestId) ||
    typeof raw.ok !== "boolean"
  ) {
    throw new Error("Invalid Inspector response.");
  }
  if (raw.ok === false) {
    if (
      !hasExactKeys(raw, ["schemaVersion", "requestId", "ok", "error"]) ||
      !isRecord(raw.error) ||
      !hasExactKeys(raw.error, ["code", "message"]) ||
      !ERROR_CODES.includes(raw.error.code as GuiInspectorErrorCode) ||
      !isBoundedString(raw.error.message, GUI_INSPECTOR_LIMITS.maxMessageLength)
    ) {
      throw new Error("Invalid Inspector error response.");
    }
    return raw as unknown as GuiInspectorResponse;
  }
  if (
    !hasExactKeys(raw, ["schemaVersion", "requestId", "ok", "data"]) ||
    !isRecord(raw.data) ||
    !isBoundedString(raw.data.kind, 64)
  ) {
    throw new Error("Invalid Inspector success response.");
  }
  validateResponseData(raw.data);
  return raw as unknown as GuiInspectorResponse;
}

function validateResponseData(data: RecordValue): void {
  if (!isIdentifier(data.projectId)) throw new Error("Invalid Inspector project.");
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

function isDirectory(value: unknown): value is GuiInspectorDirectory {
  return (
    isRecord(value) &&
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
    value.limits.maxEntries === GUI_INSPECTOR_LIMITS.maxEntriesPerPage
  );
}

function isEntry(value: unknown): value is GuiInspectorEntry {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["entryId", "name", "kind", "access", "expandable"]) &&
    isIdentifier(value.entryId) &&
    isDisplayString(value.name, GUI_INSPECTOR_LIMITS.maxEntryNameBytes) &&
    ["file", "directory", "symlink", "other"].includes(value.kind as string) &&
    ["readable", "ignored", "protected", "blocked"].includes(value.access as string) &&
    typeof value.expandable === "boolean" &&
    value.expandable === (value.kind === "directory" && value.access === "readable")
  );
}

function isPreview(value: unknown): value is GuiInspectorFilePreview {
  if (!isRecord(value)) return false;
  const baseValid =
    isIdentifier(value.inspectionId) &&
    isIdentifier(value.entryId) &&
    isDisplayString(value.displayPath, GUI_INSPECTOR_LIMITS.maxRelativePathBytes) &&
    isNonNegativeInteger(value.byteSize) &&
    value.evidence === "host_read";
  if (!baseValid) return false;
  if (value.availability === "available") {
    return (
      hasExactKeys(value, [
        "inspectionId", "entryId", "availability", "previewId", "displayPath",
        "encoding", "byteSize", "digest", "content", "truncated", "evidence",
      ]) &&
      isIdentifier(value.previewId) &&
      value.encoding === "utf-8" &&
      typeof value.digest === "string" &&
      /^[a-f0-9]{64}$/u.test(value.digest) &&
      isDisplayString(value.content, GUI_INSPECTOR_LIMITS.maxPreviewBytes, true) &&
      value.truncated === false
    );
  }
  return (
    value.availability === "unavailable" &&
    hasExactKeys(value, [
      "inspectionId", "entryId", "availability", "displayPath", "byteSize",
      "reason", "evidence",
    ]) &&
    ["too_large", "binary", "invalid_utf8"].includes(value.reason as string)
  );
}

function isDiff(value: unknown): value is GuiInspectorDiff {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      "inspectionId", "previewId", "displayPath", "changed", "stalePreview", "evidence",
    ]) ||
    !isIdentifier(value.inspectionId) ||
    !isIdentifier(value.previewId) ||
    !isDisplayString(value.displayPath, GUI_INSPECTOR_LIMITS.maxRelativePathBytes) ||
    typeof value.changed !== "boolean" ||
    typeof value.stalePreview !== "boolean" ||
    !isRecord(value.evidence)
  ) return false;
  if (value.evidence.level === "unified_text") {
    return (
      hasExactKeys(value.evidence, ["level", "unifiedDiff", "truncated"]) &&
      isDisplayString(value.evidence.unifiedDiff, GUI_INSPECTOR_LIMITS.maxDiffBytes, true) &&
      typeof value.evidence.truncated === "boolean" &&
      value.changed === true &&
      value.stalePreview === true
    );
  }
  const contentFreeValid = (
    value.evidence.level === "content_free" &&
    hasExactKeys(value.evidence, [
      "level", "reason", "beforeBytes", "afterBytes",
    ], ["beforeDigest", "afterDigest"]) &&
    ["unchanged", "too_large", "binary", "invalid_utf8"].includes(value.evidence.reason as string) &&
    isNonNegativeInteger(value.evidence.beforeBytes) &&
    isNonNegativeInteger(value.evidence.afterBytes) &&
    (value.evidence.beforeDigest === undefined || /^[a-f0-9]{64}$/u.test(value.evidence.beforeDigest as string)) &&
    (value.evidence.afterDigest === undefined || /^[a-f0-9]{64}$/u.test(value.evidence.afterDigest as string))
  );
  if (!contentFreeValid) return false;
  return value.evidence.reason === "unchanged"
    ? value.changed === false && value.stalePreview === false
    : value.changed === true && value.stalePreview === true;
}

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: RecordValue, required: readonly string[], optional: readonly string[] = []): boolean {
  const allowed = new Set([...required, ...optional]);
  return required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => allowed.has(key));
}

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && IDENTIFIER.test(value);
}

function isBoundedString(value: unknown, maxCharacters: number, allowEmpty = false): value is string {
  return typeof value === "string" && value.length <= maxCharacters && (allowEmpty || value.length > 0);
}

function isDisplayString(value: unknown, maxBytes: number, allowEmpty = false): value is string {
  return typeof value === "string" &&
    (allowEmpty || value.length > 0) &&
    new TextEncoder().encode(value).byteLength <= maxBytes;
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}
