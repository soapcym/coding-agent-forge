export const GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION = 1 as const;

export const GUI_CHECKPOINT_REPLAY_CONTRACT_LIMITS = {
  maxCatalogBytes: 64 * 1024,
  maxReplayBytes: 512 * 1024,
  maxEnvelopeBytes: 520 * 1024,
  maxSessions: 20,
  maxCheckpointsPerSession: 10,
  maxMessages: 128,
  maxContextBoundaries: 128,
  maxRunReferences: 64,
  maxIssues: 32,
  maxRecoveryCandidates: 8,
  maxStringBytes: 64 * 1024,
} as const;

const UTF8_ENCODER = new TextEncoder();
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

export type GuiCheckpointReason =
  | "terminal"
  | "periodic"
  | "crash_boundary"
  | "migration";
export type GuiCheckpointLifecycle = "idle" | "interrupted";
export type GuiCheckpointHistoryStatus = "complete" | "partial";
export type GuiCheckpointStopReason =
  | "completed"
  | "max_steps"
  | "failed"
  | "cancelled";
export type GuiCheckpointReplayIssueCode =
  | "history_truncated"
  | "unclean_shutdown"
  | "tool_calls_omitted"
  | "provider_state_omitted"
  | "evidence_unavailable";

export interface GuiCheckpointReplayBinding {
  projectId: string;
  sessionId: string;
  checkpointId: string;
  payloadDigest: string;
}

export interface GuiCheckpointSessionSummary {
  binding: GuiCheckpointReplayBinding;
  sequence: number;
  createdAt: string;
  reason: GuiCheckpointReason;
  lifecycle: GuiCheckpointLifecycle;
  historyStatus: GuiCheckpointHistoryStatus;
  availableCheckpointCount: number;
}

export interface GuiCheckpointSessionCatalogProjection {
  schemaVersion: typeof GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION;
  projectId: string;
  sessions: GuiCheckpointSessionSummary[];
  containsMessageContent: false;
  exposesStoragePaths: false;
}

export interface GuiCheckpointReplayOpenRequest
  extends GuiCheckpointReplayBinding {}

export interface GuiCheckpointReplayMessage {
  role: "user" | "assistant" | "tool";
  content: string;
  contentSafety: "sensitive_possible";
  runId?: string;
}

export interface GuiCheckpointReplayContextBoundary {
  runId: string;
  timestamp: string;
  reason: "max_messages" | "max_bytes" | "max_messages_and_bytes";
  droppedMessages: number;
  droppedTurns: number;
  retainedMessages: number;
  estimatedBytes: number;
}

export interface GuiCheckpointReplayRunProjection {
  runId: string;
  stopReason: GuiCheckpointStopReason;
  terminalAt: string;
  evidence: "available" | "unavailable";
}

export interface GuiCheckpointReplayRecoveryBoundary {
  candidateCount: number;
  executable: false;
  freshRunRequired: true;
  explicitConfirmationRequired: true;
  freshInstructionRequired: true;
  freshApprovalRequired: true;
  workspaceRevalidationRequired: true;
  grantRevalidationRequired: true;
  restoresProviderState: false;
  restoresApprovals: false;
  restoresWorkspaceGrant: false;
  replaysToolCalls: false;
}

export interface GuiCheckpointReplayProjection {
  schemaVersion: typeof GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION;
  binding: GuiCheckpointReplayBinding;
  createdAt: string;
  historyStatus: GuiCheckpointHistoryStatus;
  issues: GuiCheckpointReplayIssueCode[];
  messages: GuiCheckpointReplayMessage[];
  contextBoundaries: GuiCheckpointReplayContextBoundary[];
  runReferences: GuiCheckpointReplayRunProjection[];
  recovery: GuiCheckpointReplayRecoveryBoundary;
  diff: {
    available: false;
    reason: "not_in_checkpoint";
  };
  contentMayContainSensitiveData: true;
  mode: "read_only";
  executesModel: false;
  executesTools: false;
  mutatesWorkspace: false;
  canResume: false;
  canDelete: false;
  canExport: false;
}

export type GuiCheckpointReplayContractErrorCode =
  | "RESPONSE_TOO_LARGE"
  | "MALFORMED_JSON"
  | "INVALID_SHAPE"
  | "UNKNOWN_SCHEMA_VERSION"
  | "BINDING_MISMATCH"
  | "SEMANTIC_MISMATCH";

