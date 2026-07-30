import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  SESSION_CHECKPOINT_LIMITS,
  SESSION_CHECKPOINT_RETENTION_LIMITS,
  SESSION_CHECKPOINT_SCHEMA_VERSION,
  decodeSessionCheckpointJson,
  retainSessionCheckpoints,
  serializeSessionCheckpoint,
  validateSessionCheckpoint,
  type SessionCheckpointEviction,
  type SessionCheckpointRetentionPolicy,
  type SessionCheckpointV1,
} from "./session-checkpoint.js";

export const FILE_SESSION_CHECKPOINT_STORE_SCHEMA_VERSION = 1 as const;

const STORE_METADATA_LIMIT_BYTES = 16 * 1024;
const LOCK_LIMIT_BYTES = 4 * 1024;
const MAX_STORE_ROOT_ENTRIES = 32;
const MAX_QUARANTINE_FILES = 200;
const MAX_QUARANTINE_BYTES = 16 * 1024 * 1024;
const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const CHECKPOINT_FILE_PATTERN =
  /^(?<digest>[a-f0-9]{64})\.checkpoint-v1\.json$/u;
const WRITE_TEMP_PATTERN = /^\.write-[a-f0-9-]+\.tmp$/u;
const DELETE_TOMBSTONE_PATTERN =
  /^\.delete-[a-f0-9]{64}-[a-f0-9-]+\.tombstone$/u;
const METADATA_TEMP_PATTERN = /^\.metadata-write-[a-f0-9-]+\.tmp$/u;

interface SessionCheckpointStoreMetadataV1 {
  storeSchemaVersion: typeof FILE_SESSION_CHECKPOINT_STORE_SCHEMA_VERSION;
  checkpointSchemaVersion: typeof SESSION_CHECKPOINT_SCHEMA_VERSION;
}

interface SessionCheckpointStoreOwnerLock {
  storeSchemaVersion: typeof FILE_SESSION_CHECKPOINT_STORE_SCHEMA_VERSION;
  pid: number;
  token: string;
  createdAt: string;
}

export interface SessionCheckpointStoreMigrationRequest {
  sourceMetadata: unknown;
  sourceStoreSchemaVersion: number;
  targetStoreSchemaVersion:
    typeof FILE_SESSION_CHECKPOINT_STORE_SCHEMA_VERSION;
  targetCheckpointSchemaVersion: typeof SESSION_CHECKPOINT_SCHEMA_VERSION;
}

/**
 * Explicit future-version boundary. A migrator must produce the exact current
 * metadata shape; the store never silently treats an unknown version as v1.
 * Any future data-file transformation belongs inside a separately reviewed
 * migrator before it returns current metadata.
 */
export type SessionCheckpointStoreMigrator = (
  request: SessionCheckpointStoreMigrationRequest,
) => Promise<unknown>;

export interface FileSessionCheckpointStoreOptions {
  retentionPolicy?: SessionCheckpointRetentionPolicy;
  migrate?: SessionCheckpointStoreMigrator;
  faultInjector?: SessionCheckpointStoreFaultInjector;
}

export type SessionCheckpointStoreFaultPoint =
  | "after_metadata_commit"
  | "after_checkpoint_commit"
  | "after_checkpoint_delete_commit"
  | "after_quarantine_move"
  | "during_owner_lock_create"
  | "during_owner_lock_cleanup"
  | "after_owner_lock_create"
  | "after_owner_lock_delete";

/**
 * Deterministic fault boundary for offline recovery tests. Production callers
 * should omit it.
 */
export interface SessionCheckpointStoreFaultInjector {
  inject(
    point: SessionCheckpointStoreFaultPoint,
  ): void | Promise<void>;
}

export type FileSessionCheckpointStoreErrorCode =
  | "STORE_INVALID"
  | "STORE_LOCKED"
  | "STALE_LOCK"
  | "STORE_CLOSED"
  | "MIGRATION_REQUIRED"
  | "CHECKPOINT_INVALID"
  | "CHECKPOINT_CONFLICT"
  | "CHECKPOINT_QUARANTINED"
  | "RETENTION_REJECTED"
  | "IO_FAILURE";

export class FileSessionCheckpointStoreError extends Error {
  constructor(
    readonly code: FileSessionCheckpointStoreErrorCode,
    message: string,
    readonly committed = false,
  ) {
    super(message);
    this.name = "FileSessionCheckpointStoreError";
  }
}

export interface SessionCheckpointStoreRecoveryReport {
  discardedWriteTemps: number;
  completedDeleteTombstones: number;
  quarantinedCheckpoints: number;
  quarantinedEntries: number;
  quarantinedMetadata: number;
  metadataRecovered: boolean;
  metadataMigrated: boolean;
}

export interface StoredSessionCheckpointSummary {
  checkpointId: string;
  projectId: string;
  sessionId: string;
  sequence: number;
  createdAt: string;
  reason: SessionCheckpointV1["reason"];
  lifecycle: SessionCheckpointV1["session"]["lifecycle"];
  historyStatus: SessionCheckpointV1["replay"]["historyStatus"];
  payloadDigest: string;
  serializedBytes: number;
}

export interface SessionCheckpointListFilter {
  projectId?: string;
  sessionId?: string;
}

export interface SessionCheckpointWriteResult {
  created: boolean;
  checkpoint: StoredSessionCheckpointSummary;
  evicted: SessionCheckpointEviction[];
}

interface StoreScanResult {
  checkpoints: SessionCheckpointV1[];
}

interface RetainedStoreState {
  checkpoints: SessionCheckpointV1[];
  evicted: SessionCheckpointEviction[];
}

