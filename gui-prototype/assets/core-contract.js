/**
 * G1B renderer/Core-host wire contract.
 *
 * The renderer receives opaque identifiers and bounded display data only. A
 * filesystem path is intentionally absent from every renderer request and
 * response. Unknown versions, commands, event types, and extra fields fail
 * closed at the decoder boundary.
 */
export const GUI_CORE_SCHEMA_VERSION = 1;
export const GUI_CORE_LIMITS = {
    maxRequestIdLength: 128,
    maxIdentifierLength: 128,
    maxDisplayNameLength: 100,
    maxTaskBytes: 16 * 1024,
    maxEventTextBytes: 32 * 1024,
    maxEventsPerPoll: 200,
    maxProjects: 50,
};
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function hasExactKeys(value, required, optional = []) {
    const allowed = new Set([...required, ...optional]);
    return (required.every((key) => Object.hasOwn(value, key)) &&
        Object.keys(value).every((key) => allowed.has(key)));
}
function isIdentifier(value) {
    return (typeof value === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value));
}
function isBoundedString(value, maxLength, allowEmpty = false) {
    return (typeof value === "string" &&
        value.length <= maxLength &&
        (allowEmpty || value.length > 0));
}
function isNonNegativeInteger(value) {
    return Number.isSafeInteger(value) && value >= 0;
}
function isTask(value) {
    return (typeof value === "string" &&
        value.trim().length > 0 &&
        new TextEncoder().encode(value).byteLength <= GUI_CORE_LIMITS.maxTaskBytes);
}
export class GuiContractDecodeError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = "GuiContractDecodeError";
    }
}
export function decodeGuiCoreCommand(raw) {
    if (!isRecord(raw)) {
        throw new GuiContractDecodeError("INVALID_REQUEST", "GUI Core request must be an object.");
    }
    if (raw.schemaVersion !== GUI_CORE_SCHEMA_VERSION) {
        throw new GuiContractDecodeError("UNKNOWN_SCHEMA", "Unsupported GUI Core schema version.");
    }
    if (!isIdentifier(raw.requestId) ||
        !isBoundedString(raw.command, 64)) {
        throw new GuiContractDecodeError("INVALID_REQUEST", "GUI Core request identifier or command is invalid.");
    }
    const base = ["schemaVersion", "requestId", "command"];
    switch (raw.command) {
        case "get_snapshot":
        case "request_project_grant":
            if (hasExactKeys(raw, base)) {
                return raw;
            }
            break;
        case "select_project":
        case "create_session":
            if (hasExactKeys(raw, [...base, "projectId", "grantId"]) &&
                isIdentifier(raw.projectId) &&
                isIdentifier(raw.grantId)) {
                return raw;
            }
            break;
        case "reset_session":
            if (hasExactKeys(raw, [
                ...base,
                "projectId",
                "grantId",
                "sessionId",
                "confirmed",
            ]) &&
                isIdentifier(raw.projectId) &&
                isIdentifier(raw.grantId) &&
                isIdentifier(raw.sessionId) &&
                raw.confirmed === true) {
                return raw;
            }
            break;
        case "submit_task":
            if (hasExactKeys(raw, [
                ...base,
                "projectId",
                "grantId",
                "sessionId",
                "task",
            ]) &&
                isIdentifier(raw.projectId) &&
                isIdentifier(raw.grantId) &&
                isIdentifier(raw.sessionId) &&
                isTask(raw.task)) {
                return raw;
            }
            break;
        case "cancel_run":
            if (hasExactKeys(raw, [
                ...base,
                "projectId",
                "grantId",
                "sessionId",
                "runId",
            ]) &&
                isIdentifier(raw.projectId) &&
                isIdentifier(raw.grantId) &&
                isIdentifier(raw.sessionId) &&
                isIdentifier(raw.runId)) {
                return raw;
            }
            break;
        case "poll_events":
            if (hasExactKeys(raw, [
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
                raw.afterSequence >= -1) {
                return raw;
            }
            break;
        default:
            throw new GuiContractDecodeError("UNKNOWN_COMMAND", "Unknown GUI Core command.");
    }
    throw new GuiContractDecodeError("INVALID_REQUEST", "GUI Core request contains missing, invalid, or extra fields.");
}
export function decodeGuiCoreResponse(raw) {
    if (!isRecord(raw) ||
        raw.schemaVersion !== GUI_CORE_SCHEMA_VERSION ||
        !isIdentifier(raw.requestId) ||
        typeof raw.ok !== "boolean") {
        throw new Error("Invalid or unsupported GUI Core response.");
    }
    if (raw.ok === false) {
        if (!hasExactKeys(raw, ["schemaVersion", "requestId", "ok", "error"]) ||
            !isRecord(raw.error) ||
            !hasExactKeys(raw.error, ["code", "message"]) ||
            !GUI_CORE_ERROR_CODES.includes(raw.error.code) ||
            !isBoundedString(raw.error.message, 1_000)) {
            throw new Error("Invalid GUI Core error response.");
        }
        return raw;
    }
    if (!hasExactKeys(raw, ["schemaVersion", "requestId", "ok", "data"]) ||
        !isRecord(raw.data) ||
        !isBoundedString(raw.data.kind, 64)) {
        throw new Error("Invalid GUI Core success response.");
    }
    validateResponseData(raw.data);
    return raw;
}
const GUI_CORE_ERROR_CODES = [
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
function validateResponseData(data) {
    switch (data.kind) {
        case "snapshot":
            if (!hasExactKeys(data, ["kind", "snapshot"]) ||
                !isSnapshot(data.snapshot)) {
                throw new Error("Invalid GUI snapshot response.");
            }
            return;
        case "project_granted":
            if (!hasExactKeys(data, ["kind", "project"]) ||
                !isProject(data.project)) {
                throw new Error("Invalid GUI project response.");
            }
            return;
        case "project_selected":
            if (!hasExactKeys(data, ["kind", "projectId"]) ||
                !isIdentifier(data.projectId)) {
                throw new Error("Invalid GUI project selection response.");
            }
            return;
        case "session_created":
            if (!hasExactKeys(data, ["kind", "projectId", "session"]) ||
                !isIdentifier(data.projectId) ||
                !isSession(data.session)) {
                throw new Error("Invalid GUI session response.");
            }
            return;
        case "session_reset":
            if (!hasExactKeys(data, [
                "kind",
                "projectId",
                "previousSessionId",
                "session",
                "previousEvidenceRetained",
            ]) ||
                !isIdentifier(data.projectId) ||
                !isIdentifier(data.previousSessionId) ||
                !isSession(data.session) ||
                data.previousEvidenceRetained !== true) {
                throw new Error("Invalid GUI reset response.");
            }
            return;
        case "task_accepted":
        case "cancel_requested":
            if (!hasExactKeys(data, [
                "kind",
                "projectId",
                "sessionId",
                "runId",
            ]) ||
                !isIdentifier(data.projectId) ||
                !isIdentifier(data.sessionId) ||
                !isIdentifier(data.runId)) {
                throw new Error("Invalid GUI run response.");
            }
            return;
        case "events":
            if (!hasExactKeys(data, [
                "kind",
                "projectId",
                "sessionId",
                "events",
            ]) ||
                !isIdentifier(data.projectId) ||
                !isIdentifier(data.sessionId) ||
                !Array.isArray(data.events) ||
                data.events.length > GUI_CORE_LIMITS.maxEventsPerPoll) {
                throw new Error("Invalid GUI events response.");
            }
            let previousSequence = -1;
            for (const event of data.events) {
                const decoded = decodeGuiEvent(event);
                if (decoded.sessionId !== data.sessionId ||
                    decoded.sequence <= previousSequence) {
                    throw new Error("Invalid GUI event stream ordering.");
                }
                previousSequence = decoded.sequence;
            }
            return;
        default:
            throw new Error("Unknown GUI Core response kind.");
    }
}
function isProject(value) {
    return (isRecord(value) &&
        hasExactKeys(value, [
            "projectId",
            "grantId",
            "displayName",
            "authorization",
        ]) &&
        isIdentifier(value.projectId) &&
        isIdentifier(value.grantId) &&
        isBoundedString(value.displayName, GUI_CORE_LIMITS.maxDisplayNameLength) &&
        value.authorization === "granted");
}
function isSession(value) {
    if (!isRecord(value) ||
        !hasExactKeys(value, ["sessionId", "status"], ["taskState", "currentRunId"]) ||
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
            ].includes(value.taskState)) ||
        (value.currentRunId !== undefined &&
            !isIdentifier(value.currentRunId))) {
        return false;
    }
    const taskState = value.taskState;
    const active = taskState === "running" ||
        taskState === "waiting_approval" ||
        taskState === "cancelling";
    return value.status === "running"
        ? active && value.currentRunId !== undefined
        : !active;
}
function isSnapshot(value) {
    if (!isRecord(value) ||
        !hasExactKeys(value, ["projects"], ["selectedProjectId"]) ||
        !Array.isArray(value.projects) ||
        value.projects.length > GUI_CORE_LIMITS.maxProjects ||
        (value.selectedProjectId !== undefined &&
            !isIdentifier(value.selectedProjectId))) {
        return false;
    }
    const ids = new Set();
    let selectedCount = 0;
    for (const project of value.projects) {
        if (!isRecord(project) ||
            !hasExactKeys(project, [
                "projectId",
                "grantId",
                "displayName",
                "authorization",
                "selected",
            ], ["session"]) ||
            !isProject({
                projectId: project.projectId,
                grantId: project.grantId,
                displayName: project.displayName,
                authorization: project.authorization,
            }) ||
            typeof project.selected !== "boolean" ||
            (project.session !== undefined && !isSession(project.session)) ||
            ids.has(project.projectId)) {
            return false;
        }
        ids.add(project.projectId);
        if (project.selected === true) {
            selectedCount += 1;
        }
    }
    if (value.selectedProjectId === undefined) {
        return selectedCount === 0;
    }
    return (ids.has(value.selectedProjectId) &&
        selectedCount === 1 &&
        value.projects.some((project) => isRecord(project) &&
            project.projectId === value.selectedProjectId &&
            project.selected === true));
}
export function decodeGuiEvent(raw) {
    if (!isRecord(raw) ||
        raw.schemaVersion !== GUI_CORE_SCHEMA_VERSION ||
        !isIdentifier(raw.sessionId) ||
        !isIdentifier(raw.runId) ||
        !isNonNegativeInteger(raw.sequence) ||
        !isBoundedString(raw.timestamp, 64) ||
        Number.isNaN(Date.parse(raw.timestamp)) ||
        !isBoundedString(raw.type, 64)) {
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
        if (raw[key] !== undefined &&
            !isUtf8BoundedString(raw[key], GUI_CORE_LIMITS.maxEventTextBytes)) {
            throw new Error("Invalid GUI event text.");
        }
    }
    const fieldsByType = {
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
    if (!fields ||
        !hasExactKeys(raw, [...base, ...fields.required], fields.optional)) {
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
    if ((raw.type === "task_state_changed" &&
        (!taskStates.includes(raw.state) ||
            (raw.previousState !== undefined &&
                !taskStates.includes(raw.previousState)))) ||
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
                raw.replaysToolCalls !== false))) {
        throw new Error("Invalid GUI event semantics.");
    }
    return raw;
}
function isUtf8BoundedString(value, maxBytes) {
    return (typeof value === "string" &&
        value.length > 0 &&
        new TextEncoder().encode(value).byteLength <= maxBytes);
}
