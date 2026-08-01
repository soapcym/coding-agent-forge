import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
} from "node:fs/promises";
import path from "node:path";

import {
  decodeThreadDocumentJson,
  sealThreadDocument,
  validatePersistentThread,
  type PersistentThread,
} from "./thread.js";

const THREADS_DIRECTORY = "threads";
const QUARANTINE_DIRECTORY = "quarantine";
const OWNER_LOCK = "owner.lock";
const MAX_QUARANTINE_FILES = 64;

export class ThreadStoreError extends Error {
  constructor(
    readonly code:
      | "THREAD_STORE_LOCKED"
      | "THREAD_STORE_CLOSED"
      | "THREAD_NOT_FOUND"
      | "THREAD_CONFLICT"
      | "THREAD_RUN_ACTIVE"
      | "THREAD_STORE_IO",
    message: string,
  ) {
    super(message);
    this.name = "ThreadStoreError";
  }
}

export interface ThreadStoreSummary {
  id: string;
  projectId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
  messageCount: number;
  runCount: number;
  archived: boolean;
  pinned: boolean;
}

export interface ThreadRunLease {
  release(): void;
}

/**
 * Host-owned local Thread persistence. Storage paths never enter public data.
 * One owner lock excludes other processes and an in-process barrier serializes
 * scans and mutations. Corrupt records are quarantined instead of partially
 * decoded or returned.
 */
export class FileThreadStore {
  private barrier: Promise<void> = Promise.resolve();
  private closed = false;
  private readonly activeRuns = new Set<string>();

  private constructor(
    private readonly root: string,
    private readonly lockPath: string,
    private readonly ownerToken: string,
  ) {}

  static async open(root: string): Promise<FileThreadStore> {
    if (!path.isAbsolute(root)) {
      throw new ThreadStoreError(
        "THREAD_STORE_IO",
        "Thread storage root must be absolute.",
      );
    }
    await ensurePrivateDirectory(root);
    const threads = path.join(root, THREADS_DIRECTORY);
    const quarantine = path.join(root, QUARANTINE_DIRECTORY);
    await ensurePrivateDirectory(threads);
    await ensurePrivateDirectory(quarantine);
    const lockPath = path.join(root, OWNER_LOCK);
    const token = randomUUID();
    let handle;
    try {
      handle = await open(lockPath, "wx", 0o600);
      await handle.writeFile(`${token}\n`, { encoding: "utf8" });
      await handle.sync();
      await handle.close();
      await chmod(lockPath, 0o600);
    } catch (error) {
      await handle?.close().catch(() => {});
      if (isNodeError(error, "EEXIST")) {
        throw new ThreadStoreError(
          "THREAD_STORE_LOCKED",
          "Thread storage is already owned by another Host.",
        );
      }
      throw ioError(error);
    }
    return new FileThreadStore(root, lockPath, token);
  }

  async create(thread: PersistentThread): Promise<PersistentThread> {
    const validated = validatePersistentThread(thread);
    if (validated.revision !== 0) {
      throw new ThreadStoreError(
        "THREAD_CONFLICT",
        "A new Thread must start at revision zero.",
      );
    }
    return this.withBarrier(async () => {
      const target = this.threadPath(validated.id);
      if (await exists(target)) {
        throw new ThreadStoreError(
          "THREAD_CONFLICT",
          "Thread already exists.",
        );
      }
      await this.writeAtomic(target, validated);
      return structuredClone(validated);
    });
  }

  async read(threadId: string): Promise<PersistentThread | undefined> {
    assertIdentifier(threadId);
    return this.withBarrier(async () => {
      const target = this.threadPath(threadId);
      if (!(await exists(target))) return undefined;
      return this.readValidated(target, true);
    });
  }

