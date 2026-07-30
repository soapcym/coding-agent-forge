import { buildCoreGuiView } from "./core-view.js";
import {
  applyCoreEvents,
  applyInspectorData,
  createCoreGuiState,
  mergeCoreSnapshot,
  selectCoreProject,
  selectedCoreProject,
  setEventGapFailure,
  setHostFailure,
  setSelectedNotice,
  setProjectInspectorBusy,
  setProjectInspectorError,
  updateSelectedDraft,
  type CoreGuiState,
} from "./core-state.js";
import { mountGuiView } from "./dom-renderer.js";
import {
  GuiTransportError,
  HttpGuiInspectorTransport,
  HttpGuiTransport,
} from "./transport.js";

const root = document.querySelector<HTMLElement>("#app");
if (root === null) {
  throw new Error("Missing GUI prototype root.");
}

const transport = new HttpGuiTransport();
const inspectorTransport = new HttpGuiInspectorTransport();
let state: CoreGuiState = {
  projects: [],
  connection: "disconnected",
};
let pollInFlight = false;

function render(focusKey?: string): void {
  mountGuiView(root!, buildCoreGuiView(state));
  root?.removeAttribute("aria-busy");
  if (focusKey !== undefined) {
    const target = Array.from(
      root?.querySelectorAll<HTMLElement>("[data-focus-key]") ?? [],
    ).find((element) => element.dataset.focusKey === focusKey);
    target?.focus();
  }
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
}

async function runAction(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    const message =
      error instanceof GuiTransportError
        ? `${error.code}: ${error.message}`
        : "本地 Core Host 操作失败。";
    state =
      error instanceof GuiTransportError &&
      error.code === "EVENT_GAP"
        ? setEventGapFailure(state, message)
        : setHostFailure(state, message);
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

root.addEventListener("input", (event) => {
  const target = event.target;
  if (
    target instanceof HTMLTextAreaElement &&
    target.dataset.role === "task-input"
  ) {
    state = updateSelectedDraft(state, target.value);
    render("task-input");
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
  if (action === "request-add-directory") {
    void runAction(async () => {
      const data = await transport.command({
        command: "request_project_grant",
      });
      if (data.kind !== "project_granted") {
        throw new Error("Unexpected grant response.");
      }
      await refreshSnapshot();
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
    });
    return;
  }
  const project = selectedCoreProject(state);
  if (!project) {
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
  if (!project?.session || project.draft.trim().length === 0) {
    return;
  }
  const task = project.draft;
  void runAction(async () => {
    const data = await transport.command({
      command: "submit_task",
      projectId: project.projectId,
      grantId: project.grantId,
      sessionId: project.session!.sessionId,
      task,
    });
    if (data.kind !== "task_accepted") {
      throw new Error("Unexpected task response.");
    }
    state = updateSelectedDraft(state, "");
    state = setSelectedNotice(state, "任务已由 Core 接收，等待事件。");
  });
});

async function pollSelectedProject(): Promise<void> {
  if (pollInFlight || state.connection === "event-gap") {
    return;
  }
  const project = selectedCoreProject(state);
  if (!project?.session) {
    return;
  }
  pollInFlight = true;
  try {
    const data = await transport.command({
      command: "poll_events",
      projectId: project.projectId,
      grantId: project.grantId,
      sessionId: project.session.sessionId,
      afterSequence: project.lastSequence,
    });
    if (data.kind !== "events") {
      throw new Error("Unexpected events response.");
    }
    if (data.events.length > 0) {
      state = applyCoreEvents(state, project.projectId, data.events);
      render();
    }
  } catch (error) {
    const message =
      error instanceof GuiTransportError
        ? `${error.code}: ${error.message}`
        : "Core event stream 不可用。";
    state =
      error instanceof GuiTransportError &&
      error.code === "EVENT_GAP"
        ? setEventGapFailure(state, message)
        : setHostFailure(state, message);
    render();
  } finally {
    pollInFlight = false;
  }
}

refreshSnapshot()
  .then(() => render())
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
