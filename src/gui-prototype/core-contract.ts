/**
 * G1B/G2 renderer/Core-host wire contract.
 *
 * The renderer receives opaque identifiers and bounded display data only. A
 * filesystem path is intentionally absent from every renderer request and
 * response. G2 adds only bounded session/timeline/retry metadata to schema v1;
 * unknown versions, commands, event types, and extra fields fail closed at the
 * decoder boundary.
 */
import type {
  VerificationPlanProjection,
  VerificationResultProjection,
} from "../verification/contracts.js";
import type { ProjectContextProjection } from "../context/project-context-projection.js";
import type { PlanProjection } from "../planning/contracts.js";
import type { SkillProjection } from "../skills/projection.js";

export const GUI_CORE_SCHEMA_VERSION = 1 as const;

export const GUI_CORE_LIMITS = {
  maxRequestIdLength: 128,
  maxIdentifierLength: 128,
  maxDisplayNameLength: 100,
  maxTaskBytes: 16 * 1024,
  maxEventTextBytes: 32 * 1024,
  maxEventsPerPoll: 200,
  maxProjects: 50,
  maxSessionsPerProject: 20,
} as const;

export type GuiCoreErrorCode =
  | "INVALID_REQUEST"
  | "UNKNOWN_SCHEMA"
  | "UNKNOWN_COMMAND"
  | "PROJECT_NOT_FOUND"
  | "GRANT_NOT_FOUND"
  | "GRANT_REVOKED"
  | "GRANT_INVALID"
  | "DIRECTORY_PICKER_CANCELLED"
  | "DIRECTORY_PICKER_UNAVAILABLE"
  | "SESSION_NOT_FOUND"
  | "SESSION_BUSY"
  | "RUN_NOT_FOUND"
  | "RETRY_NOT_ALLOWED"
  | "STALE_RUN"
  | "RESET_CONFIRMATION_REQUIRED"
  | "EVENT_GAP"
  | "HOST_UNAVAILABLE"
  | "LIVE_PROVIDER_UNAVAILABLE"
  | "HOST_INTERNAL_ERROR";

export interface GuiProject {
  projectId: string;
  grantId: string;
  displayName: string;
  authorization: "granted";
}

export type GuiSessionStatus = "idle" | "running";
export type GuiProviderMode =
  | "offline_fake"
  | "deepseek_live"
  | "minimax_live";
export type GuiTaskState =
  | "running"
  | "waiting_approval"
  | "verifying"
  | "cancelling"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "blocked";

export interface GuiSession {
  sessionId: string;
  status: GuiSessionStatus;
  providerMode?: GuiProviderMode;
  taskState?: GuiTaskState;
  currentRunId?: string;
  createdAt?: string;
  lastActivityAt?: string;
  lastRun?: GuiRunSummary;
}

export type GuiRunStopReason =
  | "completed"
  | "max_steps"
  | "failed"
  | "cancelled";

export interface GuiEvidenceSummary {
  runRef: string;
  trajectoryStatus: "not_exposed";
  workspaceDiffStatus: "not_exposed";
  evidenceIncomplete: boolean;
}

export interface GuiRunSummary {
  runId: string;
  state: Exclude<
    GuiTaskState,
    "running" | "waiting_approval" | "verifying" | "cancelling"
  >;
  stopReason: GuiRunStopReason;
  errorCode?: string;
  sourceRunId?: string;
  evidence: GuiEvidenceSummary;
}

export interface GuiProjectSnapshot extends GuiProject {
  selected: boolean;
  session?: GuiSession;
  sessions?: GuiSession[];
  selectedSessionId?: string;
}

export interface GuiSnapshot {
  projects: GuiProjectSnapshot[];
  selectedProjectId?: string;
  provider?: {
    mode: GuiProviderMode;
    configuration: "ready" | "unavailable";
    displayName:
      | "Offline FakeModel"
      | "DeepSeek V4 Flash live"
      | "MiniMax live";
    networkRequests: boolean;
    credentialsExposedToRenderer: false;
    liveSessionsPersisted: false;
  };
}

interface GuiCommandBase {
  schemaVersion: typeof GUI_CORE_SCHEMA_VERSION;
  requestId: string;
}

export type GuiCoreCommand =
  | (GuiCommandBase & { command: "get_snapshot" })
  | (GuiCommandBase & { command: "request_project_grant" })
  | (GuiCommandBase & {
      command: "select_project";
      projectId: string;
      grantId: string;
    })
  | (GuiCommandBase & {
      command: "create_session";
      projectId: string;
      grantId: string;
    })
  | (GuiCommandBase & {
      command: "select_session";
      projectId: string;
      grantId: string;
      sessionId: string;
    })
  | (GuiCommandBase & {
      command: "reset_session";
      projectId: string;
      grantId: string;
      sessionId: string;
      confirmed: true;
    })
  | (GuiCommandBase & {
      command: "submit_task";
      projectId: string;
      grantId: string;
      sessionId: string;
      task: string;
    })
  | (GuiCommandBase & {
      command: "cancel_run";
      projectId: string;
      grantId: string;
      sessionId: string;
      runId: string;
    })
  | (GuiCommandBase & {
      command: "retry_task";
      projectId: string;
      grantId: string;
      sessionId: string;
      sourceRunId: string;
      confirmed: true;
    })
  | (GuiCommandBase & {
      command: "poll_events";
      projectId: string;
      grantId: string;
      sessionId: string;
      afterSequence: number;
    })
  | (GuiCommandBase & {
      command: "sync_events";
      projectId: string;
      grantId: string;
      sessionId: string;
      beforeSequence?: number;
    });

export type GuiCoreResponseData =
  | { kind: "snapshot"; snapshot: GuiSnapshot }
  | { kind: "project_granted"; project: GuiProject }
  | { kind: "project_selected"; projectId: string }
  | { kind: "session_created"; projectId: string; session: GuiSession }
  | {
      kind: "session_selected";
      projectId: string;
      sessionId: string;
    }
  | {
      kind: "session_reset";
      projectId: string;
      previousSessionId: string;
      session: GuiSession;
      previousEvidenceRetained: true;
    }
  | {
      kind: "task_accepted";
      projectId: string;
      sessionId: string;
      runId: string;
    }
  | {
      kind: "cancel_requested";
      projectId: string;
      sessionId: string;
      runId: string;
    }
  | {
      kind: "task_retried";
      projectId: string;
      sessionId: string;
      sourceRunId: string;
      runId: string;
      replaysToolCalls: false;
      requiresRevalidation: true;
      requiresFreshApproval: true;
    }
  | {
      kind: "events";
      projectId: string;
      sessionId: string;
      events: GuiEventEnvelope[];
    }
  | {
      kind: "event_page";
      projectId: string;
      sessionId: string;
      events: GuiEventEnvelope[];
      page: {
        retainedFirstSequence: number;
        latestSequence: number;
        hasOlder: boolean;
        historyComplete: boolean;
      };
    };

