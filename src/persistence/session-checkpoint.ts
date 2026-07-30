import { createHash } from "node:crypto";

export const SESSION_CHECKPOINT_SCHEMA_VERSION = 1 as const;

export const SESSION_CHECKPOINT_LIMITS = {
  maxCheckpointBytes: 512 * 1024,
  maxStringBytes: 64 * 1024,
  maxMessages: 128,
  maxContextBoundaries: 128,
  maxRunReferences: 64,
  maxRecoveryCandidates: 8,
  maxReplayIssues: 32,
  maxRetentionCandidates: 200,
} as const;

export const SESSION_CHECKPOINT_RETENTION_LIMITS = {
  maxSessions: 20,
  maxCheckpoints: 100,
  maxCheckpointsPerSession: 10,
  maxTotalBytes: 16 * 1024 * 1024,
} as const;

const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

export type SessionCheckpointReason =
  | "terminal"
  | "periodic"
  | "crash_boundary"
  | "migration";

export type SessionCheckpointStopReason =
  | "completed"
  | "max_steps"
  | "failed"
  | "cancelled";

export type SessionCheckpointReplayIssueCode =
  | "history_truncated"
  | "unclean_shutdown"
  | "tool_calls_omitted"
  | "provider_state_omitted"
  | "evidence_unavailable";

export interface SessionCheckpointMessage {
  role: "user" | "assistant" | "tool";
  content: string;
  contentSafety: "sensitive_possible";
  runId?: string;
}

export interface SessionCheckpointContextBoundary {
  runId: string;
  timestamp: string;
  reason: "max_messages" | "max_bytes" | "max_messages_and_bytes";
  droppedMessages: number;
  droppedTurns: number;
  retainedMessages: number;
  estimatedBytes: number;
}

export interface SessionCheckpointRunReference {
  runId: string;
  stopReason: SessionCheckpointStopReason;
  terminalAt: string;
  evidence: "not_exposed" | "trajectory_reference";
  trajectoryRunId?: string;
}

export interface ReadOnlyCheckpointReplayDescriptor {
  capability: "read_only_replay";
  source: "session_checkpoint";
  checkpointId: string;
  historyStatus: "complete" | "partial";
  issues: SessionCheckpointReplayIssueCode[];
  executesModel: false;
  executesTools: false;
  mutatesWorkspace: false;
}

export interface CrashRecoveryCandidate {
  kind: "crash_recovery";
  candidateId: string;
  sourceCheckpointId: string;
  sourceRunId: string;
  createdAt: string;
  reason: "unclean_shutdown" | "interrupted_checkpoint";
  executionState: "blocked";
  requiresNewRun: true;
  requiresUserConfirmation: true;
  requiresFreshInstruction: true;
  requiresFreshApproval: true;
  requiresWorkspaceRevalidation: true;
  requiresGrantRevalidation: true;
  restoresProviderState: false;
  restoresApprovals: false;
  restoresWorkspaceGrant: false;
  replaysToolCalls: false;
  stateMayHaveChanged: true;
}

export interface SessionCheckpointPrivacy {
  providerStatePersisted: false;
  toolCallInputsPersisted: false;
  approvalStatePersisted: false;
  workspaceGrantPersisted: false;
  environmentPersisted: false;
  contentMayContainSensitiveData: true;
}

export interface SessionCheckpointState {
  lifecycle: "idle" | "interrupted";
  messages: SessionCheckpointMessage[];
  omittedMessageCount: number;
  contextBoundaries: SessionCheckpointContextBoundary[];
  runReferences: SessionCheckpointRunReference[];
}

export interface SessionCheckpointPayload {
  schemaVersion: typeof SESSION_CHECKPOINT_SCHEMA_VERSION;
  checkpointId: string;
  projectId: string;
  sessionId: string;
  sequence: number;
  createdAt: string;
  reason: SessionCheckpointReason;
  session: SessionCheckpointState;
  replay: ReadOnlyCheckpointReplayDescriptor;
  recoveryCandidates: CrashRecoveryCandidate[];
  privacy: SessionCheckpointPrivacy;
}

export interface SessionCheckpointIntegrity {
  algorithm: "sha256";
  payloadDigest: string;
}

export interface SessionCheckpointV1 extends SessionCheckpointPayload {
  integrity: SessionCheckpointIntegrity;
}

export type SessionCheckpointValidationIssueCode =
  | "CHECKPOINT_TOO_LARGE"
  | "MALFORMED_JSON"
  | "INVALID_TYPE"
  | "UNKNOWN_FIELD"
  | "MISSING_FIELD"
  | "UNKNOWN_SCHEMA_VERSION"
  | "INVALID_VALUE"
  | "LIMIT_EXCEEDED"
  | "REFERENCE_MISMATCH"
  | "DUPLICATE_ID"
  | "INTEGRITY_MISMATCH";

export interface SessionCheckpointValidationIssue {
  code: SessionCheckpointValidationIssueCode;
  path: string;
  message: string;
  recoverable: true;
}

export type SessionCheckpointValidationResult =
  | {
      ok: true;
      checkpoint: SessionCheckpointV1;
      issues: [];
    }
  | {
      ok: false;
      issues: SessionCheckpointValidationIssue[];
    };