export class GuiCheckpointReplayContractError extends Error {
  constructor(
    readonly code: GuiCheckpointReplayContractErrorCode,
    readonly path: string,
    message: string,
  ) {
    super(message);
    this.name = "GuiCheckpointReplayContractError";
  }
}

export interface GuiCheckpointReplayProjectBinding {
  projectId: string;
  grantId: string;
}

export type GuiCheckpointReplayCommand =
  | {
      schemaVersion: typeof GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION;
      requestId: string;
      command: "list_checkpoint_sessions";
      projectId: string;
      grantId: string;
    }
  | {
      schemaVersion: typeof GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION;
      requestId: string;
      command: "open_checkpoint_replay";
      projectId: string;
      grantId: string;
      sessionId: string;
      checkpointId: string;
      payloadDigest: string;
    };

export type GuiCheckpointReplayResponseErrorCode =
  | "INVALID_REQUEST"
  | "PROJECT_GRANT_REQUIRED"
  | "SESSION_NOT_FOUND"
  | "REPLAY_BINDING_STALE"
  | "STORE_UNAVAILABLE"
  | "CATALOG_CLOSED";

export type GuiCheckpointReplayResponseData =
  | {
      kind: "checkpoint_session_catalog";
      catalog: GuiCheckpointSessionCatalogProjection;
    }
  | {
      kind: "checkpoint_replay_opened";
      replay: GuiCheckpointReplayProjection;
    };

export type GuiCheckpointReplayResponse =
  | {
      schemaVersion: typeof GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION;
      requestId: string;
      ok: true;
      data: GuiCheckpointReplayResponseData;
    }
  | {
      schemaVersion: typeof GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION;
      requestId: string;
      ok: false;
      error: {
        code: GuiCheckpointReplayResponseErrorCode;
      };
    };

/**
 * Strict Host-side command decoder. The renderer can name only one current
 * project grant and either list its checkpoints or open one exact binding.
 */
export function decodeGuiCheckpointReplayCommand(
  value: unknown,
): GuiCheckpointReplayCommand {
  const root = record(value, "$");
  parseSchemaVersion(root.schemaVersion);
  const command = oneOf(
    root.command,
    ["list_checkpoint_sessions", "open_checkpoint_replay"],
    "$.command",
  );
  if (command === "list_checkpoint_sessions") {
    exactKeys(root, [
      "schemaVersion",
      "requestId",
      "command",
      "projectId",
      "grantId",
    ]);
    return {
      schemaVersion: GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION,
      requestId: parseIdentifier(root.requestId, "$.requestId"),
      command,
      projectId: parseIdentifier(root.projectId, "$.projectId"),
      grantId: parseIdentifier(root.grantId, "$.grantId"),
    };
  }
  exactKeys(root, [
    "schemaVersion",
    "requestId",
    "command",
    "projectId",
    "grantId",
    "sessionId",
    "checkpointId",
    "payloadDigest",
  ]);
  return {
    schemaVersion: GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION,
    requestId: parseIdentifier(root.requestId, "$.requestId"),
    command,
    projectId: parseIdentifier(root.projectId, "$.projectId"),
    grantId: parseIdentifier(root.grantId, "$.grantId"),
    sessionId: parseIdentifier(root.sessionId, "$.sessionId"),
    checkpointId: parseIdentifier(
      root.checkpointId,
      "$.checkpointId",
    ),
    payloadDigest: parseDigest(
      root.payloadDigest,
      "$.payloadDigest",
    ),
  };
}

/**
 * Strict renderer-side response envelope decoder. Projection decoding is
 * delegated to the exact project/binding decoders above.
 */
