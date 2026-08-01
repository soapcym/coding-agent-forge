export function bindGuiThreadBrowserState(state, project) {
    if (state?.project.projectId === project.projectId &&
        state.project.grantId === project.grantId) {
        return state;
    }
    return {
        project: structuredClone(project),
        catalog: [],
        catalogTruncated: false,
        busy: false,
    };
}
export function setGuiThreadBusy(state) {
    return { ...state, busy: true, error: undefined };
}
export function applyGuiThreadCatalog(state, threads, truncated) {
    const selected = state.selected;
    const retainsSelection = Boolean(selected && threads.some((thread) => thread.threadId === selected.threadId));
    return {
        ...state,
        catalog: structuredClone(threads),
        catalogTruncated: truncated,
        ...(retainsSelection
            ? { selected, currentSessionId: state.currentSessionId }
            : { selected: undefined, currentSessionId: undefined }),
        busy: false,
        error: undefined,
    };
}
export function applyGuiThreadProjection(state, thread) {
    const sameSelection = state.selected?.threadId === thread.threadId;
    const summary = {
        threadId: thread.threadId,
        title: thread.title,
        createdAt: thread.createdAt,
        updatedAt: thread.updatedAt,
        messageCount: thread.messageCount,
        runCount: thread.runCount,
    };
    const catalog = [
        summary,
        ...state.catalog.filter((entry) => entry.threadId !== thread.threadId),
    ].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) ||
        left.threadId.localeCompare(right.threadId));
    return {
        ...state,
        catalog,
        selected: structuredClone(thread),
        currentSessionId: sameSelection ? state.currentSessionId : undefined,
        busy: false,
        error: undefined,
    };
}
export function applyGuiThreadInstructionAccepted(state, threadId, sessionId) {
    if (state.selected?.threadId !== threadId)
        return state;
    return {
        ...state,
        currentSessionId: sessionId,
        busy: false,
        error: undefined,
    };
}
export function failGuiThreadOperation(state, message) {
    return { ...state, busy: false, error: message.slice(0, 1_000) };
}