export interface SessionCheckpointReplayView {
  mode: "read_only";
  projectId: string;
  sessionId: string;
  checkpointId: string;
  createdAt: string;
  historyStatus: "complete" | "partial";
  issues: SessionCheckpointReplayIssueCode[];
  messages: SessionCheckpointMessage[];
  contextBoundaries: SessionCheckpointContextBoundary[];
  runReferences: SessionCheckpointRunReference[];
  recoveryCandidates: CrashRecoveryCandidate[];
  executesModel: false;
  executesTools: false;
  mutatesWorkspace: false;
}

export type SessionCheckpointReplayResult =
  | {
      ok: true;
      replay: SessionCheckpointReplayView;
      issues: [];
    }
  | {
      ok: false;
      issues: SessionCheckpointValidationIssue[];
    };

export interface SessionCheckpointRetentionPolicy {
  maxSessions: number;
  maxCheckpoints: number;
  maxCheckpointsPerSession: number;
  maxTotalBytes: number;
}

export type SessionCheckpointEvictionReason =
  | "session_limit"
  | "per_session_limit"
  | "checkpoint_limit"
  | "byte_limit";

export interface SessionCheckpointEviction {
  checkpointId: string;
  sessionId: string;
  reason: SessionCheckpointEvictionReason;
}

export interface SessionCheckpointRetentionResult {
  retained: SessionCheckpointV1[];
  evicted: SessionCheckpointEviction[];
  retainedBytes: number;
}

/**
 * Validate and seal a pure checkpoint payload with a deterministic SHA-256
 * digest. This does not write a file, restore a Session, or execute a resume.
 */
export function sealSessionCheckpoint(
  value: SessionCheckpointPayload,
): SessionCheckpointV1 {
  const payload = parseCheckpointPayload(value);
  validateCrossReferences(payload);
  const payloadDigest = digestPayload(payload);
  const checkpoint: SessionCheckpointV1 = {
    ...payload,
    integrity: {
      algorithm: "sha256",
      payloadDigest,
    },
  };
  if (
    Buffer.byteLength(canonicalJson(checkpoint), "utf8") >
    SESSION_CHECKPOINT_LIMITS.maxCheckpointBytes
  ) {
    fail(
      "CHECKPOINT_TOO_LARGE",
      "$",
      `Checkpoint exceeds ${SESSION_CHECKPOINT_LIMITS.maxCheckpointBytes} bytes.`,
    );
  }
  return checkpoint;
}

/**
 * Decode an already-loaded JSON document. The byte cap is checked before
 * JSON.parse, unknown fields fail closed, and integrity is verified.
 */
export function decodeSessionCheckpointJson(
  json: string,
): SessionCheckpointValidationResult {
  if (
    Buffer.byteLength(json, "utf8") >
    SESSION_CHECKPOINT_LIMITS.maxCheckpointBytes
  ) {
    return invalidResult(
      "CHECKPOINT_TOO_LARGE",
      "$",
      `Checkpoint exceeds ${SESSION_CHECKPOINT_LIMITS.maxCheckpointBytes} bytes.`,
    );
  }

  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return invalidResult(
      "MALFORMED_JSON",
      "$",
      "Checkpoint is not valid JSON.",
    );
  }
  return validateSessionCheckpoint(value);
}

export function validateSessionCheckpoint(
  value: unknown,
): SessionCheckpointValidationResult {
  try {
    const object = expectRecord(value, "$");
    expectExactKeys(
      object,
      [
        "schemaVersion",
        "checkpointId",
        "projectId",
        "sessionId",
        "sequence",
        "createdAt",
        "reason",
        "session",
        "replay",
        "recoveryCandidates",
        "privacy",
        "integrity",
      ],
      [],
      "$",
    );
    const payload = parseCheckpointPayload({
      schemaVersion: object.schemaVersion,
      checkpointId: object.checkpointId,
      projectId: object.projectId,
      sessionId: object.sessionId,
      sequence: object.sequence,
      createdAt: object.createdAt,
      reason: object.reason,
      session: object.session,
      replay: object.replay,
      recoveryCandidates: object.recoveryCandidates,
      privacy: object.privacy,
    });
    validateCrossReferences(payload);
    const integrity = parseIntegrity(object.integrity);
    if (integrity.payloadDigest !== digestPayload(payload)) {
      fail(
        "INTEGRITY_MISMATCH",
        "$.integrity.payloadDigest",
        "Checkpoint payload digest does not match.",
      );
    }
    const checkpoint: SessionCheckpointV1 = {
      ...payload,
      integrity,
    };
    if (
      Buffer.byteLength(canonicalJson(checkpoint), "utf8") >
      SESSION_CHECKPOINT_LIMITS.maxCheckpointBytes
    ) {
      fail(
        "CHECKPOINT_TOO_LARGE",
        "$",
        `Checkpoint exceeds ${SESSION_CHECKPOINT_LIMITS.maxCheckpointBytes} bytes.`,
      );
    }
    return {
      ok: true,
      checkpoint: structuredClone(checkpoint),
      issues: [],
    };
  } catch (error) {
    if (error instanceof CheckpointValidationFailure) {
      return {
        ok: false,
        issues: [error.issue],
      };
    }
    throw error;
  }
}

/**
 * Convert a validated checkpoint into inspection-only data. There is
 * intentionally no corresponding execute/resume function in this module.
 */
