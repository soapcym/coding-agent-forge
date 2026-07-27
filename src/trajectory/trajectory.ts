import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import {
  TRAJECTORY_SCHEMA_VERSION,
  type TrajectoryRecord,
  type TrajectorySerializationLimits,
  type TrajectorySerializationMetadata,
  type TrajectoryStep,
  type TrajectoryStepRecord,
} from "../core/types.js";

export const TRAJECTORY_SERIALIZATION_LIMITS: TrajectorySerializationLimits = {
  maxRecordBytes: 256 * 1024,
  maxStringBytes: 32 * 1024,
  maxArrayItems: 128,
  maxObjectKeys: 128,
  maxDepth: 16,
  maxNodes: 4_096,
};

const REDACTED_VALUE = "[REDACTED]";
const SENSITIVE_CANONICAL_FIELD_NAMES = new Set([
  "authorization",
  "cookie",
  "env",
  "environment",
  "headers",
  "password",
  "processenv",
  "proxyauthorization",
  "secret",
  "setcookie",
  "token",
]);
const SENSITIVE_CANONICAL_SUFFIXES = [
  "apikey",
  "cookie",
  "credentials",
  "privatekey",
  "password",
  "requestheaders",
  "secret",
  "signingkey",
  "token",
] as const;

export interface TrajectorySink {
  append(record: TrajectoryRecord): Promise<void>;
}

export class InMemoryTrajectorySink implements TrajectorySink {
  readonly records: TrajectoryRecord[] = [];
  readonly steps: TrajectoryStep[] = [];

  async append(record: TrajectoryRecord): Promise<void> {
    const clone = structuredClone(record);
    this.records.push(clone);
    if (clone.recordType === "step") {
      this.steps.push(toTrajectoryStep(clone));
    }
  }
}

export class JsonlTrajectorySink implements TrajectorySink {
  constructor(private readonly filePath: string) {}

  async reset(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, "", "utf8");
  }

  async append(record: TrajectoryRecord): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await appendFile(
      this.filePath,
      `${serializeTrajectoryRecord(record)}\n`,
      "utf8",
    );
  }
}

export function serializeTrajectoryRecord(record: TrajectoryRecord): string {
  if (record.schemaVersion !== TRAJECTORY_SCHEMA_VERSION) {
    throw new Error(
      `Cannot serialize unknown trajectory schema version: ${record.schemaVersion}`,
    );
  }

  const originalBytes = safeJsonByteLength(record);
  const profiles = [
    TRAJECTORY_SERIALIZATION_LIMITS,
    {
      ...TRAJECTORY_SERIALIZATION_LIMITS,
      maxStringBytes: 8 * 1024,
      maxArrayItems: 64,
      maxObjectKeys: 64,
      maxNodes: 2_048,
    },
    {
      ...TRAJECTORY_SERIALIZATION_LIMITS,
      maxStringBytes: 2 * 1024,
      maxArrayItems: 32,
      maxObjectKeys: 48,
      maxDepth: 12,
      maxNodes: 1_024,
    },
    {
      ...TRAJECTORY_SERIALIZATION_LIMITS,
      maxStringBytes: 512,
      maxArrayItems: 16,
      maxObjectKeys: 32,
      maxDepth: 10,
      maxNodes: 512,
    },
  ];

  for (const profile of profiles) {
    const state: BoundingState = {
      seen: new WeakSet<object>(),
      nodes: 0,
      truncatedStrings: 0,
      omittedArrayItems: 0,
      omittedObjectKeys: 0,
      omittedNodes: 0,
      truncatedPaths: [],
      redactedPaths: [],
    };
    const bounded = boundValue(record, "$", 0, profile, state) as Record<
      string,
      unknown
    >;
    repairBoundedRecord(bounded, state);
    const metadata: TrajectorySerializationMetadata = {
      truncated:
        state.truncatedStrings > 0 ||
        state.omittedArrayItems > 0 ||
        state.omittedObjectKeys > 0 ||
        state.omittedNodes > 0,
      redacted: state.redactedPaths.length > 0,
      truncatedStrings: state.truncatedStrings,
      omittedArrayItems: state.omittedArrayItems,
      omittedObjectKeys: state.omittedObjectKeys,
      omittedNodes: state.omittedNodes,
      truncatedPaths: [...new Set(state.truncatedPaths)].slice(0, 64),
      redactedPaths: state.redactedPaths.slice(0, 32),
      originalBytes,
      retainedBytes: 0,
    };
    bounded.serialization = metadata;

    let serialized = JSON.stringify(bounded);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const retainedBytes = Buffer.byteLength(serialized, "utf8");
      if (metadata.retainedBytes === retainedBytes) {
        break;
      }
      metadata.retainedBytes = retainedBytes;
      serialized = JSON.stringify(bounded);
    }

    if (
      Buffer.byteLength(serialized, "utf8") <=
      TRAJECTORY_SERIALIZATION_LIMITS.maxRecordBytes
    ) {
      return serialized;
    }
  }

  throw new Error(
    `Trajectory record exceeds ${TRAJECTORY_SERIALIZATION_LIMITS.maxRecordBytes} bytes after bounded serialization.`,
  );
}

