import { randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";

import {
  GUI_CORE_LIMITS,
  GUI_CORE_SCHEMA_VERSION,
  type GuiProject,
} from "../gui-prototype/core-contract.js";

const STORE_LIMIT_BYTES = 64 * 1024;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

interface ProjectRecord {
  projectId: string;
  grantId: string;
  displayName: string;
}

interface GrantRecord {
  grantId: string;
  canonicalPath: string;
  device: string;
  inode: string;
  revoked: boolean;
}

interface PublicStore {
  schemaVersion: typeof GUI_CORE_SCHEMA_VERSION;
  projects: ProjectRecord[];
}

interface PrivateGrantVault {
  schemaVersion: typeof GUI_CORE_SCHEMA_VERSION;
  grants: GrantRecord[];
}

interface StoreOwnerLock {
  schemaVersion: typeof GUI_CORE_SCHEMA_VERSION;
  pid: number;
  token: string;
  createdAt: string;
}

export interface ResolvedProjectGrant {
  project: GuiProject;
  canonicalPath: string;
}

export interface ProjectGrantReceipt {
  project: GuiProject;
  created: boolean;
}

export interface ProjectGrantMutationOptions {
  signal?: AbortSignal;
}

export class ProjectGrantError extends Error {
  constructor(
    readonly code:
      | "PROJECT_NOT_FOUND"
      | "GRANT_NOT_FOUND"
      | "GRANT_REVOKED"
      | "GRANT_INVALID",
    message: string,
  ) {
    super(message);
    this.name = "ProjectGrantError";
  }
}

/**
 * Trusted backend grant store.
 *
 * The renderer-facing project registry contains displayName plus opaque
 * project/grant identifiers only. Canonical paths and directory identity live
 * in a separate mode-0600 backend vault and are revalidated on every use.
 */
export class ProjectGrantStore {
  private mutationBarrier: Promise<void> = Promise.resolve();
  private closed = false;

  private constructor(
    private readonly storageDirectory: string | undefined,
    private projects: ProjectRecord[],
    private grants: GrantRecord[],
    private readonly ownerToken?: string,
  ) {}

  static async create(storageDirectory?: string): Promise<ProjectGrantStore> {
    if (storageDirectory === undefined) {
      return new ProjectGrantStore(undefined, [], []);
    }
    const canonicalStorage = await prepareStorageDirectory(storageDirectory);
    const ownerToken = await acquireStoreOwnerLock(canonicalStorage);
    try {
      const publicPath = join(canonicalStorage, "projects-v1.json");
      const vaultPath = join(canonicalStorage, "grant-vault-v1.json");
      const projects = await readPublicStore(publicPath);
      const grants = await readGrantVault(vaultPath);
      validateCrossReferences(projects, grants);
      return new ProjectGrantStore(
        canonicalStorage,
        projects,
        grants,
        ownerToken,
      );
    } catch (error) {
      await releaseStoreOwnerLock(canonicalStorage, ownerToken);
      throw error;
    }
  }

  list(): GuiProject[] {
    this.assertOpen();
    return this.projects.map((record) => toGuiProject(record));
  }

  async close(): Promise<void> {
    await this.withMutation(async () => {
      if (this.closed) {
        return;
      }
      if (
        this.storageDirectory !== undefined &&
        this.ownerToken !== undefined
      ) {
        await releaseStoreOwnerLock(
          this.storageDirectory,
          this.ownerToken,
        );
      }
      this.closed = true;
    }, true);
  }

  async grantDirectory(
    directoryPath: string,
    options: ProjectGrantMutationOptions = {},
  ): Promise<GuiProject> {
    return (
      await this.grantDirectoryWithReceipt(directoryPath, options)
    ).project;
  }

  async grantDirectoryWithReceipt(
    directoryPath: string,
    options: ProjectGrantMutationOptions = {},
  ): Promise<ProjectGrantReceipt> {
    return this.withMutation(() =>
      this.grantDirectoryExclusive(directoryPath, options.signal),
    );
  }

  private async grantDirectoryExclusive(
    directoryPath: string,
    signal?: AbortSignal,
  ): Promise<ProjectGrantReceipt> {
    assertGrantMutationActive(signal);
    if (typeof directoryPath !== "string" || directoryPath.length === 0) {
      throw new ProjectGrantError(
        "GRANT_INVALID",
        "The trusted directory picker returned an invalid directory.",
      );
    }
    let canonicalPath: string;
    let identity;
    try {
      canonicalPath = await realpath(directoryPath);
      identity = await stat(canonicalPath);
    } catch {
      throw new ProjectGrantError(
        "GRANT_INVALID",
        "The selected directory is unavailable.",
      );
    }
    assertGrantMutationActive(signal);
    if (!identity.isDirectory()) {
      throw new ProjectGrantError(
        "GRANT_INVALID",
        "The selected grant target is not a directory.",
      );
    }

    const existingGrant = this.grants.find(
      (grant) =>
        !grant.revoked &&
        grant.canonicalPath === canonicalPath &&
        grant.device === String(identity.dev) &&
        grant.inode === String(identity.ino),
    );
    if (existingGrant) {
      const existingProject = this.projects.find(
        (project) => project.grantId === existingGrant.grantId,
      );
      if (existingProject) {
        assertGrantMutationActive(signal);
        return {
          project: toGuiProject(existingProject),
          created: false,
        };
      }
    }
    if (this.projects.length >= GUI_CORE_LIMITS.maxProjects) {
      throw new ProjectGrantError(
        "GRANT_INVALID",
        "The authorized project limit has been reached.",
      );
    }

    const grantId = `grant-${randomBytes(32).toString("hex")}`;
    const projectId = `project-${randomUUID()}`;
    const rawDisplayName = basename(canonicalPath) || "Authorized project";
    const displayName = boundDisplayName(rawDisplayName);
    const project: ProjectRecord = { projectId, grantId, displayName };
    const grant: GrantRecord = {
      grantId,
      canonicalPath,
      device: String(identity.dev),
      inode: String(identity.ino),
      revoked: false,
    };
    const nextProjects = [...this.projects, project];
    const nextGrants = [...this.grants, grant];
    assertGrantMutationActive(signal);
    await this.persist(nextProjects, nextGrants);
    if (signal?.aborted) {
      await this.persist(this.projects, this.grants);
      assertGrantMutationActive(signal);
    }
    this.projects = nextProjects;
    this.grants = nextGrants;
    return {
      project: toGuiProject(project),
      created: true,
    };
  }

  async rollbackNewGrant(
    projectId: string,
    grantId: string,
  ): Promise<void> {
    await this.withMutation(async () => {
      const project = this.projects.find(
        (candidate) =>
          candidate.projectId === projectId &&
          candidate.grantId === grantId,
      );
      const grant = this.grants.find(
        (candidate) => candidate.grantId === grantId,
      );
      if (!project || !grant) {
        throw new ProjectGrantError(
          "GRANT_NOT_FOUND",
          "The new project grant is no longer available to roll back.",
        );
      }
      const nextProjects = this.projects.filter(
        (candidate) => candidate.projectId !== projectId,
      );
      const nextGrants = this.grants.filter(
        (candidate) => candidate.grantId !== grantId,
      );
      await this.persist(nextProjects, nextGrants);
      this.projects = nextProjects;
      this.grants = nextGrants;
    });
  }

  async resolve(
    projectId: string,
    grantId: string,
  ): Promise<ResolvedProjectGrant> {
    this.assertOpen();
    const project = this.projects.find(
      (candidate) => candidate.projectId === projectId,
    );
    if (!project) {
      throw new ProjectGrantError(
        "PROJECT_NOT_FOUND",
        "The requested project does not exist.",
      );
    }
    if (project.grantId !== grantId) {
      throw new ProjectGrantError(
        "GRANT_NOT_FOUND",
        "The project grant does not match.",
      );
    }
    const grant = this.grants.find(
      (candidate) => candidate.grantId === grantId,
    );
    if (!grant) {
      throw new ProjectGrantError(
        "GRANT_NOT_FOUND",
        "The requested project grant does not exist.",
      );
    }
    if (grant.revoked) {
      throw new ProjectGrantError(
        "GRANT_REVOKED",
        "The requested project grant has been revoked.",
      );
    }

    let canonicalPath: string;
    let identity;
    try {
      canonicalPath = await realpath(grant.canonicalPath);
      identity = await stat(canonicalPath);
    } catch {
      throw new ProjectGrantError(
        "GRANT_INVALID",
        "The granted directory is no longer available.",
      );
    }
    if (
      !identity.isDirectory() ||
      canonicalPath !== grant.canonicalPath ||
      String(identity.dev) !== grant.device ||
      String(identity.ino) !== grant.inode
    ) {
      throw new ProjectGrantError(
        "GRANT_INVALID",
        "The granted directory identity has changed.",
      );
    }
    return {
      project: toGuiProject(project),
      canonicalPath,
    };
  }

  async revoke(grantId: string): Promise<void> {
    await this.withMutation(async () => {
      const grant = this.grants.find(
        (candidate) => candidate.grantId === grantId,
      );
      if (!grant) {
        throw new ProjectGrantError(
          "GRANT_NOT_FOUND",
          "The requested project grant does not exist.",
        );
      }
      const nextGrants = this.grants.map((candidate) =>
        candidate.grantId === grantId
          ? { ...candidate, revoked: true }
          : { ...candidate },
      );
      await this.persist(this.projects, nextGrants);
      this.grants = nextGrants;
    });
  }

  private async persist(
    projects: ProjectRecord[],
    grants: GrantRecord[],
  ): Promise<void> {
    if (this.storageDirectory === undefined) {
      return;
    }
    const publicStore: PublicStore = {
      schemaVersion: GUI_CORE_SCHEMA_VERSION,
      projects: projects.map((project) => ({ ...project })),
    };
    const privateVault: PrivateGrantVault = {
      schemaVersion: GUI_CORE_SCHEMA_VERSION,
      grants: grants.map((grant) => ({ ...grant })),
    };
    await writeJsonAtomically(
      join(this.storageDirectory, "grant-vault-v1.json"),
      privateVault,
    );
    await writeJsonAtomically(
      join(this.storageDirectory, "projects-v1.json"),
      publicStore,
    );
  }

  private async withMutation<T>(
    operation: () => Promise<T>,
    allowClosed = false,
  ): Promise<T> {
    const predecessor = this.mutationBarrier;
    let release!: () => void;
    this.mutationBarrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    await predecessor;
    try {
      if (this.closed && !allowClosed) {
        throw new ProjectGrantError(
          "GRANT_INVALID",
          "The project grant store is closed.",
        );
      }
      return await operation();
    } finally {
      release();
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new ProjectGrantError(
        "GRANT_INVALID",
        "The project grant store is closed.",
      );
    }
  }
}

function assertGrantMutationActive(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new ProjectGrantError(
      "GRANT_INVALID",
      "The project grant request was cancelled before commit.",
    );
  }
}

