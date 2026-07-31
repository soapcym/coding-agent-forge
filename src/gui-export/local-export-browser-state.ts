import type {
  GuiLocalExportFormat,
  GuiLocalExportProjection,
} from "./local-export-contract.js";
import type { GuiLocalExportBinding } from "./local-export-transport.js";

export type GuiLocalExportBrowserStatus =
  | "idle"
  | "preparing"
  | "awaiting_confirmation"
  | "writing"
  | "denying"
  | "written"
  | "denied"
  | "error";

export interface GuiLocalExportOperationToken {
  generation: number;
  binding: GuiLocalExportBinding;
}

export interface GuiLocalExportBrowserState {
  binding: GuiLocalExportBinding;
  generation: number;
  status: GuiLocalExportBrowserStatus;
  format: GuiLocalExportFormat;
  sensitiveContentConfirmed: boolean;
  projection?: GuiLocalExportProjection;
  error?: string;
  notice?: string;
}

export function bindGuiLocalExportBrowserState(
  state: GuiLocalExportBrowserState | undefined,
  binding: GuiLocalExportBinding | undefined,
): GuiLocalExportBrowserState | undefined {
  if (binding === undefined) return undefined;
  if (
    state &&
    Object.entries(binding).every(
      ([key, value]) =>
        state.binding[key as keyof GuiLocalExportBinding] === value,
    )
  ) {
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

export function setGuiLocalExportFormat(
  state: GuiLocalExportBrowserState,
  format: GuiLocalExportFormat,
): GuiLocalExportBrowserState {
  if (isGuiLocalExportBusy(state) || state.projection) return state;
  return { ...state, format };
}

export function setGuiLocalExportSensitiveConfirmation(
  state: GuiLocalExportBrowserState,
  confirmed: boolean,
): GuiLocalExportBrowserState {
  if (state.status !== "awaiting_confirmation") return state;
  return {
    ...state,
    sensitiveContentConfirmed: confirmed,
    error: undefined,
  };
}

export function beginGuiLocalExportOperation(
  state: GuiLocalExportBrowserState,
  status: "preparing" | "writing" | "denying",
): {
  state: GuiLocalExportBrowserState;
  token: GuiLocalExportOperationToken;
} {
  const generation =
    state.generation >= Number.MAX_SAFE_INTEGER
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

export function applyGuiLocalExportProjection(
  state: GuiLocalExportBrowserState,
  token: GuiLocalExportOperationToken,
  projection: GuiLocalExportProjection,
): GuiLocalExportBrowserState {
  if (!matches(state, token) || !matchesProjection(state, projection)) {
    return state;
  }
  const status =
    projection.status === "approval_required"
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
    error:
      status === "error"
        ? projection.errorCode ?? "本地导出未完成。"
        : undefined,
    notice:
      status === "written"
        ? "已由 Host 原子写入所选本地文件。路径未进入 renderer。"
        : status === "denied"
          ? "本地导出已取消，未写入文件。"
          : undefined,
  };
}

export function failGuiLocalExportOperation(
  state: GuiLocalExportBrowserState,
  token: GuiLocalExportOperationToken,
  message: string,
): GuiLocalExportBrowserState {
  if (!matches(state, token)) return state;
  return {
    ...state,
    status: "error",
    projection: undefined,
    sensitiveContentConfirmed: false,
    error: message,
  };
}

export function resetGuiLocalExport(
  state: GuiLocalExportBrowserState,
): GuiLocalExportBrowserState {
  if (isGuiLocalExportBusy(state)) return state;
  return {
    ...state,
    status: "idle",
    projection: undefined,
    sensitiveContentConfirmed: false,
    error: undefined,
    notice: undefined,
  };
}

export function isGuiLocalExportBusy(
  state: GuiLocalExportBrowserState,
): boolean {
  return ["preparing", "writing", "denying"].includes(state.status);
}

function matches(
  state: GuiLocalExportBrowserState,
  token: GuiLocalExportOperationToken,
): boolean {
  return (
    state.generation === token.generation &&
    Object.entries(token.binding).every(
      ([key, value]) =>
        state.binding[key as keyof GuiLocalExportBinding] === value,
    )
  );
}

function matchesProjection(
  state: GuiLocalExportBrowserState,
  projection: GuiLocalExportProjection,
): boolean {
  return (
    projection.projectId === state.binding.projectId &&
    projection.sessionId === state.binding.sessionId &&
    projection.runId === state.binding.runId
  );
}
