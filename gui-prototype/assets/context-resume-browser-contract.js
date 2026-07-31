export const GUI_CONTEXT_RESUME_SCHEMA_VERSION = 1;
export const GUI_CONTEXT_RESUME_LIMITS = {
    maxEnvelopeBytes: 600 * 1024,
    maxInstructionBytes: 64 * 1024,
    maxCandidates: 20,
    maxMessageBytes: 1_000,
};
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
export class GuiContextResumeContractError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = "GuiContextResumeContractError";
    }
}
export function validateGuiContextResumeProject(value) {
    return {
        projectId: identifier(value.projectId),
        grantId: identifier(value.grantId),
    };
}
export function validateGuiContextResumeIdentifier(value) {
    return identifier(value);
}
export function validateGuiRecoveryCandidate(value) {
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
    if (typeof object.payloadDigest !== "string" ||
        !SHA256_PATTERN.test(object.payloadDigest) ||
        object.executionState !== "blocked" ||
        object.requiresNewRun !== true ||
        object.requiresUserConfirmation !== true ||
        object.requiresFreshInstruction !== true ||
        object.requiresFreshApproval !== true ||
        object.requiresWorkspaceRevalidation !== true ||
        object.requiresGrantRevalidation !== true ||
        object.replaysToolCalls !== false) {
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
export function decodeGuiContextResumeResponseJson(json, expectedRequestId, command) {
    if (new TextEncoder().encode(json).byteLength >
        GUI_CONTEXT_RESUME_LIMITS.maxEnvelopeBytes) {
        unknownSchema("Context/Resume response exceeds its limit.");
    }
    let parsed;
    try {
        parsed = JSON.parse(json);
    }
    catch {
        unknownSchema("Context/Resume response is not valid JSON.");
    }
    const envelope = record(parsed);
    if (envelope.schemaVersion !== GUI_CONTEXT_RESUME_SCHEMA_VERSION ||
        envelope.requestId !== expectedRequestId ||
        typeof envelope.ok !== "boolean") {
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
function decodeData(value, command) {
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
            if (!Array.isArray(object.candidates) ||
                object.candidates.length >
                    GUI_CONTEXT_RESUME_LIMITS.maxCandidates) {
                unknownSchema("Recovery candidate list is invalid.");
            }
            const candidates = object.candidates.map((candidate) => validateGuiRecoveryCandidate(candidate));
            if (candidates.some((candidate) => candidate.projectId !== command.projectId)) {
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
            if (object.projectId !== command.projectId ||
                object.sessionId !== command.sessionId ||
                object.checkpointId !== command.checkpointId ||
                object.sourceRunId !== command.sourceRunId ||
                object.replaysToolCalls !== false ||
                object.restoredProviderState !== false ||
                object.restoredApprovals !== false ||
                object.restoredWorkspaceGrant !== false ||
                !["completed", "max_steps", "failed", "cancelled"].includes(String(object.stopReason))) {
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
                stopReason: object.stopReason,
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
            if (object.projectId !== command.projectId ||
                object.sessionId !== command.sessionId) {
                bindingMismatch("Deleted session binding does not match.");
            }
            return {
                kind: "session_deleted",
                projectId: command.projectId,
                sessionId: command.sessionId,
                deletedCheckpoints: safeInteger(object.deletedCheckpoints, 0, 1_000),
            };
    }
}
function decodeSettings(value) {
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
    if (settings.schemaVersion !== 1 ||
        ![
            "none",
            "corrupt_defaulted",
            "migrated_v0",
            "migration_required",
        ].includes(String(snapshot.issue)) ||
        typeof snapshot.writable !== "boolean" ||
        typeof values.checkpointOnTerminal !== "boolean") {
        unknownSchema("Shared settings snapshot is invalid.");
    }
    return {
        settings: {
            schemaVersion: 1,
            revision: safeInteger(settings.revision, 0, Number.MAX_SAFE_INTEGER),
            updatedAt: timestamp(settings.updatedAt),
            values: {
                contextMaxMessages: safeInteger(values.contextMaxMessages, 8, 128),
                contextMaxBytes: safeInteger(values.contextMaxBytes, 16 * 1024, 256 * 1024),
                checkpointOnTerminal: values.checkpointOnTerminal,
            },
        },
        issue: snapshot.issue,
        writable: snapshot.writable,
    };
}
function decodeError(value) {
    const error = record(value);
    const keys = Object.keys(error).sort();
    const base = ["code", "message"];
    const withDetails = [...base, "details"].sort();
    if (!sameKeys(keys, base.sort()) &&
        !sameKeys(keys, withDetails)) {
        unknownSchema("Context/Resume error fields are invalid.");
    }
    const codes = [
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
    if (!codes.includes(error.code) ||
        typeof error.message !== "string" ||
        new TextEncoder().encode(error.message).byteLength >
            GUI_CONTEXT_RESUME_LIMITS.maxMessageBytes) {
        unknownSchema("Context/Resume error is invalid.");
    }
    if ((error.details !== undefined) !==
        (error.code === "DELETE_PARTIAL")) {
        unknownSchema("Context/Resume error details are invalid.");
    }
    return {
        code: error.code,
        message: error.message,
        ...(error.details === undefined
            ? {}
            : { details: decodeDeleteDetails(error.details) }),
    };
}
function decodeDeleteDetails(value) {
    const details = record(value);
    exact(details, ["committed", "deletedCheckpoints"]);
    if (typeof details.committed !== "boolean") {
        unknownSchema("Delete details are invalid.");
    }
    return {
        committed: details.committed,
        deletedCheckpoints: safeInteger(details.deletedCheckpoints, 0, 1_000),
    };
}
function record(value) {
    if (typeof value !== "object" ||
        value === null ||
        Array.isArray(value) ||
        Object.getPrototypeOf(value) !== Object.prototype) {
        unknownSchema("Expected an exact plain object.");
    }
    for (const key of Reflect.ownKeys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (typeof key !== "string" ||
            descriptor === undefined ||
            !descriptor.enumerable ||
            !("value" in descriptor)) {
            unknownSchema("Object fields must be enumerable data.");
        }
    }
    return value;
}
function exact(value, expected) {
    if (!sameKeys(Object.keys(value).sort(), [...expected].sort())) {
        unknownSchema("Object fields do not match the schema.");
    }
}
function sameKeys(actual, expected) {
    return (actual.length === expected.length &&
        actual.every((key, index) => key === expected[index]));
}
function identifier(value) {
    if (typeof value !== "string" ||
        !IDENTIFIER_PATTERN.test(value)) {
        invalid("Opaque identifier is invalid.");
    }
    return value;
}
function timestamp(value) {
    if (typeof value !== "string" ||
        !Number.isFinite(Date.parse(value)) ||
        new Date(value).toISOString() !== value) {
        unknownSchema("Timestamp is invalid.");
    }
    return value;
}
function safeInteger(value, minimum, maximum) {
    if (!Number.isSafeInteger(value) ||
        value < minimum ||
        value > maximum) {
        unknownSchema("Integer is invalid.");
    }
    return value;
}
function invalid(message) {
    throw new GuiContextResumeContractError("INVALID_REQUEST", message);
}
function unknownSchema(message) {
    throw new GuiContextResumeContractError("UNKNOWN_SCHEMA", message);
}
function bindingMismatch(message) {
    throw new GuiContextResumeContractError("BINDING_MISMATCH", message);
}