export function readSessionCheckpointReplay(
  json: string,
): SessionCheckpointReplayResult {
  const decoded = decodeSessionCheckpointJson(json);
  if (!decoded.ok) {
    return decoded;
  }
  const checkpoint = decoded.checkpoint;
  return {
    ok: true,
    replay: {
      mode: "read_only",
      projectId: checkpoint.projectId,
      sessionId: checkpoint.sessionId,
      checkpointId: checkpoint.checkpointId,
      createdAt: checkpoint.createdAt,
      historyStatus: checkpoint.replay.historyStatus,
      issues: [...checkpoint.replay.issues],
      messages: structuredClone(checkpoint.session.messages),
      contextBoundaries: structuredClone(
        checkpoint.session.contextBoundaries,
      ),
      runReferences: structuredClone(checkpoint.session.runReferences),
      recoveryCandidates: structuredClone(
        checkpoint.recoveryCandidates,
      ),
      executesModel: false,
      executesTools: false,
      mutatesWorkspace: false,
    },
    issues: [],
  };
}

export function serializeSessionCheckpoint(
  checkpoint: SessionCheckpointV1,
): string {
  const validated = validateSessionCheckpoint(checkpoint);
  if (!validated.ok) {
    const issue = validated.issues[0];
    throw new Error(
      `Invalid session checkpoint at ${issue?.path ?? "$"}: ${issue?.message ?? "unknown error"}`,
    );
  }
  return canonicalJson(validated.checkpoint);
}

/**
 * Apply deterministic newest-first retention to already sealed checkpoints.
 * Limits may only narrow the exported hard maximums.
 */
export function retainSessionCheckpoints(
  checkpoints: readonly SessionCheckpointV1[],
  policy: SessionCheckpointRetentionPolicy =
    SESSION_CHECKPOINT_RETENTION_LIMITS,
): SessionCheckpointRetentionResult {
  if (
    checkpoints.length >
    SESSION_CHECKPOINT_LIMITS.maxRetentionCandidates
  ) {
    throw new Error(
      `Retention input exceeds ${SESSION_CHECKPOINT_LIMITS.maxRetentionCandidates} checkpoints.`,
    );
  }
  const normalizedPolicy = validateRetentionPolicy(policy);
  const validated = checkpoints.map((checkpoint) => {
    const result = validateSessionCheckpoint(checkpoint);
    if (!result.ok) {
      const issue = result.issues[0];
      throw new Error(
        `Invalid session checkpoint at ${issue?.path ?? "$"}: ${issue?.message ?? "unknown error"}`,
      );
    }
    return result.checkpoint;
  });

  const checkpointIds = new Set<string>();
  const sessionProjects = new Map<string, string>();
  const sessionSequences = new Set<string>();
  for (const checkpoint of validated) {
    if (checkpointIds.has(checkpoint.checkpointId)) {
      throw new Error(
        `Duplicate checkpoint ID: ${checkpoint.checkpointId}.`,
      );
    }
    checkpointIds.add(checkpoint.checkpointId);
    const knownProject = sessionProjects.get(checkpoint.sessionId);
    if (
      knownProject !== undefined &&
      knownProject !== checkpoint.projectId
    ) {
      throw new Error(
        `Session ${checkpoint.sessionId} belongs to multiple projects.`,
      );
    }
    sessionProjects.set(checkpoint.sessionId, checkpoint.projectId);
    const sequenceKey = `${checkpoint.sessionId}\u0000${checkpoint.sequence}`;
    if (sessionSequences.has(sequenceKey)) {
      throw new Error(
        `Duplicate checkpoint sequence ${checkpoint.sequence} for session ${checkpoint.sessionId}.`,
      );
    }
    sessionSequences.add(sequenceKey);
  }
  validateSessionChronology(validated);

  const ordered = [...validated].sort(compareCheckpointsNewestFirst);
  const retained: SessionCheckpointV1[] = [];
  const evicted: SessionCheckpointEviction[] = [];
  const retainedSessions = new Set<string>();
  const perSession = new Map<string, number>();
  let retainedBytes = 0;

  for (const checkpoint of ordered) {
    const serializedBytes = Buffer.byteLength(
      serializeSessionCheckpoint(checkpoint),
      "utf8",
    );
    const isNewSession = !retainedSessions.has(checkpoint.sessionId);
    let reason: SessionCheckpointEvictionReason | undefined;

    if (
      isNewSession &&
      retainedSessions.size >= normalizedPolicy.maxSessions
    ) {
      reason = "session_limit";
    } else if (
      (perSession.get(checkpoint.sessionId) ?? 0) >=
      normalizedPolicy.maxCheckpointsPerSession
    ) {
      reason = "per_session_limit";
    } else if (retained.length >= normalizedPolicy.maxCheckpoints) {
      reason = "checkpoint_limit";
    } else if (
      retainedBytes + serializedBytes >
      normalizedPolicy.maxTotalBytes
    ) {
      reason = "byte_limit";
    }

    if (reason) {
      evicted.push({
        checkpointId: checkpoint.checkpointId,
        sessionId: checkpoint.sessionId,
        reason,
      });
      continue;
    }

    retained.push(structuredClone(checkpoint));
    retainedSessions.add(checkpoint.sessionId);
    perSession.set(
      checkpoint.sessionId,
      (perSession.get(checkpoint.sessionId) ?? 0) + 1,
    );
    retainedBytes += serializedBytes;
  }

  return {
    retained,
    evicted,
    retainedBytes,
  };
}

