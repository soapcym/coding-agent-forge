import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  lstat,
  open,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join } from "node:path";

import {
  CORE_EXPORT_SCHEMA_VERSION,
  CoreExportError,
  parseCoreSessionExport,
  prepareCoreSessionExport,
  type CoreExportErrorCode,
  type CoreExportFormat,
  type CoreExportRedactionCounts,
  type CoreSessionExportV1,
  type PreparedCoreExport,
} from "../export/export-contract.js";

export const LOCAL_EXPORT_LIMITS = {
  maxPendingIntents: 8,
  maxAuditRecords: 64,
  approvalLifetimeMs: 5 * 60 * 1000,
} as const;

export interface LocalExportBinding {
  projectId: string;
  grantId: string;
  sessionId: string;
  runId: string;
}

export interface LocalExportAuthority {
  isCurrent(binding: LocalExportBinding): boolean | Promise<boolean>;
}

export interface TrustedExportFilePicker {
  /**
   * Native/trusted selection only. The renderer never supplies or receives the
   * returned path.
   */
  pickExportFile(options: {
    format: CoreExportFormat;
    suggestedFileName:
      | "studyai-session-export.md"
      | "studyai-session-export.json";
    allowedExtension: ".md" | ".json";
    signal: AbortSignal;
  }): Promise<string | undefined>;
}

export interface LocalExportIntentRequest {
  schemaVersion: typeof CORE_EXPORT_SCHEMA_VERSION;
  binding: LocalExportBinding;
  format: CoreExportFormat;
  document: CoreSessionExportV1;
}

export interface LocalExportConfirmation {
  schemaVersion: typeof CORE_EXPORT_SCHEMA_VERSION;
  intentId: string;
  projectId: string;
  grantId: string;
  sessionId: string;
  runId: string;
  exportDigest: string;
  decision: "approve" | "deny";
  overwrite: boolean;
}

export type LocalExportAuditStatus =
  | "approval_required"
  | "denied"
  | "written"
  | "failed"
  | "expired";

/**
 * Renderer-safe projection. It intentionally has no path, file name, raw
 * content, checkpoint/tool/provider/approval payload, or reusable grant.
 */
export interface LocalExportAuditProjection {
  schemaVersion: typeof CORE_EXPORT_SCHEMA_VERSION;
  intentId: string;
  projectId: string;
  sessionId: string;
  runId: string;
  exportDigest: string;
  format: CoreExportFormat;
  byteLength: number;
  messageCount: number;
  redactionCounts: CoreExportRedactionCounts;
  totalRedactions: number;
  destinationState: "new_file" | "existing_file";
  overwriteRequired: boolean;
  expiresAt: string;
  status: LocalExportAuditStatus;
  errorCode?: CoreExportErrorCode;
}

export interface LocalSecureExportHostOptions {
  authority: LocalExportAuthority;
  filePicker: TrustedExportFilePicker;
  now?: () => number;
  createIntentId?: () => string;
  createTempToken?: () => string;
}

interface DestinationSnapshot {
  state: "new_file" | "existing_file";
  parentDevice: string;
  parentInode: string;
  parentMode: number;
  device?: string;
  inode?: string;
  size?: string;
  modifiedMs?: number;
  changedMs?: number;
  mode?: number;
}

interface PendingExport {
  binding: LocalExportBinding;
  prepared: PreparedCoreExport;
  destinationPath: string;
  destination: DestinationSnapshot;
  projection: LocalExportAuditProjection;
  expiresAtMs: number;
  busy: boolean;
}

/**
 * Host-owned, local-only export side-effect boundary.
 *
 * `prepareIntent` is for trusted Core/Host composition only. No renderer IPC
 * route is added here. A caller may expose only the returned projection and
 * the exact `confirm` command through a future reviewed desktop adapter.
 */
export class LocalSecureExportHost {
  private readonly authority: LocalExportAuthority;
  private readonly filePicker: TrustedExportFilePicker;
  private readonly now: () => number;
  private readonly createIntentId: () => string;
  private readonly createTempToken: () => string;
  private readonly pending = new Map<string, PendingExport>();
  private readonly activeWrites = new Set<Promise<void>>();
  private readonly activeSelectionControllers = new Set<AbortController>();
  private preparingIntents = 0;
  private audit: LocalExportAuditProjection[] = [];
  private closed = false;
  private closePromise: Promise<void> | undefined;

