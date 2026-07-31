import { createHash } from "node:crypto";

export const CORE_EXPORT_SCHEMA_VERSION = 1 as const;

export const CORE_EXPORT_LIMITS = {
  maxInputBytes: 384 * 1024,
  maxOutputBytes: 512 * 1024,
  maxTitleBytes: 512,
  maxSummaryBytes: 32 * 1024,
  maxMessageBytes: 16 * 1024,
  maxMessages: 96,
  maxTotalTextBytes: 256 * 1024,
  maxIdentifierBytes: 128,
} as const;

export type CoreExportFormat = "markdown" | "json";
export type CoreExportStatus =
  | "completed"
  | "interrupted"
  | "failed"
  | "cancelled";
export type CoreExportMessageKind = "request" | "response";
export type CoreExportRedactionCategory =
  | "secret"
  | "path"
  | "url"
  | "email"
  | "control";

export type CoreExportErrorCode =
  | "EXPORT_INVALID_REQUEST"
  | "EXPORT_UNSUPPORTED_VERSION"
  | "EXPORT_CONTENT_LIMIT_EXCEEDED"
  | "EXPORT_OUTPUT_LIMIT_EXCEEDED"
  | "EXPORT_BINDING_STALE"
  | "EXPORT_APPROVAL_REQUIRED"
  | "EXPORT_APPROVAL_EXPIRED"
  | "EXPORT_DESTINATION_UNAVAILABLE"
  | "EXPORT_DESTINATION_CHANGED"
  | "EXPORT_OVERWRITE_APPROVAL_REQUIRED"
  | "EXPORT_WRITE_FAILED"
  | "EXPORT_COMMIT_UNCERTAIN"
  | "EXPORT_CLOSED";

export interface CoreSessionExportReferenceV1 {
  project: string;
  session: string;
  run: string;
}

export interface CoreSessionExportMessageV1 {
  kind: CoreExportMessageKind;
  content: string;
}

/**
 * The only Core-owned export input.
 *
 * Tool calls, provider state, checkpoints, approvals, paths, URLs, environment
 * values, arbitrary metadata, and templates have no fields in this schema.
 */
export interface CoreSessionExportV1 {
  schemaVersion: typeof CORE_EXPORT_SCHEMA_VERSION;
  kind: "session_summary";
  createdAt: string;
  references: CoreSessionExportReferenceV1;
  status: CoreExportStatus;
  title: string;
  summary: string;
  messages: CoreSessionExportMessageV1[];
}

export interface CoreExportRedactionCounts {
  secret: number;
  path: number;
  url: number;
  email: number;
  control: number;
}

export interface SanitizedCoreSessionExportV1
  extends CoreSessionExportV1 {
  sanitization: {
    redactionCounts: CoreExportRedactionCounts;
    totalRedactions: number;
  };
}

export interface PreparedCoreExport {
  schemaVersion: typeof CORE_EXPORT_SCHEMA_VERSION;
  format: CoreExportFormat;
  mediaType: "text/markdown" | "application/json";
  fileExtension: ".md" | ".json";
  suggestedFileName: "studyai-session-export.md" | "studyai-session-export.json";
  exportDigest: string;
  byteLength: number;
  messageCount: number;
  redactionCounts: CoreExportRedactionCounts;
  totalRedactions: number;
  content: string;
}

export class CoreExportError extends Error {
  constructor(
    readonly code: CoreExportErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CoreExportError";
  }
}

/**
 * Parse, sanitize, render, and digest one export deterministically.
 *
 * There is deliberately no template argument and no path/URL argument.
 */