export type GuiCoreResponse =
  | {
      schemaVersion: typeof GUI_CORE_SCHEMA_VERSION;
      requestId: string;
      ok: true;
      data: GuiCoreResponseData;
    }
  | {
      schemaVersion: typeof GUI_CORE_SCHEMA_VERSION;
      requestId: string;
      ok: false;
      error: {
        code: GuiCoreErrorCode;
        message: string;
      };
    };

interface GuiEventBase {
  schemaVersion: typeof GUI_CORE_SCHEMA_VERSION;
  sessionId: string;
  runId: string;
  sequence: number;
  timestamp: string;
}

export type GuiEventEnvelope =
  | (GuiEventBase & {
      type: "user_message";
      text: string;
      retryOfRunId?: string;
    })
  | (GuiEventBase & {
      type: "run_started";
      contextMessageCount: number;
      recoveryFromRunId?: string;
      retryFromRunId?: string;
    })
  | (GuiEventBase & {
      type: "task_state_changed";
      state: GuiTaskState;
      previousState?: GuiTaskState;
      reason: string;
    })
  | (GuiEventBase & {
      type: "context_boundary";
      reason: string;
      droppedMessages: number;
      droppedTurns: number;
      retainedMessages: number;
      estimatedBytes: number;
    })
  | (GuiEventBase & {
      type: "project_context_ready";
      context: ProjectContextProjection;
    })
  | (GuiEventBase & {
      type: "skill_context_ready";
      skills: SkillProjection;
    })
  | (GuiEventBase & {
      type: "model_requested";
      step: number;
      messageCount: number;
      toolCount: number;
    })
  | (GuiEventBase & {
      type: "model_responded";
      step: number;
      toolCallCount: number;
      inputTokens?: number;
      outputTokens?: number;
    })
  | (GuiEventBase & {
      type: "assistant_text";
      step: number;
      text: string;
      truncated: boolean;
      redacted: boolean;
    })
  | (GuiEventBase & {
      type: "tool_requested";
      step: number;
      toolCallId: string;
      toolName: string;
      summary?: string;
    })
  | (GuiEventBase & {
      type: "tool_result";
      step: number;
      toolCallId: string;
      toolName: string;
      ok: boolean;
      errorCode?: string;
      durationMs?: number;
      summary?: string;
    })
  | (GuiEventBase & {
      type: "approval_requested";
      step: number;
      toolCallId: string;
      toolName: string;
      requestId: string;
      summary: string;
      reason: string;
    })
  | (GuiEventBase & {
      type: "approval_resolved";
      step: number;
      toolCallId: string;
      toolName: string;
      requestId: string;
      decision: "approved" | "denied";
      reason: string;
    })
  | (GuiEventBase & {
      type: "verification_planned";
      verification: VerificationPlanProjection;
    })
  | (GuiEventBase & {
      type: "verification_result";
      verification: VerificationResultProjection;
    })
  | (GuiEventBase & {
      type: "plan_updated";
      plan: PlanProjection;
    })
  | (GuiEventBase & {
      type: "run_completed";
      stopReason: "completed";
      steps: number;
      inputTokens?: number;
      outputTokens?: number;
      evidence?: GuiEvidenceSummary;
    })
  | (GuiEventBase & {
      type: "run_stopped";
      stopReason: "max_steps";
      steps: number;
      inputTokens?: number;
      outputTokens?: number;
      evidence?: GuiEvidenceSummary;
    })
  | (GuiEventBase & {
      type: "run_failed";
      errorCode:
        | "AGENT_RUN_FAILED"
        | "CONTEXT_BUDGET_EXCEEDED"
        | "VERIFICATION_BLOCKED";
      stopReason?: "failed";
      evidence?: GuiEvidenceSummary;
    })
  | (GuiEventBase & {
      type: "run_cancelled";
      steps: number;
      stopReason?: "cancelled";
      evidence?: GuiEvidenceSummary;
    })
  | (GuiEventBase & {
      type: "recovery_available";
      sourceRunId: string;
      stopReason: "cancelled";
      requiresConfirmation: true;
      requiresFreshApproval: true;
      requiresRevalidation: true;
      stateMayHaveChanged: true;
      replaysToolCalls: false;
    });

type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: RecordValue,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set([...required, ...optional]);
  return (
    required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => allowed.has(key))
  );
}

function isIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)
  );
}

function isBoundedString(
  value: unknown,
  maxLength: number,
  allowEmpty = false,
): value is string {
  return (
    typeof value === "string" &&
    value.length <= maxLength &&
    (allowEmpty || value.length > 0)
  );
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isTask(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    new TextEncoder().encode(value).byteLength <= GUI_CORE_LIMITS.maxTaskBytes
  );
}

export class GuiContractDecodeError extends Error {
  constructor(
    readonly code:
      | "INVALID_REQUEST"
      | "UNKNOWN_SCHEMA"
      | "UNKNOWN_COMMAND",
    message: string,
  ) {
    super(message);
    this.name = "GuiContractDecodeError";
  }
}