export function isSensitiveTrajectoryFieldName(name: string): boolean {
  const canonical = name.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
  return (
    SENSITIVE_CANONICAL_FIELD_NAMES.has(canonical) ||
    SENSITIVE_CANONICAL_SUFFIXES.some((suffix) =>
      canonical.endsWith(suffix),
    )
  );
}

export function isRedactedTrajectoryValue(value: unknown): boolean {
  return value === REDACTED_VALUE;
}

interface BoundingState {
  seen: WeakSet<object>;
  nodes: number;
  truncatedStrings: number;
  omittedArrayItems: number;
  omittedObjectKeys: number;
  omittedNodes: number;
  truncatedPaths: string[];
  redactedPaths: string[];
}

function boundValue(
  value: unknown,
  path: string,
  depth: number,
  limits: TrajectorySerializationLimits,
  state: BoundingState,
): unknown {
  state.nodes += 1;
  const isScalar =
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean";
  if (state.nodes > limits.maxNodes && !isScalar) {
    state.omittedNodes += 1;
    state.truncatedPaths.push(path);
    return "[TRUNCATED:NODE_LIMIT]";
  }
  if (depth > limits.maxDepth) {
    state.omittedNodes += 1;
    state.truncatedPaths.push(path);
    return "[TRUNCATED:DEPTH_LIMIT]";
  }
  if (typeof value === "string") {
    const truncated = truncateUtf8(value, limits.maxStringBytes);
    if (truncated.truncated) {
      state.truncatedStrings += 1;
      state.truncatedPaths.push(path);
    }
    return truncated.value;
  }
  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "bigint") {
    state.omittedNodes += 1;
    state.truncatedPaths.push(path);
    return value.toString();
  }
  if (typeof value !== "object") {
    state.omittedNodes += 1;
    state.truncatedPaths.push(path);
    return `[UNSUPPORTED:${typeof value}]`;
  }
  if (state.seen.has(value)) {
    state.omittedNodes += 1;
    state.truncatedPaths.push(path);
    return "[TRUNCATED:CIRCULAR]";
  }
  state.seen.add(value);

  if (Array.isArray(value)) {
    const retained = value.slice(0, limits.maxArrayItems);
    state.omittedArrayItems += value.length - retained.length;
    if (value.length > retained.length) {
      state.truncatedPaths.push(path);
    }
    const boundedItems: unknown[] = [];
    for (let index = 0; index < retained.length; index += 1) {
      if (state.nodes >= limits.maxNodes) {
        state.omittedArrayItems += retained.length - index;
        state.truncatedPaths.push(path);
        break;
      }
      boundedItems.push(
        boundValue(
          retained[index],
          `${path}[${index}]`,
          depth + 1,
          limits,
          state,
        ),
      );
    }
    return boundedItems;
  }

  const entries = Object.entries(value);
  const retained = entries.slice(0, limits.maxObjectKeys);
  state.omittedObjectKeys += entries.length - retained.length;
  if (entries.length > retained.length) {
    state.truncatedPaths.push(path);
  }
  const bounded: Record<string, unknown> = {};

  for (let index = 0; index < retained.length; index += 1) {
    if (depth > 0 && state.nodes >= limits.maxNodes) {
      state.omittedObjectKeys += retained.length - index;
      state.truncatedPaths.push(path);
      break;
    }
    const entry = retained[index];
    if (!entry) {
      continue;
    }
    const [key, item] = entry;
    const itemPath = `${path}.${key}`;
    if (isSensitiveTrajectoryFieldName(key)) {
      bounded[key] = REDACTED_VALUE;
      state.redactedPaths.push(itemPath);
    } else {
      bounded[key] = boundValue(
        item,
        itemPath,
        depth + 1,
        limits,
        state,
      );
    }
  }
  return bounded;
}