function toGuiProject(record: ProjectRecord): GuiProject {
  return {
    ...record,
    authorization: "granted",
  };
}

function boundDisplayName(value: string): string {
  const normalized = value
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, "�")
    .trim();
  const safe = normalized.length === 0 ? "Authorized project" : normalized;
  return safe.slice(0, GUI_CORE_LIMITS.maxDisplayNameLength);
}

async function prepareStorageDirectory(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const lexicalInfo = await lstat(path);
  if (!lexicalInfo.isDirectory() || lexicalInfo.isSymbolicLink()) {
    throw new ProjectGrantError(
      "GRANT_INVALID",
      "The project grant storage location is invalid.",
    );
  }
  const canonical = await realpath(path);
  const info = await lstat(canonical);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new ProjectGrantError(
      "GRANT_INVALID",
      "The project grant storage location is invalid.",
    );
  }
  await chmod(canonical, 0o700);
  return canonical;
}

async function readPublicStore(path: string): Promise<ProjectRecord[]> {
  const raw = await readOptionalJson(path);
  if (raw === undefined) {
    return [];
  }
  if (
    !isRecord(raw) ||
    !hasExactKeys(raw, ["schemaVersion", "projects"]) ||
    raw.schemaVersion !== GUI_CORE_SCHEMA_VERSION ||
    !Array.isArray(raw.projects) ||
    raw.projects.length > GUI_CORE_LIMITS.maxProjects
  ) {
    throw invalidStore();
  }
  const projects: ProjectRecord[] = [];
  const projectIds = new Set<string>();
  const grantIds = new Set<string>();
  for (const item of raw.projects) {
    if (
      !isRecord(item) ||
      !hasExactKeys(item, ["projectId", "grantId", "displayName"]) ||
      !isIdentifier(item.projectId) ||
      !isIdentifier(item.grantId) ||
      typeof item.displayName !== "string" ||
      item.displayName.length === 0 ||
      item.displayName.length > GUI_CORE_LIMITS.maxDisplayNameLength ||
      projectIds.has(item.projectId) ||
      grantIds.has(item.grantId)
    ) {
      throw invalidStore();
    }
    projectIds.add(item.projectId);
    grantIds.add(item.grantId);
    projects.push({
      projectId: item.projectId,
      grantId: item.grantId,
      displayName: item.displayName,
    });
  }
  return projects;
}

