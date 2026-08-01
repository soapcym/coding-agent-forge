import { buildCoreGuiView } from "./core-view.js";
import {
  applyCoreEventPage,
  applyCoreEvents,
  applyInspectorData,
  createCoreGuiState,
  increaseSelectedTimelineWindow,
  markSelectedStreamReconnecting,
  mergeCoreSnapshot,
  selectCoreProject,
  selectCoreSession,
  selectedCoreProject,
  selectedCoreSession,
  setEventGapFailure,
  setHostFailure,
  setSessionEventGapFailure,
  setSessionHostFailure,
  setSelectedNotice,
  setProjectInspectorBusy,
  setProjectInspectorError,
  updateSelectedDraft,
  type CoreGuiState,
  type CoreProjectState,
} from "./core-state.js";
import { mountGuiView } from "./dom-renderer.js";
import {
  GuiTransportError,
  HttpGuiInspectorTransport,
  HttpGuiTransport,
} from "./transport.js";
import { resolveStudyAiDesktopBridge } from "./desktop-bridge.js";
import {
  applyApprovalGuiGrantRevoked,
  applyApprovalGuiResolution,
  applyApprovalGuiStateProjection,
  approvalActionBinding,
  approvalCardKey,
  createApprovalRendererState,
  setApprovalBusy,
  setApprovalError,
  type ApprovalRendererState,
} from "../gui-approval/approval-card.js";
import {
  ApprovalTransportError,
  HttpGuiApprovalTransport,
} from "../gui-approval/approval-transport.js";
import {
  applyGuiCheckpointReplayCatalogFilter,
  applyGuiCheckpointReplayCatalog,
  applyGuiCheckpointReplayOpen,
  beginGuiCheckpointReplayCatalogList,
  beginGuiCheckpointReplayOpen,
  bindGuiCheckpointReplayBrowserState,
  failGuiCheckpointReplayOperation,
  isGuiCheckpointReplayBrowserBusy,
  type GuiCheckpointReplayBrowserErrorCode,
  type GuiCheckpointReplayBrowserState,
} from "../gui-replay/replay-browser-state.js";
import {
  GuiCheckpointReplayTransportError,
  HttpGuiCheckpointReplayTransport,
} from "../gui-replay/replay-transport.js";
import {
  applyGuiDisplayPreferenceChange,
  defaultGuiDisplayPreferences,
  resetGuiDisplayPreferences,
} from "../gui-preferences/renderer-display-preferences.js";
import {
  applyGuiContextResumeCompleted,
  applyGuiContextResumeLoad,
  applyGuiContextResumeSettings,
  applyGuiContextSessionDeleted,
  beginGuiContextResumeOperation,
  bindGuiContextResumeBrowserState,
  failGuiContextResumeOperation,
  isGuiContextResumeBusy,
  selectGuiRecoveryCandidate,
  selectedGuiRecoveryCandidate,
  updateGuiRecoveryInstruction,
  type GuiContextResumeBrowserState,
} from "../gui-context/context-resume-browser-state.js";
import {
  GuiContextResumeTransportError,
  HttpGuiContextResumeTransport,
} from "../gui-context/context-resume-transport.js";
import type { GuiSharedSettingsPatch } from "../gui-context/context-resume-browser-contract.js";
import {
  applyGuiLocalExportProjection,
  beginGuiLocalExportOperation,
  bindGuiLocalExportBrowserState,
  failGuiLocalExportOperation,
  isGuiLocalExportBusy,
  resetGuiLocalExport,
  setGuiLocalExportFormat,
  setGuiLocalExportSensitiveConfirmation,
  type GuiLocalExportBrowserState,
} from "../gui-export/local-export-browser-state.js";
import {
  GuiLocalExportTransportError,
  HttpGuiLocalExportTransport,
} from "../gui-export/local-export-transport.js";
import {
  applyGuiThreadCatalog,
  applyGuiThreadInstructionAccepted,
  applyGuiThreadProjection,
  bindGuiThreadBrowserState,
  failGuiThreadOperation,
  setGuiThreadBusy,
  type GuiThreadBrowserState,
} from "../gui-thread/thread-browser-state.js";
import {
  GuiThreadTransportError,
  HttpGuiThreadTransport,
} from "../gui-thread/thread-transport.js";

const root = document.querySelector<HTMLElement>("#app");
if (root === null) {
  throw new Error("Missing GUI prototype root.");
}

const desktopBridge = resolveStudyAiDesktopBridge(globalThis);
const transport = new HttpGuiTransport(desktopBridge?.core);
const inspectorTransport = new HttpGuiInspectorTransport(
  desktopBridge?.inspector,
);
const approvalTransport = new HttpGuiApprovalTransport(
  desktopBridge?.approval,
);
const replayTransport = new HttpGuiCheckpointReplayTransport(
  desktopBridge?.replay,
);
const contextResumeTransport = new HttpGuiContextResumeTransport(
  desktopBridge?.contextResume,
);
const localExportTransport = new HttpGuiLocalExportTransport(
  desktopBridge?.localExport,
);
const threadTransport = new HttpGuiThreadTransport(desktopBridge?.thread);
const approvalsBySession =
  new Map<string, ApprovalRendererState>();
const approvalRefreshGenerationBySession = new Map<string, number>();
let replayState: GuiCheckpointReplayBrowserState | undefined;
let contextResumeState: GuiContextResumeBrowserState | undefined;
let localExportState: GuiLocalExportBrowserState | undefined;
let threadState: GuiThreadBrowserState | undefined;
let displayPreferences = defaultGuiDisplayPreferences();
let state: CoreGuiState = {
  projects: [],
  connection: "disconnected",
};
let pollInFlight = false;

