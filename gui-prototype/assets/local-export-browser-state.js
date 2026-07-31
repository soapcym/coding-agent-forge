export function bindGuiLocalExportBrowserState(state, binding) {
    if (binding === undefined)
        return undefined;
    if (state &&
        Object.entries(binding).every(([key, value]) => state.binding[key] === value)) {
        return state;
    }
    return {
        binding: { ...binding },
        generation: 0,
        status: "idle",
        format: "markdown",
        sensitiveContentConfirmed: false,
    };
}
export function setGuiLocalExportFormat(state, format) {
    if (isGuiLocalExportBusy(state) || state.projection)
        return state;
    return { ...state, format };
}
export function setGuiLocalExportSensitiveConfirmation(state, confirmed) {
    if (state.status !== "awaiting_confirmation")
        return state;
    return {
        ...state,
        sensitiveContentConfirmed: confirmed,
        error: undefined,
    };
}
export function beginGuiLocalExportOperation(state, status) {
    const generation = state.generation >= Number.MAX_SAFE_INTEGER
        ? 0
        : state.generation + 1;
    const next = {
        ...state,
        binding: { ...state.binding },
        generation,
        status,
        error: undefined,
        notice: undefined,
    };
    return {
        state: next,
        token: { generation, binding: { ...next.binding } },
    };
}
export function applyGuiLocalExportProjection(state, token, projection) {
    if (!matches(state, token) || !matchesProjection(state, projection)) {
        return state;
    }
    const status = projection.status === "approval_required"
        ? "awaiting_confirmation"
        : projection.status === "written"
            ? "written"
            : projection.status === "denied"
                ? "denied"
                : "error";
    return {
        ...state,
        status,
        projection: { ...projection },
        sensitiveContentConfirmed: false,
        error: status === "error"
            ? projection.errorCode ?? "本地导出未完成。"
            : undefined,
        notice: status === "written"
            ? "已由 Host 原子写入所选本地文件。路径未进入 renderer。"
            : status === "denied"
                ? "本地导出已取消，未写入文件。"
                : undefined,
    };
}
export function failGuiLocalExportOperation(state, token, message) {
    if (!matches(state, token))
        return state;
    return {
        ...state,
        status: "error",
        projection: undefined,
        sensitiveContentConfirmed: false,
        error: message,
    };
}
export function resetGuiLocalExport(state) {
    if (isGuiLocalExportBusy(state))
        return state;
    return {
        ...state,
        status: "idle",
        projection: undefined,
        sensitiveContentConfirmed: false,
        error: undefined,
        notice: undefined,
    };
}
export function isGuiLocalExportBusy(state) {
    return ["preparing", "writing", "denying"].includes(state.status);
}
function matches(state, token) {
    return (state.generation === token.generation &&
        Object.entries(token.binding).every(([key, value]) => state.binding[key] === value));
}
function matchesProjection(state, projection) {
    return (projection.projectId === state.binding.projectId &&
        projection.sessionId === state.binding.sessionId &&
        projection.runId === state.binding.runId);
}