function parseCheckpointPayload(value: unknown): SessionCheckpointPayload {
  const object = expectRecord(value, "$");
  expectExactKeys(
    object,
    [
      "schemaVersion",
      "checkpointId",
      "projectId",
      "sessionId",
      "sequence",
      "createdAt",
      "reason",
      "session",
      "replay",
      "recoveryCandidates",
      "privacy",
    ],
    [],
    "$",
  );

  const schemaVersion = expectSafeInteger(
    object.schemaVersion,
    "$.schemaVersion",
    1,
  );
  if (schemaVersion !== SESSION_CHECKPOINT_SCHEMA_VERSION) {
    fail(
      "UNKNOWN_SCHEMA_VERSION",
      "$.schemaVersion",
      `Checkpoint schema version ${schemaVersion} is not supported.`,
    );
  }

  const recoveryCandidates = expectArray(
    object.recoveryCandidates,
    "$.recoveryCandidates",
    SESSION_CHECKPOINT_LIMITS.maxRecoveryCandidates,
  ).map((candidate, index) =>
    parseRecoveryCandidate(candidate, `$.recoveryCandidates[${index}]`),
  );

  return {
    schemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
    checkpointId: expectIdentifier(
      object.checkpointId,
      "$.checkpointId",
    ),
    projectId: expectIdentifier(object.projectId, "$.projectId"),
    sessionId: expectIdentifier(object.sessionId, "$.sessionId"),
    sequence: expectSafeInteger(object.sequence, "$.sequence", 0),
    createdAt: expectTimestamp(object.createdAt, "$.createdAt"),
    reason: expectOneOf(
      object.reason,
      ["terminal", "periodic", "crash_boundary", "migration"],
      "$.reason",
    ),
    session: parseSessionState(object.session),
    replay: parseReplayDescriptor(object.replay),
    recoveryCandidates,
    privacy: parsePrivacy(object.privacy),
  };
}

function parseSessionState(value: unknown): SessionCheckpointState {
  const path = "$.session";
  const object = expectRecord(value, path);
  expectExactKeys(
    object,
    [
      "lifecycle",
      "messages",
      "omittedMessageCount",
      "contextBoundaries",
      "runReferences",
    ],
    [],
    path,
  );
  return {
    lifecycle: expectOneOf(
      object.lifecycle,
      ["idle", "interrupted"],
      `${path}.lifecycle`,
    ),
    messages: expectArray(
      object.messages,
      `${path}.messages`,
      SESSION_CHECKPOINT_LIMITS.maxMessages,
    ).map((message, index) =>
      parseMessage(message, `${path}.messages[${index}]`),
    ),
    omittedMessageCount: expectSafeInteger(
      object.omittedMessageCount,
      `${path}.omittedMessageCount`,
      0,
    ),
    contextBoundaries: expectArray(
      object.contextBoundaries,
      `${path}.contextBoundaries`,
      SESSION_CHECKPOINT_LIMITS.maxContextBoundaries,
    ).map((boundary, index) =>
      parseContextBoundary(
        boundary,
        `${path}.contextBoundaries[${index}]`,
      ),
    ),
    runReferences: expectArray(
      object.runReferences,
      `${path}.runReferences`,
      SESSION_CHECKPOINT_LIMITS.maxRunReferences,
    ).map((reference, index) =>
      parseRunReference(
        reference,
        `${path}.runReferences[${index}]`,
      ),
    ),
  };
}

function parseMessage(
  value: unknown,
  path: string,
): SessionCheckpointMessage {
  const object = expectRecord(value, path);
  expectExactKeys(
    object,
    ["role", "content", "contentSafety"],
    ["runId"],
    path,
  );
  const runId =
    object.runId === undefined
      ? undefined
      : expectIdentifier(object.runId, `${path}.runId`);
  return {
    role: expectOneOf(
      object.role,
      ["user", "assistant", "tool"],
      `${path}.role`,
    ),
    content: expectBoundedString(object.content, `${path}.content`),
    contentSafety: expectLiteral(
      object.contentSafety,
      "sensitive_possible",
      `${path}.contentSafety`,
    ),
    ...(runId ? { runId } : {}),
  };
}

function parseContextBoundary(
  value: unknown,
  path: string,
): SessionCheckpointContextBoundary {
  const object = expectRecord(value, path);
  expectExactKeys(
    object,
    [
      "runId",
      "timestamp",
      "reason",
      "droppedMessages",
      "droppedTurns",
      "retainedMessages",
      "estimatedBytes",
    ],
    [],
    path,
  );
  return {
    runId: expectIdentifier(object.runId, `${path}.runId`),
    timestamp: expectTimestamp(object.timestamp, `${path}.timestamp`),
    reason: expectOneOf(
      object.reason,
      ["max_messages", "max_bytes", "max_messages_and_bytes"],
      `${path}.reason`,
    ),
    droppedMessages: expectSafeInteger(
      object.droppedMessages,
      `${path}.droppedMessages`,
      1,
    ),
    droppedTurns: expectSafeInteger(
      object.droppedTurns,
      `${path}.droppedTurns`,
      1,
    ),
    retainedMessages: expectSafeInteger(
      object.retainedMessages,
      `${path}.retainedMessages`,
      0,
    ),
    estimatedBytes: expectSafeInteger(
      object.estimatedBytes,
      `${path}.estimatedBytes`,
      0,
    ),
  };
}

