import {
  GUI_CORE_SCHEMA_VERSION,
  decodeGuiCoreResponse,
  type GuiCoreCommand,
  type GuiCoreResponseData,
} from "./core-contract.js";
import {
  GUI_INSPECTOR_SCHEMA_VERSION,
  decodeGuiInspectorResponse,
  type GuiInspectorCommand,
  type GuiInspectorResponseData,
} from "./inspector-contract.js";
import type { StudyAiDesktopCommandExecutor } from "./desktop-bridge.js";

type CommandInput = GuiCoreCommand extends infer Command
  ? Command extends GuiCoreCommand
    ? Omit<Command, "schemaVersion" | "requestId">
    : never
  : never;
type InspectorCommandInput = GuiInspectorCommand extends infer Command
  ? Command extends GuiInspectorCommand
    ? Omit<Command, "schemaVersion" | "requestId">
    : never
  : never;

export class GuiTransportError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "GuiTransportError";
  }
}

export class HttpGuiTransport {
  constructor(
    private readonly desktopExecutor?: StudyAiDesktopCommandExecutor,
  ) {}

  async command(input: CommandInput): Promise<GuiCoreResponseData> {
    const requestId = `request-${crypto.randomUUID()}`;
    const command = {
      schemaVersion: GUI_CORE_SCHEMA_VERSION,
      requestId,
      ...input,
    };
    const raw = this.desktopExecutor
      ? await executeDesktop(
          this.desktopExecutor,
          command,
          "本地 Desktop Core IPC 不可用。",
        )
      : await postJson("/api/core", command, {
          unavailable: "本地 Core Host 不可用。",
          rejected: "本地 Core Host 拒绝了连接。",
          invalid: "本地 Core Host 返回了无效响应。",
        });
    let decoded;
    try {
      decoded = decodeGuiCoreResponse(raw);
    } catch {
      throw new GuiTransportError(
        "UNKNOWN_SCHEMA",
        "本地 Core Host 协议无效或版本不受支持。",
      );
    }
    if (decoded.requestId !== requestId) {
      throw new GuiTransportError(
        "INVALID_REQUEST",
        "本地 Core Host 响应与请求不匹配。",
      );
    }
    if (!decoded.ok) {
      throw new GuiTransportError(
        decoded.error.code,
        decoded.error.message,
      );
    }
    if (!responseMatchesCommand(input, decoded.data)) {
      throw new GuiTransportError(
        "INVALID_REQUEST",
        "本地 Core Host 响应与命令目标不匹配。",
      );
    }
    return decoded.data;
  }
}

export class HttpGuiInspectorTransport {
  constructor(
    private readonly desktopExecutor?: StudyAiDesktopCommandExecutor,
  ) {}

  async command(
    input: InspectorCommandInput,
    signal?: AbortSignal,
  ): Promise<GuiInspectorResponseData> {
    const requestId = `inspector-request-${crypto.randomUUID()}`;
    const command = {
      schemaVersion: GUI_INSPECTOR_SCHEMA_VERSION,
      requestId,
      ...input,
    };
    if (signal?.aborted) {
      throw new GuiTransportError(
        "HOST_UNAVAILABLE",
        "本地只读 Inspector 不可用或请求已取消。",
      );
    }
    const raw = this.desktopExecutor
      ? await executeDesktop(
          this.desktopExecutor,
          command,
          "本地 Desktop Inspector IPC 不可用或请求已取消。",
          signal,
        )
      : await postJson("/api/inspector", command, {
          unavailable: "本地只读 Inspector 不可用或请求已取消。",
          rejected: "本地只读 Inspector 拒绝了连接。",
          invalid: "本地 Inspector 返回了无效响应。",
        }, signal);
    let decoded;
    try {
      decoded = decodeGuiInspectorResponse(raw);
    } catch {
      throw new GuiTransportError(
        "UNKNOWN_SCHEMA",
        "本地 Inspector 协议无效或版本不受支持。",
      );
    }
    if (decoded.requestId !== requestId) {
      throw new GuiTransportError(
        "INVALID_REQUEST",
        "本地 Inspector 响应与请求不匹配。",
      );
    }
    if (!decoded.ok) {
      throw new GuiTransportError(decoded.error.code, decoded.error.message);
    }
    if (
      decoded.data.projectId !== input.projectId ||
      !inspectorResponseMatchesCommand(input, decoded.data)
    ) {
      throw new GuiTransportError(
        "INVALID_REQUEST",
        "本地 Inspector 响应与命令目标不匹配。",
      );
    }
    return decoded.data;
  }
}