export function decodeGuiCoreCommand(raw: unknown): GuiCoreCommand {
  if (!isRecord(raw)) {
    throw new GuiContractDecodeError(
      "INVALID_REQUEST",
      "GUI Core request must be an object.",
    );
  }
  if (raw.schemaVersion !== GUI_CORE_SCHEMA_VERSION) {
    throw new GuiContractDecodeError(
      "UNKNOWN_SCHEMA",
      "Unsupported GUI Core schema version.",
    );
  }
  if (
    !isIdentifier(raw.requestId) ||
    !isBoundedString(raw.command, 64)
  ) {
    throw new GuiContractDecodeError(
      "INVALID_REQUEST",
      "GUI Core request identifier or command is invalid.",
    );
  }

  const base = ["schemaVersion", "requestId", "command"];
  switch (raw.command) {
    case "get_snapshot":
    case "request_project_grant":
      if (hasExactKeys(raw, base)) {
        return raw as unknown as GuiCoreCommand;
      }
      break;
    case "select_project":
    case "create_session":
      if (
        hasExactKeys(raw, [...base, "projectId", "grantId"]) &&
        isIdentifier(raw.projectId) &&
        isIdentifier(raw.grantId)
      ) {
        return raw as unknown as GuiCoreCommand;
      }
      break;
    case "select_session":
      if (
        hasExactKeys(raw, [
          ...base,
          "projectId",
          "grantId",
          "sessionId",
        ]) &&
        isIdentifier(raw.projectId) &&
        isIdentifier(raw.grantId) &&
        isIdentifier(raw.sessionId)
      ) {
        return raw as unknown as GuiCoreCommand;
      }
      break;
    case "reset_session":
      if (
        hasExactKeys(raw, [
          ...base,
          "projectId",
          "grantId",
          "sessionId",
          "confirmed",
        ]) &&
        isIdentifier(raw.projectId) &&
        isIdentifier(raw.grantId) &&
        isIdentifier(raw.sessionId) &&
        raw.confirmed === true
      ) {
        return raw as unknown as GuiCoreCommand;
      }
      break;
    case "submit_task":
      if (
        hasExactKeys(raw, [
          ...base,
          "projectId",
          "grantId",
          "sessionId",
          "task",
        ]) &&
        isIdentifier(raw.projectId) &&
        isIdentifier(raw.grantId) &&
        isIdentifier(raw.sessionId) &&
        isTask(raw.task)
      ) {
        return raw as unknown as GuiCoreCommand;
      }
      break;
    case "cancel_run":
      if (
        hasExactKeys(raw, [
          ...base,
          "projectId",
          "grantId",
          "sessionId",
          "runId",
        ]) &&
        isIdentifier(raw.projectId) &&
        isIdentifier(raw.grantId) &&
        isIdentifier(raw.sessionId) &&
        isIdentifier(raw.runId)
      ) {
        return raw as unknown as GuiCoreCommand;
      }
      break;
    case "retry_task":
      if (
        hasExactKeys(raw, [
          ...base,
          "projectId",
          "grantId",
          "sessionId",
          "sourceRunId",
          "confirmed",
        ]) &&
        isIdentifier(raw.projectId) &&
        isIdentifier(raw.grantId) &&
        isIdentifier(raw.sessionId) &&
        isIdentifier(raw.sourceRunId) &&
        raw.confirmed === true
      ) {
        return raw as unknown as GuiCoreCommand;
      }
      break;
    case "poll_events":
      if (
        hasExactKeys(raw, [
          ...base,
          "projectId",
          "grantId",
          "sessionId",
          "afterSequence",
        ]) &&
        isIdentifier(raw.projectId) &&
        isIdentifier(raw.grantId) &&
        isIdentifier(raw.sessionId) &&
        Number.isSafeInteger(raw.afterSequence) &&
        (raw.afterSequence as number) >= -1
      ) {
        return raw as unknown as GuiCoreCommand;
      }
      break;
    case "sync_events":
      if (
        hasExactKeys(
          raw,
          [...base, "projectId", "grantId", "sessionId"],
          ["beforeSequence"],
        ) &&
        isIdentifier(raw.projectId) &&
        isIdentifier(raw.grantId) &&
        isIdentifier(raw.sessionId) &&
        (raw.beforeSequence === undefined ||
          isNonNegativeInteger(raw.beforeSequence))
      ) {
        return raw as unknown as GuiCoreCommand;
      }
      break;
    default:
      throw new GuiContractDecodeError(
        "UNKNOWN_COMMAND",
        "Unknown GUI Core command.",
      );
  }
  throw new GuiContractDecodeError(
    "INVALID_REQUEST",
    "GUI Core request contains missing, invalid, or extra fields.",
  );
}

export function decodeGuiCoreResponse(raw: unknown): GuiCoreResponse {
  if (
    !isRecord(raw) ||
    raw.schemaVersion !== GUI_CORE_SCHEMA_VERSION ||
    !isIdentifier(raw.requestId) ||
    typeof raw.ok !== "boolean"
  ) {
    throw new Error("Invalid or unsupported GUI Core response.");
  }
  if (raw.ok === false) {
    if (
      !hasExactKeys(raw, ["schemaVersion", "requestId", "ok", "error"]) ||
      !isRecord(raw.error) ||
      !hasExactKeys(raw.error, ["code", "message"]) ||
      !GUI_CORE_ERROR_CODES.includes(
        raw.error.code as GuiCoreErrorCode,
      ) ||
      !isBoundedString(raw.error.message, 1_000)
    ) {
      throw new Error("Invalid GUI Core error response.");
    }
    return raw as unknown as GuiCoreResponse;
  }
  if (
    !hasExactKeys(raw, ["schemaVersion", "requestId", "ok", "data"]) ||
    !isRecord(raw.data) ||
    !isBoundedString(raw.data.kind, 64)
  ) {
    throw new Error("Invalid GUI Core success response.");
  }
  validateResponseData(raw.data);
  return raw as unknown as GuiCoreResponse;
}

const GUI_CORE_ERROR_CODES: readonly GuiCoreErrorCode[] = [
  "INVALID_REQUEST",
  "UNKNOWN_SCHEMA",
  "UNKNOWN_COMMAND",
  "PROJECT_NOT_FOUND",
  "GRANT_NOT_FOUND",
  "GRANT_REVOKED",
  "GRANT_INVALID",
  "DIRECTORY_PICKER_CANCELLED",
  "DIRECTORY_PICKER_UNAVAILABLE",
  "SESSION_NOT_FOUND",
  "SESSION_BUSY",
  "RUN_NOT_FOUND",
  "RETRY_NOT_ALLOWED",
  "STALE_RUN",
  "RESET_CONFIRMATION_REQUIRED",
  "EVENT_GAP",
  "HOST_UNAVAILABLE",
  "HOST_INTERNAL_ERROR",
];

