import {
  GUI_CORE_LIMITS,
  type GuiEventEnvelope,
  type GuiProjectSnapshot,
  type GuiSession,
  type GuiSnapshot,
  type GuiTaskState,
} from "./core-contract.js";
import type {
  GuiInspectorDiff,
  GuiInspectorDirectory,
  GuiInspectorFilePreview,
  GuiInspectorResponseData,
} from "./inspector-contract.js";

export const GUI_TIMELINE_MEMORY_LIMIT = 500;
export const GUI_TIMELINE_RENDER_STEP = 120;

export type GuiConnectionState =
  | "connected"
  | "disconnected"
  | "event-gap";

export type GuiStreamState =
  | "live"
  | "reconnecting"
  | "gap"
  | "partial"
  | "disconnected";

export interface CoreSessionState extends GuiSession {
  events: GuiEventEnvelope[];
  firstSequence: number;
  lastSequence: number;
  hasOlder: boolean;
  historyComplete: boolean;
  streamState: GuiStreamState;
  streamNotices: string[];
  renderLimit: number;
  viewMode: "live" | "history";
}

/**
 * `session`, `events`, and `lastSequence` remain selected-session aliases so
 * the G1B renderer contract stays source compatible. G2 stores the actual
 * per-session state in `sessionStates`.
 */
export interface CoreProjectState extends GuiProjectSnapshot {
  sessionStates: CoreSessionState[];
  events: GuiEventEnvelope[];
  lastSequence: number;
  draft: string;
  notice?: string;
  inspectorError?: string;
  inspectorBusy?: boolean;
  inspector?: {
    inspectionId: string;
    directory: GuiInspectorDirectory;
    preview?: GuiInspectorFilePreview;
    diff?: GuiInspectorDiff;
    error?: string;
    busy: boolean;
  };
}

export interface CoreGuiState {
  projects: CoreProjectState[];
  selectedProjectId?: string;
  provider?: GuiSnapshot["provider"];
  connection: GuiConnectionState;
  hostError?: string;
}

export interface GuiEventPageState {
  retainedFirstSequence: number;
  latestSequence: number;
  hasOlder: boolean;
  historyComplete: boolean;
}

export function createCoreGuiState(snapshot: GuiSnapshot): CoreGuiState {
  return {
    projects: snapshot.projects.map((project) =>
      hydrateProject(project),
    ),
    ...(snapshot.selectedProjectId
      ? { selectedProjectId: snapshot.selectedProjectId }
      : {}),
    ...(snapshot.provider ? { provider: structuredClone(snapshot.provider) } : {}),
    connection: "connected",
  };
}

export function mergeCoreSnapshot(
  state: CoreGuiState,
  snapshot: GuiSnapshot,
): CoreGuiState {
  return {
    ...state,
    projects: snapshot.projects.map((project) => {
      const existing = state.projects.find(
        (candidate) => candidate.projectId === project.projectId,
      );
      const sessionStates = snapshotSessions(project).map((session) => {
        const retained = existing?.sessionStates.find(
          (candidate) => candidate.sessionId === session.sessionId,
        );
        return retained
          ? { ...retained, ...structuredClone(session) }
          : createSessionState(session);
      });
      return syncSelectedAliases({
        ...structuredClone(project),
        sessionStates,
        events: [],
        lastSequence: -1,
        draft: existing?.draft ?? "",
        ...(existing?.notice ? { notice: existing.notice } : {}),
        ...(existing?.inspector
          ? { inspector: existing.inspector }
          : {}),
        ...(existing?.inspectorError
          ? { inspectorError: existing.inspectorError }
          : {}),
        ...(existing?.inspectorBusy
          ? { inspectorBusy: true }
          : {}),
      });
    }),
    ...(snapshot.selectedProjectId
      ? { selectedProjectId: snapshot.selectedProjectId }
      : { selectedProjectId: undefined }),
    ...(snapshot.provider
      ? { provider: structuredClone(snapshot.provider) }
      : { provider: undefined }),
    connection: "connected",
    hostError: undefined,
  };
}

export function selectedCoreProject(
  state: CoreGuiState,
): CoreProjectState | undefined {
  return state.projects.find(
    (project) => project.projectId === state.selectedProjectId,
  );
}

