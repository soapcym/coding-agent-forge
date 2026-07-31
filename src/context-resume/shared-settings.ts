import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";

export const SHARED_SETTINGS_SCHEMA_VERSION = 1 as const;

export const SHARED_SETTINGS_LIMITS = {
  maxFileBytes: 16 * 1024,
  minContextMessages: 8,
  maxContextMessages: 128,
  minContextBytes: 16 * 1024,
  maxContextBytes: 256 * 1024,
} as const;

export interface SharedAgentSettings {
  schemaVersion: typeof SHARED_SETTINGS_SCHEMA_VERSION;
  revision: number;
  updatedAt: string;
  values: {
    contextMaxMessages: number;
    contextMaxBytes: number;
    checkpointOnTerminal: boolean;
  };
}

export type SharedAgentSettingsPatch = Partial<
  SharedAgentSettings["values"]
>;

export type SharedSettingsLoadIssue =
  | "none"
  | "corrupt_defaulted"
  | "migrated_v0"
  | "migration_required";

export interface SharedSettingsSnapshot {
  settings: SharedAgentSettings;
  issue: SharedSettingsLoadIssue;
  writable: boolean;
}

export type SharedSettingsStoreErrorCode =
  | "SETTINGS_CLOSED"
  | "SETTINGS_CONFLICT"
  | "SETTINGS_INVALID"
  | "MIGRATION_REQUIRED"
  | "IO_FAILURE";

export class SharedSettingsStoreError extends Error {
  constructor(
    readonly code: SharedSettingsStoreErrorCode,
    message: string,
    readonly committed = false,
  ) {
    super(message);
    this.name = "SharedSettingsStoreError";
  }
}

export interface SharedSettingsFaultInjector {
  inject(
    point: "before_commit" | "after_commit",
  ): void | Promise<void>;
}

export interface FileSharedSettingsStoreOptions {
  nowFactory?: () => Date;
  faultInjector?: SharedSettingsFaultInjector;
}

interface SharedAgentSettingsV0 {
  schemaVersion: 0;
  revision: number;
  updatedAt: string;
  contextMaxMessages: number;
  contextMaxBytes: number;
  checkpointOnTerminal: boolean;
}

const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;
const SETTINGS_FILE = "shared-settings-v1.json";

export function defaultSharedAgentSettings(
  now = new Date(0),
): SharedAgentSettings {
  return {
    schemaVersion: SHARED_SETTINGS_SCHEMA_VERSION,
    revision: 0,
    updatedAt: now.toISOString(),
    values: {
      contextMaxMessages: 128,
      contextMaxBytes: 256 * 1024,
      checkpointOnTerminal: true,
    },
  };
}

export function decodeSharedAgentSettings(
  value: unknown,
): SharedAgentSettings {
  const object = expectRecord(value);
  expectExactKeys(object, [
    "schemaVersion",
    "revision",
    "updatedAt",
    "values",
  ]);
  if (object.schemaVersion !== SHARED_SETTINGS_SCHEMA_VERSION) {
    throw new SharedSettingsStoreError(
      "MIGRATION_REQUIRED",
      "Shared settings use an unsupported schema version.",
    );
  }
  const values = expectRecord(object.values);
  expectExactKeys(values, [
    "contextMaxMessages",
    "contextMaxBytes",
    "checkpointOnTerminal",
  ]);
  const settings: SharedAgentSettings = {
    schemaVersion: SHARED_SETTINGS_SCHEMA_VERSION,
    revision: expectSafeInteger(object.revision, 0),
    updatedAt: expectTimestamp(object.updatedAt),
    values: {
      contextMaxMessages: expectBoundedInteger(
        values.contextMaxMessages,
        SHARED_SETTINGS_LIMITS.minContextMessages,
        SHARED_SETTINGS_LIMITS.maxContextMessages,
      ),
      contextMaxBytes: expectBoundedInteger(
        values.contextMaxBytes,
        SHARED_SETTINGS_LIMITS.minContextBytes,
        SHARED_SETTINGS_LIMITS.maxContextBytes,
      ),
      checkpointOnTerminal: expectBoolean(
        values.checkpointOnTerminal,
      ),
    },
  };
  assertBoundedJson(settings);
  return settings;
}