  constructor(options: LocalSecureExportHostOptions) {
    this.authority = options.authority;
    this.filePicker = options.filePicker;
    this.now = options.now ?? Date.now;
    this.createIntentId =
      options.createIntentId ?? (() => `export-${randomUUID()}`);
    this.createTempToken =
      options.createTempToken ?? (() => randomBytes(16).toString("hex"));
  }

  async prepareIntent(
    value: unknown,
  ): Promise<LocalExportAuditProjection> {
    this.assertOpen();
    this.expirePending();
    const request = parseIntentRequest(value);
    const binding = request.binding;
    const document = request.document;
    if (
      document.references.project !== binding.projectId ||
      document.references.session !== binding.sessionId ||
      document.references.run !== binding.runId
    ) {
      throw new CoreExportError(
        "EXPORT_BINDING_STALE",
        "Export document does not match the current project/session/run binding.",
      );
    }
    await this.assertCurrent(binding);
    this.assertOpen();
    if (
      this.preparingIntents !== 0 ||
      this.pending.size >= LOCAL_EXPORT_LIMITS.maxPendingIntents
    ) {
      throw new CoreExportError(
        "EXPORT_APPROVAL_REQUIRED",
        "Another export selection is active or the pending confirmation limit has been reached.",
      );
    }
    this.preparingIntents += 1;
    try {
      const prepared = prepareCoreSessionExport(document, request.format);
      let selectedPath: string | undefined;
      const selectionController = new AbortController();
      this.activeSelectionControllers.add(selectionController);
      try {
        selectedPath = await this.filePicker.pickExportFile({
          format: prepared.format,
          suggestedFileName: prepared.suggestedFileName,
          allowedExtension: prepared.fileExtension,
          signal: selectionController.signal,
        });
      } catch {
        this.assertOpen();
        throw new CoreExportError(
          "EXPORT_DESTINATION_UNAVAILABLE",
          "The trusted export picker did not return a usable destination.",
        );
      } finally {
        this.activeSelectionControllers.delete(selectionController);
      }
      this.assertOpen();
      await this.assertCurrent(binding);
      const destination = await inspectSelectedDestination(
        selectedPath,
        prepared.fileExtension,
      );
      const intentId = expectIdentifier(this.createIntentId());
      if (this.pending.has(intentId)) {
        throw new CoreExportError(
          "EXPORT_INVALID_REQUEST",
          "Export intent identifier is not unique.",
        );
      }
      const expiresAtMs =
        this.now() + LOCAL_EXPORT_LIMITS.approvalLifetimeMs;
      const projection: LocalExportAuditProjection = {
        schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
        intentId,
        projectId: binding.projectId,
        sessionId: binding.sessionId,
        runId: binding.runId,
        exportDigest: prepared.exportDigest,
        format: prepared.format,
        byteLength: prepared.byteLength,
        messageCount: prepared.messageCount,
        redactionCounts: { ...prepared.redactionCounts },
        totalRedactions: prepared.totalRedactions,
        destinationState: destination.snapshot.state,
        overwriteRequired:
          destination.snapshot.state === "existing_file",
        expiresAt: new Date(expiresAtMs).toISOString(),
        status: "approval_required",
      };
      this.assertOpen();
      this.pending.set(intentId, {
        binding,
        prepared,
        destinationPath: destination.path,
        destination: destination.snapshot,
        projection,
        expiresAtMs,
        busy: false,
      });
      this.recordAudit(projection);
      return cloneProjection(projection);
    } finally {
      this.preparingIntents -= 1;
    }
  }

