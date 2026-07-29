/**
 * G1B renderer/Core-host wire contract.
 *
 * The renderer receives opaque identifiers and bounded display data only. A
 * filesystem path is intentionally absent from every renderer request and
 * response. Unknown versions, commands, event types, and extra fields fail
 * closed at the decoder boundary.
 */
export const GUI_CORE_SCHEMA_VERSION = 1 as const;

export const GUI_CORE_LIMITS = {
  maxRequestIdLength: 128,
  maxIdentifierLength: 128,
  maxDisplayNameLength: 100,
  maxTaskBytes: 16 * 1024,
  maxEventTextBytes: 32 * 1024,
  maxEventsPerPoll: 200,
  maxProjects: 50,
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
  | "STALE_RUN"
  | "RESET_CONFIRMATION_REQUIRED"
  | "EVENT_GAP"
  | "HOST_UNAVAILABLE"
  | "HOST_INTERNAL_ERROR";

export interface GuiProject {
  projectId: string;
  grantId: string;
  displayName: string;
  authorization: "granted";
}

export type GuiSessionStatus = "idle" | "running";
export type GuiTaskState =
  | "running"
  | "waiting_approval"
  | "cancelling"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface GuiSession {
  sessionId: string;
  status: GuiSessionStatus;
  taskState?: GuiTaskState;
  currentRunId?: string;
}

export interface GuiProjectSnapshot extends GuiProject {
  selected: boolean;
  session?: GuiSession;
}

export interface GuiSnapshot {
  projects: GuiProjectSnapshot[];
  selectedProjectId?: string;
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
      command: "poll_events";
      projectId: string;
      grantId: string;
      sessionId: string;
      afterSequence: number;
    });

export type GuiCoreResponseData =
  | { kind: "snapshot"; snapshot: GuiSnapshot }
  | { kind: "project_granted"; project: GuiProject }
  | { kind: "project_selected"; projectId: string }
  | { kind: "session_created"; projectId: string; session: GuiSession }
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
      kind: "events";
      projectId: string;
      sessionId: string;
      events: GuiEventEnvelope[];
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
  | (GuiEventBase & { type: "user_message"; text: string })
  | (GuiEventBase & {
      type: "run_started";
      contextMessageCount: number;
      recoveryFromRunId?: string;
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
    })
  | (GuiEventBase & {
      type: "tool_result";
      step: number;
      toolCallId: string;
      toolName: string;
      ok: boolean;
      errorCode?: string;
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
      type: "run_completed";
      stopReason: "completed";
      steps: number;
      inputTokens?: number;
      outputTokens?: number;
    })
  | (GuiEventBase & {
      type: "run_stopped";
      stopReason: "max_steps";
      steps: number;
      inputTokens?: number;
      outputTokens?: number;
    })
  | (GuiEventBase & {
      type: "run_failed";
      errorCode: "AGENT_RUN_FAILED" | "CONTEXT_BUDGET_EXCEEDED";
    })
  | (GuiEventBase & { type: "run_cancelled"; steps: number })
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
      let previousSequence = -1;
      for (const event of data.events) {
        const decoded = decodeGuiEvent(event);
        if (
          decoded.sessionId !== data.sessionId ||
          decoded.sequence <= previousSequence
        ) {
          throw new Error("Invalid GUI event stream ordering.");
        }
        previousSequence = decoded.sequence;
      }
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

function isSession(value: unknown): value is GuiSession {
  if (
    !isRecord(value) ||
    !hasExactKeys(
      value,
      ["sessionId", "status"],
      ["taskState", "currentRunId"],
    ) ||
    !isIdentifier(value.sessionId) ||
    (value.status !== "idle" && value.status !== "running") ||
    (value.taskState !== undefined &&
      ![
        "running",
        "waiting_approval",
        "cancelling",
        "completed",
        "failed",
        "cancelled",
        "interrupted",
      ].includes(value.taskState as string)) ||
    (value.currentRunId !== undefined &&
      !isIdentifier(value.currentRunId))
  ) {
    return false;
  }
  const taskState = value.taskState as GuiTaskState | undefined;
  const active =
    taskState === "running" ||
    taskState === "waiting_approval" ||
    taskState === "cancelling";
  return value.status === "running"
    ? active && value.currentRunId !== undefined
    : !active;
}

function isSnapshot(value: unknown): value is GuiSnapshot {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["projects"], ["selectedProjectId"]) ||
    !Array.isArray(value.projects) ||
    value.projects.length > GUI_CORE_LIMITS.maxProjects ||
    (value.selectedProjectId !== undefined &&
      !isIdentifier(value.selectedProjectId))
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
        ["session"],
      ) ||
      !isProject({
        projectId: project.projectId,
        grantId: project.grantId,
        displayName: project.displayName,
        authorization: project.authorization,
      }) ||
      typeof project.selected !== "boolean" ||
      (project.session !== undefined && !isSession(project.session)) ||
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
  const identifiers = ["toolCallId", "toolName", "requestId"];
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
    user_message: { required: ["text"] },
    run_started: {
      required: ["contextMessageCount"],
      optional: ["recoveryFromRunId"],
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
    },
    tool_result: {
      required: ["step", "toolCallId", "toolName", "ok"],
      optional: ["errorCode"],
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
    run_completed: {
      required: ["stopReason", "steps"],
      optional: [
      "inputTokens",
      "outputTokens",
      ],
    },
    run_stopped: {
      required: ["stopReason", "steps"],
      optional: [
      "inputTokens",
      "outputTokens",
      ],
    },
    run_failed: { required: ["errorCode"] },
    run_cancelled: { required: ["steps"] },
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
    "cancelling",
    "completed",
    "failed",
    "cancelled",
    "interrupted",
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
      raw.errorCode !== "AGENT_RUN_FAILED" &&
      raw.errorCode !== "CONTEXT_BUDGET_EXCEEDED") ||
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
