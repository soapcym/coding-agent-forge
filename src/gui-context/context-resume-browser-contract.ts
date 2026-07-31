export const GUI_CONTEXT_RESUME_SCHEMA_VERSION = 1 as const;

export const GUI_CONTEXT_RESUME_LIMITS = {
  maxEnvelopeBytes: 600 * 1024,
  maxInstructionBytes: 64 * 1024,
  maxCandidates: 20,
  maxMessageBytes: 1_000,
} as const;

const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

export interface GuiContextResumeProjectBinding {
  projectId: string;
  grantId: string;
}

export interface GuiRecoveryCandidate {
  projectId: string;
  sessionId: string;
  checkpointId: string;
  payloadDigest: string;
  candidateId: string;
  sourceRunId: string;
  createdAt: string;
  executionState: "blocked";
  requiresNewRun: true;
  requiresUserConfirmation: true;
  requiresFreshInstruction: true;
  requiresFreshApproval: true;
  requiresWorkspaceRevalidation: true;
  requiresGrantRevalidation: true;
  replaysToolCalls: false;
}

export interface GuiSharedSettingsSnapshot {
  settings: {
    schemaVersion: 1;
    revision: number;
    updatedAt: string;
    values: {
      contextMaxMessages: number;
      contextMaxBytes: number;
      checkpointOnTerminal: boolean;
    };
  };
  issue:
    | "none"
    | "corrupt_defaulted"
    | "migrated_v0"
    | "migration_required";
  writable: boolean;
}

export type GuiSharedSettingsPatch = Partial<
  GuiSharedSettingsSnapshot["settings"]["values"]
>;

export type GuiContextResumeCommand =
  | {
      schemaVersion: 1;
      requestId: string;
      command: "get_shared_settings";
    }
  | {
      schemaVersion: 1;
      requestId: string;
      command: "update_shared_settings";
      expectedRevision: number;
      patch: GuiSharedSettingsPatch;
    }
  | {
      schemaVersion: 1;
      requestId: string;
      command: "list_recovery_candidates";
      projectId: string;
      grantId: string;
    }
  | {
      schemaVersion: 1;
      requestId: string;
      command: "resume_checkpoint";
      projectId: string;
      grantId: string;
      sessionId: string;
      checkpointId: string;
      payloadDigest: string;
      candidateId: string;
      sourceRunId: string;
      instruction: string;
      confirmed: true;
    }
  | {
      schemaVersion: 1;
      requestId: string;
      command: "delete_session";
      projectId: string;
      grantId: string;
      sessionId: string;
      confirmed: true;
    };

export type GuiContextResumeResponseData =
  | {
      kind: "shared_settings";
      snapshot: GuiSharedSettingsSnapshot;
    }
  | {
      kind: "recovery_candidates";
      candidates: GuiRecoveryCandidate[];
    }
  | {
      kind: "resume_completed";
      projectId: string;
      sessionId: string;
      checkpointId: string;
      sourceRunId: string;
      runId: string;
      stopReason:
        | "completed"
        | "max_steps"
        | "failed"
        | "cancelled";
      replaysToolCalls: false;
      restoredProviderState: false;
      restoredApprovals: false;
      restoredWorkspaceGrant: false;
    }
  | {
      kind: "session_deleted";
      projectId: string;
      sessionId: string;
      deletedCheckpoints: number;
    };

export type GuiContextResumeErrorCode =
  | "INVALID_REQUEST"
  | "GRANT_REVALIDATION_FAILED"
  | "CHECKPOINT_NOT_FOUND"
  | "RECOVERY_STALE"
  | "CONTEXT_BUDGET_EXCEEDED"
  | "SESSION_BUSY"
  | "DELETE_PARTIAL"
  | "SETTINGS_ERROR"
  | "CORE_FAILURE";

export type GuiContextResumeResponse =
  | {
      schemaVersion: 1;
      requestId: string;
      ok: true;
      data: GuiContextResumeResponseData;
    }
  | {
      schemaVersion: 1;
      requestId: string;
      ok: false;
      error: {
        code: GuiContextResumeErrorCode;
        message: string;
        details?: {
          committed: boolean;
          deletedCheckpoints: number;
        };
      };
    };