  async confirm(value: unknown): Promise<LocalExportAuditProjection> {
    this.assertOpen();
    const confirmation = parseConfirmation(value);
    const candidate = this.pending.get(confirmation.intentId);
    if (
      candidate &&
      !candidate.busy &&
      candidate.expiresAtMs <= this.now()
    ) {
      this.pending.delete(confirmation.intentId);
      this.recordAudit(
        terminalProjection(
          candidate.projection,
          "expired",
          "EXPORT_APPROVAL_EXPIRED",
        ),
      );
      throw new CoreExportError(
        "EXPORT_APPROVAL_EXPIRED",
        "Export confirmation has expired.",
      );
    }
    this.expirePending();
    const pending = this.pending.get(confirmation.intentId);
    if (!pending || pending.busy) {
      throw new CoreExportError(
        "EXPORT_APPROVAL_REQUIRED",
        "A fresh pending export confirmation is required.",
      );
    }
    if (!matchesConfirmation(pending, confirmation)) {
      this.pending.delete(confirmation.intentId);
      const failed = terminalProjection(
        pending.projection,
        "failed",
        "EXPORT_BINDING_STALE",
      );
      this.recordAudit(failed);
      throw new CoreExportError(
        "EXPORT_BINDING_STALE",
        "Export confirmation does not match its pending binding.",
      );
    }
    if (confirmation.decision === "deny") {
      if (confirmation.overwrite) {
        throw new CoreExportError(
          "EXPORT_INVALID_REQUEST",
          "Denied exports cannot request overwrite.",
        );
      }
      this.pending.delete(confirmation.intentId);
      const denied = terminalProjection(pending.projection, "denied");
      this.recordAudit(denied);
      return cloneProjection(denied);
    }
    if (
      pending.destination.state === "existing_file" &&
      !confirmation.overwrite
    ) {
      throw new CoreExportError(
        "EXPORT_OVERWRITE_APPROVAL_REQUIRED",
        "Existing output requires explicit overwrite confirmation.",
      );
    }
    if (
      pending.destination.state === "new_file" &&
      confirmation.overwrite
    ) {
      throw new CoreExportError(
        "EXPORT_INVALID_REQUEST",
        "Overwrite cannot be approved for a new output.",
      );
    }

    pending.busy = true;
    let settleWrite: (() => void) | undefined;
    const activeWrite = new Promise<void>((resolve) => {
      settleWrite = resolve;
    });
    this.activeWrites.add(activeWrite);
    try {
      await this.assertCurrent(pending.binding);
      await assertDestinationUnchanged(
        pending.destinationPath,
        pending.destination,
      );
      await writePreparedExport(
        pending.destinationPath,
        pending.destination,
        pending.prepared.content,
        this.createTempToken,
        async () => {
          this.assertOpen();
          if (pending.expiresAtMs <= this.now()) {
            throw new CoreExportError(
              "EXPORT_APPROVAL_EXPIRED",
              "Export confirmation expired before commit.",
            );
          }
          await this.assertCurrent(pending.binding);
          await assertDestinationUnchanged(
            pending.destinationPath,
            pending.destination,
          );
          this.assertOpen();
        },
      );
      this.pending.delete(confirmation.intentId);
      const written = terminalProjection(pending.projection, "written");
      this.recordAudit(written);
      return cloneProjection(written);
    } catch (error) {
      this.pending.delete(confirmation.intentId);
      const code =
        error instanceof CoreExportError
          ? error.code
          : "EXPORT_WRITE_FAILED";
      const failed = terminalProjection(
        pending.projection,
        "failed",
        code,
      );
      this.recordAudit(failed);
      if (error instanceof CoreExportError) {
        throw error;
      }
      throw new CoreExportError(
        "EXPORT_WRITE_FAILED",
        "Local export could not be written safely.",
      );
    } finally {
      settleWrite?.();
      this.activeWrites.delete(activeWrite);
    }
  }

  listAudit(): LocalExportAuditProjection[] {
    this.assertOpen();
    this.expirePending();
    return this.audit.map((projection) => cloneProjection(projection));
  }

  close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.closed = true;
    for (const controller of this.activeSelectionControllers) {
      controller.abort();
    }
    this.closePromise = (async () => {
      await Promise.all([...this.activeWrites]);
      this.pending.clear();
      this.audit = [];
    })();
    return this.closePromise;
  }

  private async assertCurrent(binding: LocalExportBinding): Promise<void> {
    let current = false;
    try {
      current = await this.authority.isCurrent({ ...binding });
    } catch {
      current = false;
    }
    if (!current) {
      throw new CoreExportError(
        "EXPORT_BINDING_STALE",
        "Export project/session/run binding is no longer current.",
      );
    }
  }

  private expirePending(): void {
    const now = this.now();
    for (const [intentId, pending] of this.pending) {
      if (pending.expiresAtMs <= now && !pending.busy) {
        this.pending.delete(intentId);
        this.recordAudit(
          terminalProjection(
            pending.projection,
            "expired",
            "EXPORT_APPROVAL_EXPIRED",
          ),
        );
      }
    }
  }

  private recordAudit(projection: LocalExportAuditProjection): void {
    this.audit = [
      cloneProjection(projection),
      ...this.audit,
    ].slice(0, LOCAL_EXPORT_LIMITS.maxAuditRecords);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new CoreExportError(
        "EXPORT_CLOSED",
        "Local export Host is closed.",
      );
    }
  }
}