/**
 * Host-owned local checkpoint storage.
 *
 * The store takes an exclusive owner lock for its full lifetime and serializes
 * every in-process operation. It accepts only sealed checkpoint objects and
 * returns opaque checkpoint metadata or cloned checkpoint data. It does not
 * construct a Session, model, tool registry, approval, workspace grant, or
 * executable resume.
 */
export class FileSessionCheckpointStore {
  private operationBarrier: Promise<void> = Promise.resolve();
  private closed = false;

  private constructor(
    private readonly storageDirectory: string,
    private readonly checkpointsDirectory: string,
    private readonly quarantineDirectory: string,
    private readonly ownerToken: string,
    private readonly retentionPolicy: SessionCheckpointRetentionPolicy,
    private readonly recoveryReport: SessionCheckpointStoreRecoveryReport,
    private readonly faultInjector:
      | SessionCheckpointStoreFaultInjector
      | undefined,
  ) {}

  static async open(
    storageDirectory: string,
    options: FileSessionCheckpointStoreOptions = {},
  ): Promise<FileSessionCheckpointStore> {
    let root: string | undefined;
    let ownerToken: string | undefined;
    try {
      const retentionPolicy = validateStoreRetentionPolicy(
        options.retentionPolicy ?? SESSION_CHECKPOINT_RETENTION_LIMITS,
      );
      root = await prepareStoreRoot(storageDirectory);
      ownerToken = await acquireStoreOwnerLock(
        root,
        options.faultInjector,
      );
      const recoveryReport = emptyRecoveryReport();
      const quarantineDirectory = join(root, "quarantine-v1");
      await loadOrRecoverMetadata(
        root,
        quarantineDirectory,
        options.migrate,
        recoveryReport,
        options.faultInjector,
      );
      const prepared = await prepareKnownStoreDirectories(root);
      await secureQuarantineEntries(prepared.quarantine);
      await recoverRootTemporaryFiles(prepared.root, recoveryReport);
      await recoverCheckpointTemporaryFiles(
        prepared.checkpoints,
        recoveryReport,
      );
      const store = new FileSessionCheckpointStore(
        prepared.root,
        prepared.checkpoints,
        prepared.quarantine,
        ownerToken,
        retentionPolicy,
        recoveryReport,
        options.faultInjector,
      );
      await store.withOperation(async () => {
        const scan = await store.scanCheckpoints();
        await store.enforceRetention(scan.checkpoints);
      });
      return store;
    } catch (error) {
      if (root !== undefined && ownerToken !== undefined) {
        await releaseStoreOwnerLock(root, ownerToken).catch(() => {
          // Preserve the original startup failure. A mismatched/missing owner
          // lock remains fail-closed for the next open.
        });
      }
      throw normalizeStoreError(error);
    }
  }

  getRecoveryReport(): SessionCheckpointStoreRecoveryReport {
    return { ...this.recoveryReport };
  }

  async list(
    filter: SessionCheckpointListFilter = {},
  ): Promise<StoredSessionCheckpointSummary[]> {
    validateOptionalIdentifier(filter.projectId, "projectId");
    validateOptionalIdentifier(filter.sessionId, "sessionId");
    return this.withOperation(async () => {
      const state = await this.readRetainedState();
      return state.checkpoints
        .filter(
          (checkpoint) =>
            (filter.projectId === undefined ||
              checkpoint.projectId === filter.projectId) &&
            (filter.sessionId === undefined ||
              checkpoint.sessionId === filter.sessionId),
        )
        .map(toStoredSummary);
    });
  }

  async read(checkpointId: string): Promise<SessionCheckpointV1 | undefined> {
    validateIdentifier(checkpointId, "checkpointId");
    return this.withOperation(async () => {
      const targetPath = join(
        this.checkpointsDirectory,
        checkpointFileName(checkpointId),
      );
      if (await pathExists(targetPath)) {
        const loaded = await readCheckpointFile(targetPath);
        if (
          !loaded.ok ||
          loaded.checkpoint.checkpointId !== checkpointId
        ) {
          await this.quarantineCheckpoint(targetPath);
          throw new FileSessionCheckpointStoreError(
            "CHECKPOINT_QUARANTINED",
            "The requested checkpoint failed integrity or format validation and was quarantined.",
          );
        }
      }
      const state = await this.readRetainedState();
      const checkpoint = state.checkpoints.find(
        (candidate) => candidate.checkpointId === checkpointId,
      );
      if (checkpoint) {
        return structuredClone(checkpoint);
      }
      return undefined;
    });
  }

  async write(
    checkpoint: SessionCheckpointV1,
  ): Promise<SessionCheckpointWriteResult> {
    const validated = validateSessionCheckpoint(checkpoint);
    if (!validated.ok) {
      throw new FileSessionCheckpointStoreError(
        "CHECKPOINT_INVALID",
        "The checkpoint does not satisfy the sealed checkpoint contract.",
      );
    }
    const candidate = validated.checkpoint;
    const candidateSerialized = serializeSessionCheckpoint(candidate);

    return this.withOperation(async () => {
      const current = await this.readRetainedState();
      const existing = current.checkpoints.find(
        (item) => item.checkpointId === candidate.checkpointId,
      );
      if (existing) {
        if (
          serializeSessionCheckpoint(existing) !== candidateSerialized
        ) {
          throw new FileSessionCheckpointStoreError(
            "CHECKPOINT_CONFLICT",
            "A different checkpoint already uses the requested checkpoint identifier.",
          );
        }
        return {
          created: false,
          checkpoint: toStoredSummary(existing),
          evicted: current.evicted,
        };
      }

      let retention;
      try {
        retention = retainSessionCheckpoints(
          [...current.checkpoints, candidate],
          this.retentionPolicy,
        );
      } catch {
        throw new FileSessionCheckpointStoreError(
          "CHECKPOINT_CONFLICT",
          "The checkpoint conflicts with the stored session history.",
        );
      }
      if (
        !retention.retained.some(
          (item) => item.checkpointId === candidate.checkpointId,
        )
      ) {
        throw new FileSessionCheckpointStoreError(
          "RETENTION_REJECTED",
          "The checkpoint cannot fit within the configured hard retention limits.",
        );
      }

      await writeCheckpointAtomically(
        this.checkpointsDirectory,
        candidate,
        candidateSerialized,
        this.faultInjector,
      );
      try {
        for (const eviction of retention.evicted) {
          await deleteCheckpointAtomically(
            this.checkpointsDirectory,
            eviction.checkpointId,
            this.faultInjector,
          );
        }
      } catch {
        throw new FileSessionCheckpointStoreError(
          "IO_FAILURE",
          "The checkpoint committed, but retention cleanup did not complete; the next open will recover it.",
          true,
        );
      }
      return {
        created: true,
        checkpoint: toStoredSummary(candidate),
        evicted: retention.evicted.map((item) => ({ ...item })),
      };
    });
  }

