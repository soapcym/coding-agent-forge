import type { StudyAiDesktopCommandExecutor } from "../gui-prototype/desktop-bridge.js";
import {
  GUI_CONTEXT_RESUME_LIMITS,
  GUI_CONTEXT_RESUME_SCHEMA_VERSION,
  GuiContextResumeContractError,
  decodeGuiContextResumeResponseJson,
  validateGuiContextResumeIdentifier,
  validateGuiContextResumeProject,
  validateGuiRecoveryCandidate,
  type GuiContextResumeCommand,
  type GuiContextResumeErrorCode,
  type GuiContextResumeProjectBinding,
  type GuiContextResumeResponse,
  type GuiContextResumeResponseData,
  type GuiRecoveryCandidate,
  type GuiSharedSettingsPatch,
  type GuiSharedSettingsSnapshot,
} from "./context-resume-browser-contract.js";

export const GUI_CONTEXT_RESUME_ENDPOINT =
  "/api/context-resume" as const;

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export class GuiContextResumeTransportError extends Error {
  constructor(
    readonly code:
      | "HOST_UNAVAILABLE"
      | "UNKNOWN_SCHEMA"
      | "INVALID_RESPONSE"
      | "INVALID_REQUEST"
      | GuiContextResumeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "GuiContextResumeTransportError";
  }
}

/**
 * Fixed Context/Resume transport. Each method constructs one exact Core
 * command; no generic renderer command or storage/path primitive is exposed.
 */
export class HttpGuiContextResumeTransport {
  constructor(
    private readonly desktopExecutor?: StudyAiDesktopCommandExecutor,
  ) {}

  async getSettings(
    signal?: AbortSignal,
  ): Promise<GuiSharedSettingsSnapshot> {
    const data = await this.execute(
      {
        schemaVersion: GUI_CONTEXT_RESUME_SCHEMA_VERSION,
        requestId: newRequestId(),
        command: "get_shared_settings",
      },
      signal,
    );
    if (data.kind !== "shared_settings") throw invalidResponse();
    return data.snapshot;
  }

  async updateSettings(
    expectedRevision: number,
    patch: GuiSharedSettingsPatch,
    signal?: AbortSignal,
  ): Promise<GuiSharedSettingsSnapshot> {
    const data = await this.execute(
      {
        schemaVersion: GUI_CONTEXT_RESUME_SCHEMA_VERSION,
        requestId: newRequestId(),
        command: "update_shared_settings",
        expectedRevision: validateRevision(expectedRevision),
        patch: validatePatch(patch),
      },
      signal,
    );
    if (data.kind !== "shared_settings") throw invalidResponse();
    return data.snapshot;
  }

  async listCandidates(
    project: GuiContextResumeProjectBinding,
    signal?: AbortSignal,
  ): Promise<GuiRecoveryCandidate[]> {
    const binding = validateProject(project);
    const data = await this.execute(
      {
        schemaVersion: GUI_CONTEXT_RESUME_SCHEMA_VERSION,
        requestId: newRequestId(),
        command: "list_recovery_candidates",
        ...binding,
      },
      signal,
    );
    if (data.kind !== "recovery_candidates") {
      throw invalidResponse();
    }
    return data.candidates;
  }

  async resume(
    project: GuiContextResumeProjectBinding,
    candidate: GuiRecoveryCandidate,
    instruction: string,
    confirmed: true,
    signal?: AbortSignal,
  ): Promise<
    Extract<GuiContextResumeResponseData, { kind: "resume_completed" }>
  > {
    if (confirmed !== true) {
      throw invalidRequest("Resume requires explicit confirmation.");
    }
    const binding = validateProject(project);
    const selected = validateCandidate(candidate);
    if (selected.projectId !== binding.projectId) {
      throw invalidRequest("Recovery candidate project is stale.");
    }
    const freshInstruction = validateInstruction(instruction);
    const data = await this.execute(
      {
        schemaVersion: GUI_CONTEXT_RESUME_SCHEMA_VERSION,
        requestId: newRequestId(),
        command: "resume_checkpoint",
        ...binding,
        sessionId: selected.sessionId,
        checkpointId: selected.checkpointId,
        payloadDigest: selected.payloadDigest,
        candidateId: selected.candidateId,
        sourceRunId: selected.sourceRunId,
        instruction: freshInstruction,
        confirmed: true,
      },
      signal,
    );
    if (data.kind !== "resume_completed") throw invalidResponse();
    return data;
  }

  async deleteSession(
    project: GuiContextResumeProjectBinding,
    sessionId: string,
    confirmed: true,
    signal?: AbortSignal,
  ): Promise<
    Extract<GuiContextResumeResponseData, { kind: "session_deleted" }>
  > {
    if (confirmed !== true) {
      throw invalidRequest("Session deletion requires confirmation.");
    }
    const binding = validateProject(project);
    let trustedSessionId: string;
    try {
      trustedSessionId =
        validateGuiContextResumeIdentifier(sessionId);
    } catch {
      throw invalidRequest("Session binding is invalid.");
    }
    const data = await this.execute(
      {
        schemaVersion: GUI_CONTEXT_RESUME_SCHEMA_VERSION,
        requestId: newRequestId(),
        command: "delete_session",
        ...binding,
        sessionId: trustedSessionId,
        confirmed: true,
      },
      signal,
    );
    if (data.kind !== "session_deleted") throw invalidResponse();
    return data;
  }

  private async execute(
    command: GuiContextResumeCommand,
    signal?: AbortSignal,
  ): Promise<GuiContextResumeResponseData> {
    const response = await this.post(command, signal);
    if (!response.ok) {
      throw new GuiContextResumeTransportError(
        response.error.code,
        response.error.message,
      );
    }
    return response.data;
  }

