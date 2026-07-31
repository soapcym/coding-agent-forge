import {
  GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION,
  GUI_CHECKPOINT_REPLAY_CONTRACT_LIMITS,
  GuiCheckpointReplayContractError,
  decodeGuiCheckpointReplayCommand,
  decodeGuiCheckpointReplayResponseJson,
  validateGuiCheckpointReplayBinding,
  type GuiCheckpointReplayBinding,
  type GuiCheckpointReplayCommand,
  type GuiCheckpointReplayProjectBinding,
  type GuiCheckpointReplayProjection,
  type GuiCheckpointReplayResponse,
  type GuiCheckpointReplayResponseErrorCode,
  type GuiCheckpointSessionCatalogProjection,
} from "./replay-contract.js";
import type { StudyAiDesktopCommandExecutor } from "../gui-prototype/desktop-bridge.js";

export const GUI_CHECKPOINT_REPLAY_ENDPOINT =
  "/api/checkpoint-replay" as const;

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export class GuiCheckpointReplayTransportError extends Error {
  constructor(
    readonly code:
      | "HOST_UNAVAILABLE"
      | "UNKNOWN_SCHEMA"
      | "INVALID_RESPONSE"
      | "INVALID_REQUEST"
      | GuiCheckpointReplayResponseErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "GuiCheckpointReplayTransportError";
  }
}

/**
 * Fixed same-origin, read-only checkpoint replay transport.
 *
 * It intentionally exposes no generic command method. Renderer callers can
 * only list one exact current project grant or open one exact checkpoint
 * binding returned by that list.
 */
export class HttpGuiCheckpointReplayTransport {
  constructor(
    private readonly desktopExecutor?: StudyAiDesktopCommandExecutor,
  ) {}

  async listSessions(
    project: GuiCheckpointReplayProjectBinding,
    signal?: AbortSignal,
  ): Promise<GuiCheckpointSessionCatalogProjection> {
    const requestId = newRequestId();
    const command = buildCommand({
      schemaVersion: GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION,
      requestId,
      command: "list_checkpoint_sessions",
      projectId: project.projectId,
      grantId: project.grantId,
    });
    const response = await this.post(command, signal);
    if (
      !response.ok ||
      response.data.kind !== "checkpoint_session_catalog"
    ) {
      throw invalidResponse();
    }
    return response.data.catalog;
  }

  async openReplay(
    project: GuiCheckpointReplayProjectBinding,
    selection: GuiCheckpointReplayBinding,
    signal?: AbortSignal,
  ): Promise<GuiCheckpointReplayProjection> {
    const binding = validateBinding(selection);
    if (binding.projectId !== project.projectId) {
      throw new GuiCheckpointReplayTransportError(
        "INVALID_REQUEST",
        "Replay 选择与当前项目不匹配。",
      );
    }
    const requestId = newRequestId();
    const command = buildCommand({
      schemaVersion: GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION,
      requestId,
      command: "open_checkpoint_replay",
      projectId: project.projectId,
      grantId: project.grantId,
      sessionId: binding.sessionId,
      checkpointId: binding.checkpointId,
      payloadDigest: binding.payloadDigest,
    });
    const response = await this.post(command, signal);
    if (
      !response.ok ||
      response.data.kind !== "checkpoint_replay_opened"
    ) {
      throw invalidResponse();
    }
    return response.data.replay;
  }