  async delete(checkpointId: string): Promise<boolean> {
    validateIdentifier(checkpointId, "checkpointId");
    return this.withOperation(async () => {
      const state = await this.readRetainedState();
      if (
        !state.checkpoints.some(
          (checkpoint) => checkpoint.checkpointId === checkpointId,
        )
      ) {
        return false;
      }
      await deleteCheckpointAtomically(
        this.checkpointsDirectory,
        checkpointId,
        this.faultInjector,
      );
      return true;
    });
  }

  async close(): Promise<void> {
    await this.withOperation(async () => {
      if (this.closed) {
        return;
      }
      try {
        await releaseStoreOwnerLock(
          this.storageDirectory,
          this.ownerToken,
          this.faultInjector,
        );
        this.closed = true;
      } catch (error) {
        if (
          error instanceof FileSessionCheckpointStoreError &&
          error.committed
        ) {
          this.closed = true;
        }
        throw error;
      }
    }, true);
  }

  private async readRetainedState(): Promise<RetainedStoreState> {
    await secureQuarantineEntries(this.quarantineDirectory);
    await recoverCheckpointTemporaryFiles(
      this.checkpointsDirectory,
      this.recoveryReport,
    );
    const scan = await this.scanCheckpoints();
    return this.enforceRetention(scan.checkpoints);
  }

  private async enforceRetention(
    checkpoints: readonly SessionCheckpointV1[],
  ): Promise<RetainedStoreState> {
    let retention;
    try {
      retention = retainSessionCheckpoints(
        checkpoints,
        this.retentionPolicy,
      );
    } catch {
      throw new FileSessionCheckpointStoreError(
        "STORE_INVALID",
        "Stored checkpoints contain conflicting session history.",
      );
    }
    let committedAny = false;
    try {
      for (const eviction of retention.evicted) {
        await deleteCheckpointAtomically(
          this.checkpointsDirectory,
          eviction.checkpointId,
          this.faultInjector,
        );
        committedAny = true;
      }
    } catch (error) {
      throw new FileSessionCheckpointStoreError(
        "IO_FAILURE",
        "Checkpoint retention cleanup did not fully complete; the next open will recover the deterministic retained set.",
        committedAny ||
          (error instanceof FileSessionCheckpointStoreError &&
            error.committed),
      );
    }
    return {
      checkpoints: retention.retained,
      evicted: retention.evicted.map((item) => ({ ...item })),
    };
  }

  private async scanCheckpoints(): Promise<StoreScanResult> {
    const entries = await readdir(this.checkpointsDirectory, {
      withFileTypes: true,
    });
    if (
      entries.length >
      SESSION_CHECKPOINT_LIMITS.maxRetentionCandidates
    ) {
      throw new FileSessionCheckpointStoreError(
        "STORE_INVALID",
        "The checkpoint store exceeds the bounded candidate scan limit.",
      );
    }
    const checkpoints: SessionCheckpointV1[] = [];
    for (const entry of [...entries].sort((left, right) =>
      left.name.localeCompare(right.name, "en"),
    )) {
      const path = join(this.checkpointsDirectory, entry.name);
      const match = CHECKPOINT_FILE_PATTERN.exec(entry.name);
      if (!match) {
        if (
          WRITE_TEMP_PATTERN.test(entry.name) ||
          DELETE_TOMBSTONE_PATTERN.test(entry.name)
        ) {
          throw new FileSessionCheckpointStoreError(
            "STORE_INVALID",
            "The checkpoint store contains an unrecovered transaction file.",
          );
        }
        if (!entry.isFile() || entry.isSymbolicLink()) {
          throw new FileSessionCheckpointStoreError(
            "STORE_INVALID",
            "The checkpoint store contains an unsupported filesystem entry.",
          );
        }
        await this.quarantineEntry(path);
        continue;
      }
      if (!entry.isFile() || entry.isSymbolicLink()) {
        throw new FileSessionCheckpointStoreError(
          "STORE_INVALID",
          "The checkpoint store contains an unsupported checkpoint entry.",
        );
      }
      const loaded = await readCheckpointFile(path);
      const digest = match.groups?.digest;
      if (
        !loaded.ok ||
        digest === undefined ||
        digestIdentifier(loaded.checkpoint.checkpointId) !== digest
      ) {
        await this.quarantineCheckpoint(path);
        continue;
      }
      checkpoints.push(loaded.checkpoint);
    }
    return { checkpoints };
  }