export function prepareCoreSessionExport(
  value: unknown,
  format: CoreExportFormat,
): PreparedCoreExport {
  if (format !== "markdown" && format !== "json") {
    throw new CoreExportError(
      "EXPORT_INVALID_REQUEST",
      "Export format must be markdown or json.",
    );
  }
  const document = parseCoreSessionExport(value);
  const sanitized = sanitizeDocument(document);
  const content =
    format === "markdown"
      ? renderCanonicalMarkdown(sanitized)
      : renderCanonicalJson(sanitized);
  const byteLength = utf8Bytes(content);
  if (byteLength > CORE_EXPORT_LIMITS.maxOutputBytes) {
    throw new CoreExportError(
      "EXPORT_OUTPUT_LIMIT_EXCEEDED",
      "Sanitized export exceeds the output byte limit.",
    );
  }
  const exportDigest = createHash("sha256")
    .update("studyai-core-export-v1\0", "utf8")
    .update(format, "utf8")
    .update("\0", "utf8")
    .update(content, "utf8")
    .digest("hex");
  return {
    schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
    format,
    mediaType:
      format === "markdown" ? "text/markdown" : "application/json",
    fileExtension: format === "markdown" ? ".md" : ".json",
    suggestedFileName:
      format === "markdown"
        ? "studyai-session-export.md"
        : "studyai-session-export.json",
    exportDigest,
    byteLength,
    messageCount: sanitized.messages.length,
    redactionCounts: { ...sanitized.sanitization.redactionCounts },
    totalRedactions: sanitized.sanitization.totalRedactions,
    content,
  };
}

export function parseCoreSessionExport(
  value: unknown,
): CoreSessionExportV1 {
  const object = expectRecord(value);
  if (object.schemaVersion !== CORE_EXPORT_SCHEMA_VERSION) {
    throw new CoreExportError(
      "EXPORT_UNSUPPORTED_VERSION",
      "Unsupported export schema version.",
    );
  }
  expectExactKeys(object, [
    "schemaVersion",
    "kind",
    "createdAt",
    "references",
    "status",
    "title",
    "summary",
    "messages",
  ]);
  if (object.kind !== "session_summary") {
    invalid();
  }
  const references = parseReferences(object.references);
  const createdAt = expectTimestamp(object.createdAt);
  const status = expectOneOf(
    object.status,
    ["completed", "interrupted", "failed", "cancelled"] as const,
  );
  const title = expectString(
    object.title,
    CORE_EXPORT_LIMITS.maxTitleBytes,
    false,
  );
  const summary = expectString(
    object.summary,
    CORE_EXPORT_LIMITS.maxSummaryBytes,
    true,
  );
  const rawMessages = expectArray(
    object.messages,
    CORE_EXPORT_LIMITS.maxMessages,
  );
  const messages = rawMessages.map((message) => parseMessage(message));
  const totalTextBytes =
    utf8Bytes(title) +
    utf8Bytes(summary) +
    messages.reduce(
      (total, message) => total + utf8Bytes(message.content),
      0,
    );
  if (totalTextBytes > CORE_EXPORT_LIMITS.maxTotalTextBytes) {
    contentLimit();
  }
  const document: CoreSessionExportV1 = {
    schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
    kind: "session_summary",
    createdAt,
    references,
    status,
    title,
    summary,
    messages,
  };
  if (safeJsonByteLength(document) > CORE_EXPORT_LIMITS.maxInputBytes) {
    throw new CoreExportError(
      "EXPORT_CONTENT_LIMIT_EXCEEDED",
      "Export input exceeds the byte limit.",
    );
  }
  return document;
}

function parseReferences(
  value: unknown,
): CoreSessionExportReferenceV1 {
  const object = expectRecord(value);
  expectExactKeys(object, ["project", "session", "run"]);
  return {
    project: expectIdentifier(object.project),
    session: expectIdentifier(object.session),
    run: expectIdentifier(object.run),
  };
}

function parseMessage(value: unknown): CoreSessionExportMessageV1 {
  const object = expectRecord(value);
  expectExactKeys(object, ["kind", "content"]);
  return {
    kind: expectOneOf(object.kind, ["request", "response"] as const),
    content: expectString(
      object.content,
      CORE_EXPORT_LIMITS.maxMessageBytes,
      true,
    ),
  };
}

function sanitizeDocument(
  document: CoreSessionExportV1,
): SanitizedCoreSessionExportV1 {
  const counts = emptyRedactionCounts();
  const sanitize = (value: string): string => sanitizeText(value, counts);
  const sanitized: SanitizedCoreSessionExportV1 = {
    schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
    kind: "session_summary",
    createdAt: document.createdAt,
    references: { ...document.references },
    status: document.status,
    title: sanitize(document.title),
    summary: sanitize(document.summary),
    messages: document.messages.map((message) => ({
      kind: message.kind,
      content: sanitize(message.content),
    })),
    sanitization: {
      redactionCounts: counts,
      totalRedactions: 0,
    },
  };
  sanitized.sanitization.totalRedactions = Object.values(counts).reduce(
    (total, count) => total + count,
    0,
  );
  return sanitized;
}

