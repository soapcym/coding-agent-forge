export const GUI_LOCAL_EXPORT_SCHEMA_VERSION = 1 as const;

export const GUI_LOCAL_EXPORT_LIMITS = {
  maxEnvelopeBytes: 128 * 1024,
  maxMessageBytes: 1_000,
} as const;

export type GuiLocalExportFormat = "markdown" | "json";
export type GuiLocalExportStatus =
  | "approval_required"
  | "denied"
  | "written"
  | "failed"
  | "expired";

export type GuiLocalExportErrorCode =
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

export interface GuiLocalExportProjection {
  schemaVersion: 1;
  intentId: string;
  projectId: string;
  sessionId: string;
  runId: string;
  exportDigest: string;
  format: GuiLocalExportFormat;
  byteLength: number;
  messageCount: number;
  redactionCounts: {
    secret: number;
    path: number;
    url: number;
    email: number;
    control: number;
  };
  totalRedactions: number;
  destinationState: "new_file" | "existing_file";
  overwriteRequired: boolean;
  expiresAt: string;
  status: GuiLocalExportStatus;
  errorCode?: GuiLocalExportErrorCode;
}

interface GuiLocalExportCommandBase {
  schemaVersion: 1;
  requestId: string;
  projectId: string;
  grantId: string;
  sessionId: string;
  runId: string;
}

export type GuiLocalExportCommand =
  | (GuiLocalExportCommandBase & {
      command: "prepare_session_export";
      format: GuiLocalExportFormat;
    })
  | (GuiLocalExportCommandBase & {
      command: "confirm_session_export";
      intentId: string;
      exportDigest: string;
      decision: "approve" | "deny";
      overwrite: boolean;
      sensitiveContentConfirmed: boolean;
    });

export type GuiLocalExportResponse =
  | {
      schemaVersion: 1;
      requestId: string;
      ok: true;
      data: {
        kind: "local_export";
        projection: GuiLocalExportProjection;
      };
    }
  | {
      schemaVersion: 1;
      requestId: string;
      ok: false;
      error: {
        code: GuiLocalExportErrorCode;
        message: string;
      };
    };

export class GuiLocalExportContractError extends Error {
  constructor(
    readonly code: "INVALID_REQUEST" | "UNKNOWN_SCHEMA",
    message: string,
  ) {
    super(message);
    this.name = "GuiLocalExportContractError";
  }
}

export function decodeGuiLocalExportCommand(
  value: unknown,
): GuiLocalExportCommand {
  const object = record(value);
  if (object.schemaVersion !== GUI_LOCAL_EXPORT_SCHEMA_VERSION) {
    throw new GuiLocalExportContractError(
      "UNKNOWN_SCHEMA",
      "Unsupported local export schema version.",
    );
  }
  const command = string(object.command);
  const base = {
    schemaVersion: GUI_LOCAL_EXPORT_SCHEMA_VERSION,
    requestId: identifier(object.requestId),
    projectId: identifier(object.projectId),
    grantId: identifier(object.grantId),
    sessionId: identifier(object.sessionId),
    runId: identifier(object.runId),
  } as const;
  if (command === "prepare_session_export") {
    exact(object, [
      "schemaVersion",
      "requestId",
      "command",
      "projectId",
      "grantId",
      "sessionId",
      "runId",
      "format",
    ]);
    return {
      ...base,
      command,
      format: format(object.format),
    };
  }
  if (command === "confirm_session_export") {
    exact(object, [
      "schemaVersion",
      "requestId",
      "command",
      "projectId",
      "grantId",
      "sessionId",
      "runId",
      "intentId",
      "exportDigest",
      "decision",
      "overwrite",
      "sensitiveContentConfirmed",
    ]);
    const decision = object.decision;
    if (
      (decision !== "approve" && decision !== "deny") ||
      typeof object.overwrite !== "boolean" ||
      typeof object.sensitiveContentConfirmed !== "boolean" ||
      (decision === "approve" &&
        object.sensitiveContentConfirmed !== true) ||
      (decision === "deny" &&
        (object.sensitiveContentConfirmed !== false ||
          object.overwrite !== false))
    ) {
      invalid();
    }
    return {
      ...base,
      command,
      intentId: identifier(object.intentId),
      exportDigest: digest(object.exportDigest),
      decision,
      overwrite: object.overwrite,
      sensitiveContentConfirmed: object.sensitiveContentConfirmed,
    };
  }
  invalid();
}

export function decodeGuiLocalExportResponseJson(
  text: string,
  expectedRequestId: string,
): GuiLocalExportResponse {
  if (
    new TextEncoder().encode(text).byteLength >
    GUI_LOCAL_EXPORT_LIMITS.maxEnvelopeBytes
  ) {
    invalid();
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    invalid();
  }
  const object = record(raw);
  if (object.schemaVersion !== GUI_LOCAL_EXPORT_SCHEMA_VERSION) {
    throw new GuiLocalExportContractError(
      "UNKNOWN_SCHEMA",
      "Unsupported local export response schema version.",
    );
  }
  const requestId = identifier(object.requestId);
  if (requestId !== identifier(expectedRequestId)) {
    invalid();
  }
  if (object.ok === true) {
    exact(object, ["schemaVersion", "requestId", "ok", "data"]);
    const data = record(object.data);
    exact(data, ["kind", "projection"]);
    if (data.kind !== "local_export") invalid();
    return {
      schemaVersion: GUI_LOCAL_EXPORT_SCHEMA_VERSION,
      requestId,
      ok: true,
      data: {
        kind: "local_export",
        projection: projection(data.projection),
      },
    };
  }
  if (object.ok === false) {
    exact(object, ["schemaVersion", "requestId", "ok", "error"]);
    const error = record(object.error);
    exact(error, ["code", "message"]);
    return {
      schemaVersion: GUI_LOCAL_EXPORT_SCHEMA_VERSION,
      requestId,
      ok: false,
      error: {
        code: errorCode(error.code),
        message: boundedString(error.message),
      },
    };
  }
  invalid();
}