function parseBinding(value: unknown): LocalExportBinding {
  const object = expectRecord(value);
  expectExactKeys(object, [
    "projectId",
    "grantId",
    "sessionId",
    "runId",
  ]);
  return {
    projectId: expectIdentifier(object.projectId),
    grantId: expectIdentifier(object.grantId),
    sessionId: expectIdentifier(object.sessionId),
    runId: expectIdentifier(object.runId),
  };
}

function parseIntentRequest(value: unknown): LocalExportIntentRequest {
  const object = expectRecord(value);
  if (object.schemaVersion !== CORE_EXPORT_SCHEMA_VERSION) {
    throw new CoreExportError(
      "EXPORT_UNSUPPORTED_VERSION",
      "Unsupported export intent schema version.",
    );
  }
  expectExactKeys(object, [
    "schemaVersion",
    "binding",
    "format",
    "document",
  ]);
  if (object.format !== "markdown" && object.format !== "json") {
    invalidRequest();
  }
  return {
    schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
    binding: parseBinding(object.binding),
    format: object.format,
    document: parseCoreSessionExport(object.document),
  };
}

function parseConfirmation(value: unknown): LocalExportConfirmation {
  const object = expectRecord(value);
  if (object.schemaVersion !== CORE_EXPORT_SCHEMA_VERSION) {
    throw new CoreExportError(
      "EXPORT_UNSUPPORTED_VERSION",
      "Unsupported export confirmation schema version.",
    );
  }
  expectExactKeys(object, [
    "schemaVersion",
    "intentId",
    "projectId",
    "grantId",
    "sessionId",
    "runId",
    "exportDigest",
    "decision",
    "overwrite",
  ]);
  if (
    (object.decision !== "approve" && object.decision !== "deny") ||
    typeof object.overwrite !== "boolean"
  ) {
    invalidRequest();
  }
  const digest = expectString(object.exportDigest);
  if (!/^[a-f0-9]{64}$/u.test(digest)) {
    invalidRequest();
  }
  return {
    schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
    intentId: expectIdentifier(object.intentId),
    projectId: expectIdentifier(object.projectId),
    grantId: expectIdentifier(object.grantId),
    sessionId: expectIdentifier(object.sessionId),
    runId: expectIdentifier(object.runId),
    exportDigest: digest,
    decision: object.decision,
    overwrite: object.overwrite,
  };
}

function matchesConfirmation(
  pending: PendingExport,
  confirmation: LocalExportConfirmation,
): boolean {
  return (
    pending.projection.intentId === confirmation.intentId &&
    pending.binding.projectId === confirmation.projectId &&
    pending.binding.grantId === confirmation.grantId &&
    pending.binding.sessionId === confirmation.sessionId &&
    pending.binding.runId === confirmation.runId &&
    pending.prepared.exportDigest === confirmation.exportDigest
  );
}

async function inspectSelectedDestination(
  selectedPath: string | undefined,
  requiredExtension: ".md" | ".json",
): Promise<{ path: string; snapshot: DestinationSnapshot }> {
  if (
    selectedPath === undefined ||
    !isAbsolute(selectedPath) ||
    extname(selectedPath) !== requiredExtension ||
    basename(selectedPath).length <= requiredExtension.length
  ) {
    destinationUnavailable();
  }
  let canonicalParent: string;
  try {
    canonicalParent = await realpath(dirname(selectedPath));
    const parent = await lstat(canonicalParent);
    if (!parent.isDirectory() || parent.isSymbolicLink()) {
      destinationUnavailable();
    }
    await open(canonicalParent, constants.O_RDONLY).then((handle) =>
      handle.close(),
    );
  } catch {
    destinationUnavailable();
  }
  const path = join(canonicalParent, basename(selectedPath));
  return {
    path,
    snapshot: await snapshotDestination(path),
  };
}