function parseRunReference(
  value: unknown,
  path: string,
): SessionCheckpointRunReference {
  const object = expectRecord(value, path);
  expectExactKeys(
    object,
    ["runId", "stopReason", "terminalAt", "evidence"],
    ["trajectoryRunId"],
    path,
  );
  const evidence = expectOneOf(
    object.evidence,
    ["not_exposed", "trajectory_reference"],
    `${path}.evidence`,
  );
  const trajectoryRunId =
    object.trajectoryRunId === undefined
      ? undefined
      : expectIdentifier(
          object.trajectoryRunId,
          `${path}.trajectoryRunId`,
        );
  if (evidence === "trajectory_reference" && !trajectoryRunId) {
    fail(
      "MISSING_FIELD",
      `${path}.trajectoryRunId`,
      "trajectoryRunId is required for trajectory_reference evidence.",
    );
  }
  if (evidence === "not_exposed" && trajectoryRunId) {
    fail(
      "INVALID_VALUE",
      `${path}.trajectoryRunId`,
      "trajectoryRunId is not allowed when evidence is not_exposed.",
    );
  }
  return {
    runId: expectIdentifier(object.runId, `${path}.runId`),
    stopReason: expectOneOf(
      object.stopReason,
      ["completed", "max_steps", "failed", "cancelled"],
      `${path}.stopReason`,
    ),
    terminalAt: expectTimestamp(
      object.terminalAt,
      `${path}.terminalAt`,
    ),
    evidence,
    ...(trajectoryRunId ? { trajectoryRunId } : {}),
  };
}

function parseReplayDescriptor(
  value: unknown,
): ReadOnlyCheckpointReplayDescriptor {
  const path = "$.replay";
  const object = expectRecord(value, path);
  expectExactKeys(
    object,
    [
      "capability",
      "source",
      "checkpointId",
      "historyStatus",
      "issues",
      "executesModel",
      "executesTools",
      "mutatesWorkspace",
    ],
    [],
    path,
  );
  const issueValues = expectArray(
    object.issues,
    `${path}.issues`,
    SESSION_CHECKPOINT_LIMITS.maxReplayIssues,
  );
  const issues = issueValues.map((issue, index) =>
    expectOneOf(
      issue,
      [
        "history_truncated",
        "unclean_shutdown",
        "tool_calls_omitted",
        "provider_state_omitted",
        "evidence_unavailable",
      ],
      `${path}.issues[${index}]`,
    ),
  );
  assertUnique(issues, `${path}.issues`);
  return {
    capability: expectLiteral(
      object.capability,
      "read_only_replay",
      `${path}.capability`,
    ),
    source: expectLiteral(
      object.source,
      "session_checkpoint",
      `${path}.source`,
    ),
    checkpointId: expectIdentifier(
      object.checkpointId,
      `${path}.checkpointId`,
    ),
    historyStatus: expectOneOf(
      object.historyStatus,
      ["complete", "partial"],
      `${path}.historyStatus`,
    ),
    issues,
    executesModel: expectLiteral(
      object.executesModel,
      false,
      `${path}.executesModel`,
    ),
    executesTools: expectLiteral(
      object.executesTools,
      false,
      `${path}.executesTools`,
    ),
    mutatesWorkspace: expectLiteral(
      object.mutatesWorkspace,
      false,
      `${path}.mutatesWorkspace`,
    ),
  };
}

function parseRecoveryCandidate(
  value: unknown,
  path: string,
): CrashRecoveryCandidate {
  const object = expectRecord(value, path);
  expectExactKeys(
    object,
    [
      "kind",
      "candidateId",
      "sourceCheckpointId",
      "sourceRunId",
      "createdAt",
      "reason",
      "executionState",
      "requiresNewRun",
      "requiresUserConfirmation",
      "requiresFreshInstruction",
      "requiresFreshApproval",
      "requiresWorkspaceRevalidation",
      "requiresGrantRevalidation",
      "restoresProviderState",
      "restoresApprovals",
      "restoresWorkspaceGrant",
      "replaysToolCalls",
      "stateMayHaveChanged",
    ],
    [],
    path,
  );
  return {
    kind: expectLiteral(
      object.kind,
      "crash_recovery",
      `${path}.kind`,
    ),
    candidateId: expectIdentifier(
      object.candidateId,
      `${path}.candidateId`,
    ),
    sourceCheckpointId: expectIdentifier(
      object.sourceCheckpointId,
      `${path}.sourceCheckpointId`,
    ),
    sourceRunId: expectIdentifier(
      object.sourceRunId,
      `${path}.sourceRunId`,
    ),
    createdAt: expectTimestamp(object.createdAt, `${path}.createdAt`),
    reason: expectOneOf(
      object.reason,
      ["unclean_shutdown", "interrupted_checkpoint"],
      `${path}.reason`,
    ),
    executionState: expectLiteral(
      object.executionState,
      "blocked",
      `${path}.executionState`,
    ),
    requiresNewRun: expectLiteral(
      object.requiresNewRun,
      true,
      `${path}.requiresNewRun`,
    ),
    requiresUserConfirmation: expectLiteral(
      object.requiresUserConfirmation,
      true,
      `${path}.requiresUserConfirmation`,
    ),
    requiresFreshInstruction: expectLiteral(
      object.requiresFreshInstruction,
      true,
      `${path}.requiresFreshInstruction`,
    ),
    requiresFreshApproval: expectLiteral(
      object.requiresFreshApproval,
      true,
      `${path}.requiresFreshApproval`,
    ),
    requiresWorkspaceRevalidation: expectLiteral(
      object.requiresWorkspaceRevalidation,
      true,
      `${path}.requiresWorkspaceRevalidation`,
    ),
    requiresGrantRevalidation: expectLiteral(
      object.requiresGrantRevalidation,
      true,
      `${path}.requiresGrantRevalidation`,
    ),
    restoresProviderState: expectLiteral(
      object.restoresProviderState,
      false,
      `${path}.restoresProviderState`,
    ),
    restoresApprovals: expectLiteral(
      object.restoresApprovals,
      false,
      `${path}.restoresApprovals`,
    ),
    restoresWorkspaceGrant: expectLiteral(
      object.restoresWorkspaceGrant,
      false,
      `${path}.restoresWorkspaceGrant`,
    ),
    replaysToolCalls: expectLiteral(
      object.replaysToolCalls,
      false,
      `${path}.replaysToolCalls`,
    ),
    stateMayHaveChanged: expectLiteral(
      object.stateMayHaveChanged,
      true,
      `${path}.stateMayHaveChanged`,
    ),
  };
}