export function selectedCoreSession(
  project: CoreProjectState,
): CoreSessionState | undefined {
  const selectedSessionId =
    project.selectedSessionId ?? project.session?.sessionId;
  return project.sessionStates.find(
    (session) => session.sessionId === selectedSessionId,
  );
}

export function selectCoreProject(
  state: CoreGuiState,
  projectId: string,
): CoreGuiState {
  return state.projects.some((project) => project.projectId === projectId)
    ? { ...state, selectedProjectId: projectId }
    : state;
}

export function selectCoreSession(
  state: CoreGuiState,
  projectId: string,
  sessionId: string,
): CoreGuiState {
  return {
    ...state,
    projects: state.projects.map((project) => {
      if (
        project.projectId !== projectId ||
        !project.sessionStates.some(
          (session) => session.sessionId === sessionId,
        )
      ) {
        return project;
      }
      return syncSelectedAliases({
        ...project,
        selectedSessionId: sessionId,
      });
    }),
  };
}

export function updateSelectedDraft(
  state: CoreGuiState,
  value: string,
): CoreGuiState {
  return updateSelected(state, (project) => ({
    ...project,
    draft: value.slice(0, 16_384),
  }));
}

export function setSelectedNotice(
  state: CoreGuiState,
  notice: string | undefined,
): CoreGuiState {
  return updateSelected(state, (project) => ({
    ...project,
    ...(notice === undefined ? { notice: undefined } : { notice }),
  }));
}

export function setProjectInspectorBusy(
  state: CoreGuiState,
  projectId: string,
  busy: boolean,
): CoreGuiState {
  return updateProject(state, projectId, (project) => ({
      ...project,
      inspectorBusy: busy,
      ...(project.inspector
        ? { inspector: { ...project.inspector, busy } }
        : {}),
    }));
}

export function applyInspectorData(
  state: CoreGuiState,
  data: GuiInspectorResponseData,
): CoreGuiState {
  return {
    ...state,
    projects: state.projects.map((project) => {
      if (project.projectId !== data.projectId) return project;
      if (data.kind === "workspace_inspector_opened") {
        return {
          ...project,
          inspectorBusy: false,
          inspectorError: undefined,
          inspector: {
            inspectionId: data.directory.inspectionId,
            directory: structuredClone(data.directory),
            busy: false,
          },
        };
      }
      if (!project.inspector) return project;
      if (data.kind === "directory_inspected") {
        return {
          ...project,
          inspectorBusy: false,
          inspectorError: undefined,
          inspector: {
            ...project.inspector,
            directory: structuredClone(data.directory),
            preview: undefined,
            diff: undefined,
            error: undefined,
            busy: false,
          },
        };
      }
      if (data.kind === "file_inspected") {
        return {
          ...project,
          inspectorBusy: false,
          inspectorError: undefined,
          inspector: {
            ...project.inspector,
            preview: structuredClone(data.preview),
            diff: undefined,
            error: undefined,
            busy: false,
          },
        };
      }
      return {
        ...project,
        inspectorBusy: false,
        inspectorError: undefined,
        inspector: {
          ...project.inspector,
          diff: structuredClone(data.diff),
          error: undefined,
          busy: false,
        },
      };
    }),
  };
}

export function setProjectInspectorError(
  state: CoreGuiState,
  projectId: string,
  message: string,
): CoreGuiState {
  return updateProject(state, projectId, (project) => {
    const error = message.slice(0, 1_000);
    return {
      ...project,
      inspectorBusy: false,
      inspectorError: error,
      ...(project.inspector
        ? {
          inspector: {
            ...project.inspector,
            busy: false,
            error,
          },
        }
        : {}),
    };
  });
}

function updateProject(
  state: CoreGuiState,
  projectId: string,
  update: (project: CoreProjectState) => CoreProjectState,
): CoreGuiState {
  return {
    ...state,
    projects: state.projects.map((project) =>
      project.projectId === projectId ? update(project) : project,
    ),
  };
}