export function validateSharedAgentSettingsPatch(
  value: unknown,
): SharedAgentSettingsPatch {
  const object = expectRecord(value);
  const allowed = new Set([
    "contextMaxMessages",
    "contextMaxBytes",
    "checkpointOnTerminal",
  ]);
  if (
    Object.keys(object).length === 0 ||
    Object.keys(object).some((key) => !allowed.has(key))
  ) {
    throw new SharedSettingsStoreError(
      "SETTINGS_INVALID",
      "Shared settings patch is empty or contains an unknown field.",
    );
  }
  return {
    ...(object.contextMaxMessages === undefined
      ? {}
      : {
          contextMaxMessages: expectBoundedInteger(
            object.contextMaxMessages,
            SHARED_SETTINGS_LIMITS.minContextMessages,
            SHARED_SETTINGS_LIMITS.maxContextMessages,
          ),
        }),
    ...(object.contextMaxBytes === undefined
      ? {}
      : {
          contextMaxBytes: expectBoundedInteger(
            object.contextMaxBytes,
            SHARED_SETTINGS_LIMITS.minContextBytes,
            SHARED_SETTINGS_LIMITS.maxContextBytes,
          ),
        }),
    ...(object.checkpointOnTerminal === undefined
      ? {}
      : {
          checkpointOnTerminal: expectBoolean(
            object.checkpointOnTerminal,
          ),
        }),
  };
}

/**
 * Host-owned settings persistence. Renderer windows share one instance and
 * update it through revision compare-and-swap. The in-process barrier makes
 * same-Host concurrent writes deterministic; a second Host is excluded by the
 * parent Host/grant-store owner boundary.
 */
export class FileSharedSettingsStore {
  private barrier: Promise<void> = Promise.resolve();
  private closed = false;

  private constructor(
    private readonly directory: string,
    private current: SharedSettingsSnapshot,
    private readonly nowFactory: () => Date,
    private readonly faultInjector:
      | SharedSettingsFaultInjector
      | undefined,
  ) {}

  static async open(
    directory: string,
    options: FileSharedSettingsStoreOptions = {},
  ): Promise<FileSharedSettingsStore> {
    const canonicalDirectory = await prepareDirectory(directory);
    await recoverSettingsTemps(canonicalDirectory);
    const nowFactory = options.nowFactory ?? (() => new Date());
    const loaded = await loadSettings(
      join(canonicalDirectory, SETTINGS_FILE),
      nowFactory,
    );
    if (loaded.issue === "migrated_v0") {
      await writeSettingsAtomically(
        canonicalDirectory,
        loaded.settings,
      );
    }
    return new FileSharedSettingsStore(
      canonicalDirectory,
      loaded,
      nowFactory,
      options.faultInjector,
    );
  }

  read(): SharedSettingsSnapshot {
    this.assertOpen();
    return structuredClone(this.current);
  }

  async update(
    expectedRevision: number,
    patch: SharedAgentSettingsPatch,
  ): Promise<SharedAgentSettings> {
    const validatedPatch = validateSharedAgentSettingsPatch(patch);
    return this.withOperation(async () => {
      if (!this.current.writable) {
        throw new SharedSettingsStoreError(
          "MIGRATION_REQUIRED",
          "Shared settings require an explicit migration before writing.",
        );
      }
      if (expectedRevision !== this.current.settings.revision) {
        throw new SharedSettingsStoreError(
          "SETTINGS_CONFLICT",
          "Shared settings changed concurrently; reload before retrying.",
        );
      }
      const next = decodeSharedAgentSettings({
        ...this.current.settings,
        revision: this.current.settings.revision + 1,
        updatedAt: this.nowFactory().toISOString(),
        values: {
          ...this.current.settings.values,
          ...validatedPatch,
        },
      });
      await this.faultInjector?.inject("before_commit");
      try {
        await writeSettingsAtomically(this.directory, next);
      } catch (error) {
        if (
          error instanceof SharedSettingsStoreError &&
          error.committed
        ) {
          this.current = {
            settings: next,
            issue: "none",
            writable: true,
          };
        }
        throw error;
      }
      this.current = {
        settings: next,
        issue: "none",
        writable: true,
      };
      try {
        await this.faultInjector?.inject("after_commit");
      } catch {
        throw new SharedSettingsStoreError(
          "IO_FAILURE",
          "Shared settings committed, but post-commit cleanup failed.",
          true,
        );
      }
      return structuredClone(next);
    });
  }