function validateResponseData(data: RecordValue): void {
  switch (data.kind) {
    case "snapshot":
      if (
        !hasExactKeys(data, ["kind", "snapshot"]) ||
        !isSnapshot(data.snapshot)
      ) {
        throw new Error("Invalid GUI snapshot response.");
      }
      return;
    case "project_granted":
      if (
        !hasExactKeys(data, ["kind", "project"]) ||
        !isProject(data.project)
      ) {
        throw new Error("Invalid GUI project response.");
      }
      return;
    case "project_selected":
      if (
        !hasExactKeys(data, ["kind", "projectId"]) ||
        !isIdentifier(data.projectId)
      ) {
        throw new Error("Invalid GUI project selection response.");
      }
      return;
    case "session_created":
      if (
        !hasExactKeys(data, ["kind", "projectId", "session"]) ||
        !isIdentifier(data.projectId) ||
        !isSession(data.session)
      ) {
        throw new Error("Invalid GUI session response.");
      }
      return;
    case "session_selected":
      if (
        !hasExactKeys(data, ["kind", "projectId", "sessionId"]) ||
        !isIdentifier(data.projectId) ||
        !isIdentifier(data.sessionId)
      ) {
        throw new Error("Invalid GUI session selection response.");
      }
      return;
    case "session_reset":
      if (
        !hasExactKeys(data, [
          "kind",
          "projectId",
          "previousSessionId",
          "session",
          "previousEvidenceRetained",
        ]) ||
        !isIdentifier(data.projectId) ||
        !isIdentifier(data.previousSessionId) ||
        !isSession(data.session) ||
        data.previousEvidenceRetained !== true
      ) {
        throw new Error("Invalid GUI reset response.");
      }
      return;
    case "task_accepted":
    case "cancel_requested":
      if (
        !hasExactKeys(data, [
          "kind",
          "projectId",
          "sessionId",
          "runId",
        ]) ||
        !isIdentifier(data.projectId) ||
        !isIdentifier(data.sessionId) ||
        !isIdentifier(data.runId)
      ) {
        throw new Error("Invalid GUI run response.");
      }
      return;
    case "task_retried":
      if (
        !hasExactKeys(data, [
          "kind",
          "projectId",
          "sessionId",
          "sourceRunId",
          "runId",
          "replaysToolCalls",
          "requiresRevalidation",
          "requiresFreshApproval",
        ]) ||
        !isIdentifier(data.projectId) ||
        !isIdentifier(data.sessionId) ||
        !isIdentifier(data.sourceRunId) ||
        !isIdentifier(data.runId) ||
        data.sourceRunId === data.runId ||
        data.replaysToolCalls !== false ||
        data.requiresRevalidation !== true ||
        data.requiresFreshApproval !== true
      ) {
        throw new Error("Invalid GUI retry response.");
      }
      return;
    case "events":
      if (
        !hasExactKeys(data, [
          "kind",
          "projectId",
          "sessionId",
          "events",
        ]) ||
        !isIdentifier(data.projectId) ||
        !isIdentifier(data.sessionId) ||
        !Array.isArray(data.events) ||
        data.events.length > GUI_CORE_LIMITS.maxEventsPerPoll
      ) {
        throw new Error("Invalid GUI events response.");
      }
      validateOrderedEvents(data.events, data.sessionId);
      return;
    case "event_page":
      if (
        !hasExactKeys(data, [
          "kind",
          "projectId",
          "sessionId",
          "events",
          "page",
        ]) ||
        !isIdentifier(data.projectId) ||
        !isIdentifier(data.sessionId) ||
        !Array.isArray(data.events) ||
        data.events.length > GUI_CORE_LIMITS.maxEventsPerPoll ||
        !isEventPage(data.page, data.events)
      ) {
        throw new Error("Invalid GUI event page response.");
      }
      validateOrderedEvents(data.events, data.sessionId);
      return;
    default:
      throw new Error("Unknown GUI Core response kind.");
  }
}

function isProject(value: unknown): value is GuiProject {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      "projectId",
      "grantId",
      "displayName",
      "authorization",
    ]) &&
    isIdentifier(value.projectId) &&
    isIdentifier(value.grantId) &&
    isBoundedString(
      value.displayName,
      GUI_CORE_LIMITS.maxDisplayNameLength,
    ) &&
    value.authorization === "granted"
  );
}

function validateOrderedEvents(
  events: unknown[],
  sessionId: unknown,
): void {
  let previousSequence = -1;
  for (const event of events) {
    const decoded = decodeGuiEvent(event);
    if (
      decoded.sessionId !== sessionId ||
      decoded.sequence <= previousSequence
    ) {
      throw new Error("Invalid GUI event stream ordering.");
    }
    previousSequence = decoded.sequence;
  }
}

function isEventPage(value: unknown, events: unknown[]): boolean {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      "retainedFirstSequence",
      "latestSequence",
      "hasOlder",
      "historyComplete",
    ]) ||
    !Number.isSafeInteger(value.retainedFirstSequence) ||
    (value.retainedFirstSequence as number) < -1 ||
    !Number.isSafeInteger(value.latestSequence) ||
    (value.latestSequence as number) < -1 ||
    typeof value.hasOlder !== "boolean" ||
    typeof value.historyComplete !== "boolean"
  ) {
    return false;
  }
  const retainedFirstSequence = value.retainedFirstSequence as number;
  const latestSequence = value.latestSequence as number;
  if (
    (retainedFirstSequence === -1) !== (latestSequence === -1) ||
    retainedFirstSequence > latestSequence ||
    value.historyComplete !== (retainedFirstSequence <= 0)
  ) {
    return false;
  }
  if (
    retainedFirstSequence === -1 &&
    (events.length !== 0 || value.hasOlder !== false)
  ) {
    return false;
  }
  if (retainedFirstSequence >= 0 && events.length === 0) {
    return false;
  }
  const firstEvent = events[0];
  const lastEvent = events.at(-1);
  if (
    isRecord(firstEvent) &&
    isNonNegativeInteger(firstEvent.sequence)
  ) {
    const hasRetainedOlder =
      firstEvent.sequence > retainedFirstSequence;
    if (value.hasOlder !== hasRetainedOlder) {
      return false;
    }
  } else if (value.hasOlder === true) {
    return false;
  }
  for (let index = 1; index < events.length; index += 1) {
    const previous = events[index - 1];
    const current = events[index];
    if (
      !isRecord(previous) ||
      !isRecord(current) ||
      !isNonNegativeInteger(previous.sequence) ||
      !isNonNegativeInteger(current.sequence) ||
      current.sequence !== previous.sequence + 1
    ) {
      return false;
    }
  }
  return (
    events.length === 0 ||
    (isRecord(firstEvent) &&
      isRecord(lastEvent) &&
      isNonNegativeInteger(firstEvent.sequence) &&
      isNonNegativeInteger(lastEvent.sequence) &&
      firstEvent.sequence >= retainedFirstSequence &&
      lastEvent.sequence <= latestSequence)
  );
}

