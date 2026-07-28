import { LocalFixtureTransport } from "./fixtures.js";
import {
  createGuiAppState,
  reduceGuiState,
  type GuiAction,
  type GuiAppState,
} from "./state.js";
import { mountGuiView } from "./dom-renderer.js";
import { buildGuiView } from "./view.js";

const root = document.querySelector<HTMLElement>("#app");
if (root === null) {
  throw new Error("Missing GUI prototype root.");
}

let state: GuiAppState;

function render(focusKey?: string): void {
  mountGuiView(root!, buildGuiView(state));
  root?.removeAttribute("aria-busy");
  if (focusKey !== undefined) {
    const focusTarget = Array.from(
      root?.querySelectorAll<HTMLElement>("[data-focus-key]") ?? [],
    ).find((element) => element.dataset.focusKey === focusKey);
    focusTarget?.focus();
  }
}

function dispatch(action: GuiAction, focusKey?: string): void {
  state = reduceGuiState(state, action);
  render(focusKey);
}

root.addEventListener("input", (event) => {
  const target = event.target;
  if (target instanceof HTMLTextAreaElement && target.dataset.role === "task-input") {
    state = reduceGuiState(state, { type: "set-draft", value: target.value });
    const send = root.querySelector<HTMLButtonElement>(
      '[data-focus-key="send"]',
    );
    if (send !== null) {
      const selected = state.projects.find(
        (project) => project.id === state.selectedProjectId,
      );
      const active =
        selected?.runState === "running" ||
        selected?.runState === "waiting-approval";
      send.disabled = active || target.value.trim().length === 0;
    }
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
  const focusKey = button.dataset.focusKey;
  if (action === "select-project") {
    const projectId = button.dataset.projectId;
    if (projectId !== undefined) {
      dispatch({ type: "select-project", projectId }, focusKey);
    }
    return;
  }
  if (
    action === "request-add-directory" ||
    action === "request-stop" ||
    action === "request-new-session" ||
    action === "request-reset-session"
  ) {
    dispatch({ type: action }, focusKey);
  }
});

root.addEventListener("submit", (event) => {
  const target = event.target;
  if (target instanceof HTMLFormElement && target.dataset.role === "composer") {
    event.preventDefault();
    dispatch({ type: "request-send" }, "task-input");
  }
});

const transport = new LocalFixtureTransport();
transport
  .load()
  .then((snapshot) => {
    state = createGuiAppState(snapshot);
    render();
  })
  .catch(() => {
    root.removeAttribute("aria-busy");
    root.textContent =
      "Fixture 初始化失败。未调用模型、工具、文件系统或 Core host。";
    root.setAttribute("role", "alert");
  });
