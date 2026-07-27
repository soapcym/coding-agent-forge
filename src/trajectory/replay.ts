import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { isAbsolute, normalize, sep } from "node:path";
import { createInterface } from "node:readline";

import {
  TRAJECTORY_SCHEMA_VERSION,
  type AgentStopReason,
  type TokenUsage,
  type TrajectoryRecord,
  type TrajectoryRunMetadata,
  type WorkspaceDiffSummary,
} from "../core/types.js";
import {
  isRedactedTrajectoryValue,
  isSensitiveTrajectoryFieldName,
  TRAJECTORY_SERIALIZATION_LIMITS,
} from "./trajectory.js";

export const SESSION_REPLAY_LIMITS = {
  maxFileBytes: 16 * 1024 * 1024,
  maxLineBytes: TRAJECTORY_SERIALIZATION_LIMITS.maxRecordBytes,
  maxRecords: 10_000,
} as const;

export type SessionReplayIssueCode =
  | "FILE_TOO_LARGE"
  | "LINE_TOO_LARGE"
  | "MALFORMED_JSON"
  | "INVALID_RECORD"
  | "UNKNOWN_SCHEMA_VERSION"
  | "SENSITIVE_FIELD"
  | "TOO_MANY_RECORDS"
  | "RUN_NOT_FOUND"
  | "AMBIGUOUS_RUN_ID"
  | "DUPLICATE_SEQUENCE"
  | "OUT_OF_ORDER"
  | "MISSING_RUN_START"
  | "MISSING_RUN_FINISH"
  | "DUPLICATE_RUN_START"
  | "DUPLICATE_RUN_FINISH"
  | "INVALID_STEP_ORDER"
  | "RECORD_AFTER_FINISH"
  | "STOP_REASON_MISMATCH";

export interface SessionReplayIssue {
  code: SessionReplayIssueCode;
  message: string;
  recoverable: true;
  line?: number;
  runId?: string;
}

export interface SessionReplay {
  runId?: string;
  availableRunIds: string[];
  complete: boolean;
  metadata?: TrajectoryRunMetadata;
  timeline: TrajectoryRecord[];
  stopReason?: AgentStopReason;
  usage?: TokenUsage;
  workspaceDiff?: WorkspaceDiffSummary;
  issues: SessionReplayIssue[];
}

export interface ReadSessionReplayOptions {
  runId?: string;
}

/**
 * Parse and inspect a trajectory without constructing an AgentLoop,
 * ModelAdapter, or ToolRegistry. It never executes a model or tool and never
 * writes to the workspace.
 */