  private async post(
    command: GuiContextResumeCommand,
    signal?: AbortSignal,
  ): Promise<GuiContextResumeResponse> {
    let text: string;
    if (this.desktopExecutor) {
      if (signal?.aborted) throw cancelled();
      try {
        const raw = await this.desktopExecutor(command);
        if (signal?.aborted) throw new Error("Cancelled.");
        text = JSON.stringify(raw);
        if (
          UTF8_DECODER.decode(new TextEncoder().encode(text)) !== text
        ) {
          throw new Error("Invalid desktop response.");
        }
      } catch {
        if (signal?.aborted) throw cancelled();
        throw new GuiContextResumeTransportError(
          "HOST_UNAVAILABLE",
          "本地 Desktop Context/Resume IPC 不可用。",
        );
      }
    } else {
      let response: Response;
      try {
        response = await fetch(GUI_CONTEXT_RESUME_ENDPOINT, {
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
        if (signal?.aborted) throw cancelled();
        throw new GuiContextResumeTransportError(
          "HOST_UNAVAILABLE",
          "本地 Context/Resume Host 不可用。",
        );
      }
      if (
        !response.ok ||
        !response.headers
          .get("content-type")
          ?.toLowerCase()
          .startsWith("application/json")
      ) {
        throw new GuiContextResumeTransportError(
          "HOST_UNAVAILABLE",
          "本地 Context/Resume Host 拒绝了连接。",
        );
      }
      try {
        text = await readBoundedUtf8Response(
          response,
          GUI_CONTEXT_RESUME_LIMITS.maxEnvelopeBytes,
        );
      } catch {
        if (signal?.aborted) throw cancelled();
        throw new GuiContextResumeTransportError(
          "UNKNOWN_SCHEMA",
          "Context/Resume Host 响应无效或超出上限。",
        );
      }
    }
    try {
      return decodeGuiContextResumeResponseJson(
        text,
        command.requestId,
        command,
      );
    } catch (error) {
      throw new GuiContextResumeTransportError(
        error instanceof GuiContextResumeContractError &&
        error.code === "BINDING_MISMATCH"
          ? "INVALID_RESPONSE"
          : "UNKNOWN_SCHEMA",
        "Context/Resume Host 响应未通过严格校验。",
      );
    }
  }
}

function validateProject(
  value: GuiContextResumeProjectBinding,
): GuiContextResumeProjectBinding {
  try {
    return validateGuiContextResumeProject(value);
  } catch {
    throw invalidRequest("Current project binding is invalid.");
  }
}

function validateCandidate(
  value: GuiRecoveryCandidate,
): GuiRecoveryCandidate {
  try {
    return validateGuiRecoveryCandidate(value);
  } catch {
    throw invalidRequest("Recovery candidate binding is invalid.");
  }
}

function validateInstruction(value: string): string {
  if (typeof value !== "string") {
    throw invalidRequest("Fresh recovery instruction is invalid.");
  }
  const instruction = value.trim();
  const bytes = new TextEncoder().encode(instruction).byteLength;
  if (
    instruction.length === 0 ||
    bytes > GUI_CONTEXT_RESUME_LIMITS.maxInstructionBytes
  ) {
    throw invalidRequest("Fresh recovery instruction is invalid.");
  }
  return instruction;
}

function validateRevision(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalidRequest("Settings revision is invalid.");
  }
  return value;
}

function validatePatch(
  value: GuiSharedSettingsPatch,
): GuiSharedSettingsPatch {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw invalidRequest("Settings patch is invalid.");
  }
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      typeof key !== "string" ||
      descriptor === undefined ||
      !descriptor.enumerable ||
      !("value" in descriptor)
    ) {
      throw invalidRequest("Settings patch is invalid.");
    }
  }
  const keys = Object.keys(value);
  if (
    keys.length === 0 ||
    keys.some(
      (key) =>
        ![
          "contextMaxMessages",
          "contextMaxBytes",
          "checkpointOnTerminal",
        ].includes(key),
    )
  ) {
    throw invalidRequest("Settings patch is invalid.");
  }
  if (
    value.contextMaxMessages !== undefined &&
    (!Number.isSafeInteger(value.contextMaxMessages) ||
      value.contextMaxMessages < 8 ||
      value.contextMaxMessages > 128)
  ) {
    throw invalidRequest("Context message budget is invalid.");
  }
  if (
    value.contextMaxBytes !== undefined &&
    (!Number.isSafeInteger(value.contextMaxBytes) ||
      value.contextMaxBytes < 16 * 1024 ||
      value.contextMaxBytes > 256 * 1024)
  ) {
    throw invalidRequest("Context byte budget is invalid.");
  }
  if (
    value.checkpointOnTerminal !== undefined &&
    typeof value.checkpointOnTerminal !== "boolean"
  ) {
    throw invalidRequest("Terminal checkpoint setting is invalid.");
  }
  return { ...value };
}

async function readBoundedUtf8Response(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const bytes = Number(declared);
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      bytes > maxBytes
    ) {
      throw new Error("Invalid response length.");
    }
  }
  if (response.body === null) throw new Error("Missing body.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Response exceeds limit.");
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
  return `context-resume-${crypto.randomUUID()}`;
}

function cancelled(): GuiContextResumeTransportError {
  return new GuiContextResumeTransportError(
    "HOST_UNAVAILABLE",
    "Context/Resume 请求已取消。",
  );
}

function invalidResponse(): GuiContextResumeTransportError {
  return new GuiContextResumeTransportError(
    "INVALID_RESPONSE",
    "Context/Resume Host 响应与当前请求不匹配。",
  );
}

function invalidRequest(
  message: string,
): GuiContextResumeTransportError {
  return new GuiContextResumeTransportError(
    "INVALID_REQUEST",
    message,
  );
}