async function snapshotDestination(
  path: string,
): Promise<DestinationSnapshot> {
  let parent;
  try {
    parent = await lstat(dirname(path));
    if (!parent.isDirectory() || parent.isSymbolicLink()) {
      destinationUnavailable();
    }
  } catch (error) {
    if (error instanceof CoreExportError) {
      throw error;
    }
    destinationUnavailable();
  }
  const parentIdentity = {
    parentDevice: String(parent.dev),
    parentInode: String(parent.ino),
    parentMode: parent.mode,
  };
  try {
    const file = await lstat(path);
    if (
      !file.isFile() ||
      file.isSymbolicLink() ||
      file.nlink !== 1 ||
      (file.mode & 0o7000) !== 0
    ) {
      destinationUnavailable();
    }
    return {
      state: "existing_file",
      ...parentIdentity,
      device: String(file.dev),
      inode: String(file.ino),
      size: String(file.size),
      modifiedMs: file.mtimeMs,
      changedMs: file.ctimeMs,
      mode: file.mode,
    };
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      return { state: "new_file", ...parentIdentity };
    }
    if (error instanceof CoreExportError) {
      throw error;
    }
    destinationUnavailable();
  }
}

async function assertDestinationUnchanged(
  path: string,
  expected: DestinationSnapshot,
): Promise<void> {
  let actual: DestinationSnapshot;
  try {
    actual = await snapshotDestination(path);
  } catch {
    throw new CoreExportError(
      "EXPORT_DESTINATION_CHANGED",
      "Selected export destination changed before commit.",
    );
  }
  if (
    actual.state !== expected.state ||
    actual.parentDevice !== expected.parentDevice ||
    actual.parentInode !== expected.parentInode ||
    actual.parentMode !== expected.parentMode ||
    actual.device !== expected.device ||
    actual.inode !== expected.inode ||
    actual.size !== expected.size ||
    actual.modifiedMs !== expected.modifiedMs ||
    actual.changedMs !== expected.changedMs ||
    actual.mode !== expected.mode
  ) {
    throw new CoreExportError(
      "EXPORT_DESTINATION_CHANGED",
      "Selected export destination changed before commit.",
    );
  }
}