export function decodeGuiCheckpointReplayResponseJson(
  json: string,
  expectedRequestId: string,
  command: GuiCheckpointReplayCommand,
): GuiCheckpointReplayResponse {
  const trustedCommand = decodeGuiCheckpointReplayCommand(command);
  const trustedRequestId = parseIdentifier(
    expectedRequestId,
    "$expected.requestId",
  );
  if (
    trustedCommand.requestId !== trustedRequestId ||
    trustedCommand.schemaVersion !==
      GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION
  ) {
    bindingMismatch("$expected.command");
  }
  const root = parseJson(
    json,
    GUI_CHECKPOINT_REPLAY_CONTRACT_LIMITS.maxEnvelopeBytes,
  );
  parseSchemaVersion(root.schemaVersion);
  const requestId = parseIdentifier(root.requestId, "$.requestId");
  if (requestId !== trustedRequestId) {
    bindingMismatch("$.requestId");
  }
  if (root.ok === false) {
    exactKeys(root, [
      "schemaVersion",
      "requestId",
      "ok",
      "error",
    ]);
    const error = record(root.error, "$.error");
    exactKeys(error, ["code"]);
    return {
      schemaVersion: GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION,
      requestId,
      ok: false,
      error: {
        code: oneOf(
          error.code,
          [
            "INVALID_REQUEST",
            "PROJECT_GRANT_REQUIRED",
            "SESSION_NOT_FOUND",
            "REPLAY_BINDING_STALE",
            "STORE_UNAVAILABLE",
            "CATALOG_CLOSED",
          ],
          "$.error.code",
        ),
      },
    };
  }
  literal(root.ok, true, "$.ok");
  exactKeys(root, [
    "schemaVersion",
    "requestId",
    "ok",
    "data",
  ]);
  const data = record(root.data, "$.data");
  if (trustedCommand.command === "list_checkpoint_sessions") {
    exactKeys(data, ["kind", "catalog"]);
    literal(
      data.kind,
      "checkpoint_session_catalog",
      "$.data.kind",
    );
    return {
      schemaVersion: GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION,
      requestId,
      ok: true,
      data: {
        kind: "checkpoint_session_catalog",
        catalog: decodeGuiCheckpointSessionCatalogJson(
          JSON.stringify(data.catalog),
          trustedCommand.projectId,
        ),
      },
    };
  }
  exactKeys(data, ["kind", "replay"]);
  literal(
    data.kind,
    "checkpoint_replay_opened",
    "$.data.kind",
  );
  return {
    schemaVersion: GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION,
    requestId,
    ok: true,
    data: {
      kind: "checkpoint_replay_opened",
      replay: decodeGuiCheckpointReplayProjectionJson(
        JSON.stringify(data.replay),
        {
          projectId: trustedCommand.projectId,
          sessionId: trustedCommand.sessionId,
          checkpointId: trustedCommand.checkpointId,
          payloadDigest: trustedCommand.payloadDigest,
        },
      ),
    },
  };
}

/**
 * Strictly decode a path-free session listing and bind it to the exact project
 * requested by current renderer state. Untrusted values never enter errors.
 */
export function decodeGuiCheckpointSessionCatalogJson(
  json: string,
  expectedProjectId: string,
): GuiCheckpointSessionCatalogProjection {
  const trustedProjectId = parseIdentifier(
    expectedProjectId,
    "$expected.projectId",
  );
  const root = parseJson(
    json,
    GUI_CHECKPOINT_REPLAY_CONTRACT_LIMITS.maxCatalogBytes,
  );
  parseSchemaVersion(root.schemaVersion);
  exactKeys(root, [
    "schemaVersion",
    "projectId",
    "sessions",
    "containsMessageContent",
    "exposesStoragePaths",
  ]);
  const projectId = parseIdentifier(root.projectId, "$.projectId");
  if (projectId !== trustedProjectId) {
    bindingMismatch("$.projectId");
  }
  literal(
    root.containsMessageContent,
    false,
    "$.containsMessageContent",
  );
  literal(
    root.exposesStoragePaths,
    false,
    "$.exposesStoragePaths",
  );
  const sessions = parseArray(
    root.sessions,
    GUI_CHECKPOINT_REPLAY_CONTRACT_LIMITS.maxSessions,
    "$.sessions",
  ).map((item, index) =>
    parseSessionSummary(item, projectId, `$.sessions[${index}]`),
  );
  validateCatalogSemantics(sessions);
  return {
    schemaVersion: GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION,
    projectId,
    sessions,
    containsMessageContent: false,
    exposesStoragePaths: false,
  };
}

/**
 * Strictly decode an opened replay and bind the response to the exact current
 * list selection. This decoder is browser-safe and has no Node dependency.
 */