  private async quarantineCheckpoint(path: string): Promise<void> {
    try {
      await quarantineFile(
        path,
        this.quarantineDirectory,
        "checkpoint",
        this.faultInjector,
      );
      this.recoveryReport.quarantinedCheckpoints += 1;
    } catch (error) {
      if (
        error instanceof FileSessionCheckpointStoreError &&
        error.committed
      ) {
        this.recoveryReport.quarantinedCheckpoints += 1;
      }
      throw error;
    }
  }

  private async quarantineEntry(path: string): Promise<void> {
    try {
      await quarantineFile(
        path,
        this.quarantineDirectory,
        "entry",
        this.faultInjector,
      );
      this.recoveryReport.quarantinedEntries += 1;
    } catch (error) {
      if (
        error instanceof FileSessionCheckpointStoreError &&
        error.committed
      ) {
        this.recoveryReport.quarantinedEntries += 1;
      }
      throw error;
    }
  }

  private async withOperation<T>(
    operation: () => Promise<T>,
    allowClosed = false,
  ): Promise<T> {
    const predecessor = this.operationBarrier;
    let release!: () => void;
    this.operationBarrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    await predecessor;
    try {
      if (!this.closed) {
        const owner = await readOwnerLock(
          ownerLockPath(this.storageDirectory),
        );
        if (owner.token !== this.ownerToken) {
          throw new FileSessionCheckpointStoreError(
            "STORE_INVALID",
            "The checkpoint store owner lock changed unexpectedly.",
          );
        }
      }
      if (this.closed && !allowClosed) {
        throw new FileSessionCheckpointStoreError(
          "STORE_CLOSED",
          "The checkpoint store is closed.",
        );
      }
      return await operation();
    } catch (error) {
      throw normalizeStoreError(error);
    } finally {
      release();
    }
  }
}

function emptyRecoveryReport(): SessionCheckpointStoreRecoveryReport {
  return {
    discardedWriteTemps: 0,
    completedDeleteTombstones: 0,
    quarantinedCheckpoints: 0,
    quarantinedEntries: 0,
    quarantinedMetadata: 0,
    metadataRecovered: false,
    metadataMigrated: false,
  };
}

function validateStoreRetentionPolicy(
  policy: SessionCheckpointRetentionPolicy,
): SessionCheckpointRetentionPolicy {
  const fields = [
    ["maxSessions", policy.maxSessions, SESSION_CHECKPOINT_RETENTION_LIMITS.maxSessions],
    [
      "maxCheckpoints",
      policy.maxCheckpoints,
      SESSION_CHECKPOINT_RETENTION_LIMITS.maxCheckpoints,
    ],
    [
      "maxCheckpointsPerSession",
      policy.maxCheckpointsPerSession,
      SESSION_CHECKPOINT_RETENTION_LIMITS.maxCheckpointsPerSession,
    ],
    [
      "maxTotalBytes",
      policy.maxTotalBytes,
      SESSION_CHECKPOINT_RETENTION_LIMITS.maxTotalBytes,
    ],
  ] as const;
  for (const [name, value, maximum] of fields) {
    if (
      !Number.isSafeInteger(value) ||
      value < 1 ||
      value > maximum
    ) {
      throw new FileSessionCheckpointStoreError(
        "STORE_INVALID",
        `${name} must be a positive safe integer no greater than its hard limit.`,
      );
    }
  }
  return { ...policy };
}

async function prepareStoreRoot(path: string): Promise<string> {
  if (typeof path !== "string" || path.length === 0) {
    throw new FileSessionCheckpointStoreError(
      "STORE_INVALID",
      "The Host checkpoint storage location is invalid.",
    );
  }
  await mkdir(path, { recursive: true, mode: DIRECTORY_MODE });
  const lexical = await lstat(path);
  if (!lexical.isDirectory() || lexical.isSymbolicLink()) {
    throw new FileSessionCheckpointStoreError(
      "STORE_INVALID",
      "The Host checkpoint storage location is invalid.",
    );
  }
  const root = await realpath(path);
  const info = await lstat(root);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (info.mode & 0o7777) !== DIRECTORY_MODE
  ) {
    throw new FileSessionCheckpointStoreError(
      "STORE_INVALID",
      "The Host checkpoint storage location must be a private mode-0700 directory.",
    );
  }
  return root;
}

async function prepareKnownStoreDirectories(root: string): Promise<{
  root: string;
  checkpoints: string;
  quarantine: string;
}> {
  await secureDirectory(root);
  const checkpoints = join(root, "checkpoints-v1");
  const quarantine = join(root, "quarantine-v1");
  await mkdir(checkpoints, {
    recursive: true,
    mode: DIRECTORY_MODE,
  });
  await mkdir(quarantine, {
    recursive: true,
    mode: DIRECTORY_MODE,
  });
  await secureDirectory(checkpoints);
  await secureDirectory(quarantine);
  return { root, checkpoints, quarantine };
}

async function secureDirectory(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new FileSessionCheckpointStoreError(
      "STORE_INVALID",
      "The checkpoint store directory layout is invalid.",
    );
  }
  await chmod(path, DIRECTORY_MODE);
}

async function secureQuarantineEntries(path: string): Promise<void> {
  const entries = await readdir(path, { withFileTypes: true });
  if (entries.length > MAX_QUARANTINE_FILES) {
    throw new FileSessionCheckpointStoreError(
      "STORE_INVALID",
      "The checkpoint quarantine exceeds its hard file-count limit.",
    );
  }
  let totalBytes = 0;
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) {
      throw new FileSessionCheckpointStoreError(
        "STORE_INVALID",
        "The checkpoint quarantine contains an unsupported filesystem entry.",
      );
    }
    const entryPath = join(path, entry.name);
    const info = await lstat(entryPath);
    totalBytes += info.size;
    if (
      info.nlink !== 1 ||
      totalBytes > MAX_QUARANTINE_BYTES
    ) {
      throw new FileSessionCheckpointStoreError(
        "STORE_INVALID",
        "The checkpoint quarantine is unsafe or exceeds its hard byte limit.",
      );
    }
    await chmod(entryPath, FILE_MODE);
  }
}