async function writePreparedExport(
  destinationPath: string,
  destination: DestinationSnapshot,
  content: string,
  createTempToken: () => string,
  precommit: () => Promise<void>,
): Promise<void> {
  const parent = dirname(destinationPath);
  const tempPath = join(
    parent,
    `.studyai-export-${expectTempToken(createTempToken())}.tmp`,
  );
  let tempExists = false;
  let committed = false;
  let tempDevice = "";
  let tempInode = "";
  const expectedBytes = Buffer.byteLength(content, "utf8");
  const expectedContentDigest = createHash("sha256")
    .update(content, "utf8")
    .digest("hex");
  try {
    let handle;
    try {
      handle = await open(
        tempPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
        0o600,
      );
    } catch {
      throw new CoreExportError(
        "EXPORT_WRITE_FAILED",
        "Host could not create a private export temporary file.",
      );
    }
    tempExists = true;
    try {
      await handle.writeFile(content, { encoding: "utf8" });
      await handle.chmod(0o600);
      await handle.sync();
      const identity = await handle.stat();
      tempDevice = String(identity.dev);
      tempInode = String(identity.ino);
      if (
        !identity.isFile() ||
        identity.nlink !== 1 ||
        identity.size !== expectedBytes ||
        (identity.mode & 0o7777) !== 0o600
      ) {
        throw new CoreExportError(
          "EXPORT_WRITE_FAILED",
          "Private export temporary file failed identity verification.",
        );
      }
    } finally {
      await handle.close();
    }
    await precommit();
    if (destination.state === "new_file") {
      await link(tempPath, destinationPath);
      committed = true;
      await unlink(tempPath);
      tempExists = false;
    } else {
      await rename(tempPath, destinationPath);
      committed = true;
      tempExists = false;
    }
    const committedFile = await lstat(destinationPath);
    if (
      !committedFile.isFile() ||
      committedFile.isSymbolicLink() ||
      committedFile.nlink !== 1 ||
      String(committedFile.dev) !== tempDevice ||
      String(committedFile.ino) !== tempInode ||
      committedFile.size !== expectedBytes ||
      (committedFile.mode & 0o7777) !== 0o600
    ) {
      throw new CoreExportError(
        "EXPORT_WRITE_FAILED",
        "Committed export does not have the required file identity and permissions.",
      );
    }
    const committedHandle = await open(
      destinationPath,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const openedIdentity = await committedHandle.stat();
      const verifiedContent = await committedHandle.readFile();
      if (
        String(openedIdentity.dev) !== tempDevice ||
        String(openedIdentity.ino) !== tempInode ||
        openedIdentity.size !== expectedBytes ||
        createHash("sha256").update(verifiedContent).digest("hex") !==
          expectedContentDigest
      ) {
        throw new CoreExportError(
          "EXPORT_COMMIT_UNCERTAIN",
          "Committed export identity or content changed during verification.",
        );
      }
    } finally {
      await committedHandle.close();
    }
    const directory = await open(parent, constants.O_RDONLY);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch (error) {
    if (committed) {
      throw new CoreExportError(
        "EXPORT_COMMIT_UNCERTAIN",
        "Export reached the selected destination but durability verification did not complete.",
      );
    }
    if (
      isNodeError(error, "EEXIST") ||
      isNodeError(error, "ENOENT") ||
      isNodeError(error, "EISDIR") ||
      isNodeError(error, "ENOTDIR")
    ) {
      throw new CoreExportError(
        "EXPORT_DESTINATION_CHANGED",
        "Selected export destination changed before commit.",
      );
    }
    throw error;
  } finally {
    if (tempExists) {
      await unlink(tempPath).catch(() => undefined);
    }
  }
}

function terminalProjection(
  projection: LocalExportAuditProjection,
  status: Exclude<LocalExportAuditStatus, "approval_required">,
  errorCode?: CoreExportErrorCode,
): LocalExportAuditProjection {
  const result: LocalExportAuditProjection = {
    ...projection,
    redactionCounts: { ...projection.redactionCounts },
    status,
  };
  if (errorCode === undefined) {
    delete result.errorCode;
  } else {
    result.errorCode = errorCode;
  }
  return result;
}

function cloneProjection(
  projection: LocalExportAuditProjection,
): LocalExportAuditProjection {
  return {
    ...projection,
    redactionCounts: { ...projection.redactionCounts },
  };
}

function expectRecord(value: unknown): Record<string, unknown> {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  ) {
    invalidRequest();
  }
  const clone: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") {
      invalidRequest();
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      descriptor === undefined ||
      !descriptor.enumerable ||
      !("value" in descriptor)
    ) {
      invalidRequest();
    }
    clone[key] = descriptor.value;
  }
  return clone;
}

function expectExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): void {
  if (
    Object.keys(value).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(value, key))
  ) {
    invalidRequest();
  }
}

function expectIdentifier(value: unknown): string {
  const identifier = expectString(value);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(identifier)) {
    invalidRequest();
  }
  return identifier;
}

function expectString(value: unknown): string {
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > 128) {
    invalidRequest();
  }
  return value;
}

function expectTempToken(value: string): string {
  if (!/^[a-f0-9]{32,64}$/u.test(value)) {
    throw new CoreExportError(
      "EXPORT_WRITE_FAILED",
      "Host export temporary identifier is invalid.",
    );
  }
  return value;
}

function parseNodeError(error: unknown): NodeJS.ErrnoException | undefined {
  return error instanceof Error ? (error as NodeJS.ErrnoException) : undefined;
}

function isNodeError(error: unknown, code: string): boolean {
  return parseNodeError(error)?.code === code;
}

function invalidRequest(): never {
  throw new CoreExportError(
    "EXPORT_INVALID_REQUEST",
    "Export request contains invalid, missing, or extra fields.",
  );
}

function destinationUnavailable(): never {
  throw new CoreExportError(
    "EXPORT_DESTINATION_UNAVAILABLE",
    "Selected export destination is unavailable or unsupported.",
  );
}