function projection(value: unknown): GuiLocalExportProjection {
  const object = record(value);
  const allowed = [
    "schemaVersion",
    "intentId",
    "projectId",
    "sessionId",
    "runId",
    "exportDigest",
    "format",
    "byteLength",
    "messageCount",
    "redactionCounts",
    "totalRedactions",
    "destinationState",
    "overwriteRequired",
    "expiresAt",
    "status",
    ...(Object.hasOwn(object, "errorCode") ? ["errorCode"] : []),
  ];
  exact(object, allowed);
  if (
    object.schemaVersion !== GUI_LOCAL_EXPORT_SCHEMA_VERSION ||
    (object.destinationState !== "new_file" &&
      object.destinationState !== "existing_file") ||
    typeof object.overwriteRequired !== "boolean"
  ) {
    invalid();
  }
  const status = object.status;
  if (
    status !== "approval_required" &&
    status !== "denied" &&
    status !== "written" &&
    status !== "failed" &&
    status !== "expired"
  ) {
    invalid();
  }
  const counts = record(object.redactionCounts);
  exact(counts, ["secret", "path", "url", "email", "control"]);
  const result: GuiLocalExportProjection = {
    schemaVersion: GUI_LOCAL_EXPORT_SCHEMA_VERSION,
    intentId: identifier(object.intentId),
    projectId: identifier(object.projectId),
    sessionId: identifier(object.sessionId),
    runId: identifier(object.runId),
    exportDigest: digest(object.exportDigest),
    format: format(object.format),
    byteLength: nonNegativeInteger(object.byteLength),
    messageCount: nonNegativeInteger(object.messageCount),
    redactionCounts: {
      secret: nonNegativeInteger(counts.secret),
      path: nonNegativeInteger(counts.path),
      url: nonNegativeInteger(counts.url),
      email: nonNegativeInteger(counts.email),
      control: nonNegativeInteger(counts.control),
    },
    totalRedactions: nonNegativeInteger(object.totalRedactions),
    destinationState: object.destinationState,
    overwriteRequired: object.overwriteRequired,
    expiresAt: timestamp(object.expiresAt),
    status,
  };
  if (Object.hasOwn(object, "errorCode")) {
    result.errorCode = errorCode(object.errorCode);
  }
  return result;
}

function record(value: unknown): Record<string, unknown> {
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
    if (typeof key !== "string") invalid();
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

function exact(
  value: Record<string, unknown>,
  keys: readonly string[],
): void {
  if (
    Object.keys(value).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(value, key))
  ) {
    invalid();
  }
}

function identifier(value: unknown): string {
  const candidate = string(value);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(candidate)) {
    invalid();
  }
  return candidate;
}

function digest(value: unknown): string {
  const candidate = string(value);
  if (!/^[a-f0-9]{64}$/u.test(candidate)) invalid();
  return candidate;
}

function format(value: unknown): GuiLocalExportFormat {
  if (value !== "markdown" && value !== "json") invalid();
  return value;
}

function errorCode(value: unknown): GuiLocalExportErrorCode {
  const candidate = string(value);
  if (
    ![
      "EXPORT_INVALID_REQUEST",
      "EXPORT_UNSUPPORTED_VERSION",
      "EXPORT_CONTENT_LIMIT_EXCEEDED",
      "EXPORT_OUTPUT_LIMIT_EXCEEDED",
      "EXPORT_BINDING_STALE",
      "EXPORT_APPROVAL_REQUIRED",
      "EXPORT_APPROVAL_EXPIRED",
      "EXPORT_DESTINATION_UNAVAILABLE",
      "EXPORT_DESTINATION_CHANGED",
      "EXPORT_OVERWRITE_APPROVAL_REQUIRED",
      "EXPORT_WRITE_FAILED",
      "EXPORT_COMMIT_UNCERTAIN",
      "EXPORT_CLOSED",
    ].includes(candidate)
  ) {
    invalid();
  }
  return candidate as GuiLocalExportErrorCode;
}

function timestamp(value: unknown): string {
  const candidate = string(value);
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(
      candidate,
    ) ||
    !Number.isFinite(Date.parse(candidate))
  ) {
    invalid();
  }
  return candidate;
}

function nonNegativeInteger(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    invalid();
  }
  return value;
}

function boundedString(value: unknown): string {
  const candidate = string(value);
  if (
    new TextEncoder().encode(candidate).byteLength >
    GUI_LOCAL_EXPORT_LIMITS.maxMessageBytes
  ) {
    invalid();
  }
  return candidate;
}

function string(value: unknown): string {
  if (typeof value !== "string") invalid();
  return value;
}

function invalid(): never {
  throw new GuiLocalExportContractError(
    "INVALID_REQUEST",
    "Invalid local export contract value.",
  );
}