function parsePrivacy(value: unknown): SessionCheckpointPrivacy {
  const path = "$.privacy";
  const object = expectRecord(value, path);
  expectExactKeys(
    object,
    [
      "providerStatePersisted",
      "toolCallInputsPersisted",
      "approvalStatePersisted",
      "workspaceGrantPersisted",
      "environmentPersisted",
      "contentMayContainSensitiveData",
    ],
    [],
    path,
  );
  return {
    providerStatePersisted: expectLiteral(
      object.providerStatePersisted,
      false,
      `${path}.providerStatePersisted`,
    ),
    toolCallInputsPersisted: expectLiteral(
      object.toolCallInputsPersisted,
      false,
      `${path}.toolCallInputsPersisted`,
    ),
    approvalStatePersisted: expectLiteral(
      object.approvalStatePersisted,
      false,
      `${path}.approvalStatePersisted`,
    ),
    workspaceGrantPersisted: expectLiteral(
      object.workspaceGrantPersisted,
      false,
      `${path}.workspaceGrantPersisted`,
    ),
    environmentPersisted: expectLiteral(
      object.environmentPersisted,
      false,
      `${path}.environmentPersisted`,
    ),
    contentMayContainSensitiveData: expectLiteral(
      object.contentMayContainSensitiveData,
      true,
      `${path}.contentMayContainSensitiveData`,
    ),
  };
}

function parseIntegrity(value: unknown): SessionCheckpointIntegrity {
  const path = "$.integrity";
  const object = expectRecord(value, path);
  expectExactKeys(object, ["algorithm", "payloadDigest"], [], path);
  const payloadDigest = expectBoundedString(
    object.payloadDigest,
    `${path}.payloadDigest`,
  );
  if (!SHA256_PATTERN.test(payloadDigest)) {
    fail(
      "INVALID_VALUE",
      `${path}.payloadDigest`,
      "payloadDigest must be lowercase SHA-256 hex.",
    );
  }
  return {
    algorithm: expectLiteral(
      object.algorithm,
      "sha256",
      `${path}.algorithm`,
    ),
    payloadDigest,
  };
}

function validateCrossReferences(payload: SessionCheckpointPayload): void {
  if (payload.replay.checkpointId !== payload.checkpointId) {
    fail(
      "REFERENCE_MISMATCH",
      "$.replay.checkpointId",
      "Replay descriptor must reference its containing checkpoint.",
    );
  }

  assertUnique(
    payload.session.runReferences.map((reference) => reference.runId),
    "$.session.runReferences",
  );
  assertUnique(
    payload.recoveryCandidates.map((candidate) => candidate.candidateId),
    "$.recoveryCandidates",
  );

  for (const [index, candidate] of payload.recoveryCandidates.entries()) {
    if (candidate.sourceCheckpointId !== payload.checkpointId) {
      fail(
        "REFERENCE_MISMATCH",
        `$.recoveryCandidates[${index}].sourceCheckpointId`,
        "Recovery candidate must reference its containing checkpoint.",
      );
    }
    if (
      Date.parse(candidate.createdAt) <
      Date.parse(payload.createdAt)
    ) {
      fail(
        "INVALID_VALUE",
        `$.recoveryCandidates[${index}].createdAt`,
        "Recovery candidate cannot predate its checkpoint.",
      );
    }
    if (
      payload.session.runReferences.some(
        (reference) => reference.runId === candidate.sourceRunId,
      )
    ) {
      fail(
        "REFERENCE_MISMATCH",
        `$.recoveryCandidates[${index}].sourceRunId`,
        "Crash recovery cannot target a run already recorded as terminal.",
      );
    }
  }

  for (const [index, boundary] of payload.session.contextBoundaries.entries()) {
    if (Date.parse(boundary.timestamp) > Date.parse(payload.createdAt)) {
      fail(
        "INVALID_VALUE",
        `$.session.contextBoundaries[${index}].timestamp`,
        "Context boundary cannot postdate its checkpoint.",
      );
    }
  }
  for (const [index, reference] of payload.session.runReferences.entries()) {
    if (Date.parse(reference.terminalAt) > Date.parse(payload.createdAt)) {
      fail(
        "INVALID_VALUE",
        `$.session.runReferences[${index}].terminalAt`,
        "Terminal run reference cannot postdate its checkpoint.",
      );
    }
  }

  const hasHistoryTruncation =
    payload.session.omittedMessageCount > 0;
  const replayIssues = new Set(payload.replay.issues);
  if (
    hasHistoryTruncation !== replayIssues.has("history_truncated")
  ) {
    fail(
      "REFERENCE_MISMATCH",
      "$.replay.issues",
      "history_truncated must match omittedMessageCount.",
    );
  }

  const interrupted =
    payload.session.lifecycle === "interrupted" ||
    payload.reason === "crash_boundary";
  if (
    interrupted !== replayIssues.has("unclean_shutdown") ||
    interrupted !== (payload.recoveryCandidates.length > 0)
  ) {
    fail(
      "REFERENCE_MISMATCH",
      "$.recoveryCandidates",
      "Interrupted checkpoints require an unclean-shutdown issue and at least one blocked recovery candidate.",
    );
  }
  if (
    payload.reason === "crash_boundary" &&
    payload.session.lifecycle !== "interrupted"
  ) {
    fail(
      "REFERENCE_MISMATCH",
      "$.session.lifecycle",
      "Crash-boundary checkpoints must be interrupted.",
    );
  }

  const partial =
    hasHistoryTruncation ||
    interrupted ||
    payload.replay.issues.length > 0;
  if (
    (partial && payload.replay.historyStatus !== "partial") ||
    (!partial && payload.replay.historyStatus !== "complete")
  ) {
    fail(
      "REFERENCE_MISMATCH",
      "$.replay.historyStatus",
      "Replay historyStatus must reflect all recorded replay issues.",
    );
  }
}