async function readGrantVault(path: string): Promise<GrantRecord[]> {
  const raw = await readOptionalJson(path);
  if (raw === undefined) {
    return [];
  }
  if (
    !isRecord(raw) ||
    !hasExactKeys(raw, ["schemaVersion", "grants"]) ||
    raw.schemaVersion !== GUI_CORE_SCHEMA_VERSION ||
    !Array.isArray(raw.grants) ||
    raw.grants.length > GUI_CORE_LIMITS.maxProjects
  ) {
    throw invalidStore();
  }
  const grants: GrantRecord[] = [];
  const ids = new Set<string>();
  for (const item of raw.grants) {
    if (
      !isRecord(item) ||
      !hasExactKeys(item, [
        "grantId",
        "canonicalPath",
        "device",
        "inode",
        "revoked",
      ]) ||
      !isIdentifier(item.grantId) ||
      typeof item.canonicalPath !== "string" ||
      item.canonicalPath.length === 0 ||
      item.canonicalPath.length > 4_096 ||
      typeof item.device !== "string" ||
      typeof item.inode !== "string" ||
      typeof item.revoked !== "boolean" ||
      ids.has(item.grantId)
    ) {
      throw invalidStore();
    }
    ids.add(item.grantId);
    grants.push({
      grantId: item.grantId,
      canonicalPath: item.canonicalPath,
      device: item.device,
      inode: item.inode,
      revoked: item.revoked,
    });
  }
  return grants;
}