export class GuiContextResumeContractError extends Error {
  constructor(
    readonly code:
      | "INVALID_REQUEST"
      | "UNKNOWN_SCHEMA"
      | "BINDING_MISMATCH",
    message: string,
  ) {
    super(message);
    this.name = "GuiContextResumeContractError";
  }
}

export function validateGuiContextResumeProject(
  value: GuiContextResumeProjectBinding,
): GuiContextResumeProjectBinding {
  return {
    projectId: identifier(value.projectId),
    grantId: identifier(value.grantId),
  };
}

export function validateGuiContextResumeIdentifier(
  value: unknown,
): string {
  return identifier(value);
}

export function validateGuiRecoveryCandidate(
  value: GuiRecoveryCandidate,
): GuiRecoveryCandidate {
  const object = record(value);
  exact(object, [
    "projectId",
    "sessionId",
    "checkpointId",
    "payloadDigest",
    "candidateId",
    "sourceRunId",
    "createdAt",
    "executionState",
    "requiresNewRun",
    "requiresUserConfirmation",
    "requiresFreshInstruction",
    "requiresFreshApproval",
    "requiresWorkspaceRevalidation",
    "requiresGrantRevalidation",
    "replaysToolCalls",
  ]);
  if (
    typeof object.payloadDigest !== "string" ||
    !SHA256_PATTERN.test(object.payloadDigest) ||
    object.executionState !== "blocked" ||
    object.requiresNewRun !== true ||
    object.requiresUserConfirmation !== true ||
    object.requiresFreshInstruction !== true ||
    object.requiresFreshApproval !== true ||
    object.requiresWorkspaceRevalidation !== true ||
    object.requiresGrantRevalidation !== true ||
    object.replaysToolCalls !== false
  ) {
    invalid("Recovery candidate authority flags are invalid.");
  }
  return {
    projectId: identifier(object.projectId),
    sessionId: identifier(object.sessionId),
    checkpointId: identifier(object.checkpointId),
    payloadDigest: object.payloadDigest,
    candidateId: identifier(object.candidateId),
    sourceRunId: identifier(object.sourceRunId),
    createdAt: timestamp(object.createdAt),
    executionState: "blocked",
    requiresNewRun: true,
    requiresUserConfirmation: true,
    requiresFreshInstruction: true,
    requiresFreshApproval: true,
    requiresWorkspaceRevalidation: true,
    requiresGrantRevalidation: true,
    replaysToolCalls: false,
  };
}