function isSession(value: unknown): value is GuiSession {
  if (
    !isRecord(value) ||
    !hasExactKeys(
      value,
      ["sessionId", "status"],
      [
        "taskState",
        "currentRunId",
        "createdAt",
        "lastActivityAt",
        "lastRun",
        "providerMode",
      ],
    ) ||
    !isIdentifier(value.sessionId) ||
    (value.status !== "idle" && value.status !== "running") ||
    (value.providerMode !== undefined &&
      value.providerMode !== "offline_fake" &&
      value.providerMode !== "deepseek_live" &&
      value.providerMode !== "minimax_live") ||
    (value.taskState !== undefined &&
      ![
        "running",
        "waiting_approval",
        "verifying",
        "cancelling",
        "completed",
        "failed",
        "cancelled",
        "interrupted",
        "blocked",
      ].includes(value.taskState as string)) ||
    (value.currentRunId !== undefined &&
      !isIdentifier(value.currentRunId)) ||
    (value.createdAt !== undefined && !isIsoTimestamp(value.createdAt)) ||
    (value.lastActivityAt !== undefined &&
      !isIsoTimestamp(value.lastActivityAt)) ||
    (value.lastRun !== undefined && !isRunSummary(value.lastRun))
  ) {
    return false;
  }
  const taskState = value.taskState as GuiTaskState | undefined;
  const active =
    taskState === "running" ||
    taskState === "waiting_approval" ||
    taskState === "verifying" ||
    taskState === "cancelling";
  return value.status === "running"
    ? active && value.currentRunId !== undefined
    : !active;
}

function isIsoTimestamp(value: unknown): value is string {
  return (
    isBoundedString(value, 64) &&
    !Number.isNaN(Date.parse(value))
  );
}

function isEvidenceSummary(
  value: unknown,
): value is GuiEvidenceSummary {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      "runRef",
      "trajectoryStatus",
      "workspaceDiffStatus",
      "evidenceIncomplete",
    ]) &&
    isIdentifier(value.runRef) &&
    value.trajectoryStatus === "not_exposed" &&
    value.workspaceDiffStatus === "not_exposed" &&
    typeof value.evidenceIncomplete === "boolean"
  );
}

function isRunSummary(value: unknown): value is GuiRunSummary {
  if (
    !(
    isRecord(value) &&
    hasExactKeys(
      value,
      ["runId", "state", "stopReason", "evidence"],
      ["errorCode", "sourceRunId"],
    ) &&
    isIdentifier(value.runId) &&
    ["completed", "failed", "cancelled", "interrupted", "blocked"].includes(
      value.state as string,
    ) &&
    ["completed", "max_steps", "failed", "cancelled"].includes(
      value.stopReason as string,
    ) &&
    (value.errorCode === undefined ||
      isBoundedString(value.errorCode, 128)) &&
    (value.sourceRunId === undefined ||
      isIdentifier(value.sourceRunId)) &&
    isEvidenceSummary(value.evidence)
    )
  ) {
    return false;
  }
  const state = value.state as GuiRunSummary["state"];
  const stopReason = value.stopReason as GuiRunStopReason;
  return (
    ((state === "completed" && stopReason === "completed") ||
      (state === "interrupted" && stopReason === "max_steps") ||
      (state === "failed" && stopReason === "failed") ||
      (state === "blocked" && stopReason === "failed") ||
      (state === "cancelled" && stopReason === "cancelled")) &&
    (value.errorCode === undefined || state === "failed" || state === "blocked") &&
    value.evidence.runRef === value.runId &&
    value.sourceRunId !== value.runId
  );
}

function isSnapshot(value: unknown): value is GuiSnapshot {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["projects"], ["selectedProjectId", "provider"]) ||
    !Array.isArray(value.projects) ||
    value.projects.length > GUI_CORE_LIMITS.maxProjects ||
    (value.selectedProjectId !== undefined &&
      !isIdentifier(value.selectedProjectId)) ||
    (value.provider !== undefined && !isProviderStatus(value.provider))
  ) {
    return false;
  }
  const ids = new Set<string>();
  let selectedCount = 0;
  for (const project of value.projects) {
    if (
      !isRecord(project) ||
      !hasExactKeys(
        project,
        [
          "projectId",
          "grantId",
          "displayName",
          "authorization",
          "selected",
        ],
        ["session", "sessions", "selectedSessionId"],
      ) ||
      !isProject({
        projectId: project.projectId,
        grantId: project.grantId,
        displayName: project.displayName,
        authorization: project.authorization,
      }) ||
      typeof project.selected !== "boolean" ||
      (project.session !== undefined && !isSession(project.session)) ||
      (project.sessions !== undefined &&
        (!Array.isArray(project.sessions) ||
          project.sessions.length > GUI_CORE_LIMITS.maxSessionsPerProject ||
          project.sessions.some((session) => !isSession(session)))) ||
      (project.selectedSessionId !== undefined &&
        !isIdentifier(project.selectedSessionId)) ||
      (project.selectedSessionId !== undefined &&
        (!Array.isArray(project.sessions) ||
          !project.sessions.some(
            (session) =>
              isRecord(session) &&
              session.sessionId === project.selectedSessionId,
          ))) ||
      (project.session !== undefined &&
        project.selectedSessionId !== undefined &&
        project.session.sessionId !== project.selectedSessionId) ||
      (Array.isArray(project.sessions) &&
        new Set(
          project.sessions
            .filter(isRecord)
            .map((session) => session.sessionId),
        ).size !== project.sessions.length) ||
      ids.has(project.projectId as string)
    ) {
      return false;
    }
    ids.add(project.projectId as string);
    if (project.selected === true) {
      selectedCount += 1;
    }
  }
  if (value.selectedProjectId === undefined) {
    return selectedCount === 0;
  }
  return (
    ids.has(value.selectedProjectId as string) &&
    selectedCount === 1 &&
    value.projects.some(
      (project) =>
        isRecord(project) &&
        project.projectId === value.selectedProjectId &&
        project.selected === true,
    )
  );
}