async function recoverRootTemporaryFiles(
  root: string,
  report: SessionCheckpointStoreRecoveryReport,
): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true });
  if (entries.length > MAX_STORE_ROOT_ENTRIES) {
    throw new FileSessionCheckpointStoreError(
      "STORE_INVALID",
      "The checkpoint store root exceeds its hard entry-count limit.",
    );
  }
  for (const entry of entries) {
    if (!METADATA_TEMP_PATTERN.test(entry.name)) {
      continue;
    }
    if (!entry.isFile() || entry.isSymbolicLink()) {
      throw new FileSessionCheckpointStoreError(
        "STORE_INVALID",
        "The checkpoint store contains an invalid metadata transaction file.",
      );
    }
    await unlink(join(root, entry.name));
    report.discardedWriteTemps += 1;
  }
  await syncDirectory(root);
}

async function recoverCheckpointTemporaryFiles(
  checkpointsDirectory: string,
  report: SessionCheckpointStoreRecoveryReport,
): Promise<void> {
  const entries = await readdir(checkpointsDirectory, {
    withFileTypes: true,
  });
  if (
    entries.length >
    SESSION_CHECKPOINT_LIMITS.maxRetentionCandidates
  ) {
    throw new FileSessionCheckpointStoreError(
      "STORE_INVALID",
      "The checkpoint store exceeds the bounded transaction recovery limit.",
    );
  }
  for (const entry of entries) {
    const isWriteTemp = WRITE_TEMP_PATTERN.test(entry.name);
    const isDeleteTombstone = DELETE_TOMBSTONE_PATTERN.test(entry.name);
    if (!isWriteTemp && !isDeleteTombstone) {
      continue;
    }
    if (!entry.isFile() || entry.isSymbolicLink()) {
      throw new FileSessionCheckpointStoreError(
        "STORE_INVALID",
        "The checkpoint store contains an invalid transaction entry.",
      );
    }
    await unlink(join(checkpointsDirectory, entry.name));
    if (isWriteTemp) {
      report.discardedWriteTemps += 1;
    } else {
      report.completedDeleteTombstones += 1;
    }
  }
  await syncDirectory(checkpointsDirectory);
}

async function loadOrRecoverMetadata(
  root: string,
  quarantineDirectory: string,
  migrate: SessionCheckpointStoreMigrator | undefined,
  report: SessionCheckpointStoreRecoveryReport,
  faultInjector: SessionCheckpointStoreFaultInjector | undefined,
): Promise<void> {
  const path = metadataPath(root);
  if (!(await pathExists(path))) {
    await writeMetadataAtomically(
      root,
      currentMetadata(),
      faultInjector,
    );
    report.metadataRecovered = true;
    return;
  }

  const loaded = await readBoundedUtf8File(
    path,
    STORE_METADATA_LIMIT_BYTES,
  );
  if (!loaded.ok) {
    throw new FileSessionCheckpointStoreError(
      "STORE_INVALID",
      "The checkpoint store metadata file is unsafe or exceeds its hard limit.",
    );
  }
  let metadata: unknown;
  try {
    metadata = JSON.parse(loaded.value);
  } catch {
    await prepareQuarantineDirectory(quarantineDirectory);
    await quarantineMetadataFile(
      path,
      quarantineDirectory,
      faultInjector,
      report,
    );
    report.metadataRecovered = true;
    await writeMetadataAtomically(
      root,
      currentMetadata(),
      faultInjector,
    );
    return;
  }
  if (isCurrentMetadata(metadata)) {
    return;
  }

  const sourceVersion = readPositiveVersion(
    metadata,
    "storeSchemaVersion",
  );
  if (sourceVersion === undefined) {
    await prepareQuarantineDirectory(quarantineDirectory);
    await quarantineMetadataFile(
      path,
      quarantineDirectory,
      faultInjector,
      report,
    );
    report.metadataRecovered = true;
    await writeMetadataAtomically(
      root,
      currentMetadata(),
      faultInjector,
    );
    return;
  }
  if (migrate === undefined) {
    throw new FileSessionCheckpointStoreError(
      "MIGRATION_REQUIRED",
      "The checkpoint store version is unsupported and requires an explicit migration.",
    );
  }
  const migrated = await migrate({
    sourceMetadata: structuredClone(metadata),
    sourceStoreSchemaVersion: sourceVersion,
    targetStoreSchemaVersion:
      FILE_SESSION_CHECKPOINT_STORE_SCHEMA_VERSION,
    targetCheckpointSchemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
  });
  if (!isCurrentMetadata(migrated)) {
    throw new FileSessionCheckpointStoreError(
      "STORE_INVALID",
      "The checkpoint store migrator did not produce valid current metadata.",
    );
  }
  await writeMetadataAtomically(root, migrated, faultInjector);
  report.metadataMigrated = true;
}

async function quarantineMetadataFile(
  path: string,
  quarantineDirectory: string,
  faultInjector: SessionCheckpointStoreFaultInjector | undefined,
  report: SessionCheckpointStoreRecoveryReport,
): Promise<void> {
  try {
    await quarantineFile(
      path,
      quarantineDirectory,
      "metadata",
      faultInjector,
    );
    report.quarantinedMetadata += 1;
  } catch (error) {
    if (
      error instanceof FileSessionCheckpointStoreError &&
      error.committed
    ) {
      report.quarantinedMetadata += 1;
    }
    throw error;
  }
}