function validateRetentionPolicy(
  policy: SessionCheckpointRetentionPolicy,
): SessionCheckpointRetentionPolicy {
  const object = expectRecord(policy, "$policy");
  expectExactKeys(
    object,
    [
      "maxSessions",
      "maxCheckpoints",
      "maxCheckpointsPerSession",
      "maxTotalBytes",
    ],
    [],
    "$policy",
  );
  return {
    maxSessions: expectBoundedPolicyValue(
      object.maxSessions,
      "$policy.maxSessions",
      SESSION_CHECKPOINT_RETENTION_LIMITS.maxSessions,
    ),
    maxCheckpoints: expectBoundedPolicyValue(
      object.maxCheckpoints,
      "$policy.maxCheckpoints",
      SESSION_CHECKPOINT_RETENTION_LIMITS.maxCheckpoints,
    ),
    maxCheckpointsPerSession: expectBoundedPolicyValue(
      object.maxCheckpointsPerSession,
      "$policy.maxCheckpointsPerSession",
      SESSION_CHECKPOINT_RETENTION_LIMITS.maxCheckpointsPerSession,
    ),
    maxTotalBytes: expectBoundedPolicyValue(
      object.maxTotalBytes,
      "$policy.maxTotalBytes",
      SESSION_CHECKPOINT_RETENTION_LIMITS.maxTotalBytes,
    ),
  };
}

function validateSessionChronology(
  checkpoints: readonly SessionCheckpointV1[],
): void {
  const bySession = new Map<string, SessionCheckpointV1[]>();
  for (const checkpoint of checkpoints) {
    const sessionCheckpoints = bySession.get(checkpoint.sessionId) ?? [];
    sessionCheckpoints.push(checkpoint);
    bySession.set(checkpoint.sessionId, sessionCheckpoints);
  }
  for (const [sessionId, sessionCheckpoints] of bySession) {
    const ordered = [...sessionCheckpoints].sort(
      (left, right) => left.sequence - right.sequence,
    );
    for (let index = 1; index < ordered.length; index += 1) {
      const previous = ordered[index - 1]!;
      const current = ordered[index]!;
      if (current.createdAt < previous.createdAt) {
        throw new Error(
          `Checkpoint chronology moves backward for session ${sessionId}.`,
        );
      }
    }
  }
}

function expectBoundedPolicyValue(
  value: unknown,
  path: string,
  maximum: number,
): number {
  const parsed = expectSafeInteger(value, path, 1);
  if (parsed > maximum) {
    fail(
      "LIMIT_EXCEEDED",
      path,
      `Retention policy cannot exceed hard maximum ${maximum}.`,
    );
  }
  return parsed;
}

function compareCheckpointsNewestFirst(
  left: SessionCheckpointV1,
  right: SessionCheckpointV1,
): number {
  const timeOrder = right.createdAt.localeCompare(left.createdAt);
  if (timeOrder !== 0) {
    return timeOrder;
  }
  const sequenceOrder = right.sequence - left.sequence;
  if (sequenceOrder !== 0) {
    return sequenceOrder;
  }
  return left.checkpointId.localeCompare(right.checkpointId);
}

function digestPayload(payload: SessionCheckpointPayload): string {
  return createHash("sha256")
    .update(canonicalJson(payload), "utf8")
    .digest("hex");
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize(value[key])]),
    );
  }
  return value;
}