function repairBoundedRecord(
  record: Record<string, unknown>,
  state: BoundingState,
): void {
  if (record.recordType === "step") {
    if (!Array.isArray(record.requestMessages)) {
      record.requestMessages = [];
      state.truncatedPaths.push("$.requestMessages");
    } else {
      record.requestMessages = filterAndCount(
        record.requestMessages,
        isBoundedMessage,
        "$.requestMessages",
        state,
      );
      for (const message of record.requestMessages as Record<string, unknown>[]) {
        repairToolCalls(message, "$.requestMessages[].toolCalls", state);
      }
    }
    if (!Array.isArray(record.observations)) {
      record.observations = [];
      state.truncatedPaths.push("$.observations");
    } else {
      record.observations = filterAndCount(
        record.observations,
        isBoundedObservation,
        "$.observations",
        state,
      );
    }
    if (isPlainObject(record.modelResponse)) {
      if (typeof record.modelResponse.content !== "string") {
        delete record.modelResponse;
      } else {
        if (!Array.isArray(record.modelResponse.toolCalls)) {
          record.modelResponse.toolCalls = [];
          state.truncatedPaths.push("$.modelResponse.toolCalls");
        }
        repairToolCalls(
          record.modelResponse,
          "$.modelResponse.toolCalls",
          state,
        );
      }
    } else if (record.modelResponse !== undefined) {
      delete record.modelResponse;
      state.truncatedPaths.push("$.modelResponse");
    }
  }

  if (
    record.recordType === "run_finished" &&
    isPlainObject(record.workspaceDiff)
  ) {
    const diff = record.workspaceDiff;
    if (!Array.isArray(diff.files)) {
      diff.files = [];
      state.truncatedPaths.push("$.workspaceDiff.files");
    } else {
      diff.files = filterAndCount(
        diff.files,
        isBoundedDiffFile,
        "$.workspaceDiff.files",
        state,
      );
    }
    if (!isPlainObject(diff.truncation)) {
      diff.truncation = {
        truncated: true,
        omittedFiles: Math.max(
          0,
          typeof diff.filesChanged === "number"
            ? diff.filesChanged - (diff.files as unknown[]).length
            : 0,
        ),
      };
      state.truncatedPaths.push("$.workspaceDiff.truncation");
    }
    if (
      typeof diff.filesChanged === "number" &&
      Array.isArray(diff.files)
    ) {
      const omittedFiles = Math.max(
        0,
        diff.filesChanged - diff.files.length,
      );
      const previousTruncation = diff.truncation as Record<string, unknown>;
      diff.truncation = {
        truncated:
          omittedFiles > 0 || previousTruncation.truncated === true,
        omittedFiles,
      };
    }
  }
}

function repairToolCalls(
  container: Record<string, unknown>,
  path: string,
  state: BoundingState,
): void {
  if (container.toolCalls === undefined) {
    return;
  }
  if (!Array.isArray(container.toolCalls)) {
    delete container.toolCalls;
    state.truncatedPaths.push(path);
    return;
  }
  const originalToolCalls = container.toolCalls;
  const originalLength = originalToolCalls.length;
  let addedMissingInputs = 0;
  const repairedToolCalls = originalToolCalls
    .filter(isPlainObject)
    .filter(
      (call) =>
        typeof call.id === "string" && typeof call.name === "string",
    )
    .map((call) => ({
      ...call,
      ...(!("input" in call)
        ? ((addedMissingInputs += 1),
          { input: "[TRUNCATED:NODE_LIMIT]" })
        : {}),
    }));
  container.toolCalls = repairedToolCalls;
  const omitted = originalLength - repairedToolCalls.length;
  if (omitted > 0) {
    state.omittedArrayItems += omitted;
    state.truncatedPaths.push(path);
  }
  if (addedMissingInputs > 0) {
    state.omittedNodes += addedMissingInputs;
    state.truncatedPaths.push(path);
  }
}

function filterAndCount(
  values: unknown[],
  predicate: (value: unknown) => boolean,
  path: string,
  state: BoundingState,
): unknown[] {
  const filtered = values.filter(predicate);
  const omitted = values.length - filtered.length;
  if (omitted > 0) {
    state.omittedArrayItems += omitted;
    state.truncatedPaths.push(path);
  }
  return filtered;
}

function isBoundedMessage(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    (value.role === "system" ||
      value.role === "user" ||
      value.role === "assistant" ||
      value.role === "tool") &&
    typeof value.content === "string"
  );
}

function isBoundedObservation(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    typeof value.toolCallId === "string" &&
    typeof value.toolName === "string" &&
    typeof value.ok === "boolean" &&
    typeof value.output === "string"
  );
}

function isBoundedDiffFile(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    typeof value.path === "string" &&
    (value.kind === "added" ||
      value.kind === "modified" ||
      value.kind === "deleted")
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncateUtf8(
  value: string,
  maxBytes: number,
): { value: string; truncated: boolean } {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return { value, truncated: false };
  }

  let end = Math.min(value.length, maxBytes);
  while (end > 0 && Buffer.byteLength(value.slice(0, end), "utf8") > maxBytes) {
    end -= 1;
  }
  return { value: value.slice(0, end), truncated: true };
}

function safeJsonByteLength(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return TRAJECTORY_SERIALIZATION_LIMITS.maxRecordBytes + 1;
  }
}

function toTrajectoryStep(record: TrajectoryStepRecord): TrajectoryStep {
  return {
    runId: record.runId,
    step: record.step,
    startedAt: record.startedAt,
    completedAt: record.completedAt,
    durationMs: record.durationMs,
    requestMessageCount: record.requestMessageCount,
    requestMessages: structuredClone(record.requestMessages),
    ...(record.modelResponse
      ? { modelResponse: structuredClone(record.modelResponse) }
      : {}),
    observations: structuredClone(record.observations),
    outcome: record.outcome,
    ...(record.stopReason ? { stopReason: record.stopReason } : {}),
    ...(record.error ? { error: record.error } : {}),
  };
}