export function applyCoreEvents(
  state: CoreGuiState,
  projectId: string,
  events: readonly GuiEventEnvelope[],
): CoreGuiState {
  let connection = state.connection;
  const projects = state.projects.map((project) => {
    if (project.projectId !== projectId) {
      return project;
    }
    const targetSessionId =
      events[0]?.sessionId ?? project.selectedSessionId;
    if (!targetSessionId) {
      return project;
    }
    let gapDetected = false;
    const sessionStates: CoreSessionState[] =
      project.sessionStates.map((session): CoreSessionState => {
      if (session.sessionId !== targetSessionId) {
        return session;
      }
      let next = { ...session };
      let lastSequence = session.lastSequence;
      const accepted: GuiEventEnvelope[] = [];
      for (const event of events) {
        if (event.sessionId !== session.sessionId) {
          continue;
        }
        if (event.sequence <= lastSequence) {
          continue;
        }
        if (event.sequence !== lastSequence + 1) {
          gapDetected = true;
          connection = "event-gap";
          break;
        }
        accepted.push(structuredClone(event));
        lastSequence = event.sequence;
        next = applySessionLifecycle(next, event);
      }
      const merged = [...session.events, ...accepted].slice(
        -GUI_TIMELINE_MEMORY_LIMIT,
      );
      return {
        ...next,
        events: merged,
        firstSequence: merged[0]?.sequence ?? -1,
        lastSequence,
        streamState: gapDetected ? "gap" : next.streamState,
        streamNotices: gapDetected
          ? appendNotice(
              next.streamNotices,
              "检测到 event gap；已停止增量接收，等待从 Core 重新同步。",
            )
          : next.streamNotices,
      };
      });
    return syncSelectedAliases({
      ...project,
      sessionStates,
      ...(gapDetected
        ? { notice: "事件序列出现缺口，需从 Core 重新同步。" }
        : {}),
    });
  });
  return { ...state, projects, connection };
}

export function applyCoreEventPage(
  state: CoreGuiState,
  projectId: string,
  sessionId: string,
  events: readonly GuiEventEnvelope[],
  page: GuiEventPageState,
  mode: "latest" | "older",
): CoreGuiState {
  const targetProject = state.projects.find(
    (project) => project.projectId === projectId,
  );
  const targetSession = targetProject?.sessionStates.find(
    (session) => session.sessionId === sessionId,
  );
  if (
    !targetSession ||
    !isConsistentEventPage(
      targetSession,
      sessionId,
      events,
      page,
      mode,
    )
  ) {
    return setSessionEventGapFailure(
      state,
      projectId,
      sessionId,
      "Core event page metadata or sequence is inconsistent.",
    );
  }
  const projects = state.projects.map((project) => {
    if (project.projectId !== projectId) {
      return project;
    }
    const sessionStates: CoreSessionState[] =
      project.sessionStates.map((session): CoreSessionState => {
      if (session.sessionId !== sessionId) {
        return session;
      }
      const base = mode === "latest" ? [] : session.events;
      const bySequence = new Map<number, GuiEventEnvelope>();
      for (const event of [...base, ...events]) {
        if (event.sessionId === sessionId) {
          bySequence.set(event.sequence, structuredClone(event));
        }
      }
      const merged = [...bySequence.values()]
        .sort((left, right) => left.sequence - right.sequence);
      const bounded =
        mode === "older"
          ? merged.slice(0, GUI_TIMELINE_MEMORY_LIMIT)
          : merged.slice(-GUI_TIMELINE_MEMORY_LIMIT);
      const partial =
        !page.historyComplete ||
        page.hasOlder ||
        (bounded[0]?.sequence ?? -1) > 0 ||
        mode === "older";
      return {
        ...session,
        events: bounded,
        firstSequence: bounded[0]?.sequence ?? -1,
        lastSequence:
          mode === "latest"
            ? page.latestSequence
            : Math.max(session.lastSequence, page.latestSequence),
        hasOlder: page.hasOlder,
        historyComplete: page.historyComplete,
        streamState: partial ? "partial" : "live",
        viewMode: mode === "older" ? "history" : "live",
        renderLimit:
          mode === "older"
            ? GUI_TIMELINE_RENDER_STEP
            : session.renderLimit,
        streamNotices: appendNotice(
          session.streamNotices,
          partial
            ? "已从 Core 同步有界历史；更早事件可能已裁剪或仍可按需加载。"
            : "已从 Core 同步完整保留历史。",
        ),
      };
      });
    return syncSelectedAliases({
      ...project,
      sessionStates,
      notice: undefined,
    });
  });
  return {
    ...state,
    projects,
    connection: "connected",
    hostError: undefined,
  };
}