export function decodeGuiCheckpointReplayProjectionJson(
  json: string,
  expectedBinding: GuiCheckpointReplayBinding,
): GuiCheckpointReplayProjection {
  const trustedBinding = validateGuiCheckpointReplayBinding(expectedBinding);
  const root = parseJson(
    json,
    GUI_CHECKPOINT_REPLAY_CONTRACT_LIMITS.maxReplayBytes,
  );
  parseSchemaVersion(root.schemaVersion);
  exactKeys(root, [
    "schemaVersion",
    "binding",
    "createdAt",
    "historyStatus",
    "issues",
    "messages",
    "contextBoundaries",
    "runReferences",
    "recovery",
    "diff",
    "contentMayContainSensitiveData",
    "mode",
    "executesModel",
    "executesTools",
    "mutatesWorkspace",
    "canResume",
    "canDelete",
    "canExport",
  ]);
  const binding = parseBinding(root.binding, "$.binding");
  if (!sameBinding(binding, trustedBinding)) {
    bindingMismatch("$.binding");
  }
  const createdAt = parseTimestamp(root.createdAt, "$.createdAt");
  const historyStatus = oneOf(
    root.historyStatus,
    ["complete", "partial"],
    "$.historyStatus",
  );
  const issues = parseArray(
    root.issues,
    GUI_CHECKPOINT_REPLAY_CONTRACT_LIMITS.maxIssues,
    "$.issues",
  ).map((issue, index) =>
    oneOf(
      issue,
      [
        "history_truncated",
        "unclean_shutdown",
        "tool_calls_omitted",
        "provider_state_omitted",
        "evidence_unavailable",
      ],
      `$.issues[${index}]`,
    ),
  );
  const messages = parseArray(
    root.messages,
    GUI_CHECKPOINT_REPLAY_CONTRACT_LIMITS.maxMessages,
    "$.messages",
  ).map((message, index) =>
    parseMessage(message, `$.messages[${index}]`),
  );
  const contextBoundaries = parseArray(
    root.contextBoundaries,
    GUI_CHECKPOINT_REPLAY_CONTRACT_LIMITS.maxContextBoundaries,
    "$.contextBoundaries",
  ).map((boundary, index) =>
    parseContextBoundary(
      boundary,
      `$.contextBoundaries[${index}]`,
    ),
  );
  const runReferences = parseArray(
    root.runReferences,
    GUI_CHECKPOINT_REPLAY_CONTRACT_LIMITS.maxRunReferences,
    "$.runReferences",
  ).map((reference, index) =>
    parseRunReference(reference, `$.runReferences[${index}]`),
  );
  const recovery = parseRecovery(root.recovery);
  const diff = parseDiff(root.diff);
  literal(
    root.contentMayContainSensitiveData,
    true,
    "$.contentMayContainSensitiveData",
  );
  literal(root.mode, "read_only", "$.mode");
  literal(root.executesModel, false, "$.executesModel");
  literal(root.executesTools, false, "$.executesTools");
  literal(root.mutatesWorkspace, false, "$.mutatesWorkspace");
  literal(root.canResume, false, "$.canResume");
  literal(root.canDelete, false, "$.canDelete");
  literal(root.canExport, false, "$.canExport");

  validateReplaySemantics(
    createdAt,
    historyStatus,
    issues,
    contextBoundaries,
    runReferences,
    recovery,
  );
  return {
    schemaVersion: GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION,
    binding,
    createdAt,
    historyStatus,
    issues,
    messages,
    contextBoundaries,
    runReferences,
    recovery,
    diff,
    contentMayContainSensitiveData: true,
    mode: "read_only",
    executesModel: false,
    executesTools: false,
    mutatesWorkspace: false,
    canResume: false,
    canDelete: false,
    canExport: false,
  };
}

export function validateGuiCheckpointReplayBinding(
  value: unknown,
): GuiCheckpointReplayBinding {
  return parseBinding(value, "$binding");
}