function render(focusKey?: string): void {
  mountGuiView(
    root!,
    buildCoreGuiView(
      state,
      selectedApprovalState(),
      selectedReplayState(),
      displayPreferences,
      selectedContextResumeState(),
      selectedLocalExportState(),
      selectedThreadState(),
    ),
  );
  root?.removeAttribute("aria-busy");
  if (focusKey !== undefined) {
    const target = Array.from(
      root?.querySelectorAll<HTMLElement>("[data-focus-key]") ?? [],
    ).find((element) => element.dataset.focusKey === focusKey);
    if (target && target !== target.ownerDocument.activeElement) {
      target.focus();
    }
  }
}

function selectedThreadState(): GuiThreadBrowserState | undefined {
  const project = selectedCoreProject(state);
  if (!project) {
    threadState = undefined;
    return undefined;
  }
  threadState = bindGuiThreadBrowserState(threadState, {
    projectId: project.projectId,
    grantId: project.grantId,
  });
  return threadState;
}

function selectedLocalExportState():
  | GuiLocalExportBrowserState
  | undefined {
  const project = selectedCoreProject(state);
  const session = project ? selectedCoreSession(project) : undefined;
  const runId = session?.lastRun?.runId;
  if (
    desktopBridge?.localExport === undefined ||
    !project ||
    !session ||
    !runId
  ) {
    localExportState = undefined;
    return undefined;
  }
  localExportState = bindGuiLocalExportBrowserState(
    localExportState,
    {
      projectId: project.projectId,
      grantId: project.grantId,
      sessionId: session.sessionId,
      runId,
    },
  );
  return localExportState;
}

function selectedContextResumeState():
  | GuiContextResumeBrowserState
  | undefined {
  const project = selectedCoreProject(state);
  if (!project) {
    contextResumeState = undefined;
    return undefined;
  }
  contextResumeState = bindGuiContextResumeBrowserState(
    contextResumeState,
    {
      projectId: project.projectId,
      grantId: project.grantId,
    },
  );
  return contextResumeState;
}

function selectedReplayState():
  | GuiCheckpointReplayBrowserState
  | undefined {
  const project = selectedCoreProject(state);
  if (!project) {
    replayState = undefined;
    return undefined;
  }
  replayState = bindGuiCheckpointReplayBrowserState(replayState, {
    projectId: project.projectId,
    grantId: project.grantId,
  });
  return replayState;
}

function selectedApprovalState(): ApprovalRendererState | undefined {
  const project = selectedCoreProject(state);
  const session = project ? selectedCoreSession(project) : undefined;
  return session
    ? approvalsBySession.get(session.sessionId) ??
        createApprovalRendererState()
    : undefined;
}

function setSessionApprovalState(
  sessionId: string,
  approvalState: ApprovalRendererState,
): void {
  approvalsBySession.set(sessionId, approvalState);
}

function advanceApprovalRefreshGeneration(sessionId: string): number {
  const current =
    approvalRefreshGenerationBySession.get(sessionId) ?? 0;
  const next =
    current >= Number.MAX_SAFE_INTEGER ? 0 : current + 1;
  approvalRefreshGenerationBySession.set(sessionId, next);
  return next;
}

function pruneRendererStates(): void {
  const retainedSessionIds = new Set(
    state.projects.flatMap((project) =>
      project.sessionStates.map((session) => session.sessionId),
    ),
  );
  for (const sessionId of approvalsBySession.keys()) {
    if (!retainedSessionIds.has(sessionId)) {
      approvalsBySession.delete(sessionId);
    }
  }
  for (const sessionId of approvalRefreshGenerationBySession.keys()) {
    if (!retainedSessionIds.has(sessionId)) {
      approvalRefreshGenerationBySession.delete(sessionId);
    }
  }
  if (
    replayState &&
    !state.projects.some(
      (project) =>
        project.projectId === replayState!.project.projectId &&
        project.grantId === replayState!.project.grantId,
    )
  ) {
    replayState = undefined;
  }
  if (
    contextResumeState &&
    !state.projects.some(
      (project) =>
        project.projectId ===
          contextResumeState!.project.projectId &&
        project.grantId === contextResumeState!.project.grantId,
    )
  ) {
    contextResumeState = undefined;
  }
  if (
    localExportState &&
    !state.projects.some(
      (project) =>
        project.projectId ===
          localExportState!.binding.projectId &&
        project.grantId === localExportState!.binding.grantId,
    )
  ) {
    localExportState = undefined;
  }
  if (
    threadState &&
    !state.projects.some(
      (project) =>
        project.projectId === threadState!.project.projectId &&
        project.grantId === threadState!.project.grantId,
    )
  ) {
    threadState = undefined;
  }
}

async function prepareLocalExport(): Promise<void> {
  const current = localExportState;
  if (!current || isGuiLocalExportBusy(current)) return;
  const started = beginGuiLocalExportOperation(
    current,
    "preparing",
  );
  localExportState = started.state;
  render();
  try {
    const projection = await localExportTransport.prepare(
      current.binding,
      current.format,
    );
    if (localExportState) {
      localExportState = applyGuiLocalExportProjection(
        localExportState,
        started.token,
        projection,
      );
    }
  } catch (error) {
    if (localExportState) {
      localExportState = failGuiLocalExportOperation(
        localExportState,
        started.token,
        localExportErrorMessage(error),
      );
    }
  }
  render("local-export-prepare");
}

