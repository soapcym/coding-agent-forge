import type {
  GuiThreadProjection,
  GuiThreadSummary,
} from "./thread-contract.js";

export interface GuiThreadProjectBinding {
  projectId: string;
  grantId: string;
}

export interface GuiThreadBrowserState {
  project: GuiThreadProjectBinding;
  catalog: GuiThreadSummary[];
  catalogTruncated: boolean;
  selected?: GuiThreadProjection;
  /** Process-local runtime Session created for the selected Thread only. */
  currentSessionId?: string;
  busy: boolean;
  error?: string;
}

export function bindGuiThreadBrowserState(
  state: GuiThreadBrowserState | undefined,
  project: GuiThreadProjectBinding,
): GuiThreadBrowserState {
  if (
    state?.project.projectId === project.projectId &&
    state.project.grantId === project.grantId
  ) {
    return state;
  }
  return {
    project: structuredClone(project),
    catalog: [],
    catalogTruncated: false,
    busy: false,
  };
}

export function setGuiThreadBusy(
  state: GuiThreadBrowserState,
): GuiThreadBrowserState {
  return { ...state, busy: true, error: undefined };
}

export function applyGuiThreadCatalog(
  state: GuiThreadBrowserState,
  threads: GuiThreadSummary[],
  truncated: boolean,
): GuiThreadBrowserState {
  const selected = state.selected;
  const retainsSelection = Boolean(
    selected && threads.some((thread) => thread.threadId === selected.threadId),
  );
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

export function applyGuiThreadProjection(
  state: GuiThreadBrowserState,
  thread: GuiThreadProjection,
): GuiThreadBrowserState {
  const sameSelection = state.selected?.threadId === thread.threadId;
  const summary: GuiThreadSummary = {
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
  ].sort(
    (left, right) =>
      right.updatedAt.localeCompare(left.updatedAt) ||
      left.threadId.localeCompare(right.threadId),
  );
  return {
    ...state,
    catalog,
    selected: structuredClone(thread),
    currentSessionId: sameSelection ? state.currentSessionId : undefined,
    busy: false,
    error: undefined,
  };
}

export function applyGuiThreadInstructionAccepted(
  state: GuiThreadBrowserState,
  threadId: string,
  sessionId: string,
): GuiThreadBrowserState {
  if (state.selected?.threadId !== threadId) return state;
  return {
    ...state,
    currentSessionId: sessionId,
    busy: false,
    error: undefined,
  };
}

export function failGuiThreadOperation(
  state: GuiThreadBrowserState,
  message: string,
): GuiThreadBrowserState {
  return { ...state, busy: false, error: message.slice(0, 1_000) };
}