export function markSelectedStreamReconnecting(
  state: CoreGuiState,
): CoreGuiState {
  return updateSelectedSession(state, (session) => ({
    ...session,
    streamState: "reconnecting",
    streamNotices: appendNotice(
      session.streamNotices,
      "正在从 Core 重新同步；renderer 本地缓存不作为事实来源。",
    ),
  }));
}

export function increaseSelectedTimelineWindow(
  state: CoreGuiState,
): CoreGuiState {
  return updateSelectedSession(state, (session) => ({
    ...session,
    renderLimit: Math.min(
      GUI_TIMELINE_MEMORY_LIMIT,
      session.renderLimit + GUI_TIMELINE_RENDER_STEP,
    ),
  }));
}

export function setHostFailure(
  state: CoreGuiState,
  message: string,
): CoreGuiState {
  const failed = updateSelectedSession(state, (session) => ({
    ...session,
    streamState: "disconnected",
    streamNotices: appendNotice(
      session.streamNotices,
      "Core 连接中断；现有内容仅为上次同步快照。",
    ),
  }));
  return {
    ...failed,
    connection: "disconnected",
    hostError: message.slice(0, 1_000),
  };
}

export function setEventGapFailure(
  state: CoreGuiState,
  message: string,
): CoreGuiState {
  const failed = updateSelectedSession(state, (session) => ({
    ...session,
    streamState: "gap",
    streamNotices: appendNotice(
      session.streamNotices,
      "Core 拒绝了过期或超前 cursor；需要显式重新同步。",
    ),
  }));
  return {
    ...failed,
    connection: "event-gap",
    hostError: message.slice(0, 1_000),
  };
}

export function setSessionEventGapFailure(
  state: CoreGuiState,
  projectId: string,
  sessionId: string,
  message: string,
): CoreGuiState {
  const failed = updateSessionById(
    state,
    projectId,
    sessionId,
    (session) => ({
      ...session,
      streamState: "gap",
      streamNotices: appendNotice(
        session.streamNotices,
        "Core page/cursor 不连续；该 session 已停止增量接收。",
      ),
    }),
  );
  return isSelectedSession(state, projectId, sessionId)
    ? {
        ...failed,
        connection: "event-gap",
        hostError: message.slice(0, 1_000),
      }
    : failed;
}

export function setSessionHostFailure(
  state: CoreGuiState,
  projectId: string,
  sessionId: string,
  message: string,
): CoreGuiState {
  const failed = updateSessionById(
    state,
    projectId,
    sessionId,
    (session) => ({
      ...session,
      streamState: "disconnected",
      streamNotices: appendNotice(
        session.streamNotices,
        "该 poll 请求未连接到 Core；事件缓存未被当作最新事实。",
      ),
    }),
  );
  return {
    ...failed,
    connection: "disconnected",
    hostError: message.slice(0, 1_000),
  };
}

function hydrateProject(project: GuiProjectSnapshot): CoreProjectState {
  return syncSelectedAliases({
    ...structuredClone(project),
    sessionStates: snapshotSessions(project).map(createSessionState),
    events: [],
    lastSequence: -1,
    draft: "",
  });
}

function snapshotSessions(project: GuiProjectSnapshot): GuiSession[] {
  if (project.sessions) {
    return structuredClone(project.sessions);
  }
  return project.session ? [structuredClone(project.session)] : [];
}

function createSessionState(session: GuiSession): CoreSessionState {
  return {
    ...structuredClone(session),
    events: [],
    firstSequence: -1,
    lastSequence: -1,
    hasOlder: false,
    historyComplete: true,
    streamState: "live",
    streamNotices: [],
    renderLimit: GUI_TIMELINE_RENDER_STEP,
    viewMode: "live",
  };
}

function syncSelectedAliases(
  project: CoreProjectState,
): CoreProjectState {
  const selectedSessionId =
    project.selectedSessionId ??
    project.session?.sessionId ??
    project.sessionStates.at(-1)?.sessionId;
  const selected = project.sessionStates.find(
    (session) => session.sessionId === selectedSessionId,
  );
  return {
    ...project,
    ...(selectedSessionId ? { selectedSessionId } : {}),
    ...(selected
      ? {
          session: sessionView(selected),
          events: selected.events,
          lastSequence: selected.lastSequence,
        }
      : {
          session: undefined,
          events: [],
          lastSequence: -1,
        }),
  };
}