async function resolveLocalExport(
  decision: "approve" | "deny",
): Promise<void> {
  const current = localExportState;
  const projection = current?.projection;
  if (
    !current ||
    !projection ||
    current.status !== "awaiting_confirmation" ||
    (decision === "approve" &&
      !current.sensitiveContentConfirmed)
  ) {
    return;
  }
  const started = beginGuiLocalExportOperation(
    current,
    decision === "approve" ? "writing" : "denying",
  );
  localExportState = started.state;
  render();
  try {
    const resolved = await localExportTransport.confirm(
      current.binding,
      projection,
      decision,
      {
        overwrite:
          decision === "approve" && projection.overwriteRequired,
        sensitiveContentConfirmed:
          decision === "approve" &&
          current.sensitiveContentConfirmed,
      },
    );
    if (localExportState) {
      localExportState = applyGuiLocalExportProjection(
        localExportState,
        started.token,
        resolved,
      );
    }
  } catch (error) {
    if (localExportState) {
      localExportState = failGuiLocalExportOperation(
        localExportState,
        started.token,
        localExportErrorMessage(error),
      );
    }
  }
  render("local-export-prepare");
}

function localExportErrorMessage(error: unknown): string {
  return error instanceof GuiLocalExportTransportError
    ? `${error.code}: ${error.message}`
    : "本地安全导出失败。";
}

async function refreshSelectedApprovalState(): Promise<void> {
  const project = selectedCoreProject(state);
  const session = project ? selectedCoreSession(project) : undefined;
  if (!project || !session) {
    return;
  }
  const generation = advanceApprovalRefreshGeneration(
    session.sessionId,
  );
  const current =
    approvalsBySession.get(session.sessionId) ??
    createApprovalRendererState();
  let projection: Awaited<
    ReturnType<typeof approvalTransport.inspect>
  >;
  try {
    projection = await approvalTransport.inspect({
      projectId: project.projectId,
      grantId: project.grantId,
      sessionId: session.sessionId,
    });
  } catch (error) {
    if (
      approvalRefreshGenerationBySession.get(session.sessionId) !==
      generation
    ) {
      return;
    }
    throw error;
  }
  if (
    approvalRefreshGenerationBySession.get(session.sessionId) !==
    generation
  ) {
    return;
  }
  setSessionApprovalState(
    session.sessionId,
    applyApprovalGuiStateProjection(current, projection),
  );
}

async function refreshSelectedApprovalStateSafely(): Promise<void> {
  const project = selectedCoreProject(state);
  const session = project ? selectedCoreSession(project) : undefined;
  if (!session) {
    return;
  }
  if (approvalsBySession.get(session.sessionId)?.busy === true) {
    return;
  }
  try {
    await refreshSelectedApprovalState();
  } catch (error) {
    const message =
      error instanceof ApprovalTransportError
        ? `${error.code}: ${error.message}`
        : "本地 Approval Core 安全投影不可用。";
    setSessionApprovalState(
      session.sessionId,
      setApprovalError(
        approvalsBySession.get(session.sessionId) ??
          createApprovalRendererState(),
        message,
      ),
    );
  }
}

async function refreshContextResume(
  project: CoreProjectState,
): Promise<void> {
  const current = contextResumeState;
  if (
    current === undefined ||
    current.project.projectId !== project.projectId ||
    current.project.grantId !== project.grantId ||
    isGuiContextResumeBusy(current)
  ) {
    return;
  }
  const started = beginGuiContextResumeOperation(
    current,
    "loading",
  );
  contextResumeState = started.state;
  render();
  try {
    const [settings, candidates] = await Promise.all([
      contextResumeTransport.getSettings(),
      contextResumeTransport.listCandidates({
        projectId: project.projectId,
        grantId: project.grantId,
      }),
    ]);
    if (contextResumeState) {
      contextResumeState = applyGuiContextResumeLoad(
        contextResumeState,
        started.token,
        settings,
        candidates,
      );
    }
  } catch (error) {
    if (contextResumeState) {
      contextResumeState = failGuiContextResumeOperation(
        contextResumeState,
        started.token,
        contextResumeErrorMessage(error),
      );
    }
  }
  render("context-refresh");
}

async function updateContextSetting(
  project: CoreProjectState,
  patch: GuiSharedSettingsPatch,
): Promise<void> {
  const current = contextResumeState;
  if (
    current === undefined ||
    current.project.projectId !== project.projectId ||
    current.project.grantId !== project.grantId ||
    current.settings === undefined ||
    isGuiContextResumeBusy(current)
  ) {
    return;
  }
  const started = beginGuiContextResumeOperation(
    current,
    "updating",
  );
  contextResumeState = started.state;
  render();
  try {
    const settings = await contextResumeTransport.updateSettings(
      current.settings.settings.revision,
      patch,
    );
    if (contextResumeState) {
      contextResumeState = applyGuiContextResumeSettings(
        contextResumeState,
        started.token,
        settings,
      );
    }
  } catch (error) {
    if (contextResumeState) {
      contextResumeState = failGuiContextResumeOperation(
        contextResumeState,
        started.token,
        contextResumeErrorMessage(error),
      );
    }
  }
  render("context-refresh");
}

async function resumeContextCandidate(
  project: CoreProjectState,
  candidateId: string,
): Promise<void> {
  const current = contextResumeState;
  const candidate = current
    ? selectedGuiRecoveryCandidate(current)
    : undefined;
  if (
    current === undefined ||
    candidate === undefined ||
    candidate.candidateId !== candidateId ||
    current.project.projectId !== project.projectId ||
    current.project.grantId !== project.grantId ||
    current.instruction.trim().length === 0 ||
    isGuiContextResumeBusy(current)
  ) {
    return;
  }
  const started = beginGuiContextResumeOperation(
    current,
    "resuming",
  );
  contextResumeState = started.state;
  render();
  try {
    const result = await contextResumeTransport.resume(
      {
        projectId: project.projectId,
        grantId: project.grantId,
      },
      candidate,
      current.instruction,
      true,
    );
    if (contextResumeState) {
      contextResumeState = applyGuiContextResumeCompleted(
        contextResumeState,
        started.token,
        candidate.candidateId,
        result.runId,
      );
    }
    await refreshSnapshot();
    await syncSelectedSession();
  } catch (error) {
    if (contextResumeState) {
      contextResumeState = failGuiContextResumeOperation(
        contextResumeState,
        started.token,
        contextResumeErrorMessage(error),
      );
    }
  }
  render("context-refresh");
}