function isProviderStatus(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      "mode",
      "configuration",
      "displayName",
      "networkRequests",
      "credentialsExposedToRenderer",
      "liveSessionsPersisted",
    ]) &&
    (value.mode === "offline_fake" ||
      value.mode === "deepseek_live" ||
      value.mode === "minimax_live") &&
    (value.configuration === "ready" || value.configuration === "unavailable") &&
    ((value.mode === "offline_fake" &&
      value.displayName === "Offline FakeModel" &&
      value.networkRequests === false) ||
      (value.mode === "minimax_live" &&
        value.displayName === "MiniMax live" &&
        value.networkRequests === true) ||
      (value.mode === "deepseek_live" &&
        value.displayName === "DeepSeek V4 Flash live" &&
        value.networkRequests === true)) &&
    value.credentialsExposedToRenderer === false &&
    value.liveSessionsPersisted === false
  );
}

export function decodeGuiEvent(raw: unknown): GuiEventEnvelope {
  if (
    !isRecord(raw) ||
    raw.schemaVersion !== GUI_CORE_SCHEMA_VERSION ||
    !isIdentifier(raw.sessionId) ||
    !isIdentifier(raw.runId) ||
    !isNonNegativeInteger(raw.sequence) ||
    !isBoundedString(raw.timestamp, 64) ||
    Number.isNaN(Date.parse(raw.timestamp)) ||
    !isBoundedString(raw.type, 64)
  ) {
    throw new Error("Invalid or unsupported GUI event envelope.");
  }
  const base = [
    "schemaVersion",
    "sessionId",
    "runId",
    "sequence",
    "timestamp",
    "type",
  ];
  const identifiers = [
    "toolCallId",
    "toolName",
    "requestId",
    "retryOfRunId",
    "retryFromRunId",
    "sourceRunId",
    "recoveryFromRunId",
  ];
  const numeric = [
    "contextMessageCount",
    "step",
    "messageCount",
    "toolCount",
    "toolCallCount",
    "steps",
    "droppedMessages",
    "droppedTurns",
    "retainedMessages",
    "estimatedBytes",
    "inputTokens",
    "outputTokens",
    "durationMs",
  ];
  const booleans = [
    "ok",
    "truncated",
    "redacted",
    "requiresConfirmation",
    "requiresFreshApproval",
    "requiresRevalidation",
    "stateMayHaveChanged",
    "replaysToolCalls",
  ];
  for (const key of identifiers) {
    if (raw[key] !== undefined && !isIdentifier(raw[key])) {
      throw new Error("Invalid GUI event identifier.");
    }
  }
  for (const key of numeric) {
    if (raw[key] !== undefined && !isNonNegativeInteger(raw[key])) {
      throw new Error("Invalid GUI event number.");
    }
  }
  for (const key of booleans) {
    if (raw[key] !== undefined && typeof raw[key] !== "boolean") {
      throw new Error("Invalid GUI event boolean.");
    }
  }
  for (const key of [
    "text",
    "reason",
    "summary",
    "errorCode",
    "sourceRunId",
    "recoveryFromRunId",
    "stopReason",
    "state",
    "previousState",
    "decision",
  ]) {
    if (
      raw[key] !== undefined &&
      !isUtf8BoundedString(
        raw[key],
        GUI_CORE_LIMITS.maxEventTextBytes,
      )
    ) {
      throw new Error("Invalid GUI event text.");
    }
  }

  const fieldsByType: Record<
    string,
    { required: readonly string[]; optional?: readonly string[] }
  > = {
    user_message: {
      required: ["text"],
      optional: ["retryOfRunId"],
    },
    run_started: {
      required: ["contextMessageCount"],
      optional: ["recoveryFromRunId", "retryFromRunId"],
    },
    task_state_changed: {
      required: ["state", "reason"],
      optional: ["previousState"],
    },
    recovery_available: { required: [
      "sourceRunId",
      "stopReason",
      "requiresConfirmation",
      "requiresFreshApproval",
      "requiresRevalidation",
      "stateMayHaveChanged",
      "replaysToolCalls",
    ] },
    context_boundary: { required: [
      "reason",
      "droppedMessages",
      "droppedTurns",
      "retainedMessages",
      "estimatedBytes",
    ] },
    project_context_ready: { required: ["context"] },
    skill_context_ready: { required: ["skills"] },
    model_requested: {
      required: ["step", "messageCount", "toolCount"],
    },
    model_responded: {
      required: ["step", "toolCallCount"],
      optional: [
      "inputTokens",
      "outputTokens",
      ],
    },
    assistant_text: {
      required: ["step", "text", "truncated", "redacted"],
    },
    tool_requested: {
      required: ["step", "toolCallId", "toolName"],
      optional: ["summary"],
    },
    tool_result: {
      required: ["step", "toolCallId", "toolName", "ok"],
      optional: ["errorCode", "durationMs", "summary"],
    },
    approval_requested: { required: [
      "step",
      "toolCallId",
      "toolName",
      "requestId",
      "summary",
      "reason",
    ] },
    approval_resolved: { required: [
      "step",
      "toolCallId",
      "toolName",
      "requestId",
      "decision",
      "reason",
    ] },
    verification_planned: { required: ["verification"] },
    verification_result: { required: ["verification"] },
    plan_updated: { required: ["plan"] },
    run_completed: {
      required: ["stopReason", "steps"],
      optional: [
      "inputTokens",
      "outputTokens",
      "evidence",
      ],
    },
    run_stopped: {
      required: ["stopReason", "steps"],
      optional: [
      "inputTokens",
      "outputTokens",
      "evidence",
      ],
    },
    run_failed: {
      required: ["errorCode"],
      optional: ["stopReason", "evidence"],
    },
    run_cancelled: {
      required: ["steps"],
      optional: ["stopReason", "evidence"],
    },
  };
  const fields = fieldsByType[raw.type];
  if (
    !fields ||
    !hasExactKeys(raw, [...base, ...fields.required], fields.optional)
  ) {
    throw new Error("Unknown GUI event type or extra event fields.");
  }
  const taskStates = [
    "running",
    "waiting_approval",
    "verifying",
    "cancelling",
    "completed",
    "failed",
    "cancelled",
    "interrupted",
    "blocked",
  ];
  if (
    (raw.type === "task_state_changed" &&
      (!taskStates.includes(raw.state as string) ||
        (raw.previousState !== undefined &&
          !taskStates.includes(raw.previousState as string)))) ||
    (raw.type === "approval_resolved" &&
      raw.decision !== "approved" &&
      raw.decision !== "denied") ||
    (raw.type === "run_completed" && raw.stopReason !== "completed") ||
    (raw.type === "run_stopped" && raw.stopReason !== "max_steps") ||
    (raw.type === "run_failed" &&
      (raw.errorCode !== "AGENT_RUN_FAILED" &&
        raw.errorCode !== "CONTEXT_BUDGET_EXCEEDED" &&
        raw.errorCode !== "VERIFICATION_BLOCKED")) ||
    (raw.type === "run_failed" &&
      raw.stopReason !== undefined &&
      raw.stopReason !== "failed") ||
    (raw.type === "run_cancelled" &&
      raw.stopReason !== undefined &&
      raw.stopReason !== "cancelled") ||
    (raw.evidence !== undefined && !isEvidenceSummary(raw.evidence)) ||
    (raw.type === "verification_planned" &&
      !isVerificationPlanProjection(raw.verification)) ||
    (raw.type === "verification_result" &&
      !isVerificationResultProjection(raw.verification)) ||
    (raw.type === "plan_updated" &&
      !isPlanProjection(raw.plan)) ||
    (raw.type === "project_context_ready" &&
      !isProjectContextProjection(raw.context)) ||
    (raw.type === "skill_context_ready" &&
      !isSkillProjection(raw.skills)) ||
    (raw.type === "recovery_available" &&
      (raw.stopReason !== "cancelled" ||
        raw.requiresConfirmation !== true ||
        raw.requiresFreshApproval !== true ||
        raw.requiresRevalidation !== true ||
        raw.stateMayHaveChanged !== true ||
        raw.replaysToolCalls !== false))
  ) {
    throw new Error("Invalid GUI event semantics.");
  }
  return raw as unknown as GuiEventEnvelope;
}