export async function readSessionReplay(
  filePath: string,
  options: ReadSessionReplayOptions = {},
): Promise<SessionReplay> {
  const issues: SessionReplayIssue[] = [];
  const file = await stat(filePath);
  if (file.size > SESSION_REPLAY_LIMITS.maxFileBytes) {
    return {
      availableRunIds: [],
      complete: false,
      timeline: [],
      issues: [
        issue(
          "FILE_TOO_LARGE",
          `Trajectory file exceeds ${SESSION_REPLAY_LIMITS.maxFileBytes} bytes.`,
        ),
      ],
    };
  }

  const parsed: Array<{ line: number; record: TrajectoryRecord }> = [];
  const input = createReadStream(filePath, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let lineNumber = 0;

  for await (const line of lines) {
    lineNumber += 1;
    if (line.trim().length === 0) {
      continue;
    }
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (lineBytes > SESSION_REPLAY_LIMITS.maxLineBytes) {
      issues.push(
        issue(
          "LINE_TOO_LARGE",
          `Line exceeds ${SESSION_REPLAY_LIMITS.maxLineBytes} bytes and was skipped.`,
          lineNumber,
        ),
      );
      continue;
    }
    if (parsed.length >= SESSION_REPLAY_LIMITS.maxRecords) {
      issues.push(
        issue(
          "TOO_MANY_RECORDS",
          `Only the first ${SESSION_REPLAY_LIMITS.maxRecords} valid records were inspected.`,
          lineNumber,
        ),
      );
      break;
    }

    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      issues.push(
        issue("MALFORMED_JSON", "Line is not valid JSON and was skipped.", lineNumber),
      );
      continue;
    }

    const sensitivePath = findUnredactedSensitiveField(value);
    if (sensitivePath) {
      issues.push(
        issue(
          "SENSITIVE_FIELD",
          `Record contains an unredacted sensitive field at ${sensitivePath} and was skipped.`,
          lineNumber,
          readRunId(value),
        ),
      );
      continue;
    }

    if (!isObject(value) || typeof value.schemaVersion !== "number") {
      issues.push(
        issue(
          "INVALID_RECORD",
          "Record is missing a numeric schemaVersion and was skipped.",
          lineNumber,
          readRunId(value),
        ),
      );
      continue;
    }
    if (value.schemaVersion !== TRAJECTORY_SCHEMA_VERSION) {
      issues.push(
        issue(
          "UNKNOWN_SCHEMA_VERSION",
          `Schema version ${value.schemaVersion} is not supported and was skipped.`,
          lineNumber,
          readRunId(value),
        ),
      );
      continue;
    }
    if (!isTrajectoryRecord(value)) {
      issues.push(
        issue(
          "INVALID_RECORD",
          "Record is missing required fields for its recordType and was skipped.",
          lineNumber,
          readRunId(value),
        ),
      );
      continue;
    }
    if (
      !isSerializationMetadata(value.serialization) ||
      value.serialization.retainedBytes !== lineBytes
    ) {
      issues.push(
        issue(
          "INVALID_RECORD",
          "Serialization retainedBytes does not match the JSONL line.",
          lineNumber,
          value.runId,
        ),
      );
      continue;
    }
    parsed.push({ line: lineNumber, record: value });
  }

  const availableRunIds = [
    ...new Set(parsed.map(({ record }) => record.runId)),
  ].sort();
  const selectedRunId = selectRunId(
    availableRunIds,
    options.runId,
    issues,
  );
  if (!selectedRunId) {
    return {
      availableRunIds,
      complete: false,
      timeline: [],
      issues,
    };
  }

  const selected = parsed.filter(
    ({ record }) => record.runId === selectedRunId,
  );
  const timeline = recoverTimeline(selected, selectedRunId, issues);
  const startRecords = timeline.filter(
    (record) => record.recordType === "run_started",
  );
  const finishRecords = timeline.filter(
    (record) => record.recordType === "run_finished",
  );
  const start = startRecords[0];
  const finish = finishRecords[0];

  if (startRecords.length === 0) {
    issues.push(
      issue(
        "MISSING_RUN_START",
        "Run has no valid run_started record.",
        undefined,
        selectedRunId,
      ),
    );
  } else if (startRecords.length > 1) {
    issues.push(
      issue(
        "DUPLICATE_RUN_START",
        "Run contains more than one run_started record.",
        undefined,
        selectedRunId,
      ),
    );
  }
  if (finishRecords.length === 0) {
    issues.push(
      issue(
        "MISSING_RUN_FINISH",
        "Run is incomplete: no valid run_finished record was found.",
        undefined,
        selectedRunId,
      ),
    );
  } else if (finishRecords.length > 1) {
    issues.push(
      issue(
        "DUPLICATE_RUN_FINISH",
        "Run contains more than one run_finished record.",
        undefined,
        selectedRunId,
      ),
    );
  }

  validateStepOrder(timeline, selectedRunId, issues);
  validateFinishPosition(timeline, selectedRunId, issues);
  validateStopReason(timeline, selectedRunId, issues);

  const structurallyIncomplete = issues.some(
    (entry) =>
      entry.runId === selectedRunId &&
      [
        "DUPLICATE_SEQUENCE",
        "MISSING_RUN_START",
        "MISSING_RUN_FINISH",
        "DUPLICATE_RUN_START",
        "DUPLICATE_RUN_FINISH",
        "INVALID_STEP_ORDER",
        "RECORD_AFTER_FINISH",
        "STOP_REASON_MISMATCH",
      ].includes(entry.code),
  );

  return {
    runId: selectedRunId,
    availableRunIds,
    complete:
      start?.recordType === "run_started" &&
      finish?.recordType === "run_finished" &&
      !structurallyIncomplete,
    ...(start?.recordType === "run_started"
      ? { metadata: structuredClone(start.metadata) }
      : {}),
    timeline: structuredClone(timeline),
    ...(finish?.recordType === "run_finished"
      ? {
          stopReason: finish.stopReason,
          usage: structuredClone(finish.usage),
          workspaceDiff: structuredClone(finish.workspaceDiff),
        }
      : {}),
    issues,
  };
}