async function deleteContextSession(
  project: CoreProjectState,
  sessionId: string,
): Promise<void> {
  const current = contextResumeState;
  if (
    current === undefined ||
    current.project.projectId !== project.projectId ||
    current.project.grantId !== project.grantId ||
    isGuiContextResumeBusy(current)
  ) {
    return;
  }
  const started = beginGuiContextResumeOperation(
    current,
    "deleting",
  );
  contextResumeState = started.state;
  render();
  try {
    const result = await contextResumeTransport.deleteSession(
      {
        projectId: project.projectId,
        grantId: project.grantId,
      },
      sessionId,
      true,
    );
    if (contextResumeState) {
      contextResumeState = applyGuiContextSessionDeleted(
        contextResumeState,
        started.token,
        result.sessionId,
      );
    }
    await refreshSnapshot();
    await refreshReplayCatalog(project);
  } catch (error) {
    if (contextResumeState) {
      contextResumeState = failGuiContextResumeOperation(
        contextResumeState,
        started.token,
        contextResumeErrorMessage(error),
      );
    }
  }
  render("context-refresh");
}

function contextResumeErrorMessage(error: unknown): string {
  return error instanceof GuiContextResumeTransportError
    ? `${error.code}: ${error.message}`
    : "本地 Context/Resume Core 操作失败。";
}

async function refreshSnapshot(): Promise<void> {
  const data = await transport.command({ command: "get_snapshot" });
  if (data.kind !== "snapshot") {
    throw new Error("Unexpected Core Host response.");
  }
  state =
    state.projects.length === 0
      ? createCoreGuiState(data.snapshot)
      : mergeCoreSnapshot(state, data.snapshot);
  pruneRendererStates();
}

async function refreshThreadCatalog(
  project: CoreProjectState,
): Promise<void> {
  threadState = setGuiThreadBusy(
    bindGuiThreadBrowserState(threadState, {
      projectId: project.projectId,
      grantId: project.grantId,
    }),
  );
  render();
  try {
    const data = await threadTransport.command({
      command: "list_threads",
      projectId: project.projectId,
      grantId: project.grantId,
    });
    if (data.kind !== "thread_catalog") {
      throw new Error("Unexpected Thread catalog response.");
    }
    threadState = applyGuiThreadCatalog(
      threadState,
      data.threads,
      data.truncated,
    );
  } catch (error) {
    threadState = failGuiThreadOperation(
      threadState,
      error instanceof GuiThreadTransportError
        ? `${error.code}: ${error.message}`
        : "本地 Thread 列表不可用。",
    );
  }
  render();
}

async function openSelectedThread(
  project: CoreProjectState,
  threadId: string,
): Promise<void> {
  threadState = setGuiThreadBusy(
    bindGuiThreadBrowserState(threadState, {
      projectId: project.projectId,
      grantId: project.grantId,
    }),
  );
  render();
  try {
    const data = await threadTransport.command({
      command: "open_thread",
      projectId: project.projectId,
      grantId: project.grantId,
      threadId,
    });
    if (data.kind !== "thread_opened") {
      throw new Error("Unexpected Thread open response.");
    }
    threadState = applyGuiThreadProjection(threadState, data.thread);
  } catch (error) {
    threadState = failGuiThreadOperation(
      threadState,
      error instanceof GuiThreadTransportError
        ? `${error.code}: ${error.message}`
        : "本地 Thread 历史不可用。",
    );
  }
  render("task-input");
}

async function createThread(project: CoreProjectState): Promise<void> {
  threadState = setGuiThreadBusy(
    bindGuiThreadBrowserState(threadState, {
      projectId: project.projectId,
      grantId: project.grantId,
    }),
  );
  render();
  try {
    const data = await threadTransport.command({
      command: "create_thread",
      projectId: project.projectId,
      grantId: project.grantId,
    });
    if (data.kind !== "thread_created") {
      throw new Error("Unexpected Thread create response.");
    }
    threadState = applyGuiThreadProjection(threadState, data.thread);
  } catch (error) {
    threadState = failGuiThreadOperation(
      threadState,
      error instanceof GuiThreadTransportError
        ? `${error.code}: ${error.message}`
        : "新建 Thread 失败。",
    );
  }
  render("task-input");
}

async function syncSelectedSession(
  mode: "latest" | "older" = "latest",
): Promise<void> {
  const project = selectedCoreProject(state);
  const session = project ? selectedCoreSession(project) : undefined;
  if (!project || !session) {
    return;
  }
  const data = await transport.command({
    command: "sync_events",
    projectId: project.projectId,
    grantId: project.grantId,
    sessionId: session.sessionId,
    ...(mode === "older" && session.firstSequence >= 0
      ? { beforeSequence: session.firstSequence }
      : {}),
  });
  if (data.kind !== "event_page") {
    throw new Error("Unexpected event page response.");
  }
  state = applyCoreEventPage(
    state,
    project.projectId,
    session.sessionId,
    data.events,
    data.page,
    mode,
  );
  await refreshSelectedApprovalStateSafely();
}

