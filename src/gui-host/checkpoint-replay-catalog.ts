import {
  FileSessionCheckpointStore,
  FileSessionCheckpointStoreError,
  type StoredSessionCheckpointSummary,
} from "../persistence/file-session-checkpoint-store.js";
import {
  readSessionCheckpointReplay,
  serializeSessionCheckpoint,
  type SessionCheckpointContextBoundary,
  type SessionCheckpointMessage,
  type SessionCheckpointReplayIssueCode,
  type SessionCheckpointRunReference,
} from "../persistence/session-checkpoint.js";

export const GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION = 1 as const;

const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

export type HostCheckpointReplayCatalogErrorCode =
  | "INVALID_REQUEST"
  | "SESSION_NOT_FOUND"
  | "REPLAY_BINDING_STALE"
  | "STORE_UNAVAILABLE"
  | "CATALOG_CLOSED";

export class HostCheckpointReplayCatalogError extends Error {
  constructor(
    readonly code: HostCheckpointReplayCatalogErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "HostCheckpointReplayCatalogError";
  }
}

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
  reason: StoredSessionCheckpointSummary["reason"];
  lifecycle: StoredSessionCheckpointSummary["lifecycle"];
  historyStatus: StoredSessionCheckpointSummary["historyStatus"];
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

export interface GuiCheckpointReplayRunProjection {
  runId: string;
  stopReason: SessionCheckpointRunReference["stopReason"];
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
  historyStatus: "complete" | "partial";
  issues: SessionCheckpointReplayIssueCode[];
  messages: SessionCheckpointMessage[];
  contextBoundaries: SessionCheckpointContextBoundary[];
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

/**
 * Host-only list/open boundary over the sealed file checkpoint store.
 *
 * The trusted Host supplies the storage directory. Renderer-facing code must
 * never supply or receive that path. The payload digest is only a stale-data
 * binding, not authorization; eventual runtime wiring must first revalidate
 * the current project grant. This catalog exposes only exact opaque checkpoint
 * bindings and a read-only projection; it has no write, delete, export,
 * resume, trajectory-resolution, approval, or provider operation.
 */
export class HostCheckpointReplayCatalog {
  private closed = false;

  private constructor(
    private readonly store: FileSessionCheckpointStore,
  ) {}

  static async open(
    storageDirectory: string,
  ): Promise<HostCheckpointReplayCatalog> {
    try {
      return new HostCheckpointReplayCatalog(
        await FileSessionCheckpointStore.open(storageDirectory),
      );
    } catch {
      throw new HostCheckpointReplayCatalogError(
        "STORE_UNAVAILABLE",
        "The Host checkpoint catalog is unavailable.",
      );
    }
  }

  async listSessions(
    projectId: string,
  ): Promise<GuiCheckpointSessionCatalogProjection> {
    this.assertOpen();
    validateIdentifier(projectId);
    try {
      const summaries = await this.store.list({ projectId });
      return {
        schemaVersion: GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION,
        projectId,
        sessions: groupLatestSessionSummaries(summaries),
        containsMessageContent: false,
        exposesStoragePaths: false,
      };
    } catch (error) {
      throw normalizeCatalogError(error);
    }
  }