export function decodeGuiContextResumeResponseJson(
  json: string,
  expectedRequestId: string,
  command: GuiContextResumeCommand,
): GuiContextResumeResponse {
  if (
    new TextEncoder().encode(json).byteLength >
    GUI_CONTEXT_RESUME_LIMITS.maxEnvelopeBytes
  ) {
    unknownSchema("Context/Resume response exceeds its limit.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json) as unknown;
  } catch {
    unknownSchema("Context/Resume response is not valid JSON.");
  }
  const envelope = record(parsed);
  if (
    envelope.schemaVersion !== GUI_CONTEXT_RESUME_SCHEMA_VERSION ||
    envelope.requestId !== expectedRequestId ||
    typeof envelope.ok !== "boolean"
  ) {
    bindingMismatch("Context/Resume response binding is invalid.");
  }
  if (envelope.ok === false) {
    exact(envelope, ["schemaVersion", "requestId", "ok", "error"]);
    return {
      schemaVersion: 1,
      requestId: expectedRequestId,
      ok: false,
      error: decodeError(envelope.error),
    };
  }
  exact(envelope, ["schemaVersion", "requestId", "ok", "data"]);
  return {
    schemaVersion: 1,
    requestId: expectedRequestId,
    ok: true,
    data: decodeData(envelope.data, command),
  };
}

function decodeData(
  value: unknown,
  command: GuiContextResumeCommand,
): GuiContextResumeResponseData {
  const object = record(value);
  if (typeof object.kind !== "string") {
    unknownSchema("Context/Resume response kind is invalid.");
  }
  switch (command.command) {
    case "get_shared_settings":
    case "update_shared_settings":
      if (object.kind !== "shared_settings") {
        bindingMismatch("Settings response kind does not match.");
      }
      exact(object, ["kind", "snapshot"]);
      return {
        kind: "shared_settings",
        snapshot: decodeSettings(object.snapshot),
      };
    case "list_recovery_candidates": {
      if (object.kind !== "recovery_candidates") {
        bindingMismatch("Recovery-list response kind does not match.");
      }
      exact(object, ["kind", "candidates"]);
      if (
        !Array.isArray(object.candidates) ||
        object.candidates.length >
          GUI_CONTEXT_RESUME_LIMITS.maxCandidates
      ) {
        unknownSchema("Recovery candidate list is invalid.");
      }
      const candidates = object.candidates.map((candidate) =>
        validateGuiRecoveryCandidate(candidate as GuiRecoveryCandidate),
      );
      if (
        candidates.some(
          (candidate) =>
            candidate.projectId !== command.projectId,
        )
      ) {
        bindingMismatch("Recovery candidate project does not match.");
      }
      return { kind: "recovery_candidates", candidates };
    }
    case "resume_checkpoint": {
      if (object.kind !== "resume_completed") {
        bindingMismatch("Resume response kind does not match.");
      }
      exact(object, [
        "kind",
        "projectId",
        "sessionId",
        "checkpointId",
        "sourceRunId",
        "runId",
        "stopReason",
        "replaysToolCalls",
        "restoredProviderState",
        "restoredApprovals",
        "restoredWorkspaceGrant",
      ]);
      if (
        object.projectId !== command.projectId ||
        object.sessionId !== command.sessionId ||
        object.checkpointId !== command.checkpointId ||
        object.sourceRunId !== command.sourceRunId ||
        object.replaysToolCalls !== false ||
        object.restoredProviderState !== false ||
        object.restoredApprovals !== false ||
        object.restoredWorkspaceGrant !== false ||
        !["completed", "max_steps", "failed", "cancelled"].includes(
          String(object.stopReason),
        )
      ) {
        bindingMismatch("Resume result does not match the intent.");
      }
      const runId = identifier(object.runId);
      if (runId === command.sourceRunId) {
        bindingMismatch("Resume did not allocate a fresh run.");
      }
      return {
        kind: "resume_completed",
        projectId: command.projectId,
        sessionId: command.sessionId,
        checkpointId: command.checkpointId,
        sourceRunId: command.sourceRunId,
        runId,
        stopReason: object.stopReason as
          | "completed"
          | "max_steps"
          | "failed"
          | "cancelled",
        replaysToolCalls: false,
        restoredProviderState: false,
        restoredApprovals: false,
        restoredWorkspaceGrant: false,
      };
    }
    case "delete_session":
      if (object.kind !== "session_deleted") {
        bindingMismatch("Delete response kind does not match.");
      }
      exact(object, [
        "kind",
        "projectId",
        "sessionId",
        "deletedCheckpoints",
      ]);
      if (
        object.projectId !== command.projectId ||
        object.sessionId !== command.sessionId
      ) {
        bindingMismatch("Deleted session binding does not match.");
      }
      return {
        kind: "session_deleted",
        projectId: command.projectId,
        sessionId: command.sessionId,
        deletedCheckpoints: safeInteger(
          object.deletedCheckpoints,
          0,
          1_000,
        ),
      };
  }
}

function decodeSettings(value: unknown): GuiSharedSettingsSnapshot {
  const snapshot = record(value);
  exact(snapshot, ["settings", "issue", "writable"]);
  const settings = record(snapshot.settings);
  exact(settings, [
    "schemaVersion",
    "revision",
    "updatedAt",
    "values",
  ]);
  const values = record(settings.values);
  exact(values, [
    "contextMaxMessages",
    "contextMaxBytes",
    "checkpointOnTerminal",
  ]);
  if (
    settings.schemaVersion !== 1 ||
    ![
      "none",
      "corrupt_defaulted",
      "migrated_v0",
      "migration_required",
    ].includes(String(snapshot.issue)) ||
    typeof snapshot.writable !== "boolean" ||
    typeof values.checkpointOnTerminal !== "boolean"
  ) {
    unknownSchema("Shared settings snapshot is invalid.");
  }
  return {
    settings: {
      schemaVersion: 1,
      revision: safeInteger(
        settings.revision,
        0,
        Number.MAX_SAFE_INTEGER,
      ),
      updatedAt: timestamp(settings.updatedAt),
      values: {
        contextMaxMessages: safeInteger(
          values.contextMaxMessages,
          8,
          128,
        ),
        contextMaxBytes: safeInteger(
          values.contextMaxBytes,
          16 * 1024,
          256 * 1024,
        ),
        checkpointOnTerminal:
          values.checkpointOnTerminal,
      },
    },
    issue: snapshot.issue as GuiSharedSettingsSnapshot["issue"],
    writable: snapshot.writable,
  };
}

function decodeError(
  value: unknown,
): Extract<GuiContextResumeResponse, { ok: false }>["error"] {
  const error = record(value);
  const keys = Object.keys(error).sort();
  const base = ["code", "message"];
  const withDetails = [...base, "details"].sort();
  if (
    !sameKeys(keys, base.sort()) &&
    !sameKeys(keys, withDetails)
  ) {
    unknownSchema("Context/Resume error fields are invalid.");
  }
  const codes: GuiContextResumeErrorCode[] = [
    "INVALID_REQUEST",
    "GRANT_REVALIDATION_FAILED",
    "CHECKPOINT_NOT_FOUND",
    "RECOVERY_STALE",
    "CONTEXT_BUDGET_EXCEEDED",
    "SESSION_BUSY",
    "DELETE_PARTIAL",
    "SETTINGS_ERROR",
    "CORE_FAILURE",
  ];
  if (
    !codes.includes(error.code as GuiContextResumeErrorCode) ||
    typeof error.message !== "string" ||
    new TextEncoder().encode(error.message).byteLength >
      GUI_CONTEXT_RESUME_LIMITS.maxMessageBytes
  ) {
    unknownSchema("Context/Resume error is invalid.");
  }
  if (
    (error.details !== undefined) !==
    (error.code === "DELETE_PARTIAL")
  ) {
    unknownSchema("Context/Resume error details are invalid.");
  }
  return {
    code: error.code as GuiContextResumeErrorCode,
    message: error.message,
    ...(error.details === undefined
      ? {}
      : { details: decodeDeleteDetails(error.details) }),
  };
}

function decodeDeleteDetails(value: unknown): {
  committed: boolean;
  deletedCheckpoints: number;
} {
  const details = record(value);
  exact(details, ["committed", "deletedCheckpoints"]);
  if (typeof details.committed !== "boolean") {
    unknownSchema("Delete details are invalid.");
  }
  return {
    committed: details.committed,
    deletedCheckpoints: safeInteger(
      details.deletedCheckpoints,
      0,
      1_000,
    ),
  };
}

function record(value: unknown): Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    unknownSchema("Expected an exact plain object.");
  }
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      typeof key !== "string" ||
      descriptor === undefined ||
      !descriptor.enumerable ||
      !("value" in descriptor)
    ) {
      unknownSchema("Object fields must be enumerable data.");
    }
  }
  return value as Record<string, unknown>;
}