function recoverTimeline(
  records: Array<{ line: number; record: TrajectoryRecord }>,
  runId: string,
  issues: SessionReplayIssue[],
): TrajectoryRecord[] {
  let previousSequence = -1;
  const bySequence = new Map<number, TrajectoryRecord>();

  for (const { line, record } of records) {
    if (record.sequence < previousSequence) {
      issues.push(
        issue(
          "OUT_OF_ORDER",
          `Sequence ${record.sequence} appears after ${previousSequence}; replay reordered valid records.`,
          line,
          runId,
        ),
      );
    }
    previousSequence = record.sequence;

    if (bySequence.has(record.sequence)) {
      issues.push(
        issue(
          "DUPLICATE_SEQUENCE",
          `Duplicate sequence ${record.sequence} was skipped.`,
          line,
          runId,
        ),
      );
      continue;
    }
    bySequence.set(record.sequence, record);
  }

  return [...bySequence.values()].sort(
    (left, right) => left.sequence - right.sequence,
  );
}

function validateStepOrder(
  timeline: TrajectoryRecord[],
  runId: string,
  issues: SessionReplayIssue[],
): void {
  const steps = timeline.filter((record) => record.recordType === "step");
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (
      step?.recordType !== "step" ||
      step.step !== index + 1 ||
      step.sequence !== step.step
    ) {
      issues.push(
        issue(
          "INVALID_STEP_ORDER",
          "Step numbers must start at 1, be contiguous, and equal sequence.",
          undefined,
          runId,
        ),
      );
      return;
    }
  }

  const finish = timeline.find(
    (record) => record.recordType === "run_finished",
  );
  if (
    finish?.recordType === "run_finished" &&
    (finish.steps !== steps.length ||
      finish.sequence !== steps.length + 1)
  ) {
    issues.push(
      issue(
        "INVALID_STEP_ORDER",
        "run_finished step count and sequence must match the recovered steps.",
        undefined,
        runId,
      ),
    );
  }
}

function validateFinishPosition(
  timeline: TrajectoryRecord[],
  runId: string,
  issues: SessionReplayIssue[],
): void {
  const finishIndex = timeline.findIndex(
    (record) => record.recordType === "run_finished",
  );
  if (finishIndex >= 0 && finishIndex !== timeline.length - 1) {
    issues.push(
      issue(
        "RECORD_AFTER_FINISH",
        "Run contains records after run_finished.",
        undefined,
        runId,
      ),
    );
  }
}

function validateStopReason(
  timeline: TrajectoryRecord[],
  runId: string,
  issues: SessionReplayIssue[],
): void {
  const terminalStep = [...timeline]
    .reverse()
    .find((record) => record.recordType === "step");
  const finish = timeline.find(
    (record) => record.recordType === "run_finished",
  );
  if (
    terminalStep?.recordType === "step" &&
    finish?.recordType === "run_finished" &&
    terminalStep.stopReason !== finish.stopReason
  ) {
    issues.push(
      issue(
        "STOP_REASON_MISMATCH",
        "Terminal step stopReason does not match run_finished.",
        undefined,
        runId,
      ),
    );
  }
}

function selectRunId(
  available: string[],
  requested: string | undefined,
  issues: SessionReplayIssue[],
): string | undefined {
  if (requested) {
    if (available.includes(requested)) {
      return requested;
    }
    issues.push(
      issue("RUN_NOT_FOUND", `Run "${requested}" was not found.`, undefined, requested),
    );
    return undefined;
  }
  if (available.length === 1) {
    return available[0];
  }
  if (available.length > 1) {
    issues.push(
      issue(
        "AMBIGUOUS_RUN_ID",
        "Trajectory contains multiple runs; specify runId.",
      ),
    );
  } else {
    issues.push(issue("RUN_NOT_FOUND", "No valid trajectory runs were found."));
  }
  return undefined;
}