async function runAction(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    const message =
      error instanceof GuiTransportError
        ? `${error.code}: ${error.message}`
        : "本地 Core Host 操作失败。";
    if (
      error instanceof GuiTransportError &&
      error.code === "EVENT_GAP"
    ) {
      state = setEventGapFailure(state, message);
    } else if (
      error instanceof GuiTransportError &&
      error.code !== "HOST_UNAVAILABLE" &&
      error.code !== "UNKNOWN_SCHEMA"
    ) {
      state = setSelectedNotice(state, message);
    } else {
      state = setHostFailure(state, message);
    }
  }
  render();
}

async function runInspectorAction(
  projectId: string,
  action: () => Promise<void>,
): Promise<void> {
  state = setProjectInspectorBusy(state, projectId, true);
  render();
  try {
    await action();
  } catch (error) {
    const message =
      error instanceof GuiTransportError
        ? `${error.code}: ${error.message}`
        : "本地只读 Inspector 操作失败。";
    state = setProjectInspectorError(state, projectId, message);
  }
  render();
}

async function runApprovalAction(
  sessionId: string,
  action: () => Promise<void>,
): Promise<void> {
  advanceApprovalRefreshGeneration(sessionId);
  const current =
    approvalsBySession.get(sessionId) ??
    createApprovalRendererState();
  setSessionApprovalState(
    sessionId,
    setApprovalBusy(current, true),
  );
  render();
  try {
    await action();
  } catch (error) {
    const message =
      error instanceof ApprovalTransportError
        ? `${error.code}: ${error.message}`
        : "本地 Approval Core 操作失败。";
    try {
      await refreshSelectedApprovalState();
    } catch {
      // Preserve the exact Approval transport error; never infer approval.
    }
    const latest =
      approvalsBySession.get(sessionId) ??
      createApprovalRendererState();
    setSessionApprovalState(
      sessionId,
      setApprovalError(latest, message),
    );
  } finally {
    const latest =
      approvalsBySession.get(sessionId) ??
      createApprovalRendererState();
    if (latest.busy) {
      setSessionApprovalState(
        sessionId,
        setApprovalBusy(latest, false),
      );
    }
  }
  render();
}

async function refreshReplayCatalog(
  project: CoreProjectState,
): Promise<void> {
  const current = replayState;
  if (
    current === undefined ||
    current.project.projectId !== project.projectId ||
    current.project.grantId !== project.grantId ||
    isGuiCheckpointReplayBrowserBusy(current)
  ) {
    return;
  }
  const started = beginGuiCheckpointReplayCatalogList(current);
  replayState = started.state;
  render();
  try {
    const catalog = await replayTransport.listSessions({
      projectId: project.projectId,
      grantId: project.grantId,
    });
    const latest = replayState;
    if (latest) {
      replayState = applyGuiCheckpointReplayCatalog(
        latest,
        started.token,
        catalog,
      );
    }
  } catch (error) {
    const latest = replayState;
    if (latest) {
      replayState = failGuiCheckpointReplayOperation(
        latest,
        started.token,
        replayErrorCode(error),
      );
    }
  }
  render("replay-list");
}

async function openCheckpointReplay(
  project: CoreProjectState,
  checkpointId: unknown,
): Promise<void> {
  const current = replayState;
  if (
    current === undefined ||
    current.project.projectId !== project.projectId ||
    current.project.grantId !== project.grantId ||
    isGuiCheckpointReplayBrowserBusy(current)
  ) {
    return;
  }
  const started = beginGuiCheckpointReplayOpen(
    current,
    checkpointId,
  );
  replayState = started.state;
  render();
  if (!started.token || !started.binding) {
    return;
  }
  try {
    const replay = await replayTransport.openReplay(
      {
        projectId: project.projectId,
        grantId: project.grantId,
      },
      started.binding,
    );
    const latest = replayState;
    if (latest) {
      replayState = applyGuiCheckpointReplayOpen(
        latest,
        started.token,
        replay,
      );
    }
  } catch (error) {
    const latest = replayState;
    if (latest) {
      replayState = failGuiCheckpointReplayOperation(
        latest,
        started.token,
        replayErrorCode(error),
      );
    }
  }
  render(`replay-${started.binding.checkpointId}`);
}

function replayErrorCode(
  error: unknown,
): GuiCheckpointReplayBrowserErrorCode {
  return error instanceof GuiCheckpointReplayTransportError
    ? error.code
    : "HOST_UNAVAILABLE";
}

root.addEventListener("input", (event) => {
  const target = event.target;
  if (
    target instanceof HTMLTextAreaElement &&
    target.dataset.role === "task-input"
  ) {
    state = updateSelectedDraft(state, target.value);
    render("task-input");
    return;
  }
  if (
    target instanceof HTMLTextAreaElement &&
    target.dataset.role === "context-resume-instruction" &&
    contextResumeState !== undefined
  ) {
    contextResumeState = updateGuiRecoveryInstruction(
      contextResumeState,
      target.value,
    );
    render("context-resume-instruction");
    return;
  }
  if (
    target instanceof HTMLInputElement &&
    target.dataset.role ===
      "local-export-sensitive-confirmation" &&
    localExportState !== undefined
  ) {
    localExportState = setGuiLocalExportSensitiveConfirmation(
      localExportState,
      target.checked,
    );
    render();
  }
});