function isSkillProjection(value: unknown): value is SkillProjection {
  if (!isRecord(value) || !hasExactKeys(value, [
    "schemaVersion", "runRef", "freshness", "selectedCount", "rejectedCount",
    "trimmedCount", "instructionBytes", "maxInstructionBytes", "selections",
  ])) return false;
  if (
    value.schemaVersion !== 1 || value.freshness !== "fresh" ||
    !isIdentifier(value.runRef) || !isNonNegativeInteger(value.selectedCount) ||
    !isNonNegativeInteger(value.rejectedCount) || !isNonNegativeInteger(value.trimmedCount) ||
    !isNonNegativeInteger(value.instructionBytes) || !isNonNegativeInteger(value.maxInstructionBytes) ||
    !Array.isArray(value.selections) || value.selections.length !== value.selectedCount || value.selections.length > 8
  ) return false;
  return value.selections.every((selection) => {
    if (!isRecord(selection) || !hasExactKeys(selection, [
      "skillRef", "version", "source", "trust", "trigger", "referenceCount",
      "templateCount", "scriptDeclarationCount",
    ])) return false;
    const source = selection.source;
    const trust = selection.trust;
    return typeof selection.skillRef === "string" && /^[a-f0-9]{64}$/u.test(selection.skillRef) &&
      typeof selection.version === "string" && /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(selection.version) &&
      ((source === "builtin" && trust === "builtin") ||
       (source === "user_approved" && trust === "explicit_user") ||
       (source === "project_scoped" && trust === "project")) &&
      ["goal", "project", "goal_and_project"].includes(selection.trigger as string) &&
      isNonNegativeInteger(selection.referenceCount) &&
      isNonNegativeInteger(selection.templateCount) &&
      isNonNegativeInteger(selection.scriptDeclarationCount);
  });
}

function isPlanProjection(value: unknown): value is PlanProjection {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      "schemaVersion", "planId", "revision", "status", "stepCount",
      "completedCount", "pendingCount", "awaitingApprovalCount",
      "verifyingCount", "blockedCount", "staleCount", "budget", "steps",
    ]) ||
    value.schemaVersion !== 1 ||
    !isIdentifier(value.planId) ||
    !isNonNegativeInteger(value.revision) ||
    !["active", "completed", "blocked", "cancelled"].includes(String(value.status)) ||
    !["stepCount", "completedCount", "pendingCount", "awaitingApprovalCount", "verifyingCount", "blockedCount", "staleCount"]
      .every((key) => isNonNegativeInteger(value[key])) ||
    !isRecord(value.budget) ||
    !hasExactKeys(value.budget, ["proposalsRemaining", "replansRemaining", "noProgressRemaining", "exhausted"]) ||
    !["proposalsRemaining", "replansRemaining", "noProgressRemaining"].every((key) => isNonNegativeInteger((value.budget as Record<string, unknown>)[key])) ||
    typeof value.budget.exhausted !== "boolean" ||
    !Array.isArray(value.steps) ||
    value.steps.length !== value.stepCount ||
    value.steps.length > 24
  ) return false;
  const statuses = ["pending", "in_progress", "awaiting_approval", "verifying", "completed", "blocked", "cancelled"];
  const categories = ["read", "write", "verification", "control"];
  const blockers = ["approval", "dependency", "tool_failure", "verification", "context_stale", "budget", "invalid_proposal", "cancelled"];
  return value.steps.every((step) =>
    isRecord(step) &&
    hasExactKeys(step, ["stepId", "ordinal", "status", "risk", "toolCategories", "dependencyCount", "evidenceCount", "verification", "freshness"], ["blockerCategory"]) &&
    isIdentifier(step.stepId) &&
    isNonNegativeInteger(step.ordinal) &&
    statuses.includes(String(step.status)) &&
    ["low", "medium", "high"].includes(String(step.risk)) &&
    Array.isArray(step.toolCategories) &&
    step.toolCategories.length <= 4 &&
    step.toolCategories.every((item) => categories.includes(String(item))) &&
    isNonNegativeInteger(step.dependencyCount) &&
    isNonNegativeInteger(step.evidenceCount) &&
    ["not_required", "pending", "passed"].includes(String(step.verification)) &&
    ["current", "stale"].includes(String(step.freshness)) &&
    (step.blockerCategory === undefined || blockers.includes(String(step.blockerCategory)))
  );
}