function isTrajectoryRecord(value: unknown): value is TrajectoryRecord {
  if (!isObject(value)) {
    return false;
  }
  if (
    typeof value.runId !== "string" ||
    value.runId.length === 0 ||
    !isNonNegativeInteger(value.sequence) ||
    typeof value.timestamp !== "string" ||
    !isIsoDate(value.timestamp) ||
    !isSerializationMetadata(value.serialization)
  ) {
    return false;
  }

  if (value.recordType === "run_started") {
    return value.sequence === 0 && isRunMetadata(value.metadata);
  }
  if (value.recordType === "step") {
    return (
      isPositiveInteger(value.step) &&
      typeof value.startedAt === "string" &&
      isIsoDate(value.startedAt) &&
      typeof value.completedAt === "string" &&
      isIsoDate(value.completedAt) &&
      isNonNegativeNumber(value.durationMs) &&
      isNonNegativeInteger(value.requestMessageCount) &&
      Array.isArray(value.requestMessages) &&
      value.requestMessages.every(isTrajectoryMessage) &&
      (value.requestMessageCount === value.requestMessages.length ||
        hasTruncatedArraySerialization(
          value.serialization,
          "$.requestMessages",
          value.requestMessageCount - value.requestMessages.length,
        )) &&
      (value.modelResponse === undefined ||
        isTrajectoryModelResponse(value.modelResponse)) &&
      Array.isArray(value.observations) &&
      value.observations.every(isToolObservation) &&
      isStepOutcome(value.outcome) &&
      ((value.outcome === "continued" && value.stopReason === undefined) ||
        (isStopReason(value.outcome) && value.stopReason === value.outcome)) &&
      ((value.outcome === "failed" || value.outcome === "cancelled")
        ? typeof value.error === "string" && value.error.length > 0
        : value.error === undefined)
    );
  }
  if (value.recordType === "run_finished") {
    return (
      isStopReason(value.stopReason) &&
      isNonNegativeInteger(value.steps) &&
      value.sequence === value.steps + 1 &&
      (value.steps > 0 || value.stopReason === "cancelled") &&
      isNonNegativeNumber(value.durationMs) &&
      isTokenUsage(value.usage) &&
      isWorkspaceDiffSummary(value.workspaceDiff) &&
      (value.stopReason === "completed"
        ? typeof value.finalAnswer === "string"
        : value.finalAnswer === undefined) &&
      (value.stopReason === "failed" || value.stopReason === "cancelled"
        ? typeof value.error === "string" && value.error.length > 0
        : value.error === undefined)
    );
  }
  return false;
}

function findUnredactedSensitiveField(
  value: unknown,
  path = "$",
  seen = new WeakSet<object>(),
): string | undefined {
  if (!isObject(value) && !Array.isArray(value)) {
    return undefined;
  }
  if (seen.has(value)) {
    return undefined;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findUnredactedSensitiveField(
        value[index],
        `${path}[${index}]`,
        seen,
      );
      if (found) {
        return found;
      }
    }
    return undefined;
  }

  for (const [key, item] of Object.entries(value)) {
    const itemPath = `${path}.${key}`;
    if (
      isSensitiveTrajectoryFieldName(key) &&
      !isRedactedTrajectoryValue(item)
    ) {
      return itemPath;
    }
    const found = findUnredactedSensitiveField(item, itemPath, seen);
    if (found) {
      return found;
    }
  }
  return undefined;
}

function readRunId(value: unknown): string | undefined {
  return isObject(value) && typeof value.runId === "string"
    ? value.runId
    : undefined;
}