function parseSessionSummary(
  value: unknown,
  projectId: string,
  path: string,
): GuiCheckpointSessionSummary {
  const object = record(value, path);
  exactKeys(object, [
    "binding",
    "sequence",
    "createdAt",
    "reason",
    "lifecycle",
    "historyStatus",
    "availableCheckpointCount",
  ]);
  const binding = parseBinding(object.binding, `${path}.binding`);
  if (binding.projectId !== projectId) {
    bindingMismatch(`${path}.binding.projectId`);
  }
  return {
    binding,
    sequence: integer(object.sequence, 0, Number.MAX_SAFE_INTEGER, `${path}.sequence`),
    createdAt: parseTimestamp(object.createdAt, `${path}.createdAt`),
    reason: oneOf(
      object.reason,
      ["terminal", "periodic", "crash_boundary", "migration"],
      `${path}.reason`,
    ),
    lifecycle: oneOf(
      object.lifecycle,
      ["idle", "interrupted"],
      `${path}.lifecycle`,
    ),
    historyStatus: oneOf(
      object.historyStatus,
      ["complete", "partial"],
      `${path}.historyStatus`,
    ),
    availableCheckpointCount: integer(
      object.availableCheckpointCount,
      1,
      GUI_CHECKPOINT_REPLAY_CONTRACT_LIMITS.maxCheckpointsPerSession,
      `${path}.availableCheckpointCount`,
    ),
  };
}

function parseBinding(
  value: unknown,
  path: string,
): GuiCheckpointReplayBinding {
  const object = record(value, path);
  exactKeys(object, [
    "projectId",
    "sessionId",
    "checkpointId",
    "payloadDigest",
  ]);
  return {
    projectId: parseIdentifier(
      object.projectId,
      `${path}.projectId`,
    ),
    sessionId: parseIdentifier(
      object.sessionId,
      `${path}.sessionId`,
    ),
    checkpointId: parseIdentifier(
      object.checkpointId,
      `${path}.checkpointId`,
    ),
    payloadDigest: parseDigest(
      object.payloadDigest,
      `${path}.payloadDigest`,
    ),
  };
}

function parseMessage(
  value: unknown,
  path: string,
): GuiCheckpointReplayMessage {
  const object = record(value, path);
  exactKeys(
    object,
    ["role", "content", "contentSafety"],
    ["runId"],
  );
  const runId =
    object.runId === undefined
      ? undefined
      : parseIdentifier(object.runId, `${path}.runId`);
  return {
    role: oneOf(
      object.role,
      ["user", "assistant", "tool"],
      `${path}.role`,
    ),
    content: boundedString(object.content, `${path}.content`),
    contentSafety: literal(
      object.contentSafety,
      "sensitive_possible",
      `${path}.contentSafety`,
    ),
    ...(runId === undefined ? {} : { runId }),
  };
}

function parseContextBoundary(
  value: unknown,
  path: string,
): GuiCheckpointReplayContextBoundary {
  const object = record(value, path);
  exactKeys(object, [
    "runId",
    "timestamp",
    "reason",
    "droppedMessages",
    "droppedTurns",
    "retainedMessages",
    "estimatedBytes",
  ]);
  return {
    runId: parseIdentifier(object.runId, `${path}.runId`),
    timestamp: parseTimestamp(
      object.timestamp,
      `${path}.timestamp`,
    ),
    reason: oneOf(
      object.reason,
      ["max_messages", "max_bytes", "max_messages_and_bytes"],
      `${path}.reason`,
    ),
    droppedMessages: integer(
      object.droppedMessages,
      1,
      Number.MAX_SAFE_INTEGER,
      `${path}.droppedMessages`,
    ),
    droppedTurns: integer(
      object.droppedTurns,
      1,
      Number.MAX_SAFE_INTEGER,
      `${path}.droppedTurns`,
    ),
    retainedMessages: integer(
      object.retainedMessages,
      0,
      Number.MAX_SAFE_INTEGER,
      `${path}.retainedMessages`,
    ),
    estimatedBytes: integer(
      object.estimatedBytes,
      0,
      Number.MAX_SAFE_INTEGER,
      `${path}.estimatedBytes`,
    ),
  };
}

function parseRunReference(
  value: unknown,
  path: string,
): GuiCheckpointReplayRunProjection {
  const object = record(value, path);
  exactKeys(object, [
    "runId",
    "stopReason",
    "terminalAt",
    "evidence",
  ]);
  return {
    runId: parseIdentifier(object.runId, `${path}.runId`),
    stopReason: oneOf(
      object.stopReason,
      ["completed", "max_steps", "failed", "cancelled"],
      `${path}.stopReason`,
    ),
    terminalAt: parseTimestamp(
      object.terminalAt,
      `${path}.terminalAt`,
    ),
    evidence: oneOf(
      object.evidence,
      ["available", "unavailable"],
      `${path}.evidence`,
    ),
  };
}