  async openReplay(
    request: GuiCheckpointReplayOpenRequest,
  ): Promise<GuiCheckpointReplayProjection> {
    this.assertOpen();
    const binding = validateOpenRequest(request);
    try {
      const checkpoint = await this.store.read(binding.checkpointId);
      if (checkpoint === undefined) {
        throw new HostCheckpointReplayCatalogError(
          "SESSION_NOT_FOUND",
          "The requested checkpoint is not available.",
        );
      }
      if (
        checkpoint.projectId !== binding.projectId ||
        checkpoint.sessionId !== binding.sessionId ||
        checkpoint.integrity.payloadDigest !== binding.payloadDigest
      ) {
        throw new HostCheckpointReplayCatalogError(
          "REPLAY_BINDING_STALE",
          "The requested checkpoint binding is stale.",
        );
      }

      const result = readSessionCheckpointReplay(
        serializeSessionCheckpoint(checkpoint),
      );
      if (!result.ok) {
        throw new HostCheckpointReplayCatalogError(
          "STORE_UNAVAILABLE",
          "The Host checkpoint catalog could not validate replay evidence.",
        );
      }
      const replay = result.replay;
      return {
        schemaVersion: GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION,
        binding: { ...binding },
        createdAt: replay.createdAt,
        historyStatus: replay.historyStatus,
        issues: [...replay.issues],
        messages: structuredClone(replay.messages),
        contextBoundaries: structuredClone(replay.contextBoundaries),
        runReferences: replay.runReferences.map((reference) => ({
          runId: reference.runId,
          stopReason: reference.stopReason,
          terminalAt: reference.terminalAt,
          evidence:
            reference.evidence === "trajectory_reference"
              ? "available"
              : "unavailable",
        })),
        recovery: {
          candidateCount: replay.recoveryCandidates.length,
          executable: false,
          freshRunRequired: true,
          explicitConfirmationRequired: true,
          freshInstructionRequired: true,
          freshApprovalRequired: true,
          workspaceRevalidationRequired: true,
          grantRevalidationRequired: true,
          restoresProviderState: false,
          restoresApprovals: false,
          restoresWorkspaceGrant: false,
          replaysToolCalls: false,
        },
        diff: {
          available: false,
          reason: "not_in_checkpoint",
        },
        contentMayContainSensitiveData: true,
        mode: "read_only",
        executesModel: false,
        executesTools: false,
        mutatesWorkspace: false,
        canResume: false,
        canDelete: false,
        canExport: false,
      };
    } catch (error) {
      throw normalizeCatalogError(error);
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    try {
      await this.store.close();
      this.closed = true;
    } catch (error) {
      if (
        error instanceof FileSessionCheckpointStoreError &&
        error.committed
      ) {
        this.closed = true;
      }
      throw normalizeCatalogError(error);
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new HostCheckpointReplayCatalogError(
        "CATALOG_CLOSED",
        "The Host checkpoint catalog is closed.",
      );
    }
  }
}

function groupLatestSessionSummaries(
  summaries: readonly StoredSessionCheckpointSummary[],
): GuiCheckpointSessionSummary[] {
  const sessions = new Map<string, GuiCheckpointSessionSummary>();
  for (const summary of summaries) {
    const known = sessions.get(summary.sessionId);
    if (known) {
      known.availableCheckpointCount += 1;
      continue;
    }
    sessions.set(summary.sessionId, {
      binding: {
        projectId: summary.projectId,
        sessionId: summary.sessionId,
        checkpointId: summary.checkpointId,
        payloadDigest: summary.payloadDigest,
      },
      sequence: summary.sequence,
      createdAt: summary.createdAt,
      reason: summary.reason,
      lifecycle: summary.lifecycle,
      historyStatus: summary.historyStatus,
      availableCheckpointCount: 1,
    });
  }
  return [...sessions.values()];
}

function validateOpenRequest(
  request: GuiCheckpointReplayOpenRequest,
): GuiCheckpointReplayBinding {
  if (!isRecord(request)) {
    invalidRequest();
  }
  const keys = Object.keys(request).sort();
  const expected = [
    "checkpointId",
    "payloadDigest",
    "projectId",
    "sessionId",
  ];
  if (
    keys.length !== expected.length ||
    !keys.every((key, index) => key === expected[index])
  ) {
    invalidRequest();
  }
  validateIdentifier(request.projectId);
  validateIdentifier(request.sessionId);
  validateIdentifier(request.checkpointId);
  if (
    typeof request.payloadDigest !== "string" ||
    !SHA256_PATTERN.test(request.payloadDigest)
  ) {
    invalidRequest();
  }
  return {
    projectId: request.projectId,
    sessionId: request.sessionId,
    checkpointId: request.checkpointId,
    payloadDigest: request.payloadDigest,
  };
}

function validateIdentifier(value: unknown): asserts value is string {
  if (typeof value !== "string" || !IDENTIFIER_PATTERN.test(value)) {
    invalidRequest();
  }
}

function invalidRequest(): never {
  throw new HostCheckpointReplayCatalogError(
    "INVALID_REQUEST",
    "The checkpoint replay request is invalid.",
  );
}

function normalizeCatalogError(
  error: unknown,
): HostCheckpointReplayCatalogError {
  if (error instanceof HostCheckpointReplayCatalogError) {
    return error;
  }
  if (
    error instanceof FileSessionCheckpointStoreError &&
    error.code === "STORE_CLOSED"
  ) {
    return new HostCheckpointReplayCatalogError(
      "CATALOG_CLOSED",
      "The Host checkpoint catalog is closed.",
    );
  }
  return new HostCheckpointReplayCatalogError(
    "STORE_UNAVAILABLE",
    "The Host checkpoint catalog is unavailable.",
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
