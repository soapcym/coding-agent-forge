import type {
  GuiEventEnvelope,
  GuiProjectSnapshot,
  GuiSnapshot,
  GuiTaskState,
} from "./core-contract.js";

export type GuiConnectionState =
  | "connected"
  | "disconnected"
  | "event-gap";

export interface CoreProjectState extends GuiProjectSnapshot {
  events: GuiEventEnvelope[];
  lastSequence: number;
  draft: string;
  notice?: string;
}

export interface CoreGuiState {
  projects: CoreProjectState[];
  selectedProjectId?: string;
  connection: GuiConnectionState;
  hostError?: string;
}

export function createCoreGuiState(snapshot: GuiSnapshot): CoreGuiState {
  return {
    projects: snapshot.projects.map((project) => ({
      ...structuredClone(project),
      events: [],
      lastSequence: -1,
      draft: "",
    })),
    ...(snapshot.selectedProjectId
      ? { selectedProjectId: snapshot.selectedProjectId }
      : {}),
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
      const sameSession =
        existing?.session?.sessionId === project.session?.sessionId;
      return {
        ...structuredClone(project),
        events: sameSession ? (existing?.events ?? []) : [],
        lastSequence: sameSession
          ? (existing?.lastSequence ?? -1)
          : -1,
        draft: existing?.draft ?? "",
        ...(existing?.notice ? { notice: existing.notice } : {}),
      };
    }),
    ...(snapshot.selectedProjectId
      ? { selectedProjectId: snapshot.selectedProjectId }
      : { selectedProjectId: undefined }),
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

export function selectCoreProject(
  state: CoreGuiState,
  projectId: string,
): CoreGuiState {
  return state.projects.some((project) => project.projectId === projectId)
    ? { ...state, selectedProjectId: projectId }
    : state;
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

export function applyCoreEvents(
  state: CoreGuiState,
  projectId: string,
  events: readonly GuiEventEnvelope[],
): CoreGuiState {
  let connection = state.connection;
  const projects = state.projects.map((project) => {
    if (project.projectId !== projectId || project.session === undefined) {
      return project;
    }
    let lastSequence = project.lastSequence;
    const accepted: GuiEventEnvelope[] = [];
    let session = { ...project.session };
    for (const event of events) {
      if (event.sessionId !== session.sessionId) {
        continue;
      }
      if (event.sequence <= lastSequence) {
        continue;
      }
      if (event.sequence !== lastSequence + 1) {
        connection = "event-gap";
        break;
      }
      accepted.push(structuredClone(event));
      lastSequence = event.sequence;
      if (event.type === "run_started") {
        session = {
          ...session,
          status: "running",
          currentRunId: event.runId,
        };
      } else if (event.type === "task_state_changed") {
        session = {
          ...session,
          status: isTerminalTaskState(event.state)
            ? "idle"
            : "running",
          taskState: event.state,
          currentRunId: event.runId,
        };
      }
    }
    return {
      ...project,
      session,
      events: [...project.events, ...accepted].slice(-500),
      lastSequence,
      ...(connection === "event-gap"
        ? { notice: "事件序列出现缺口，已停止接受后续事件。" }
        : {}),
    };
  });
  return { ...state, projects, connection };
}

export function setHostFailure(
  state: CoreGuiState,
  message: string,
): CoreGuiState {
  return {
    ...state,
    connection: "disconnected",
    hostError: message.slice(0, 1_000),
  };
}

export function setEventGapFailure(
  state: CoreGuiState,
  message: string,
): CoreGuiState {
  return {
    ...state,
    connection: "event-gap",
    hostError: message.slice(0, 1_000),
  };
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

function isTerminalTaskState(state: GuiTaskState): boolean {
  return (
    state === "completed" ||
    state === "failed" ||
    state === "cancelled" ||
    state === "interrupted"
  );
}