  async close(): Promise<void> {
    await this.withOperation(async () => {
      this.closed = true;
    }, true);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new SharedSettingsStoreError(
        "SETTINGS_CLOSED",
        "Shared settings store is closed.",
      );
    }
  }

  private async withOperation<T>(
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
      if (!allowClosed) {
        this.assertOpen();
      }
      return await operation();
    } finally {
      release();
    }
  }
}

async function loadSettings(
  path: string,
  nowFactory: () => Date,
): Promise<SharedSettingsSnapshot> {
  let text: string;
  try {
    const before = await lstat(path);
    if (
      before.isSymbolicLink() ||
      !before.isFile() ||
      before.nlink !== 1 ||
      (before.mode & 0o7777) !== FILE_MODE ||
      before.size > SHARED_SETTINGS_LIMITS.maxFileBytes
    ) {
      throw new Error("unsafe settings file");
    }
    const handle = await open(path, "r");
    try {
      const stat = await handle.stat();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.dev !== before.dev ||
        stat.ino !== before.ino ||
        (stat.mode & 0o7777) !== FILE_MODE ||
        stat.size > SHARED_SETTINGS_LIMITS.maxFileBytes
      ) {
        throw new Error("unsafe settings file");
      }
      text = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return {
        settings: defaultSharedAgentSettings(nowFactory()),
        issue: "none",
        writable: true,
      };
    }
    return {
      settings: defaultSharedAgentSettings(nowFactory()),
      issue: "corrupt_defaulted",
      writable: true,
    };
  }
  try {
    const raw: unknown = JSON.parse(text);
    const version =
      typeof raw === "object" &&
      raw !== null &&
      !Array.isArray(raw)
        ? (raw as Record<string, unknown>).schemaVersion
        : undefined;
    if (version === 0) {
      return {
        settings: migrateV0(raw),
        issue: "migrated_v0",
        writable: true,
      };
    }
    if (version !== SHARED_SETTINGS_SCHEMA_VERSION) {
      throw new SharedSettingsStoreError(
        "MIGRATION_REQUIRED",
        "Shared settings use an unsupported schema version.",
      );
    }
    return {
      settings: decodeSharedAgentSettings(raw),
      issue: "none",
      writable: true,
    };
  } catch (error) {
    if (
      error instanceof SharedSettingsStoreError &&
      error.code === "MIGRATION_REQUIRED"
    ) {
      return {
        settings: defaultSharedAgentSettings(nowFactory()),
        issue: "migration_required",
        writable: false,
      };
    }
    return {
      settings: defaultSharedAgentSettings(nowFactory()),
      issue: "corrupt_defaulted",
      writable: true,
    };
  }
}

function migrateV0(value: unknown): SharedAgentSettings {
  const object = expectRecord(value);
  expectExactKeys(object, [
    "schemaVersion",
    "revision",
    "updatedAt",
    "contextMaxMessages",
    "contextMaxBytes",
    "checkpointOnTerminal",
  ]);
  if (object.schemaVersion !== 0) {
    throw new SharedSettingsStoreError(
      "MIGRATION_REQUIRED",
      "Shared settings migration source is unsupported.",
    );
  }
  return decodeSharedAgentSettings({
    schemaVersion: SHARED_SETTINGS_SCHEMA_VERSION,
    revision: expectSafeInteger(object.revision, 0) + 1,
    updatedAt: expectTimestamp(object.updatedAt),
    values: {
      contextMaxMessages: object.contextMaxMessages,
      contextMaxBytes: object.contextMaxBytes,
      checkpointOnTerminal: object.checkpointOnTerminal,
    },
  });
}

async function prepareDirectory(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: DIRECTORY_MODE });
  const lexical = await lstat(path);
  if (!lexical.isDirectory() || lexical.isSymbolicLink()) {
    throw new SharedSettingsStoreError(
      "IO_FAILURE",
      "Shared settings directory is unsafe.",
    );
  }
  await chmod(path, DIRECTORY_MODE);
  const canonical = await realpath(path);
  const stat = await lstat(canonical);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new SharedSettingsStoreError(
      "IO_FAILURE",
      "Shared settings directory is unsafe.",
    );
  }
  return canonical;
}