function parseRecovery(
  value: unknown,
): GuiCheckpointReplayRecoveryBoundary {
  const path = "$.recovery";
  const object = record(value, path);
  exactKeys(object, [
    "candidateCount",
    "executable",
    "freshRunRequired",
    "explicitConfirmationRequired",
    "freshInstructionRequired",
    "freshApprovalRequired",
    "workspaceRevalidationRequired",
    "grantRevalidationRequired",
    "restoresProviderState",
    "restoresApprovals",
    "restoresWorkspaceGrant",
    "replaysToolCalls",
  ]);
  return {
    candidateCount: integer(
      object.candidateCount,
      0,
      GUI_CHECKPOINT_REPLAY_CONTRACT_LIMITS.maxRecoveryCandidates,
      `${path}.candidateCount`,
    ),
    executable: literal(
      object.executable,
      false,
      `${path}.executable`,
    ),
    freshRunRequired: literal(
      object.freshRunRequired,
      true,
      `${path}.freshRunRequired`,
    ),
    explicitConfirmationRequired: literal(
      object.explicitConfirmationRequired,
      true,
      `${path}.explicitConfirmationRequired`,
    ),
    freshInstructionRequired: literal(
      object.freshInstructionRequired,
      true,
      `${path}.freshInstructionRequired`,
    ),
    freshApprovalRequired: literal(
      object.freshApprovalRequired,
      true,
      `${path}.freshApprovalRequired`,
    ),
    workspaceRevalidationRequired: literal(
      object.workspaceRevalidationRequired,
      true,
      `${path}.workspaceRevalidationRequired`,
    ),
    grantRevalidationRequired: literal(
      object.grantRevalidationRequired,
      true,
      `${path}.grantRevalidationRequired`,
    ),
    restoresProviderState: literal(
      object.restoresProviderState,
      false,
      `${path}.restoresProviderState`,
    ),
    restoresApprovals: literal(
      object.restoresApprovals,
      false,
      `${path}.restoresApprovals`,
    ),
    restoresWorkspaceGrant: literal(
      object.restoresWorkspaceGrant,
      false,
      `${path}.restoresWorkspaceGrant`,
    ),
    replaysToolCalls: literal(
      object.replaysToolCalls,
      false,
      `${path}.replaysToolCalls`,
    ),
  };
}

function parseDiff(
  value: unknown,
): GuiCheckpointReplayProjection["diff"] {
  const path = "$.diff";
  const object = record(value, path);
  exactKeys(object, ["available", "reason"]);
  return {
    available: literal(
      object.available,
      false,
      `${path}.available`,
    ),
    reason: literal(
      object.reason,
      "not_in_checkpoint",
      `${path}.reason`,
    ),
  };
}

function validateCatalogSemantics(
  sessions: readonly GuiCheckpointSessionSummary[],
): void {
  const sessionIds = new Set<string>();
  const checkpointIds = new Set<string>();
  let previousTime = Number.POSITIVE_INFINITY;
  for (const session of sessions) {
    if (
      sessionIds.has(session.binding.sessionId) ||
      checkpointIds.has(session.binding.checkpointId)
    ) {
      semanticMismatch("$.sessions");
    }
    sessionIds.add(session.binding.sessionId);
    checkpointIds.add(session.binding.checkpointId);
    const time = Date.parse(session.createdAt);
    if (time > previousTime) {
      semanticMismatch("$.sessions");
    }
    previousTime = time;
  }
}

function validateReplaySemantics(
  createdAt: string,
  historyStatus: GuiCheckpointHistoryStatus,
  issues: readonly GuiCheckpointReplayIssueCode[],
  contextBoundaries: readonly GuiCheckpointReplayContextBoundary[],
  runReferences: readonly GuiCheckpointReplayRunProjection[],
  recovery: GuiCheckpointReplayRecoveryBoundary,
): void {
  if (
    (issues.length === 0 && historyStatus !== "complete") ||
    (issues.length > 0 && historyStatus !== "partial")
  ) {
    semanticMismatch("$.historyStatus");
  }
  if (new Set(issues).size !== issues.length) {
    semanticMismatch("$.issues");
  }
  const checkpointTime = Date.parse(createdAt);
  if (
    contextBoundaries.some(
      (boundary) => Date.parse(boundary.timestamp) > checkpointTime,
    )
  ) {
    semanticMismatch("$.contextBoundaries");
  }
  const runIds = new Set<string>();
  for (const reference of runReferences) {
    if (runIds.has(reference.runId)) {
      semanticMismatch("$.runReferences");
    }
    if (Date.parse(reference.terminalAt) > checkpointTime) {
      semanticMismatch("$.runReferences");
    }
    runIds.add(reference.runId);
  }
  if (
    (recovery.candidateCount > 0) !==
    issues.includes("unclean_shutdown")
  ) {
    semanticMismatch("$.recovery.candidateCount");
  }
}