function sanitizeText(
  input: string,
  counts: CoreExportRedactionCounts,
): string {
  let value = input.replace(/\r\n?/gu, "\n").replace(/[\u2028\u2029]/gu, "\n");
  value = redact(
    value,
    /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/giu,
    "secret",
    counts,
  );
  value = redact(
    value,
    /\b(?:Bearer|Basic)\s+[A-Za-z0-9+/._=-]{8,}/giu,
    "secret",
    counts,
  );
  value = redact(
    value,
    /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/gu,
    "secret",
    counts,
  );
  value = redact(
    value,
    /\b[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?key|private[_-]?key|token|secret|password|passwd|authorization|cookie)[A-Za-z0-9_.-]*\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/giu,
    "secret",
    counts,
  );
  value = redact(
    value,
    /\b[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>"']+|\bwww\.[^\s<>"']+/giu,
    "url",
    counts,
  );
  value = redactUrlWithPrefix(
    value,
    /(^|[\s"'(=])\/\/[^\s<>"']+/gmu,
    counts,
  );
  value = redactPathWithPrefix(
    value,
    /(^|[\s"'(=:])((?:\/(?!\/)|~\/|\.{1,2}\/|[A-Za-z0-9_.-]+\/)[^\s"'<>]*)/gmu,
    counts,
  );
  value = redact(
    value,
    /(?:\b[A-Za-z]:\\|\\\\)[^\s"'<>]*/gu,
    "path",
    counts,
  );
  value = redact(
    value,
    /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu,
    "email",
    counts,
  );
  value = redact(
    value,
    /[\u0000-\u0009\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/gu,
    "control",
    counts,
  );
  return value;
}

function redact(
  input: string,
  pattern: RegExp,
  category: CoreExportRedactionCategory,
  counts: CoreExportRedactionCounts,
): string {
  return input.replace(pattern, () => {
    counts[category] += 1;
    return `[REDACTED_${category.toUpperCase()}]`;
  });
}

function redactPathWithPrefix(
  input: string,
  pattern: RegExp,
  counts: CoreExportRedactionCounts,
): string {
  return input.replace(pattern, (_match, prefix: string) => {
    counts.path += 1;
    return `${prefix}[REDACTED_PATH]`;
  });
}

function redactUrlWithPrefix(
  input: string,
  pattern: RegExp,
  counts: CoreExportRedactionCounts,
): string {
  return input.replace(pattern, (_match, prefix: string) => {
    counts.url += 1;
    return `${prefix}[REDACTED_URL]`;
  });
}

function renderCanonicalJson(
  document: SanitizedCoreSessionExportV1,
): string {
  const canonical = {
    schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
    kind: "studyai.session-export",
    createdAt: document.createdAt,
    references: {
      project: document.references.project,
      session: document.references.session,
      run: document.references.run,
    },
    status: document.status,
    title: document.title,
    summary: document.summary,
    messages: document.messages.map((message) => ({
      kind: message.kind,
      content: message.content,
    })),
    sanitization: {
      redactionCounts: {
        secret: document.sanitization.redactionCounts.secret,
        path: document.sanitization.redactionCounts.path,
        url: document.sanitization.redactionCounts.url,
        email: document.sanitization.redactionCounts.email,
        control: document.sanitization.redactionCounts.control,
      },
      totalRedactions: document.sanitization.totalRedactions,
    },
  };
  return `${JSON.stringify(canonical, null, 2)}\n`;
}

function renderCanonicalMarkdown(
  document: SanitizedCoreSessionExportV1,
): string {
  const lines = [
    "# studyAI Session Export",
    "",
    `Title: ${escapeMarkdown(document.title)}`,
    `Created: ${document.createdAt}`,
    `Status: ${document.status}`,
    `Project reference: ${document.references.project}`,
    `Session reference: ${document.references.session}`,
    `Run reference: ${document.references.run}`,
    "",
    "## Summary",
    "",
    escapeMarkdown(document.summary),
    "",
    "## Messages",
    "",
  ];
  if (document.messages.length === 0) {
    lines.push("_No exported messages._", "");
  } else {
    for (const [index, message] of document.messages.entries()) {
      lines.push(
        `### ${index + 1}. ${message.kind === "request" ? "Request" : "Response"}`,
        "",
        escapeMarkdown(message.content),
        "",
      );
    }
  }
  const counts = document.sanitization.redactionCounts;
  lines.push(
    "## Sanitization",
    "",
    `Total redactions: ${document.sanitization.totalRedactions}`,
    `Secret: ${counts.secret}`,
    `Path: ${counts.path}`,
    `URL: ${counts.url}`,
    `Email: ${counts.email}`,
    `Control: ${counts.control}`,
    "",
  );
  return lines.join("\n");
}

function escapeMarkdown(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/([\\`*_[\]{}()#+\-.!|~])/gu, "\\$1");
}

function expectRecord(value: unknown): Record<string, unknown> {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  ) {
    invalid();
  }
  const clone: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") {
      invalid();
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      descriptor === undefined ||
      !descriptor.enumerable ||
      !("value" in descriptor)
    ) {
      invalid();
    }
    clone[key] = descriptor.value;
  }
  return clone;
}

function expectArray(value: unknown, maxItems: number): unknown[] {
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype
  ) {
    invalid();
  }
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
  if (
    lengthDescriptor === undefined ||
    !("value" in lengthDescriptor) ||
    typeof lengthDescriptor.value !== "number" ||
    lengthDescriptor.value > maxItems
  ) {
    contentLimit();
  }
  if (
    Reflect.ownKeys(value).some(
      (key) =>
        key !== "length" &&
        (typeof key !== "string" || !/^(?:0|[1-9]\d*)$/u.test(key)),
    )
  ) {
    invalid();
  }
  const result: unknown[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (
      descriptor === undefined ||
      !descriptor.enumerable ||
      !("value" in descriptor)
    ) {
      invalid();
    }
    result.push(descriptor.value);
  }
  return result;
}

function expectExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): void {
  const actual = Object.keys(value);
  if (
    actual.length !== keys.length ||
    keys.some((key) => !Object.hasOwn(value, key))
  ) {
    invalid();
  }
}

function expectString(
  value: unknown,
  maxBytes: number,
  allowEmpty: boolean,
): string {
  if (
    typeof value !== "string" ||
    (!allowEmpty && value.length === 0) ||
    !hasValidUnicode(value)
  ) {
    invalid();
  }
  if (utf8Bytes(value) > maxBytes) {
    contentLimit();
  }
  return value;
}

function expectIdentifier(value: unknown): string {
  const identifier = expectString(
    value,
    CORE_EXPORT_LIMITS.maxIdentifierBytes,
    false,
  );
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(identifier)) {
    invalid();
  }
  return identifier;
}

function expectTimestamp(value: unknown): string {
  if (typeof value !== "string") {
    invalid();
  }
  const timestamp = new Date(value);
  if (
    !Number.isFinite(timestamp.getTime()) ||
    timestamp.toISOString() !== value
  ) {
    invalid();
  }
  return value;
}

function expectOneOf<const T extends readonly string[]>(
  value: unknown,
  allowed: T,
): T[number] {
  if (
    typeof value !== "string" ||
    !allowed.includes(value as T[number])
  ) {
    invalid();
  }
  return value as T[number];
}

function safeJsonByteLength(value: unknown): number {
  const encoded = JSON.stringify(value);
  return utf8Bytes(encoded);
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function hasValidUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) {
        return false;
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function emptyRedactionCounts(): CoreExportRedactionCounts {
  return {
    secret: 0,
    path: 0,
    url: 0,
    email: 0,
    control: 0,
  };
}

function invalid(): never {
  throw new CoreExportError(
    "EXPORT_INVALID_REQUEST",
    "Export input contains invalid, missing, or extra fields.",
  );
}

function contentLimit(): never {
  throw new CoreExportError(
    "EXPORT_CONTENT_LIMIT_EXCEEDED",
    "Export content exceeds a count or byte limit.",
  );
}