async function executeDesktop(
  executor: StudyAiDesktopCommandExecutor,
  command: unknown,
  message: string,
  signal?: AbortSignal,
): Promise<unknown> {
  try {
    const response = await executor(command);
    if (signal?.aborted) {
      throw new Error("Desktop request was cancelled.");
    }
    return response;
  } catch {
    throw new GuiTransportError("HOST_UNAVAILABLE", message);
  }
}

async function postJson(
  endpoint: string,
  command: unknown,
  messages: {
    unavailable: string;
    rejected: string;
    invalid: string;
  },
  signal?: AbortSignal,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(command),
      signal,
    });
  } catch {
    throw new GuiTransportError("HOST_UNAVAILABLE", messages.unavailable);
  }
  if (!response.ok) {
    throw new GuiTransportError("HOST_UNAVAILABLE", messages.rejected);
  }
  try {
    return await response.json();
  } catch {
    throw new GuiTransportError("HOST_UNAVAILABLE", messages.invalid);
  }
}

export function inspectorResponseMatchesCommand(
  command: InspectorCommandInput,
  data: GuiInspectorResponseData,
): boolean {
  switch (command.command) {
    case "open_workspace_inspector":
      return data.kind === "workspace_inspector_opened";
    case "inspect_entry":
      return (
        (data.kind === "directory_inspected" &&
          data.directory.inspectionId === command.inspectionId &&
          data.directory.directoryId === command.entryId) ||
        (data.kind === "file_inspected" &&
          data.preview.inspectionId === command.inspectionId &&
          data.preview.entryId === command.entryId)
      );
    case "inspect_diff":
      return (
        data.kind === "diff_inspected" &&
        data.diff.inspectionId === command.inspectionId &&
        data.diff.previewId === command.previewId
      );
  }
}

export function responseMatchesCommand(
  command: CommandInput,
  data: GuiCoreResponseData,
): boolean {
  switch (command.command) {
    case "get_snapshot":
      return data.kind === "snapshot";
    case "request_project_grant":
      return data.kind === "project_granted";
    case "select_project":
      return (
        data.kind === "project_selected" &&
        data.projectId === command.projectId
      );
    case "create_session":
      return (
        data.kind === "session_created" &&
        data.projectId === command.projectId
      );
    case "select_session":
      return (
        data.kind === "session_selected" &&
        data.projectId === command.projectId &&
        data.sessionId === command.sessionId
      );
    case "reset_session":
      return (
        data.kind === "session_reset" &&
        data.projectId === command.projectId &&
        data.previousSessionId === command.sessionId
      );
    case "submit_task":
      return (
        data.kind === "task_accepted" &&
        data.projectId === command.projectId &&
        data.sessionId === command.sessionId
      );
    case "cancel_run":
      return (
        data.kind === "cancel_requested" &&
        data.projectId === command.projectId &&
        data.sessionId === command.sessionId &&
        data.runId === command.runId
      );
    case "retry_task":
      return (
        data.kind === "task_retried" &&
        data.projectId === command.projectId &&
        data.sessionId === command.sessionId &&
        data.sourceRunId === command.sourceRunId &&
        data.runId !== command.sourceRunId &&
        data.replaysToolCalls === false
      );
    case "poll_events":
      return (
        data.kind === "events" &&
        data.projectId === command.projectId &&
        data.sessionId === command.sessionId
      );
    case "sync_events":
      return (
        data.kind === "event_page" &&
        data.projectId === command.projectId &&
        data.sessionId === command.sessionId
      );
  }
}