async function prepareQuarantineDirectory(path: string): Promise<void> {
  await mkdir(path, {
    recursive: true,
    mode: DIRECTORY_MODE,
  });
  await secureDirectory(path);
  await secureQuarantineEntries(path);
}

function currentMetadata(): SessionCheckpointStoreMetadataV1 {
  return {
    storeSchemaVersion: FILE_SESSION_CHECKPOINT_STORE_SCHEMA_VERSION,
    checkpointSchemaVersion: SESSION_CHECKPOINT_SCHEMA_VERSION,
  };
}

function isCurrentMetadata(
  value: unknown,
): value is SessionCheckpointStoreMetadataV1 {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      "storeSchemaVersion",
      "checkpointSchemaVersion",
    ]) &&
    value.storeSchemaVersion ===
      FILE_SESSION_CHECKPOINT_STORE_SCHEMA_VERSION &&
    value.checkpointSchemaVersion === SESSION_CHECKPOINT_SCHEMA_VERSION
  );
}

function metadataPath(root: string): string {
  return join(root, "checkpoint-store-v1.json");
}

async function writeMetadataAtomically(
  root: string,
  metadata: SessionCheckpointStoreMetadataV1,
  faultInjector: SessionCheckpointStoreFaultInjector | undefined,
): Promise<void> {
  const target = metadataPath(root);
  const temporary = join(
    root,
    `.metadata-write-${randomUUID()}.tmp`,
  );
  const serialized = `${JSON.stringify(metadata)}\n`;
  await writeSyncedExclusiveFile(temporary, serialized);
  let committed = false;
  try {
    await rename(temporary, target);
    committed = true;
    await injectFault(faultInjector, "after_metadata_commit");
    await chmod(target, FILE_MODE);
    await syncDirectory(root);
  } catch {
    await unlink(temporary).catch(() => undefined);
    throw new FileSessionCheckpointStoreError(
      "IO_FAILURE",
      committed
        ? "The checkpoint store metadata committed, but durability cleanup did not complete."
        : "The checkpoint store metadata failed before commit.",
      committed,
    );
  }
}

async function writeCheckpointAtomically(
  checkpointsDirectory: string,
  checkpoint: SessionCheckpointV1,
  serialized: string,
  faultInjector: SessionCheckpointStoreFaultInjector | undefined,
): Promise<void> {
  const target = join(
    checkpointsDirectory,
    checkpointFileName(checkpoint.checkpointId),
  );
  const temporary = join(
    checkpointsDirectory,
    `.write-${randomUUID()}.tmp`,
  );
  await writeSyncedExclusiveFile(temporary, serialized);
  let committed = false;
  try {
    await link(temporary, target);
    committed = true;
    await injectFault(
      faultInjector,
      "after_checkpoint_commit",
    );
    await syncDirectory(checkpointsDirectory);
    await unlink(temporary);
    await syncDirectory(checkpointsDirectory);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    if (isNodeError(error) && error.code === "EEXIST") {
      throw new FileSessionCheckpointStoreError(
        "CHECKPOINT_CONFLICT",
        "A checkpoint file appeared concurrently despite the owner lock.",
      );
    }
    throw new FileSessionCheckpointStoreError(
      "IO_FAILURE",
      committed
        ? "The checkpoint became visible, but transaction cleanup did not complete; the next open will recover it."
        : "The checkpoint transaction failed before commit.",
      committed,
    );
  }
}

async function writeSyncedExclusiveFile(
  path: string,
  content: string,
): Promise<void> {
  let handle;
  let failure: unknown;
  let created = false;
  try {
    handle = await open(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      FILE_MODE,
    );
    created = true;
    await handle.writeFile(content, { encoding: "utf8" });
    await handle.sync();
  } catch (error) {
    failure = error;
  }
  try {
    await handle?.close();
  } catch (error) {
    failure ??= error;
  }
  if (failure !== undefined) {
    if (created) {
      await unlink(path).catch(() => undefined);
    }
    if (isNodeError(failure) && failure.code === "EEXIST") {
      throw failure;
    }
    throw new FileSessionCheckpointStoreError(
      "IO_FAILURE",
      "The temporary checkpoint store file failed before commit.",
    );
  }
}

async function deleteCheckpointAtomically(
  checkpointsDirectory: string,
  checkpointId: string,
  faultInjector: SessionCheckpointStoreFaultInjector | undefined,
): Promise<void> {
  const digest = digestIdentifier(checkpointId);
  const target = join(
    checkpointsDirectory,
    `${digest}.checkpoint-v1.json`,
  );
  if (!(await pathExists(target))) {
    return;
  }
  const tombstone = join(
    checkpointsDirectory,
    `.delete-${digest}-${randomUUID()}.tombstone`,
  );
  let committed = false;
  try {
    await rename(target, tombstone);
    committed = true;
    await injectFault(
      faultInjector,
      "after_checkpoint_delete_commit",
    );
    await syncDirectory(checkpointsDirectory);
    await unlink(tombstone);
    await syncDirectory(checkpointsDirectory);
  } catch {
    throw new FileSessionCheckpointStoreError(
      "IO_FAILURE",
      committed
        ? "The checkpoint delete committed, but tombstone cleanup did not complete; the next open will recover it."
        : "The checkpoint delete failed before commit.",
      committed,
    );
  }
}