function issue(
  code: SessionReplayIssueCode,
  message: string,
  line?: number,
  runId?: string,
): SessionReplayIssue {
  return {
    code,
    message,
    recoverable: true,
    ...(line !== undefined ? { line } : {}),
    ...(runId !== undefined ? { runId } : {}),
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function isNonNegativeNumber(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isFinite(value) && value >= 0
  );
}

function isIsoDate(value: string): boolean {
  return !Number.isNaN(Date.parse(value));
}

function isStopReason(value: unknown): value is AgentStopReason {
  return (
    value === "completed" ||
    value === "max_steps" ||
    value === "failed" ||
    value === "cancelled"
  );
}

function isStepOutcome(value: unknown): boolean {
  return value === "continued" || isStopReason(value);
}

function isRunMetadata(value: unknown): boolean {
  if (!isObject(value)) {
    return false;
  }
  const privacy = value.privacy;
  const limits = value.serializationLimits;
  return (
    typeof value.model === "string" &&
    isPositiveInteger(value.maxSteps) &&
    value.workspaceRoot === "." &&
    (value.workspaceDiffMode === "unconfigured" ||
      value.workspaceDiffMode === "declared_read_only" ||
      value.workspaceDiffMode === "snapshot_hook") &&
    isObject(privacy) &&
    privacy.requestProviderStatePersisted === false &&
    privacy.responseProviderStatePersisted === true &&
    privacy.environmentCaptured === false &&
    privacy.authorizationCaptured === false &&
    isObject(limits) &&
    isPositiveInteger(limits.maxRecordBytes) &&
    isPositiveInteger(limits.maxStringBytes) &&
    isPositiveInteger(limits.maxArrayItems) &&
    isPositiveInteger(limits.maxObjectKeys) &&
    isPositiveInteger(limits.maxDepth) &&
    isPositiveInteger(limits.maxNodes)
  );
}

function isTrajectoryMessage(value: unknown): boolean {
  return (
    isObject(value) &&
    (value.role === "system" ||
      value.role === "user" ||
      value.role === "assistant" ||
      value.role === "tool") &&
    typeof value.content === "string" &&
    (value.toolCallId === undefined || typeof value.toolCallId === "string") &&
    (value.toolCalls === undefined ||
      (Array.isArray(value.toolCalls) && value.toolCalls.every(isToolCall))) &&
    (value.isError === undefined || typeof value.isError === "boolean")
  );
}

function isTrajectoryModelResponse(value: unknown): boolean {
  return (
    isObject(value) &&
    typeof value.content === "string" &&
    Array.isArray(value.toolCalls) &&
    value.toolCalls.every(isToolCall) &&
    (value.usage === undefined || isTokenUsage(value.usage))
  );
}

function isToolCall(value: unknown): boolean {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    "input" in value
  );
}

function isToolObservation(value: unknown): boolean {
  return (
    isObject(value) &&
    typeof value.toolCallId === "string" &&
    typeof value.toolName === "string" &&
    typeof value.ok === "boolean" &&
    typeof value.output === "string" &&
    (value.errorCode === undefined || typeof value.errorCode === "string") &&
    (value.error === undefined || typeof value.error === "string")
  );
}

function isTokenUsage(value: unknown): boolean {
  return (
    isObject(value) &&
    (value.inputTokens === undefined ||
      isNonNegativeInteger(value.inputTokens)) &&
    (value.outputTokens === undefined ||
      isNonNegativeInteger(value.outputTokens))
  );
}