root.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof Element)) {
    return;
  }
  const button = target.closest<HTMLButtonElement>("button[data-action]");
  if (button === null || button.disabled) {
    return;
  }
  const action = button.dataset.action;
  if (action === "set-display-preference") {
    const key = button.dataset.preferenceKey;
    const value = button.dataset.preferenceValue;
    const result = applyGuiDisplayPreferenceChange(
      displayPreferences,
      { key, value },
    );
    displayPreferences = result.preferences;
    render(
      result.ok &&
      typeof key === "string" &&
      typeof value === "string"
        ? `display-${key}-${value}`
        : "display-reset",
    );
    return;
  }
  if (action === "reset-display-preferences") {
    displayPreferences = resetGuiDisplayPreferences();
    render("display-reset");
    return;
  }
  if (action === "request-add-directory") {
    void runAction(async () => {
      const data = await transport.command({
        command: "request_project_grant",
      });
      if (data.kind !== "project_granted") {
        throw new Error("Unexpected grant response.");
      }
      await refreshSnapshot();
      const selected = selectedCoreProject(state);
      if (selected) await refreshThreadCatalog(selected);
    });
    return;
  }
  if (action === "select-project") {
    const project = state.projects.find(
      (candidate) =>
        candidate.projectId === button.dataset.projectId,
    );
    if (!project) {
      return;
    }
    void runAction(async () => {
      const data = await transport.command({
        command: "select_project",
        projectId: project.projectId,
        grantId: project.grantId,
      });
      if (data.kind !== "project_selected") {
        throw new Error("Unexpected project response.");
      }
      state = selectCoreProject(state, project.projectId);
      await refreshSnapshot();
      await syncSelectedSession();
      const selected = selectedCoreProject(state);
      if (selected) await refreshThreadCatalog(selected);
    });
    return;
  }
  const project = selectedCoreProject(state);
  if (!project) {
    return;
  }
  if (action === "thread-create") {
    void createThread(project);
    return;
  }
  if (action === "thread-open") {
    const threadId = button.dataset.threadId;
    if (threadId) void openSelectedThread(project, threadId);
    return;
  }
  if (action === "local-export-format") {
    const format = button.dataset.exportFormat;
    if (
      localExportState &&
      (format === "markdown" || format === "json")
    ) {
      localExportState = setGuiLocalExportFormat(
        localExportState,
        format,
      );
      render();
    }
    return;
  }
  if (action === "local-export-prepare") {
    void prepareLocalExport();
    return;
  }
  if (action === "local-export-confirm") {
    void resolveLocalExport("approve");
    return;
  }
  if (action === "local-export-deny") {
    void resolveLocalExport("deny");
    return;
  }
  if (action === "local-export-reset") {
    if (localExportState) {
      localExportState = resetGuiLocalExport(localExportState);
      render("local-export-prepare");
    }
    return;
  }
  if (action === "context-refresh") {
    void refreshContextResume(project);
    return;
  }
  if (action === "context-update-setting") {
    const key = button.dataset.contextSettingKey;
    const raw = button.dataset.contextSettingValue;
    const value = raw === undefined ? Number.NaN : Number(raw);
    if (
      (key !== "contextMaxMessages" &&
        key !== "contextMaxBytes") ||
      !Number.isSafeInteger(value)
    ) {
      return;
    }
    void updateContextSetting(project, { [key]: value });
    return;
  }
  if (action === "context-toggle-terminal-checkpoint") {
    const value = button.dataset.contextSettingValue;
    if (value !== "true" && value !== "false") return;
    void updateContextSetting(project, {
      checkpointOnTerminal: value === "true",
    });
    return;
  }
  if (action === "context-select-candidate") {
    if (contextResumeState === undefined) return;
    contextResumeState = selectGuiRecoveryCandidate(
      contextResumeState,
      button.dataset.contextCandidateId,
    );
    render("context-resume-instruction");
    return;
  }
  if (action === "context-confirm-resume") {
    const candidateId = button.dataset.contextCandidateId;
    if (
      !candidateId ||
      !window.confirm(
        "确认恢复？Core 将重新校验当前 workspace/grant，以新指令创建新 run，并要求 fresh approval；不会重放旧工具调用、旧审批或 provider state。",
      )
    ) {
      return;
    }
    void resumeContextCandidate(project, candidateId);
    return;
  }
  if (action === "context-delete-session") {
    const candidateId = button.dataset.contextCandidateId;
    const candidate = contextResumeState?.candidates.find(
      (item) => item.candidateId === candidateId,
    );
    if (
      !candidateId ||
      !candidate ||
      !window.confirm(
        "永久删除该 session 的本地 Core checkpoints？这不会删除 renderer 显示偏好，且不能撤销。",
      )
    ) {
      return;
    }
    void deleteContextSession(project, candidate.sessionId);
    return;
  }
  if (action === "context-delete-saved-session") {
    const sessionId = button.dataset.contextSessionId;
    const savedSession = replayState?.catalog?.sessions.find(
      (session) =>
        session.binding.projectId === project.projectId &&
        session.binding.sessionId === sessionId,
    );
    if (
      !sessionId ||
      !savedSession ||
      !window.confirm(
        "永久删除该 session 的全部本地 Core checkpoints？renderer 显示偏好不会被删除，操作不能撤销。",
      )
    ) {
      return;
    }
    void deleteContextSession(project, savedSession.binding.sessionId);
    return;
  }
  if (action === "replay-list") {
    void refreshReplayCatalog(project);
    return;
  }
  if (action === "replay-filter") {
    const current = replayState;
    if (
      current === undefined ||
      current.project.projectId !== project.projectId ||
      current.project.grantId !== project.grantId
    ) {
      return;
    }
    replayState = applyGuiCheckpointReplayCatalogFilter(
      current,
      button.dataset.replayFilterValue,
    );
    render(`replay-filter-${replayState.catalogFilter}`);
    return;
  }
  if (action === "replay-open") {
    const checkpointId = button.dataset.replayCheckpointId;
    if (
      !checkpointId ||
      !window.confirm(
        "打开只读 checkpoint？内容可能包含敏感任务文本，但不会恢复、执行、删除或导出。",
      )
    ) {
      return;
    }
    void openCheckpointReplay(project, checkpointId);
    return;
  }
  const selectedSession = selectedCoreSession(project);
  if (
    selectedSession &&
    [
      "approval-allow-once",
      "approval-allow-session",
      "approval-deny",
      "approval-cancel",
    ].includes(action ?? "")
  ) {
    const approvalKey = button.dataset.approvalKey;
    const approvalState =
      approvalsBySession.get(selectedSession.sessionId) ??
      createApprovalRendererState();
    const card = approvalState.cards.find(
      (candidate) =>
        approvalCardKey(candidate.binding) === approvalKey,
    );
    const binding = card
      ? approvalActionBinding(card)
      : undefined;
    if (
      approvalState.error !== undefined ||
      !binding ||
      binding.sessionId !== selectedSession.sessionId
    ) {
      setSessionApprovalState(
        selectedSession.sessionId,
        setApprovalError(
          approvalState,
          "INVALID_REQUEST: 当前审批卡片不是可操作的 Core v2 pending binding。",
        ),
      );
      render();
      return;
    }
    const requiresConfirmation =
      action === "approval-allow-once"
        ? "确认仅允许这一次精确绑定的工具调用？Core 仍会再次执行 policy、grant 与 liveness 校验。"
        : action === "approval-allow-session"
          ? "确认创建 5 分钟、仅限当前 session/工具/精确输入与 policy 的授权？"
          : action === "approval-cancel"
            ? "确认拒绝本次工具调用并取消精确匹配的当前 run？"
            : undefined;
    if (
      requiresConfirmation &&
      !window.confirm(requiresConfirmation)
    ) {
      return;
    }
    void runApprovalAction(
      selectedSession.sessionId,
      async () => {
        const target = {
          projectId: project.projectId,
          grantId: project.grantId,
          sessionId: selectedSession.sessionId,
        };
        const result =
          action === "approval-allow-once"
            ? await approvalTransport.allow(
                target,
                binding,
                "once",
              )
            : action === "approval-allow-session"
              ? await approvalTransport.allow(
                  target,
                  binding,
                  "session",
                )
              : action === "approval-cancel"
                ? await approvalTransport.cancel(target, binding)
                : await approvalTransport.deny(target, binding);
        const latest =
          approvalsBySession.get(selectedSession.sessionId) ??
          createApprovalRendererState();
        setSessionApprovalState(
          selectedSession.sessionId,
          applyApprovalGuiResolution(
            latest,
            binding,
            result.decision,
            result.grant,
          ),
        );
        await refreshSelectedApprovalState();
      },
    );
    return;
  }
  if (
    action === "approval-revoke-grant" &&
    selectedSession
  ) {
    const revocationId = button.dataset.revocationId;
    const approvalState =
      approvalsBySession.get(selectedSession.sessionId) ??
      createApprovalRendererState();
    const grant = approvalState.grants.find(
      (candidate) =>
        candidate.revocationId === revocationId &&
        candidate.sessionId === selectedSession.sessionId &&
        candidate.status === "active",
    );
    if (
      approvalState.error !== undefined ||
      !grant ||
      !window.confirm("确认撤销这条有限 session grant？")
    ) {
      return;
    }
    void runApprovalAction(
      selectedSession.sessionId,
      async () => {
        const revoked = await approvalTransport.revoke(
          {
            projectId: project.projectId,
            grantId: project.grantId,
            sessionId: selectedSession.sessionId,
          },
          grant.revocationId,
        );
        const latest =
          approvalsBySession.get(selectedSession.sessionId) ??
          createApprovalRendererState();
        setSessionApprovalState(
          selectedSession.sessionId,
          applyApprovalGuiGrantRevoked(latest, revoked),
        );
        await refreshSelectedApprovalState();
      },
    );
    return;
  }
  if (action === "select-session") {
    const sessionId = button.dataset.sessionId;
    if (!sessionId) {
      return;
    }
    void runAction(async () => {
      const data = await transport.command({
        command: "select_session",
        projectId: project.projectId,
        grantId: project.grantId,
        sessionId,
      });
      if (data.kind !== "session_selected") {
        throw new Error("Unexpected session selection response.");
      }
      state = selectCoreSession(
        state,
        project.projectId,
        sessionId,
      );
      await refreshSnapshot();
      await syncSelectedSession();
    });
    return;
  }
  if (action === "resync-events") {
    state = markSelectedStreamReconnecting(state);
    render();
    void runAction(async () => {
      await refreshSnapshot();
      await syncSelectedSession();
    });
    return;
  }
  if (action === "load-older-events") {
    void runAction(async () => {
      await syncSelectedSession("older");
    });
    return;
  }
  if (action === "show-more-events") {
    state = increaseSelectedTimelineWindow(state);
    render();
    return;
  }
  if (action === "open-inspector") {
    void runInspectorAction(project.projectId, async () => {
      state = applyInspectorData(
        state,
        await inspectorTransport.command({
          command: "open_workspace_inspector",
          projectId: project.projectId,
          grantId: project.grantId,
        }),
      );
    });
    return;
  }
  if (action === "inspect-entry" && project.inspector) {
    const entryId = button.dataset.entryId;
    if (!entryId) return;
    void runInspectorAction(project.projectId, async () => {
      state = applyInspectorData(
        state,
        await inspectorTransport.command({
          command: "inspect_entry",
          projectId: project.projectId,
          grantId: project.grantId,
          inspectionId: project.inspector!.inspectionId,
          entryId,
        }),
      );
    });
    return;
  }
  if (
    action === "inspect-diff" &&
    project.inspector?.preview?.availability === "available"
  ) {
    const previewId = project.inspector.preview.previewId;
    void runInspectorAction(project.projectId, async () => {
      state = applyInspectorData(
        state,
        await inspectorTransport.command({
          command: "inspect_diff",
          projectId: project.projectId,
          grantId: project.grantId,
          inspectionId: project.inspector!.inspectionId,
          previewId,
        }),
      );
    });
    return;
  }
  if (action === "request-new-session") {
    void runAction(async () => {
      const data = await transport.command({
        command: "create_session",
        projectId: project.projectId,
        grantId: project.grantId,
      });
      if (data.kind !== "session_created") {
        throw new Error("Unexpected session response.");
      }
      await refreshSnapshot();
      await syncSelectedSession();
    });
    return;
  }
  if (
    action === "request-reset-session" &&
    project.session &&
    window.confirm("确认重置当前 session？旧 run 终态证据将由 Core 保留。")
  ) {
    void runAction(async () => {
      const data = await transport.command({
        command: "reset_session",
        projectId: project.projectId,
        grantId: project.grantId,
        sessionId: project.session!.sessionId,
        confirmed: true,
      });
      if (data.kind !== "session_reset") {
        throw new Error("Unexpected reset response.");
      }
      await refreshSnapshot();
      await syncSelectedSession();
    });
    return;
  }
  if (
    action === "request-stop" &&
    project.session?.currentRunId
  ) {
    void runAction(async () => {
      const data = await transport.command({
        command: "cancel_run",
        projectId: project.projectId,
        grantId: project.grantId,
        sessionId: project.session!.sessionId,
        runId: project.session!.currentRunId!,
      });
      if (data.kind !== "cancel_requested") {
        throw new Error("Unexpected cancel response.");
      }
      state = setSelectedNotice(state, "Core 已接收停止请求。");
    });
    return;
  }
  if (action === "retry-run") {
    const session = selectedCoreSession(project);
    const sourceRunId = button.dataset.sourceRunId;
    if (
      !session ||
      !sourceRunId ||
      !window.confirm(
        "确认安全重试？Core 将创建新 run、重新校验工作区/权限，且不会重放旧 tool call。",
      )
    ) {
      return;
    }
    void runAction(async () => {
      const data = await transport.command({
        command: "retry_task",
        projectId: project.projectId,
        grantId: project.grantId,
        sessionId: session.sessionId,
        sourceRunId,
        confirmed: true,
      });
      if (data.kind !== "task_retried") {
        throw new Error("Unexpected retry response.");
      }
      state = setSelectedNotice(
        state,
        `Core 已创建新 run；来源 ${sourceRunId}，未重放旧 tool call。`,
      );
    });
  }
});