  async list(projectId?: string): Promise<ThreadStoreSummary[]> {
    if (projectId !== undefined) assertIdentifier(projectId);
    return this.withBarrier(async () => {
      const directory = path.join(this.root, THREADS_DIRECTORY);
      const entries = await readdir(directory, { withFileTypes: true });
      const threads: PersistentThread[] = [];
      for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
        const target = path.join(directory, entry.name);
        if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/u.test(entry.name)) {
          await this.quarantine(target).catch(() => {});
          continue;
        }
        const thread = await this.readValidated(target, false);
        if (thread && (projectId === undefined || thread.projectId === projectId)) {
          threads.push(thread);
        }
      }
      return threads
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id))
        .map((thread) => ({
          id: thread.id,
          projectId: thread.projectId,
          title: thread.title,
          createdAt: thread.createdAt,
          updatedAt: thread.updatedAt,
          revision: thread.revision,
          messageCount: thread.messages.length,
          runCount: thread.runs.length,
          archived: thread.metadata.archived,
          pinned: thread.metadata.pinned,
        }));
    });
  }

  async replace(
    thread: PersistentThread,
    expectedRevision: number,
  ): Promise<PersistentThread> {
    const validated = validatePersistentThread(thread);
    if (
      !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 0 ||
      validated.revision !== expectedRevision + 1
    ) {
      throw new ThreadStoreError(
        "THREAD_CONFLICT",
        "Thread revision update is invalid.",
      );
    }
    return this.withBarrier(async () => {
      const target = this.threadPath(validated.id);
      const current = await this.readValidated(target, true);
      if (!current) {
        throw new ThreadStoreError("THREAD_NOT_FOUND", "Thread was not found.");
      }
      if (
        current.revision !== expectedRevision ||
        current.projectId !== validated.projectId ||
        current.createdAt !== validated.createdAt
      ) {
        throw new ThreadStoreError(
          "THREAD_CONFLICT",
          "Thread changed since it was loaded.",
        );
      }
      await this.writeAtomic(target, validated);
      return structuredClone(validated);
    });
  }

  acquireRunLease(threadId: string): ThreadRunLease {
    this.assertOpen();
    assertIdentifier(threadId);
    if (this.activeRuns.has(threadId)) {
      throw new ThreadStoreError(
        "THREAD_RUN_ACTIVE",
        "Another run is already active for this Thread.",
      );
    }
    this.activeRuns.add(threadId);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.activeRuns.delete(threadId);
      },
    };
  }

  async close(): Promise<void> {
    return this.withBarrier(async () => {
      if (this.closed) return;
      if (this.activeRuns.size > 0) {
        throw new ThreadStoreError(
          "THREAD_RUN_ACTIVE",
          "Cannot close Thread storage while a run is active.",
        );
      }
      const content = await readFile(this.lockPath, "utf8").catch(() => "");
      if (content !== `${this.ownerToken}\n`) {
        throw new ThreadStoreError(
          "THREAD_STORE_IO",
          "Thread owner lock identity changed.",
        );
      }
      await unlink(this.lockPath);
      this.closed = true;
    }, true);
  }

  private async readValidated(
    target: string,
    exactRead: boolean,
  ): Promise<PersistentThread | undefined> {
    try {
      const info = await lstat(target);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 2 * 1024 * 1024) {
        throw new Error("Thread file type or size is invalid.");
      }
      const document = decodeThreadDocumentJson(await readFile(target, "utf8"));
      if (this.threadPath(document.thread.id) !== target) {
        throw new Error("Thread filename binding is invalid.");
      }
      return document.thread;
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return undefined;
      await this.quarantine(target).catch(() => {});
      if (exactRead) {
        throw new ThreadStoreError(
          "THREAD_STORE_IO",
          "Thread record is corrupt or unreadable.",
        );
      }
      return undefined;
    }
  }

  private async writeAtomic(
    target: string,
    thread: PersistentThread,
  ): Promise<void> {
    const document = `${JSON.stringify(sealThreadDocument(thread))}\n`;
    const temporary = path.join(
      path.dirname(target),
      `.${path.basename(target)}.${randomUUID()}.tmp`,
    );
    let handle;
    try {
      handle = await open(temporary, "wx", 0o600);
      await handle.writeFile(document, { encoding: "utf8" });
      await handle.sync();
      await handle.close();
      handle = undefined;
      await chmod(temporary, 0o600);
      await rename(temporary, target);
      await chmod(target, 0o600);
      const directory = await open(path.dirname(target), "r");
      await directory.sync();
      await directory.close();
    } catch (error) {
      await handle?.close().catch(() => {});
      await rm(temporary, { force: true }).catch(() => {});
      throw ioError(error);
    }
  }

  private async quarantine(target: string): Promise<void> {
    if (!(await exists(target))) return;
    const quarantineDirectory = path.join(this.root, QUARANTINE_DIRECTORY);
    const entries = await readdir(quarantineDirectory);
    if (entries.length >= MAX_QUARANTINE_FILES) {
      throw new ThreadStoreError(
        "THREAD_STORE_IO",
        "Thread quarantine capacity is exhausted.",
      );
    }
    const destination = path.join(
      quarantineDirectory,
      `${Date.now()}-${randomUUID()}.quarantine`,
    );
    await rename(target, destination);
    await chmod(destination, 0o600);
  }

  private threadPath(threadId: string): string {
    assertIdentifier(threadId);
    const digest = createHash("sha256").update(threadId).digest("hex");
    return path.join(this.root, THREADS_DIRECTORY, `${digest}.json`);
  }

  private async withBarrier<T>(
    operation: () => Promise<T>,
    allowClosed = false,
  ): Promise<T> {
    const previous = this.barrier;
    let release = () => {};
    this.barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      if (!allowClosed) this.assertOpen();
      return await operation();
    } finally {
      release();
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new ThreadStoreError(
        "THREAD_STORE_CLOSED",
        "Thread storage is closed.",
      );
    }
  }
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  try {
    const existing = await lstat(directory);
    if (!existing.isDirectory() || existing.isSymbolicLink()) {
      throw new Error("Thread storage directory is unsafe.");
    }
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) throw ioError(error);
    await mkdir(directory, { recursive: false, mode: 0o700 });
  }
  await chmod(directory, 0o700);
  const info = await stat(directory);
  if (!info.isDirectory()) throw new Error("Thread storage root is not a directory.");
}

async function exists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return false;
    throw error;
  }
}

function assertIdentifier(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)) {
    throw new ThreadStoreError("THREAD_STORE_IO", "Thread identifier is invalid.");
  }
}

function ioError(error: unknown): ThreadStoreError {
  return error instanceof ThreadStoreError
    ? error
    : new ThreadStoreError("THREAD_STORE_IO", "Thread storage operation failed.");
}

function isNodeError(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}
