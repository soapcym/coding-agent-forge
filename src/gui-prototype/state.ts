import {
  GUI_FIXTURE_CONTRACT_VERSION,
  type GuiFixtureEvent,
  type GuiFixtureSnapshot,
  type GuiProjectFixture,
  type GuiRunState,
} from "./contract.js";
import { decodeFixtureEvent, decodeFixtureSnapshot } from "./decode.js";

export interface GuiProjectState {
  id: string;
  displayName: string;
  authorizationLabel: "Fixture only";
  sessionLabel: string;
  runState: GuiRunState;
  events: readonly GuiFixtureEvent[];
  draft: string;
  notice?: string;
}

export interface GuiAppState {
  selectedProjectId: string;
  projects: readonly GuiProjectState[];
}

function invalidEvent(
  sequence: number,
  insertionIndex: number,
  reason: string,
): GuiFixtureEvent {
  return {
    schemaVersion: GUI_FIXTURE_CONTRACT_VERSION,
    id: `invalid-${sequence}-${insertionIndex}`,
    sequence,
    type: "error",
    title: "无法显示 fixture event",
    message: reason,
    evidenceLabel: "事件已安全忽略",
  };
}

function normalizeEvents(project: GuiProjectFixture): GuiFixtureEvent[] {
  const normalized = project.events.map((raw, index) => {
    const decoded = decodeFixtureEvent(raw);
    if (decoded.ok) {
      return decoded.event;
    }
    const rawSequence =
      typeof raw === "object" &&
      raw !== null &&
      "sequence" in raw &&
      Number.isSafeInteger(raw.sequence) &&
      (raw.sequence as number) >= 0
        ? (raw.sequence as number)
        : index;
    return invalidEvent(rawSequence, index, decoded.reason);
  });

  return normalized
    .map((event, insertionIndex) => ({ event, insertionIndex }))
    .sort(
      (left, right) =>
        left.event.sequence - right.event.sequence ||
        left.insertionIndex - right.insertionIndex,
    )
    .map(({ event }) => event);
}

export function createGuiAppState(snapshotInput: unknown): GuiAppState {
  const snapshot = decodeFixtureSnapshot(snapshotInput);

  const projects = snapshot.projects.map((fixture) => ({
    ...fixture.project,
    sessionLabel: fixture.sessionLabel,
    runState: fixture.runState,
    events: normalizeEvents(fixture),
    draft: "",
  }));
  const selectedProjectId = projects.some(
    (project) => project.id === snapshot.selectedProjectId,
  )
    ? snapshot.selectedProjectId
    : projects[0]!.id;

  return { selectedProjectId, projects };
}

export type GuiAction =
  | { type: "select-project"; projectId: string }
  | { type: "set-draft"; value: string }
  | {
      type:
        | "request-add-directory"
        | "request-send"
        | "request-stop"
        | "request-new-session"
        | "request-reset-session";
    };

export function reduceGuiState(
  state: GuiAppState,
  action: GuiAction,
): GuiAppState {
  if (action.type === "select-project") {
    return state.projects.some((project) => project.id === action.projectId)
      ? { ...state, selectedProjectId: action.projectId }
      : state;
  }

  const projects = state.projects.map((project) => {
    if (project.id !== state.selectedProjectId) {
      return project;
    }
    if (action.type === "set-draft") {
      return { ...project, draft: action.value };
    }

    const labels: Record<
      Exclude<GuiAction["type"], "select-project" | "set-draft">,
      string
    > = {
      "request-add-directory":
        "需要 Core host：G1A 未打开目录选择器，也没有添加项目。",
      "request-send":
        "需要 Core host：输入仅保留在当前项目的本地视觉状态，未提交 session。",
      "request-stop":
        "需要 Core host：没有发送取消请求，fixture 运行状态保持不变。",
      "request-new-session":
        "需要 Core host：没有创建 session，也没有伪造 session id。",
      "request-reset-session":
        "需要 Core host：没有重置 session，fixture 事件与证据保持不变。",
    };
    return { ...project, notice: labels[action.type] };
  });

  return { ...state, projects };
}

export function getSelectedProject(state: GuiAppState): GuiProjectState {
  return (
    state.projects.find(
      (project) => project.id === state.selectedProjectId,
    ) ?? state.projects[0]!
  );
}