function sessionView(session: CoreSessionState): GuiSession {
  const {
    events: _events,
    firstSequence: _firstSequence,
    lastSequence: _lastSequence,
    hasOlder: _hasOlder,
    historyComplete: _historyComplete,
    streamState: _streamState,
    streamNotices: _streamNotices,
    renderLimit: _renderLimit,
    viewMode: _viewMode,
    ...view
  } = session;
  return view;
}

function applySessionLifecycle(
  session: CoreSessionState,
  event: GuiEventEnvelope,
): CoreSessionState {
  if (event.type === "run_started") {
    return {
      ...session,
      status: "running",
      taskState: "running",
      currentRunId: event.runId,
      lastActivityAt: event.timestamp,
    };
  }
  if (event.type === "task_state_changed") {
    return {
      ...session,
      status: isTerminalTaskState(event.state)
        ? "idle"
        : "running",
      taskState: event.state,
      currentRunId: event.runId,
      lastActivityAt: event.timestamp,
    };
  }
  return { ...session, lastActivityAt: event.timestamp };
}

function updateSelected(
  state: CoreGuiState,
  update: (project: CoreProjectState) => CoreProjectState,
): CoreGuiState {
  return {
    ...state,
    projects: state.projects.map((project) =>
      project.projectId === state.selectedProjectId
        ? update(project)
        : project,
    ),
  };
}

function updateSelectedSession(
  state: CoreGuiState,
  update: (session: CoreSessionState) => CoreSessionState,
): CoreGuiState {
  return updateSelected(state, (project) => {
    const selectedSessionId =
      project.selectedSessionId ?? project.session?.sessionId;
    return syncSelectedAliases({
      ...project,
      sessionStates: project.sessionStates.map((session) =>
        session.sessionId === selectedSessionId
          ? update(session)
          : session,
      ),
    });
  });
}

function updateSessionById(
  state: CoreGuiState,
  projectId: string,
  sessionId: string,
  update: (session: CoreSessionState) => CoreSessionState,
): CoreGuiState {
  return {
    ...state,
    projects: state.projects.map((project) =>
      project.projectId !== projectId
        ? project
        : syncSelectedAliases({
            ...project,
            sessionStates: project.sessionStates.map((session) =>
              session.sessionId === sessionId
                ? update(session)
                : session,
            ),
          }),
    ),
  };
}

function isSelectedSession(
  state: CoreGuiState,
  projectId: string,
  sessionId: string,
): boolean {
  const selected = selectedCoreProject(state);
  return (
    selected?.projectId === projectId &&
    (selected.selectedSessionId ?? selected.session?.sessionId) ===
      sessionId
  );
}

function isConsistentEventPage(
  session: CoreSessionState,
  sessionId: string,
  events: readonly GuiEventEnvelope[],
  page: GuiEventPageState,
  mode: "latest" | "older",
): boolean {
  if (
    events.length > GUI_CORE_LIMITS.maxEventsPerPoll ||
    (page.retainedFirstSequence === -1) !==
      (page.latestSequence === -1) ||
    page.retainedFirstSequence > page.latestSequence ||
    page.historyComplete !== (page.retainedFirstSequence <= 0)
  ) {
    return false;
  }
  if (page.retainedFirstSequence === -1) {
    return events.length === 0 && page.hasOlder === false;
  }
  if (events.length === 0) {
    return false;
  }
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    const previous = events[index - 1];
    if (
      !event ||
      event.sessionId !== sessionId ||
      (previous && event.sequence !== previous.sequence + 1)
    ) {
      return false;
    }
  }
  const first = events[0]!;
  const last = events.at(-1)!;
  if (
    first.sequence < page.retainedFirstSequence ||
    last.sequence > page.latestSequence ||
    page.hasOlder !==
      (first.sequence > page.retainedFirstSequence) ||
    (mode === "latest" && last.sequence !== page.latestSequence)
  ) {
    return false;
  }
  return (
    mode !== "older" ||
    session.firstSequence < 0 ||
    last.sequence + 1 === session.firstSequence
  );
}

function appendNotice(
  notices: string[],
  notice: string,
): string[] {
  if (notices.at(-1) === notice) {
    return notices;
  }
  return [...notices, notice].slice(-20);
}

function isTerminalTaskState(state: GuiTaskState): boolean {
  return (
    state === "completed" ||
    state === "failed" ||
    state === "cancelled" ||
    state === "interrupted" ||
    state === "blocked"
  );
}