function validateCrossReferences(
  projects: ProjectRecord[],
  grants: GrantRecord[],
): void {
  const grantIds = new Set(grants.map((grant) => grant.grantId));
  if (
    projects.some((project) => !grantIds.has(project.grantId)) ||
    grants.some(
      (grant) =>
        !projects.some((project) => project.grantId === grant.grantId),
    )
  ) {
    throw invalidStore();
  }
}

async function readOptionalJson(path: string): Promise<unknown | undefined> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return undefined;
    }
    throw invalidStore();
  }
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.size > STORE_LIMIT_BYTES ||
    (info.mode & 0o777) !== 0o600
  ) {
    throw invalidStore();
  }
  try {
    const handle = await readFile(path, {
      encoding: "utf8",
      flag: constants.O_RDONLY | constants.O_NOFOLLOW,
    });
    return JSON.parse(handle);
  } catch {
    throw invalidStore();
  }
}

async function writeJsonAtomically(path: string, value: unknown): Promise<void> {
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > STORE_LIMIT_BYTES) {
    throw invalidStore();
  }
  const temporary = `${path}.tmp-${randomUUID()}`;
  await writeFile(temporary, serialized, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  await rename(temporary, path);
  await chmod(path, 0o600);
}

async function acquireStoreOwnerLock(
  storageDirectory: string,
): Promise<string> {
  const lockPath = join(storageDirectory, "host-owner-v1.lock");
  const token = randomBytes(32).toString("hex");
  const lock: StoreOwnerLock = {
    schemaVersion: GUI_CORE_SCHEMA_VERSION,
    pid: process.pid,
    token,
    createdAt: new Date().toISOString(),
  };
  try {
    await writeFile(lockPath, `${JSON.stringify(lock)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    return token;
  } catch (error) {
    if (!isNodeError(error) || error.code !== "EEXIST") {
      throw invalidStore();
    }
  }
  const existing = await readStoreOwnerLock(lockPath);
  throw new ProjectGrantError(
    "GRANT_INVALID",
    isProcessAlive(existing.pid)
      ? "Another local GUI Host owns the project grant store."
      : "A stale project grant store lock requires manual recovery.",
  );
}

async function releaseStoreOwnerLock(
  storageDirectory: string,
  ownerToken: string,
): Promise<void> {
  const lockPath = join(storageDirectory, "host-owner-v1.lock");
  let existing: StoreOwnerLock;
  try {
    existing = await readStoreOwnerLock(lockPath);
  } catch (error) {
    if (
      error instanceof ProjectGrantError &&
      error.message === "The project grant store owner lock is missing."
    ) {
      return;
    }
    throw error;
  }
  if (existing.token !== ownerToken) {
    throw new ProjectGrantError(
      "GRANT_INVALID",
      "The project grant store owner lock changed unexpectedly.",
    );
  }
  try {
    await unlink(lockPath);
  } catch {
    throw invalidStore();
  }
}

async function readStoreOwnerLock(path: string): Promise<StoreOwnerLock> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      throw new ProjectGrantError(
        "GRANT_INVALID",
        "The project grant store owner lock is missing.",
      );
    }
    throw invalidStore();
  }
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.size > 4 * 1024 ||
    (info.mode & 0o777) !== 0o600
  ) {
    throw invalidStore();
  }
  let raw: unknown;
  try {
    raw = JSON.parse(
      await readFile(path, {
        encoding: "utf8",
        flag: constants.O_RDONLY | constants.O_NOFOLLOW,
      }),
    );
  } catch {
    throw invalidStore();
  }
  if (
    !isRecord(raw) ||
    !hasExactKeys(raw, [
      "schemaVersion",
      "pid",
      "token",
      "createdAt",
    ]) ||
    raw.schemaVersion !== GUI_CORE_SCHEMA_VERSION ||
    !Number.isSafeInteger(raw.pid) ||
    (raw.pid as number) < 1 ||
    typeof raw.token !== "string" ||
    !/^[a-f0-9]{64}$/u.test(raw.token) ||
    typeof raw.createdAt !== "string" ||
    Number.isNaN(Date.parse(raw.createdAt))
  ) {
    throw invalidStore();
  }
  return raw as unknown as StoreOwnerLock;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isNodeError(error) || error.code !== "ESRCH";
  }
}

function invalidStore(): ProjectGrantError {
  return new ProjectGrantError(
    "GRANT_INVALID",
    "The project grant store is invalid or unsupported.",
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const expected = [...keys].sort();
  const actual = Object.keys(value).sort();
  return (
    expected.length === actual.length &&
    expected.every((key, index) => key === actual[index])
  );
}

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && IDENTIFIER_PATTERN.test(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