root.addEventListener("submit", (event) => {
  const target = event.target;
  if (
    !(target instanceof HTMLFormElement) ||
    target.dataset.role !== "composer"
  ) {
    return;
  }
  event.preventDefault();
  const project = selectedCoreProject(state);
  const selectedThread = threadState?.selected;
  if (
    !project ||
    !selectedThread ||
    threadState?.project.projectId !== project.projectId ||
    project.draft.trim().length === 0
  ) {
    return;
  }
  const task = project.draft;
  threadState = setGuiThreadBusy(threadState);
  render();
  void (async () => {
    try {
      const data = await threadTransport.command({
        command: "continue_thread",
        projectId: project.projectId,
        grantId: project.grantId,
        threadId: selectedThread.threadId,
        instruction: task,
      });
      if (data.kind !== "thread_instruction_accepted") {
        throw new Error("Unexpected Thread instruction response.");
      }
      threadState = applyGuiThreadInstructionAccepted(
        threadState!,
        selectedThread.threadId,
        data.sessionId,
      );
      state = updateSelectedDraft(state, "");
      state = setSelectedNotice(
        state,
        "Thread 已创建新的 AgentSession/Run；workspace、grant、权限与审批将重新校验。",
      );
      await refreshSnapshot();
      await syncSelectedSession();
    } catch (error) {
      threadState = failGuiThreadOperation(
        threadState!,
        error instanceof GuiThreadTransportError
          ? `${error.code}: ${error.message}`
          : "Thread 继续失败。",
      );
    }
    render();
  })();
});