async function writeSettingsAtomically(
  directory: string,
  settings: SharedAgentSettings,
): Promise<void> {
  const text = `${JSON.stringify(settings)}\n`;
  if (
    Buffer.byteLength(text, "utf8") >
    SHARED_SETTINGS_LIMITS.maxFileBytes
  ) {
    throw new SharedSettingsStoreError(
      "SETTINGS_INVALID",
      "Shared settings exceed the hard byte limit.",
    );
  }
  const temp = join(directory, `.settings-${randomUUID()}.tmp`);
  const target = join(directory, SETTINGS_FILE);
  let committed = false;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temp, "wx", FILE_MODE);
    await handle.writeFile(text, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temp, target);
    committed = true;
    const directoryHandle = await open(directory, "r");
    try {
      await directoryHandle.sync();
    } finally {
      await directoryHandle.close();
    }
  } catch (error) {
    await handle?.close().catch(() => {});
    if (!committed) {
      await unlink(temp).catch(() => {});
    }
    throw new SharedSettingsStoreError(
      "IO_FAILURE",
      committed
        ? "Shared settings committed, but durability confirmation failed."
        : "Shared settings could not be committed atomically.",
      committed,
    );
  }
}

async function recoverSettingsTemps(directory: string): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  if (entries.length > 64) {
    throw new SharedSettingsStoreError(
      "IO_FAILURE",
      "Shared settings directory exceeds the bounded recovery scan.",
    );
  }
  for (const entry of entries) {
    if (!/^\.settings-[a-f0-9-]+\.tmp$/u.test(entry.name)) {
      continue;
    }
    const path = join(directory, entry.name);
    const stat = await lstat(path);
    if (
      !entry.isFile() ||
      entry.isSymbolicLink() ||
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o7777) !== FILE_MODE
    ) {
      throw new SharedSettingsStoreError(
        "IO_FAILURE",
        "Shared settings recovery found an unsafe temporary entry.",
      );
    }
    await unlink(path);
  }
}

function expectRecord(value: unknown): Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  ) {
    throw new SharedSettingsStoreError(
      "SETTINGS_INVALID",
      "Expected a plain settings object.",
    );
  }
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      typeof key !== "string" ||
      descriptor === undefined ||
      !descriptor.enumerable ||
      !("value" in descriptor)
    ) {
      throw new SharedSettingsStoreError(
        "SETTINGS_INVALID",
        "Settings require enumerable data properties.",
      );
    }
  }
  return value as Record<string, unknown>;
}

function expectExactKeys(
  object: Record<string, unknown>,
  keys: readonly string[],
): void {
  if (
    Object.keys(object).length !== keys.length ||
    keys.some(
      (key) => !Object.prototype.hasOwnProperty.call(object, key),
    )
  ) {
    throw new SharedSettingsStoreError(
      "SETTINGS_INVALID",
      "Settings fields do not match the declared schema.",
    );
  }
}

function expectSafeInteger(value: unknown, minimum: number): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    Object.is(value, -0) ||
    value < minimum
  ) {
    throw new SharedSettingsStoreError(
      "SETTINGS_INVALID",
      "Expected a bounded settings integer.",
    );
  }
  return value;
}

function expectBoundedInteger(
  value: unknown,
  minimum: number,
  maximum: number,
): number {
  const integer = expectSafeInteger(value, minimum);
  if (integer > maximum) {
    throw new SharedSettingsStoreError(
      "SETTINGS_INVALID",
      "Settings integer exceeds its hard maximum.",
    );
  }
  return integer;
}

function expectTimestamp(value: unknown): string {
  if (typeof value !== "string") {
    throw new SharedSettingsStoreError(
      "SETTINGS_INVALID",
      "Expected a settings timestamp.",
    );
  }
  const parsed = new Date(value);
  if (
    !Number.isFinite(parsed.getTime()) ||
    parsed.toISOString() !== value
  ) {
    throw new SharedSettingsStoreError(
      "SETTINGS_INVALID",
      "Expected a canonical settings timestamp.",
    );
  }
  return value;
}

function expectBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw new SharedSettingsStoreError(
      "SETTINGS_INVALID",
      "Expected a settings boolean.",
    );
  }
  return value;
}

function assertBoundedJson(value: unknown): void {
  if (
    Buffer.byteLength(JSON.stringify(value), "utf8") >
    SHARED_SETTINGS_LIMITS.maxFileBytes
  ) {
    throw new SharedSettingsStoreError(
      "SETTINGS_INVALID",
      "Shared settings exceed the hard byte limit.",
    );
  }
}