function isWorkspaceDiffSummary(value: unknown): boolean {
  if (
    !isObject(value) ||
    !Array.isArray(value.files) ||
    !value.files.every(isWorkspaceDiffFile) ||
    !isNonNegativeInteger(value.filesChanged) ||
    !isObject(value.truncation) ||
    typeof value.truncation.truncated !== "boolean" ||
    !isNonNegativeInteger(value.truncation.omittedFiles)
  ) {
    return false;
  }
  const files = value.files;
  const filesChanged = value.filesChanged;
  const truncation = value.truncation;
  const omittedFiles = truncation.omittedFiles as number;
  const representedFiles = files.length + omittedFiles;
  const countsAreConsistent =
    filesChanged === representedFiles &&
    (truncation.truncated
      ? omittedFiles > 0
      : omittedFiles === 0);
  const statusIsConsistent =
    (value.status === "unchanged" &&
      filesChanged === 0 &&
      files.length === 0) ||
    (value.status === "changed" && filesChanged > 0) ||
    (value.status === "unavailable" &&
      filesChanged === 0 &&
      files.length === 0);
  const sourceIsConsistent =
    (value.source === "unconfigured" && value.status === "unavailable") ||
    (value.source === "declared_read_only" &&
      value.status === "unchanged") ||
    value.source === "snapshot_hook";

  return (
    (value.status === "unchanged" ||
      value.status === "changed" ||
      value.status === "unavailable") &&
    (value.source === "unconfigured" ||
      value.source === "declared_read_only" ||
      value.source === "snapshot_hook") &&
    countsAreConsistent &&
    statusIsConsistent &&
    sourceIsConsistent &&
    (value.error === undefined || typeof value.error === "string")
  );
}

function isWorkspaceDiffFile(value: unknown): boolean {
  if (
    !isObject(value) ||
    typeof value.path !== "string" ||
    !isSafeRelativeDiffPath(value.path)
  ) {
    return false;
  }
  const beforeIsValid =
    typeof value.beforeDigest === "string" &&
    /^[a-f0-9]{64}$/.test(value.beforeDigest) &&
    isNonNegativeInteger(value.beforeBytes);
  const afterIsValid =
    typeof value.afterDigest === "string" &&
    /^[a-f0-9]{64}$/.test(value.afterDigest) &&
    isNonNegativeInteger(value.afterBytes);

  return (
    (value.kind === "added" &&
      value.beforeDigest === undefined &&
      value.beforeBytes === undefined &&
      afterIsValid) ||
    (value.kind === "deleted" &&
      beforeIsValid &&
      value.afterDigest === undefined &&
      value.afterBytes === undefined) ||
    (value.kind === "modified" && beforeIsValid && afterIsValid)
  );
}

interface ParsedSerializationMetadata {
  truncated: boolean;
  redacted: boolean;
  truncatedStrings: number;
  omittedArrayItems: number;
  omittedObjectKeys: number;
  omittedNodes: number;
  truncatedPaths: string[];
  redactedPaths: string[];
  originalBytes: number;
  retainedBytes: number;
}

function isSerializationMetadata(
  value: unknown,
): value is ParsedSerializationMetadata {
  if (!isObject(value)) {
    return false;
  }
  const counts = [
    value.truncatedStrings,
    value.omittedArrayItems,
    value.omittedObjectKeys,
    value.omittedNodes,
  ];
  const truncatedCount = counts.reduce<number>(
    (sum, count) => sum + (typeof count === "number" ? count : 0),
    0,
  );
  return (
    typeof value.truncated === "boolean" &&
    typeof value.redacted === "boolean" &&
    counts.every(isNonNegativeInteger) &&
    Array.isArray(value.truncatedPaths) &&
    value.truncatedPaths.every((path) => typeof path === "string") &&
    Array.isArray(value.redactedPaths) &&
    value.redactedPaths.every((path) => typeof path === "string") &&
    isNonNegativeInteger(value.originalBytes) &&
    isNonNegativeInteger(value.retainedBytes) &&
    (value.truncated ? truncatedCount > 0 : truncatedCount === 0) &&
    (value.redacted
      ? value.redactedPaths.length > 0
      : value.redactedPaths.length === 0)
  );
}

function hasTruncatedArraySerialization(
  value: unknown,
  path: string,
  omittedItems: number,
): boolean {
  return (
    omittedItems >= 0 &&
    isSerializationMetadata(value) &&
    value.truncated === true &&
    value.truncatedPaths.includes(path) &&
    value.omittedArrayItems >= omittedItems
  );
}

function isSafeRelativeDiffPath(path: string): boolean {
  if (!path || isAbsolute(path)) {
    return false;
  }
  const normalized = normalize(path);
  return (
    normalized !== "." &&
    normalized !== ".." &&
    !normalized.startsWith(`..${sep}`) &&
    normalized.split(sep).join("/") === path
  );
}