async function quarantineFile(
  source: string,
  quarantineDirectory: string,
  kind: "checkpoint" | "entry" | "metadata",
  faultInjector: SessionCheckpointStoreFaultInjector | undefined,
): Promise<void> {
  const sourceInfo = await lstat(source);
  if (
    !sourceInfo.isFile() ||
    sourceInfo.isSymbolicLink() ||
    sourceInfo.nlink !== 1
  ) {
    throw new FileSessionCheckpointStoreError(
      "STORE_INVALID",
      "The checkpoint store refused to quarantine an unsafe filesystem entry.",
    );
  }
  await assertQuarantineCapacity(
    quarantineDirectory,
    sourceInfo.size,
  );
  const target = join(
    quarantineDirectory,
    `${kind}-${randomUUID()}.quarantine`,
  );
  try {
    await rename(source, target);
  } catch {
    throw new FileSessionCheckpointStoreError(
      "IO_FAILURE",
      "The checkpoint quarantine move failed before commit.",
    );
  }
  try {
    await injectFault(faultInjector, "after_quarantine_move");
    await chmod(target, FILE_MODE);
    const handle = await open(
      target,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await syncDirectory(dirname(source));
    await syncDirectory(quarantineDirectory);
  } catch {
    throw new FileSessionCheckpointStoreError(
      "IO_FAILURE",
      "The checkpoint quarantine move committed, but durability cleanup did not complete.",
      true,
    );
  }
}

async function assertQuarantineCapacity(
  quarantineDirectory: string,
  incomingBytes: number,
): Promise<void> {
  const entries = await readdir(quarantineDirectory, {
    withFileTypes: true,
  });
  if (entries.length >= MAX_QUARANTINE_FILES) {
    throw new FileSessionCheckpointStoreError(
      "STORE_INVALID",
      "The checkpoint quarantine has reached its hard file-count limit.",
    );
  }
  let totalBytes = incomingBytes;
  if (totalBytes > MAX_QUARANTINE_BYTES) {
    throw new FileSessionCheckpointStoreError(
      "STORE_INVALID",
      "The checkpoint quarantine has reached its hard byte limit.",
    );
  }
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) {
      throw new FileSessionCheckpointStoreError(
        "STORE_INVALID",
        "The checkpoint quarantine contains an unsupported filesystem entry.",
      );
    }
    totalBytes += (await lstat(join(quarantineDirectory, entry.name)))
      .size;
    if (totalBytes > MAX_QUARANTINE_BYTES) {
      throw new FileSessionCheckpointStoreError(
        "STORE_INVALID",
        "The checkpoint quarantine has reached its hard byte limit.",
      );
    }
  }
}

async function readCheckpointFile(
  path: string,
): Promise<
  | { ok: true; checkpoint: SessionCheckpointV1 }
  | { ok: false }
> {
  const loaded = await readBoundedUtf8File(
    path,
    SESSION_CHECKPOINT_LIMITS.maxCheckpointBytes,
  );
  if (!loaded.ok) {
    return { ok: false };
  }
  const decoded = decodeSessionCheckpointJson(loaded.value);
  if (!decoded.ok) {
    return { ok: false };
  }
  return { ok: true, checkpoint: decoded.checkpoint };
}

async function readBoundedJsonFile(
  path: string,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false }> {
  const loaded = await readBoundedUtf8File(path, maxBytes);
  if (!loaded.ok) {
    return loaded;
  }
  try {
    return { ok: true, value: JSON.parse(loaded.value) };
  } catch {
    return { ok: false };
  }
}

async function readBoundedUtf8File(
  path: string,
  maxBytes: number,
): Promise<{ ok: true; value: string } | { ok: false }> {
  let handle;
  try {
    handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size > maxBytes ||
      (info.mode & 0o7777) !== FILE_MODE
    ) {
      return { ok: false };
    }
    const bytes = await handle.readFile();
    if (bytes.byteLength > maxBytes) {
      return { ok: false };
    }
    try {
      return {
        ok: true,
        value: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      };
    } catch {
      return { ok: false };
    }
  } catch {
    return { ok: false };
  } finally {
    await handle?.close();
  }
}

function toStoredSummary(
  checkpoint: SessionCheckpointV1,
): StoredSessionCheckpointSummary {
  return {
    checkpointId: checkpoint.checkpointId,
    projectId: checkpoint.projectId,
    sessionId: checkpoint.sessionId,
    sequence: checkpoint.sequence,
    createdAt: checkpoint.createdAt,
    reason: checkpoint.reason,
    lifecycle: checkpoint.session.lifecycle,
    historyStatus: checkpoint.replay.historyStatus,
    payloadDigest: checkpoint.integrity.payloadDigest,
    serializedBytes: Buffer.byteLength(
      serializeSessionCheckpoint(checkpoint),
      "utf8",
    ),
  };
}

function checkpointFileName(checkpointId: string): string {
  return `${digestIdentifier(checkpointId)}.checkpoint-v1.json`;
}