async function pollSelectedProject(): Promise<void> {
  if (pollInFlight || state.connection === "event-gap") {
    return;
  }
  const project = selectedCoreProject(state);
  const session = project ? selectedCoreSession(project) : undefined;
  if (!project || !session || session.viewMode === "history") {
    return;
  }
  pollInFlight = true;
  try {
    if (state.connection === "disconnected") {
      state = markSelectedStreamReconnecting(state);
      render();
      await refreshSnapshot();
      await syncSelectedSession();
      render();
      return;
    }
    const data = await transport.command({
      command: "poll_events",
      projectId: project.projectId,
      grantId: project.grantId,
      sessionId: session.sessionId,
      afterSequence: session.lastSequence,
    });
    if (data.kind !== "events") {
      throw new Error("Unexpected events response.");
    }
    if (data.events.length > 0) {
      state = applyCoreEvents(state, project.projectId, data.events);
    }
    await refreshSelectedApprovalStateSafely();
    render();
  } catch (error) {
    const message =
      error instanceof GuiTransportError
        ? `${error.code}: ${error.message}`
        : "Core event stream 不可用。";
    state =
      error instanceof GuiTransportError &&
      error.code === "EVENT_GAP"
        ? setSessionEventGapFailure(
            state,
            project.projectId,
            session.sessionId,
            message,
          )
        : setSessionHostFailure(
            state,
            project.projectId,
            session.sessionId,
            message,
          );
    render();
  } finally {
    pollInFlight = false;
  }
}

refreshSnapshot()
  .then(async () => {
    await syncSelectedSession();
    const project = selectedCoreProject(state);
    if (project) await refreshThreadCatalog(project);
    render();
  })
  .catch(() => {
    state = setHostFailure(
      state,
      "Core Host 初始化失败；未调用模型、工具或文件系统。",
    );
    render();
  });

window.setInterval(() => {
  void pollSelectedProject();
}, 300);