function exact(
  value: Record<string, unknown>,
  expected: readonly string[],
): void {
  if (
    !sameKeys(
      Object.keys(value).sort(),
      [...expected].sort(),
    )
  ) {
    unknownSchema("Object fields do not match the schema.");
  }
}

function sameKeys(
  actual: readonly string[],
  expected: readonly string[],
): boolean {
  return (
    actual.length === expected.length &&
    actual.every((key, index) => key === expected[index])
  );
}

function identifier(value: unknown): string {
  if (
    typeof value !== "string" ||
    !IDENTIFIER_PATTERN.test(value)
  ) {
    invalid("Opaque identifier is invalid.");
  }
  return value;
}

function timestamp(value: unknown): string {
  if (
    typeof value !== "string" ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  ) {
    unknownSchema("Timestamp is invalid.");
  }
  return value;
}

function safeInteger(
  value: unknown,
  minimum: number,
  maximum: number,
): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < minimum ||
    (value as number) > maximum
  ) {
    unknownSchema("Integer is invalid.");
  }
  return value as number;
}

function invalid(message: string): never {
  throw new GuiContextResumeContractError(
    "INVALID_REQUEST",
    message,
  );
}

function unknownSchema(message: string): never {
  throw new GuiContextResumeContractError(
    "UNKNOWN_SCHEMA",
    message,
  );
}

function bindingMismatch(message: string): never {
  throw new GuiContextResumeContractError(
    "BINDING_MISMATCH",
    message,
  );
}
