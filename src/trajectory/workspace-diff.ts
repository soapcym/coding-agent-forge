import { isAbsolute, normalize, sep } from "node:path";

import type {
  WorkspaceDiffFile,
  WorkspaceDiffSummary,
} from "../core/types.js";

export const WORKSPACE_DIFF_LIMITS = {
  maxFiles: 256,
  maxSnapshotFiles: 10_000,
  maxPathBytes: 1_024,
} as const;

export interface WorkspaceDiffContext {
  runId: string;
  cwd: string;
}

export interface WorkspaceDiffTracker {
  readonly mode: "unconfigured" | "declared_read_only" | "snapshot_hook";
  begin(context: WorkspaceDiffContext): Promise<unknown>;
  finish(
    context: WorkspaceDiffContext,
    baseline: unknown,
  ): Promise<WorkspaceDiffSummary>;
}

export interface WorkspaceSnapshotEntry {
  path: string;
  /** Lowercase hexadecimal SHA-256 digest; file content is never accepted. */
  digest: string;
  bytes: number;
}

export interface WorkspaceSnapshot {
  files: WorkspaceSnapshotEntry[];
}

export type WorkspaceSnapshotCapture = (
  context: WorkspaceDiffContext,
) => Promise<WorkspaceSnapshot>;

export class UnconfiguredWorkspaceDiffTracker
  implements WorkspaceDiffTracker
{
  readonly mode = "unconfigured" as const;

  async begin(_context: WorkspaceDiffContext): Promise<null> {
    return null;
  }

  async finish(
    _context: WorkspaceDiffContext,
    _baseline: unknown,
  ): Promise<WorkspaceDiffSummary> {
    return {
      status: "unavailable",
      source: "unconfigured",
      filesChanged: 0,
      files: [],
      truncation: {
        truncated: false,
        omittedFiles: 0,
      },
      error: "Workspace diff tracker was not configured.",
    };
  }
}

/**
 * The current public tool set is read-only. This tracker makes that declared
 * contract explicit without scanning the workspace or persisting file content.
 * A future write-capable integration must inject SnapshotWorkspaceDiffTracker.
 */
export class DeclaredReadOnlyWorkspaceDiffTracker
  implements WorkspaceDiffTracker
{
  readonly mode = "declared_read_only" as const;

  async begin(_context: WorkspaceDiffContext): Promise<null> {
    return null;
  }

  async finish(
    _context: WorkspaceDiffContext,
    _baseline: unknown,
  ): Promise<WorkspaceDiffSummary> {
    return unchangedSummary("declared_read_only");
  }
}

/**
 * A content-free future integration hook. The host captures relative paths,
 * byte sizes, and digests before and after a run; this class records only a
 * bounded file-level summary and never reads files itself.
 */
export class SnapshotWorkspaceDiffTracker implements WorkspaceDiffTracker {
  readonly mode = "snapshot_hook" as const;

  constructor(private readonly capture: WorkspaceSnapshotCapture) {}

  async begin(context: WorkspaceDiffContext): Promise<WorkspaceSnapshot> {
    return normalizeSnapshot(await this.capture(context));
  }

  async finish(
    context: WorkspaceDiffContext,
    baseline: unknown,
  ): Promise<WorkspaceDiffSummary> {
    if (!isWorkspaceSnapshot(baseline)) {
      throw new Error("Workspace diff baseline is missing or invalid.");
    }

    const before = normalizeSnapshot(baseline);
    const after = normalizeSnapshot(await this.capture(context));
    const changedFiles = compareSnapshots(before, after);

    return normalizeWorkspaceDiffSummary({
      status: changedFiles.length === 0 ? "unchanged" : "changed",
      source: "snapshot_hook",
      filesChanged: changedFiles.length,
      files: changedFiles,
      truncation: {
        truncated: false,
        omittedFiles: 0,
      },
    });
  }
}

export function unavailableWorkspaceDiff(
  source: WorkspaceDiffSummary["source"],
  _error: unknown,
): WorkspaceDiffSummary {
  return {
    status: "unavailable",
    source,
    filesChanged: 0,
    files: [],
    truncation: {
      truncated: false,
      omittedFiles: 0,
    },
    error: "Workspace diff capture failed.",
  };
}

export function normalizeWorkspaceDiffSummary(
  summary: WorkspaceDiffSummary,
): WorkspaceDiffSummary {
  if (
    (summary.status === "unchanged" &&
      (summary.filesChanged !== 0 || summary.files.length !== 0)) ||
    (summary.status === "changed" && summary.filesChanged < 1) ||
    (summary.status === "unavailable" &&
      (summary.filesChanged !== 0 || summary.files.length !== 0)) ||
    (summary.source === "unconfigured" && summary.status !== "unavailable") ||
    (summary.source === "declared_read_only" &&
      summary.status !== "unchanged")
  ) {
    throw new Error("Workspace diff summary status and source are inconsistent.");
  }
  const retainedFiles = summary.files
    .slice(0, WORKSPACE_DIFF_LIMITS.maxFiles)
    .map(normalizeDiffFile);
  const omittedFiles = Math.max(
    summary.filesChanged - retainedFiles.length,
    summary.files.length - retainedFiles.length,
    summary.truncation.omittedFiles,
  );

  return {
    status: summary.status,
    source: summary.source,
    filesChanged: Math.max(summary.filesChanged, summary.files.length),
    files: retainedFiles,
    truncation: {
      truncated:
        summary.truncation.truncated ||
        omittedFiles > 0,
      omittedFiles,
    },
    ...(summary.error ? { error: "Workspace diff capture failed." } : {}),
  };
}