function isProjectContextProjection(value: unknown): value is ProjectContextProjection {
  if (!isRecord(value) || !hasExactKeys(value, [
    "schemaVersion",
    "rebuildReason",
    "rules",
    "repoMap",
    "workingSet",
    "budget",
    "freshness",
  ])) return false;
  const workingSet = isRecord(value.workingSet) ? value.workingSet : undefined;
  if (
    value.schemaVersion !== 1 ||
    (value.rebuildReason !== "task_start" && value.rebuildReason !== "recovery") ||
    value.freshness !== "rebuilt" ||
    !isRecord(value.rules) ||
    !hasExactKeys(value.rules, ["loaded", "deferred", "truncated"]) ||
    !isNonNegativeInteger(value.rules.loaded) ||
    !isNonNegativeInteger(value.rules.deferred) ||
    typeof value.rules.truncated !== "boolean" ||
    !isRecord(value.repoMap) ||
    !hasExactKeys(value.repoMap, ["status", "selectedEntries", "truncated"]) ||
    (value.repoMap.status !== "ready" && value.repoMap.status !== "degraded") ||
    !isNonNegativeInteger(value.repoMap.selectedEntries) ||
    typeof value.repoMap.truncated !== "boolean" ||
    workingSet === undefined ||
    !hasExactKeys(workingSet, [
      "constraints",
      "confirmedFacts",
      "readFiles",
      "modifiedFiles",
      "openItems",
      "risks",
      "verification",
    ]) ||
    !["constraints", "confirmedFacts", "readFiles", "modifiedFiles", "openItems", "risks"]
      .every((key) => isNonNegativeInteger(workingSet[key])) ||
    !["not_required", "pending", "passed", "failed", "blocked"]
      .includes(String(workingSet.verification)) ||
    !isRecord(value.budget) ||
    !hasExactKeys(value.budget, ["promptBytes", "maxPromptBytes", "truncated"]) ||
    !isNonNegativeInteger(value.budget.promptBytes) ||
    !isNonNegativeInteger(value.budget.maxPromptBytes) ||
    typeof value.budget.truncated !== "boolean"
  ) return false;
  return value.budget.promptBytes <= value.budget.maxPromptBytes;
}

function isUtf8BoundedString(
  value: unknown,
  maxBytes: number,
): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    new TextEncoder().encode(value).byteLength <= maxBytes
  );
}

function isVerificationPlanProjection(
  value: unknown,
): value is VerificationPlanProjection {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      "schemaVersion",
      "planId",
      "planDigest",
      "selectionStatus",
      "workspaceRevision",
      "changedFileCount",
      "changeCategories",
      "unknownMutation",
      "requiredGates",
      "reasonCodes",
      "fresh",
    ]) ||
    value.schemaVersion !== 1 ||
    !isIdentifier(value.planId) ||
    typeof value.planDigest !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.planDigest) ||
    ![
      "not_required",
      "ready",
      "no_reliable_gate",
      "needs_user_decision",
    ].includes(value.selectionStatus as string) ||
    !isNonNegativeInteger(value.workspaceRevision) ||
    !isNonNegativeInteger(value.changedFileCount) ||
    typeof value.unknownMutation !== "boolean" ||
    typeof value.fresh !== "boolean" ||
    !Array.isArray(value.changeCategories) ||
    value.changeCategories.length > 6 ||
    !value.changeCategories.every((entry) =>
      [
        "source",
        "test",
        "configuration",
        "documentation",
        "generated",
        "unknown",
      ].includes(entry as string),
    ) ||
    !Array.isArray(value.reasonCodes) ||
    value.reasonCodes.length > 16 ||
    !value.reasonCodes.every(
      (entry) =>
        typeof entry === "string" &&
        /^[A-Za-z0-9._-]{1,128}$/u.test(entry),
    ) ||
    !Array.isArray(value.requiredGates) ||
    value.requiredGates.length > 2
  ) {
    return false;
  }
  return value.requiredGates.every(
    (entry) =>
      isRecord(entry) &&
      hasExactKeys(entry, [
        "gateId",
        "kind",
        "risk",
        "cost",
        "approvalRequired",
      ]) &&
      isIdentifier(entry.gateId) &&
      (entry.kind === "focused" || entry.kind === "full") &&
      ["low", "moderate", "high"].includes(entry.risk as string) &&
      ["small", "bounded", "expensive"].includes(entry.cost as string) &&
      typeof entry.approvalRequired === "boolean",
  );
}

function isVerificationResultProjection(
  value: unknown,
): value is VerificationResultProjection {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      "schemaVersion",
      "resultId",
      "planId",
      "planDigest",
      "gateId",
      "status",
      "reason",
      "workspaceRevision",
      "durationMs",
      "commandCount",
      "fresh",
      "diagnosticAvailable",
    ]) &&
    value.schemaVersion === 1 &&
    isIdentifier(value.resultId) &&
    isIdentifier(value.planId) &&
    typeof value.planDigest === "string" &&
    /^[a-f0-9]{64}$/u.test(value.planDigest) &&
    isIdentifier(value.gateId) &&
    ["passed", "failed", "timed_out", "cancelled", "skipped"].includes(
      value.status as string,
    ) &&
    [
      "all_commands_passed",
      "non_zero_exit",
      "command_timed_out",
      "command_cancelled",
      "command_start_failed",
      "stale_plan",
      "workspace_changed",
      "approval_denied",
      "isolation_unavailable",
      "gate_not_selected",
    ].includes(value.reason as string) &&
    isNonNegativeInteger(value.workspaceRevision) &&
    isNonNegativeInteger(value.durationMs) &&
    isNonNegativeInteger(value.commandCount) &&
    (value.commandCount as number) <= 3 &&
    typeof value.fresh === "boolean" &&
    typeof value.diagnosticAvailable === "boolean"
  );
}