function expectRecord(
  value: unknown,
  path: string,
): Record<string, unknown> {
  if (!isRecord(value)) {
    fail("INVALID_TYPE", path, "Expected an object.");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    fail("INVALID_TYPE", path, "Expected a plain object.");
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") {
      fail(
        "INVALID_VALUE",
        path,
        "Symbol properties are not allowed in checkpoint objects.",
      );
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      descriptor === undefined ||
      !descriptor.enumerable ||
      !("value" in descriptor)
    ) {
      fail(
        "INVALID_VALUE",
        path,
        "Checkpoint objects require enumerable data properties.",
      );
    }
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectExactKeys(
  object: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  path: string,
): void {
  const allowed = new Set([...required, ...optional]);
  const unknown = Object.keys(object)
    .filter((key) => !allowed.has(key))
    .sort()[0];
  if (unknown !== undefined) {
    fail(
      "UNKNOWN_FIELD",
      path,
      "Checkpoint contains an unknown field.",
    );
  }
  const missing = required.find(
    (key) => !Object.prototype.hasOwnProperty.call(object, key),
  );
  if (missing !== undefined) {
    fail(
      "MISSING_FIELD",
      `${path}.${missing}`,
      `Missing required field ${missing}.`,
    );
  }
}

function expectArray(
  value: unknown,
  path: string,
  maximum: number,
): unknown[] {
  if (!Array.isArray(value)) {
    fail("INVALID_TYPE", path, "Expected an array.");
  }
  if (value.length > maximum) {
    fail(
      "LIMIT_EXCEEDED",
      path,
      `Array exceeds maximum length ${maximum}.`,
    );
  }
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) {
      fail(
        "INVALID_VALUE",
        path,
        "Sparse arrays are not allowed.",
      );
    }
    const descriptor = Object.getOwnPropertyDescriptor(
      value,
      String(index),
    );
    if (
      descriptor === undefined ||
      !descriptor.enumerable ||
      !("value" in descriptor)
    ) {
      fail(
        "INVALID_VALUE",
        path,
        "Checkpoint arrays require enumerable data elements.",
      );
    }
  }
  const extraKey = Reflect.ownKeys(value).find((key) => {
    if (key === "length") {
      return false;
    }
    if (typeof key !== "string") {
      return true;
    }
    return !/^(0|[1-9][0-9]*)$/u.test(key) || Number(key) >= value.length;
  });
  if (extraKey !== undefined) {
    fail(
      "INVALID_VALUE",
      path,
      "Checkpoint arrays cannot contain extra properties.",
    );
  }
  return value;
}

function expectIdentifier(value: unknown, path: string): string {
  const identifier = expectBoundedString(value, path);
  if (!IDENTIFIER_PATTERN.test(identifier)) {
    fail(
      "INVALID_VALUE",
      path,
      "Expected an opaque identifier without path separators.",
    );
  }
  return identifier;
}

function expectBoundedString(value: unknown, path: string): string {
  if (typeof value !== "string") {
    fail("INVALID_TYPE", path, "Expected a string.");
  }
  if (value.includes("\u0000")) {
    fail("INVALID_VALUE", path, "NUL is not allowed.");
  }
  if (
    Buffer.byteLength(value, "utf8") >
    SESSION_CHECKPOINT_LIMITS.maxStringBytes
  ) {
    fail(
      "LIMIT_EXCEEDED",
      path,
      `String exceeds ${SESSION_CHECKPOINT_LIMITS.maxStringBytes} bytes.`,
    );
  }
  return value;
}

function expectTimestamp(value: unknown, path: string): string {
  const timestamp = expectBoundedString(value, path);
  const parsed = new Date(timestamp);
  if (
    !Number.isFinite(parsed.getTime()) ||
    parsed.toISOString() !== timestamp
  ) {
    fail(
      "INVALID_VALUE",
      path,
      "Expected a canonical UTC ISO-8601 timestamp.",
    );
  }
  return timestamp;
}

function expectSafeInteger(
  value: unknown,
  path: string,
  minimum: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    Object.is(value, -0) ||
    value < minimum
  ) {
    fail(
      "INVALID_VALUE",
      path,
      `Expected a safe integer greater than or equal to ${minimum}.`,
    );
  }
  return value;
}

function expectOneOf<const T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
): T {
  if (
    typeof value !== "string" ||
    !allowed.includes(value as T)
  ) {
    fail(
      "INVALID_VALUE",
      path,
      `Expected one of: ${allowed.join(", ")}.`,
    );
  }
  return value as T;
}

function expectLiteral<const T extends string | boolean>(
  value: unknown,
  expected: T,
  path: string,
): T {
  if (value !== expected) {
    fail(
      "INVALID_VALUE",
      path,
      `Expected literal ${JSON.stringify(expected)}.`,
    );
  }
  return expected;
}

function assertUnique(values: readonly string[], path: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      fail("DUPLICATE_ID", path, `Duplicate value ${value}.`);
    }
    seen.add(value);
  }
}

function invalidResult(
  code: SessionCheckpointValidationIssueCode,
  path: string,
  message: string,
): SessionCheckpointValidationResult {
  return {
    ok: false,
    issues: [
      {
        code,
        path,
        message,
        recoverable: true,
      },
    ],
  };
}

class CheckpointValidationFailure extends Error {
  readonly issue: SessionCheckpointValidationIssue;

  constructor(
    code: SessionCheckpointValidationIssueCode,
    path: string,
    message: string,
  ) {
    super(message);
    this.name = "CheckpointValidationFailure";
    this.issue = {
      code,
      path,
      message,
      recoverable: true,
    };
  }
}

function fail(
  code: SessionCheckpointValidationIssueCode,
  path: string,
  message: string,
): never {
  throw new CheckpointValidationFailure(code, path, message);
}