  private async post(
    command: GuiCheckpointReplayCommand,
    signal?: AbortSignal,
  ): Promise<Extract<GuiCheckpointReplayResponse, { ok: true }>> {
    let text: string;
    if (this.desktopExecutor) {
      if (signal?.aborted) {
        throw replayCancelled();
      }
      try {
        const raw = await this.desktopExecutor(command);
        if (signal?.aborted) {
          throw new Error("Desktop request was cancelled.");
        }
        text = JSON.stringify(raw);
        if (
          UTF8_DECODER.decode(new TextEncoder().encode(text)) !== text ||
          new TextEncoder().encode(text).byteLength >
            GUI_CHECKPOINT_REPLAY_CONTRACT_LIMITS.maxEnvelopeBytes
        ) {
          throw new Error("Invalid desktop replay response.");
        }
      } catch {
        if (signal?.aborted) {
          throw replayCancelled();
        }
        throw new GuiCheckpointReplayTransportError(
          "HOST_UNAVAILABLE",
          "本地 Desktop checkpoint replay IPC 不可用。",
        );
      }
    } else {
      let response: Response;
      try {
        response = await fetch(GUI_CHECKPOINT_REPLAY_ENDPOINT, {
          method: "POST",
          mode: "same-origin",
          credentials: "same-origin",
          redirect: "error",
          cache: "no-store",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify(command),
          signal,
        });
      } catch {
        if (signal?.aborted) {
          throw replayCancelled();
        }
        throw new GuiCheckpointReplayTransportError(
          "HOST_UNAVAILABLE",
          "本地 checkpoint replay Host 不可用或请求已取消。",
        );
      }
      if (!response.ok) {
        throw new GuiCheckpointReplayTransportError(
          "HOST_UNAVAILABLE",
          "本地 checkpoint replay Host 拒绝了连接。",
        );
      }
      if (
        !response.headers
          .get("content-type")
          ?.toLowerCase()
          .startsWith("application/json")
      ) {
        throw new GuiCheckpointReplayTransportError(
          "UNKNOWN_SCHEMA",
          "checkpoint replay Host 返回了非 JSON 响应。",
        );
      }
      try {
        text = await readBoundedUtf8Response(
          response,
          GUI_CHECKPOINT_REPLAY_CONTRACT_LIMITS.maxEnvelopeBytes,
        );
      } catch {
        if (signal?.aborted) {
          throw replayCancelled();
        }
        throw new GuiCheckpointReplayTransportError(
          "UNKNOWN_SCHEMA",
          "checkpoint replay Host 响应无效或超出上限。",
        );
      }
    }

    let decoded: GuiCheckpointReplayResponse;
    try {
      decoded = decodeGuiCheckpointReplayResponseJson(
        text,
        command.requestId,
        command,
      );
    } catch (error) {
      throw new GuiCheckpointReplayTransportError(
        error instanceof GuiCheckpointReplayContractError &&
        error.code === "BINDING_MISMATCH"
          ? "INVALID_RESPONSE"
          : "UNKNOWN_SCHEMA",
        "checkpoint replay Host 响应未通过严格校验。",
      );
    }
    if (!decoded.ok) {
      throw new GuiCheckpointReplayTransportError(
        decoded.error.code,
        responseErrorMessage(decoded.error.code),
      );
    }
    return decoded;
  }
}

function replayCancelled(): GuiCheckpointReplayTransportError {
  return new GuiCheckpointReplayTransportError(
    "HOST_UNAVAILABLE",
    "checkpoint replay 请求已取消。",
  );
}

function buildCommand(
  value: GuiCheckpointReplayCommand,
): GuiCheckpointReplayCommand {
  try {
    return decodeGuiCheckpointReplayCommand(value);
  } catch {
    throw new GuiCheckpointReplayTransportError(
      "INVALID_REQUEST",
      "checkpoint replay 请求无效。",
    );
  }
}

function validateBinding(
  value: GuiCheckpointReplayBinding,
): GuiCheckpointReplayBinding {
  try {
    return validateGuiCheckpointReplayBinding(value);
  } catch {
    throw new GuiCheckpointReplayTransportError(
      "INVALID_REQUEST",
      "Replay 选择无效。",
    );
  }
}

async function readBoundedUtf8Response(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null) {
    const parsed = Number(declaredLength);
    if (
      !Number.isSafeInteger(parsed) ||
      parsed < 0 ||
      parsed > maxBytes
    ) {
      throw new Error("Invalid response length.");
    }
  }
  if (response.body === null) {
    throw new Error("Missing response body.");
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) {
        break;
      }
      total += next.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Response exceeds byte limit.");
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return UTF8_DECODER.decode(bytes);
}

function newRequestId(): string {
  return `checkpoint-replay-${crypto.randomUUID()}`;
}

function invalidResponse(): GuiCheckpointReplayTransportError {
  return new GuiCheckpointReplayTransportError(
    "INVALID_RESPONSE",
    "checkpoint replay Host 响应与当前请求不匹配。",
  );
}

function responseErrorMessage(
  code: GuiCheckpointReplayResponseErrorCode,
): string {
  switch (code) {
    case "INVALID_REQUEST":
      return "checkpoint replay Host 拒绝了无效请求。";
    case "PROJECT_GRANT_REQUIRED":
      return "当前项目授权已失效，请重新选择目录。";
    case "SESSION_NOT_FOUND":
      return "所选 checkpoint 已不可用。";
    case "REPLAY_BINDING_STALE":
      return "所选 checkpoint 已变化，请刷新列表。";
    case "STORE_UNAVAILABLE":
      return "本地 checkpoint store 暂不可用。";
    case "CATALOG_CLOSED":
      return "本地 checkpoint catalog 已关闭。";
  }
}