function digestIdentifier(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function validateOptionalIdentifier(
  value: string | undefined,
  name: string,
): void {
  if (value !== undefined) {
    validateIdentifier(value, name);
  }
}

function validateIdentifier(value: string, name: string): void {
  if (typeof value !== "string" || !IDENTIFIER_PATTERN.test(value)) {
    throw new FileSessionCheckpointStoreError(
      "CHECKPOINT_INVALID",
      `${name} must be an opaque checkpoint identifier.`,
    );
  }
}

async function acquireStoreOwnerLock(
  root: string,
  faultInjector: SessionCheckpointStoreFaultInjector | undefined,
): Promise<string> {
  const path = ownerLockPath(root);
  const token = randomBytes(32).toString("hex");
  const lock: SessionCheckpointStoreOwnerLock = {
    storeSchemaVersion: FILE_SESSION_CHECKPOINT_STORE_SCHEMA_VERSION,
    pid: process.pid,
    token,
    createdAt: new Date().toISOString(),
  };
  let handle;
  let created = false;
  let createFailure: unknown;
  try {
    handle = await open(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      FILE_MODE,
    );
    created = true;
    await handle.writeFile(`${JSON.stringify(lock)}\n`, {
      encoding: "utf8",
    });
    await injectFault(faultInjector, "during_owner_lock_create");
    await handle.sync();
  } catch (error) {
    createFailure = error;
  }
  try {
    await handle?.close();
  } catch (error) {
    createFailure ??= error;
  }
  if (createFailure !== undefined) {
    if (
      !created &&
      isNodeError(createFailure) &&
      createFailure.code === "EEXIST"
    ) {
      const existing = await readOwnerLock(path);
      const alive = isProcessAlive(existing.pid);
      throw new FileSessionCheckpointStoreError(
        alive ? "STORE_LOCKED" : "STALE_LOCK",
        alive
          ? "Another Host owns the checkpoint store."
          : "A stale checkpoint store lock requires explicit manual recovery.",
      );
    }
    if (!created) {
      throw createFailure;
    }
    await rollbackFailedOwnerLockCreate(
      root,
      path,
      faultInjector,
    );
    throw new FileSessionCheckpointStoreError(
      "IO_FAILURE",
      "Checkpoint store lock creation failed before ownership was established and was rolled back.",
    );
  }

  try {
    await injectFault(faultInjector, "after_owner_lock_create");
    await syncDirectory(root);
    return token;
  } catch {
    await rollbackFailedOwnerLockCreate(
      root,
      path,
      faultInjector,
    );
    throw new FileSessionCheckpointStoreError(
      "IO_FAILURE",
      "Checkpoint store lock acquisition failed before ownership was established and was rolled back.",
    );
  }
}

async function rollbackFailedOwnerLockCreate(
  root: string,
  path: string,
  faultInjector: SessionCheckpointStoreFaultInjector | undefined,
): Promise<void> {
  let cleanupCommitted = false;
  try {
    await injectFault(faultInjector, "during_owner_lock_cleanup");
    await unlink(path);
    cleanupCommitted = true;
    await syncDirectory(root);
  } catch {
    throw new FileSessionCheckpointStoreError(
      "IO_FAILURE",
      cleanupCommitted
        ? "Checkpoint store lock acquisition failed and the lock was removed, but cleanup durability did not complete."
        : "Checkpoint store lock acquisition failed and left a lock requiring explicit manual recovery.",
      true,
    );
  }
}

async function releaseStoreOwnerLock(
  root: string,
  ownerToken: string,
  faultInjector?: SessionCheckpointStoreFaultInjector,
): Promise<void> {
  const path = ownerLockPath(root);
  const existing = await readOwnerLock(path);
  if (existing.token !== ownerToken) {
    throw new FileSessionCheckpointStoreError(
      "STORE_INVALID",
      "The checkpoint store owner lock changed unexpectedly.",
    );
  }
  let committed = false;
  try {
    await unlink(path);
    committed = true;
    await injectFault(faultInjector, "after_owner_lock_delete");
    await syncDirectory(root);
  } catch {
    throw new FileSessionCheckpointStoreError(
      "IO_FAILURE",
      committed
        ? "The checkpoint store owner lock was deleted, but directory durability did not complete."
        : "The checkpoint store owner lock could not be released.",
      committed,
    );
  }
}

function ownerLockPath(root: string): string {
  return join(root, "checkpoint-store-owner-v1.lock");
}

async function readOwnerLock(
  path: string,
): Promise<SessionCheckpointStoreOwnerLock> {
  const loaded = await readBoundedJsonFile(path, LOCK_LIMIT_BYTES);
  if (
    !loaded.ok ||
    !isRecord(loaded.value) ||
    !hasExactKeys(loaded.value, [
      "storeSchemaVersion",
      "pid",
      "token",
      "createdAt",
    ]) ||
    loaded.value.storeSchemaVersion !==
      FILE_SESSION_CHECKPOINT_STORE_SCHEMA_VERSION ||
    !Number.isSafeInteger(loaded.value.pid) ||
    (loaded.value.pid as number) < 1 ||
    typeof loaded.value.token !== "string" ||
    !/^[a-f0-9]{64}$/u.test(loaded.value.token) ||
    typeof loaded.value.createdAt !== "string" ||
    !isCanonicalTimestamp(loaded.value.createdAt)
  ) {
    throw new FileSessionCheckpointStoreError(
      "STORE_INVALID",
      "The checkpoint store owner lock is invalid.",
    );
  }
  return loaded.value as unknown as SessionCheckpointStoreOwnerLock;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isNodeError(error) || error.code !== "ESRCH";
  }
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function readPositiveVersion(
  value: unknown,
  key: string,
): number | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const version = value[key];
  return Number.isSafeInteger(version) && (version as number) > 0
    ? (version as number)
    : undefined;
}

function isCanonicalTimestamp(value: string): boolean {
  const milliseconds = Date.parse(value);
  return (
    Number.isFinite(milliseconds) &&
    new Date(milliseconds).toISOString() === value
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return (
    actual.length === expected.length &&
    actual.every((key, index) => key === expected[index])
  );
}

function normalizeStoreError(
  error: unknown,
): FileSessionCheckpointStoreError {
  if (error instanceof FileSessionCheckpointStoreError) {
    return error;
  }
  return new FileSessionCheckpointStoreError(
    "IO_FAILURE",
    "The local checkpoint store operation failed.",
  );
}

async function injectFault(
  injector: SessionCheckpointStoreFaultInjector | undefined,
  point: SessionCheckpointStoreFaultPoint,
): Promise<void> {
  await injector?.inject(point);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