function compareSnapshots(
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot,
): WorkspaceDiffFile[] {
  const beforeByPath = new Map(before.files.map((file) => [file.path, file]));
  const afterByPath = new Map(after.files.map((file) => [file.path, file]));
  const paths = new Set([...beforeByPath.keys(), ...afterByPath.keys()]);
  const changes: WorkspaceDiffFile[] = [];

  for (const path of [...paths].sort()) {
    const previous = beforeByPath.get(path);
    const current = afterByPath.get(path);

    if (!previous && current) {
      changes.push({
        path,
        kind: "added",
        afterDigest: current.digest,
        afterBytes: current.bytes,
      });
    } else if (previous && !current) {
      changes.push({
        path,
        kind: "deleted",
        beforeDigest: previous.digest,
        beforeBytes: previous.bytes,
      });
    } else if (
      previous &&
      current &&
      (previous.digest !== current.digest || previous.bytes !== current.bytes)
    ) {
      changes.push({
        path,
        kind: "modified",
        beforeDigest: previous.digest,
        afterDigest: current.digest,
        beforeBytes: previous.bytes,
        afterBytes: current.bytes,
      });
    }
  }

  return changes;
}

function normalizeSnapshot(snapshot: WorkspaceSnapshot): WorkspaceSnapshot {
  if (!isWorkspaceSnapshot(snapshot)) {
    throw new Error("Workspace snapshot must contain a files array.");
  }
  if (snapshot.files.length > WORKSPACE_DIFF_LIMITS.maxSnapshotFiles) {
    throw new Error(
      `Workspace snapshot exceeds ${WORKSPACE_DIFF_LIMITS.maxSnapshotFiles} files.`,
    );
  }

  const seen = new Set<string>();
  const files = snapshot.files.map((entry) => {
    const path = normalizeRelativePath(entry.path);
    if (seen.has(path)) {
      throw new Error(`Workspace snapshot contains duplicate path: ${path}`);
    }
    seen.add(path);

    if (
      !/^[a-f0-9]{64}$/.test(entry.digest) ||
      !Number.isSafeInteger(entry.bytes) ||
      entry.bytes < 0
    ) {
      throw new Error(`Workspace snapshot entry is invalid: ${path}`);
    }
    return { path, digest: entry.digest, bytes: entry.bytes };
  });

  return { files };
}

function normalizeDiffFile(file: WorkspaceDiffFile): WorkspaceDiffFile {
  for (const [label, digest] of [
    ["beforeDigest", file.beforeDigest],
    ["afterDigest", file.afterDigest],
  ] as const) {
    if (
      digest !== undefined &&
      !/^[a-f0-9]{64}$/.test(digest)
    ) {
      throw new Error(`Workspace diff ${label} must be a SHA-256 digest.`);
    }
  }
  for (const bytes of [file.beforeBytes, file.afterBytes]) {
    if (bytes !== undefined && (!Number.isSafeInteger(bytes) || bytes < 0)) {
      throw new Error("Workspace diff byte counts must be non-negative integers.");
    }
  }
  const hasBefore =
    file.beforeDigest !== undefined && file.beforeBytes !== undefined;
  const beforeAbsent =
    file.beforeDigest === undefined && file.beforeBytes === undefined;
  const hasAfter =
    file.afterDigest !== undefined && file.afterBytes !== undefined;
  const afterAbsent =
    file.afterDigest === undefined && file.afterBytes === undefined;
  if (
    (file.kind === "added" && (!beforeAbsent || !hasAfter)) ||
    (file.kind === "deleted" && (!hasBefore || !afterAbsent)) ||
    (file.kind === "modified" && (!hasBefore || !hasAfter))
  ) {
    throw new Error("Workspace diff file fields do not match its change kind.");
  }
  return {
    ...file,
    path: normalizeRelativePath(file.path),
  };
}

function normalizeRelativePath(path: string): string {
  if (!path || isAbsolute(path)) {
    throw new Error("Workspace diff paths must be non-empty and relative.");
  }
  if (Buffer.byteLength(path, "utf8") > WORKSPACE_DIFF_LIMITS.maxPathBytes) {
    throw new Error("Workspace diff path exceeds the configured byte limit.");
  }

  const normalized = normalize(path);
  if (
    normalized === ".." ||
    normalized.startsWith(`..${sep}`) ||
    normalized === "."
  ) {
    throw new Error(`Workspace diff path is outside the workspace: ${path}`);
  }
  return normalized.split(sep).join("/");
}

function isWorkspaceSnapshot(value: unknown): value is WorkspaceSnapshot {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as { files?: unknown }).files)
  );
}

function unchangedSummary(
  source: WorkspaceDiffSummary["source"],
): WorkspaceDiffSummary {
  return {
    status: "unchanged",
    source,
    filesChanged: 0,
    files: [],
    truncation: {
      truncated: false,
      omittedFiles: 0,
    },
  };
}
