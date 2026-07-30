import { decodeGuiCheckpointReplayCommand, decodeGuiCheckpointReplayProjectionJson, decodeGuiCheckpointSessionCatalogJson, } from "./replay-contract.js";
export function createGuiCheckpointReplayBrowserState(project) {
    const trusted = validateProject(project);
    return {
        project: trusted,
        generation: 0,
        status: "idle",
        catalogFilter: "all",
    };
}
export function bindGuiCheckpointReplayBrowserState(state, project) {
    if (project === undefined) {
        return undefined;
    }
    const trusted = validateProject(project);
    if (state?.project.projectId === trusted.projectId &&
        state.project.grantId === trusted.grantId) {
        return state;
    }
    return createGuiCheckpointReplayBrowserState(trusted);
}
export function beginGuiCheckpointReplayCatalogList(state) {
    const generation = nextGeneration(state.generation);
    const next = {
        project: { ...state.project },
        generation,
        status: "listing",
        catalogFilter: state.catalogFilter,
    };
    return {
        state: next,
        token: operationToken(next),
    };
}
export function applyGuiCheckpointReplayCatalog(state, token, catalog) {
    if (!matchesOperation(state, token, "listing")) {
        return state;
    }
    try {
        const trusted = decodeGuiCheckpointSessionCatalogJson(JSON.stringify(catalog), state.project.projectId);
        return {
            project: { ...state.project },
            generation: state.generation,
            status: "catalog",
            catalogFilter: state.catalogFilter,
            catalog: trusted,
        };
    }
    catch {
        return failCurrentOperation(state, "UNKNOWN_SCHEMA");
    }
}
export function beginGuiCheckpointReplayOpen(state, checkpointId) {
    if (state.status === "listing" || state.status === "opening") {
        return { state };
    }
    const summary = typeof checkpointId === "string"
        ? selectGuiCheckpointReplayCatalogSessions(state).find((candidate) => candidate.binding.checkpointId === checkpointId)
        : undefined;
    if (summary === undefined) {
        const generation = nextGeneration(state.generation);
        return {
            state: {
                project: { ...state.project },
                generation,
                status: "error",
                catalogFilter: state.catalogFilter,
                ...(state.catalog
                    ? { catalog: structuredClone(state.catalog) }
                    : {}),
                errorCode: "INVALID_REQUEST",
            },
        };
    }
    const generation = nextGeneration(state.generation);
    const binding = { ...summary.binding };
    const next = {
        project: { ...state.project },
        generation,
        status: "opening",
        catalogFilter: state.catalogFilter,
        catalog: structuredClone(state.catalog),
        pendingBinding: binding,
    };
    return {
        state: next,
        token: operationToken(next),
        binding,
    };
}
export function applyGuiCheckpointReplayOpen(state, token, replay) {
    if (!matchesOperation(state, token, "opening") ||
        state.pendingBinding === undefined) {
        return state;
    }
    try {
        const trusted = decodeGuiCheckpointReplayProjectionJson(JSON.stringify(replay), state.pendingBinding);
        return {
            project: { ...state.project },
            generation: state.generation,
            status: "opened",
            catalogFilter: state.catalogFilter,
            catalog: structuredClone(state.catalog),
            replay: trusted,
        };
    }
    catch {
        return failCurrentOperation(state, "INVALID_RESPONSE");
    }
}
export function failGuiCheckpointReplayOperation(state, token, errorCode) {
    if (!matchesOperation(state, token) ||
        (state.status !== "listing" && state.status !== "opening")) {
        return state;
    }
    return failCurrentOperation(state, errorCode);
}
export function isGuiCheckpointReplayBrowserBusy(state) {
    return state.status === "listing" || state.status === "opening";
}
export function applyGuiCheckpointReplayCatalogFilter(state, filter) {
    if (state.catalog === undefined ||
        isGuiCheckpointReplayBrowserBusy(state)) {
        return state;
    }
    const trusted = isCatalogFilter(filter) ? filter : "all";
    if (state.catalogFilter === trusted) {
        return state;
    }
    return {
        ...state,
        project: { ...state.project },
        catalogFilter: trusted,
    };
}
export function selectGuiCheckpointReplayCatalogSessions(state) {
    const sessions = state.catalog?.sessions ?? [];
    switch (state.catalogFilter) {
        case "complete":
            return sessions.filter((session) => session.historyStatus === "complete");
        case "partial":
            return sessions.filter((session) => session.historyStatus === "partial");
        case "interrupted":
            return sessions.filter((session) => session.lifecycle === "interrupted");
        case "all":
            return sessions;
        default:
            return sessions;
    }
}
function validateProject(project) {
    const command = decodeGuiCheckpointReplayCommand({
        schemaVersion: 1,
        requestId: "validate-replay-project",
        command: "list_checkpoint_sessions",
        projectId: project.projectId,
        grantId: project.grantId,
    });
    return {
        projectId: command.projectId,
        grantId: command.grantId,
    };
}
function matchesOperation(state, token, expectedStatus) {
    return (state.project.projectId === token.projectId &&
        state.project.grantId === token.grantId &&
        state.generation === token.generation &&
        (expectedStatus === undefined || state.status === expectedStatus));
}
function operationToken(state) {
    return {
        projectId: state.project.projectId,
        grantId: state.project.grantId,
        generation: state.generation,
    };
}
function failCurrentOperation(state, errorCode) {
    return {
        project: { ...state.project },
        generation: state.generation,
        status: "error",
        catalogFilter: state.catalogFilter,
        ...(state.catalog
            ? { catalog: structuredClone(state.catalog) }
            : {}),
        errorCode,
    };
}
function nextGeneration(current) {
    return current >= Number.MAX_SAFE_INTEGER ? 1 : current + 1;
}
function isCatalogFilter(value) {
    return (value === "all" ||
        value === "complete" ||
        value === "partial" ||
        value === "interrupted");
}