function parseJson(json: string, maxBytes: number): Record<string, unknown> {
  if (
    typeof json !== "string" ||
    UTF8_ENCODER.encode(json).byteLength > maxBytes
  ) {
    throw new GuiCheckpointReplayContractError(
      "RESPONSE_TOO_LARGE",
      "$",
      "The checkpoint replay response exceeds its hard byte limit.",
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new GuiCheckpointReplayContractError(
      "MALFORMED_JSON",
      "$",
      "The checkpoint replay response is not valid JSON.",
    );
  }
  return record(value, "$");
}

function parseSchemaVersion(value: unknown): void {
  if (
    !Number.isSafeInteger(value) ||
    Object.is(value, -0) ||
    (value as number) < 1 ||
    value !== GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION
  ) {
    throw new GuiCheckpointReplayContractError(
      "UNKNOWN_SCHEMA_VERSION",
      "$.schemaVersion",
      "The checkpoint replay schema version is not supported.",
    );
  }
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalidShape(path);
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  const allowed = new Set([...required, ...optional]);
  const actual = Object.keys(value);
  if (
    actual.some((key) => !allowed.has(key)) ||
    required.some((key) => !Object.hasOwn(value, key))
  ) {
    invalidShape("$");
  }
}

function parseArray(
  value: unknown,
  maxItems: number,
  path: string,
): unknown[] {
  if (!Array.isArray(value) || value.length > maxItems) {
    invalidShape(path);
  }
  return value;
}

function boundedString(value: unknown, path: string): string {
  if (
    typeof value !== "string" ||
    UTF8_ENCODER.encode(value).byteLength >
      GUI_CHECKPOINT_REPLAY_CONTRACT_LIMITS.maxStringBytes
  ) {
    invalidShape(path);
  }
  return value;
}

function parseIdentifier(value: unknown, path: string): string {
  if (typeof value !== "string" || !IDENTIFIER_PATTERN.test(value)) {
    invalidShape(path);
  }
  return value;
}

function parseDigest(value: unknown, path: string): string {
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
    invalidShape(path);
  }
  return value;
}

function parseTimestamp(value: unknown, path: string): string {
  if (typeof value !== "string") {
    invalidShape(path);
  }
  const milliseconds = Date.parse(value);
  if (
    !Number.isFinite(milliseconds) ||
    new Date(milliseconds).toISOString() !== value
  ) {
    invalidShape(path);
  }
  return value;
}

function integer(
  value: unknown,
  minimum: number,
  maximum: number,
  path: string,
): number {
  if (
    !Number.isSafeInteger(value) ||
    Object.is(value, -0) ||
    (value as number) < minimum ||
    (value as number) > maximum
  ) {
    invalidShape(path);
  }
  return value as number;
}

function oneOf<const T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    invalidShape(path);
  }
  return value as T;
}

function literal<const T extends string | boolean>(
  value: unknown,
  expected: T,
  path: string,
): T {
  if (value !== expected) {
    invalidShape(path);
  }
  return expected;
}

function sameBinding(
  left: GuiCheckpointReplayBinding,
  right: GuiCheckpointReplayBinding,
): boolean {
  return (
    left.projectId === right.projectId &&
    left.sessionId === right.sessionId &&
    left.checkpointId === right.checkpointId &&
    left.payloadDigest === right.payloadDigest
  );
}

function invalidShape(path: string): never {
  throw new GuiCheckpointReplayContractError(
    "INVALID_SHAPE",
    path,
    "The checkpoint replay response has an invalid shape.",
  );
}

function bindingMismatch(path: string): never {
  throw new GuiCheckpointReplayContractError(
    "BINDING_MISMATCH",
    path,
    "The checkpoint replay response does not match the current request.",
  );
}

function semanticMismatch(path: string): never {
  throw new GuiCheckpointReplayContractError(
    "SEMANTIC_MISMATCH",
    path,
    "The checkpoint replay response is semantically inconsistent.",
  );
}
