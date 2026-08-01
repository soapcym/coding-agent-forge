import {
  STUDYAI_DESKTOP_IPC_CHANNELS,
  type StudyAiDesktopIpcChannel,
} from "../gui-prototype/desktop-bridge.js";
import type { LocalGuiHostResources } from "../gui-host/runtime-resources.js";
import type { ElectronIpcMainPort } from "./electron-ports.js";

export const STUDYAI_DESKTOP_IPC_LIMITS = {
  maxRequestBytes: 64 * 1024,
  maxCoreResponseBytes: 8 * 1024 * 1024,
  maxInspectorResponseBytes: 160 * 1024,
  maxApprovalResponseBytes: 128 * 1024,
  maxReplayResponseBytes: 520 * 1024,
  maxContextResumeResponseBytes: 600 * 1024,
  maxLocalExportResponseBytes: 128 * 1024,
  maxThreadResponseBytes: 384 * 1024,
  maxDepth: 32,
  maxNodes: 20_000,
} as const;

const UTF8_ENCODER = new TextEncoder();

interface ChannelRoute {
  channel: StudyAiDesktopIpcChannel;
  maxResponseBytes: number;
  execute(resources: LocalGuiHostResources, value: unknown): Promise<unknown>;
}

const ROUTES: readonly ChannelRoute[] = [
  {
    channel: STUDYAI_DESKTOP_IPC_CHANNELS.core,
    maxResponseBytes: STUDYAI_DESKTOP_IPC_LIMITS.maxCoreResponseBytes,
    execute: (resources, value) => resources.host.execute(value),
  },
  {
    channel: STUDYAI_DESKTOP_IPC_CHANNELS.inspector,
    maxResponseBytes:
      STUDYAI_DESKTOP_IPC_LIMITS.maxInspectorResponseBytes,
    execute: (resources, value) => resources.inspector.execute(value),
  },
  {
    channel: STUDYAI_DESKTOP_IPC_CHANNELS.approval,
    maxResponseBytes:
      STUDYAI_DESKTOP_IPC_LIMITS.maxApprovalResponseBytes,
    execute: (resources, value) =>
      resources.host.executeGuiApproval(value),
  },
  {
    channel: STUDYAI_DESKTOP_IPC_CHANNELS.replay,
    maxResponseBytes: STUDYAI_DESKTOP_IPC_LIMITS.maxReplayResponseBytes,
    execute: (resources, value) =>
      resources.host.executeCheckpointReplay(value),
  },
  {
    channel: STUDYAI_DESKTOP_IPC_CHANNELS.contextResume,
    maxResponseBytes:
      STUDYAI_DESKTOP_IPC_LIMITS.maxContextResumeResponseBytes,
    execute: (resources, value) =>
      resources.host.executeContextResume(value),
  },
  {
    channel: STUDYAI_DESKTOP_IPC_CHANNELS.localExport,
    maxResponseBytes:
      STUDYAI_DESKTOP_IPC_LIMITS.maxLocalExportResponseBytes,
    execute: (resources, value) =>
      resources.host.executeLocalExport(value),
  },
  {
    channel: STUDYAI_DESKTOP_IPC_CHANNELS.thread,
    maxResponseBytes: STUDYAI_DESKTOP_IPC_LIMITS.maxThreadResponseBytes,
    execute: (resources, value) => resources.host.executeThread(value),
  },
] as const;

export class StudyAiDesktopIpcError extends Error {
  constructor(
    readonly code:
      | "IPC_SENDER_REJECTED"
      | "IPC_REQUEST_REJECTED"
      | "IPC_RESPONSE_REJECTED"
      | "IPC_HOST_UNAVAILABLE",
    message: string,
  ) {
    super(message);
    this.name = "StudyAiDesktopIpcError";
  }
}

export function registerStudyAiDesktopIpc(
  ipcMain: ElectronIpcMainPort,
  resources: LocalGuiHostResources,
  authorizedSenderId: number,
): () => void {
  const registered: StudyAiDesktopIpcChannel[] = [];
  try {
    for (const route of ROUTES) {
      ipcMain.handle(route.channel, async (event, value) => {
        if (event.sender.id !== authorizedSenderId) {
          throw new StudyAiDesktopIpcError(
            "IPC_SENDER_REJECTED",
            "Desktop IPC sender is not authorized.",
          );
        }
        const request = cloneBoundedJsonValue(
          value,
          STUDYAI_DESKTOP_IPC_LIMITS.maxRequestBytes,
          "IPC_REQUEST_REJECTED",
        );
        let response: unknown;
        try {
          response = await route.execute(resources, request);
        } catch {
          throw new StudyAiDesktopIpcError(
            "IPC_HOST_UNAVAILABLE",
            "Desktop Core Host is unavailable.",
          );
        }
        return cloneBoundedJsonValue(
          response,
          route.maxResponseBytes,
          "IPC_RESPONSE_REJECTED",
        );
      });
      registered.push(route.channel);
    }
  } catch (error) {
    for (const channel of registered) {
      ipcMain.removeHandler(channel);
    }
    throw error;
  }
  let removed = false;
  return () => {
    if (removed) {
      return;
    }
    removed = true;
    for (const route of ROUTES) {
      ipcMain.removeHandler(route.channel);
    }
  };
}

function cloneBoundedJsonValue(
  value: unknown,
  maxBytes: number,
  code: "IPC_REQUEST_REJECTED" | "IPC_RESPONSE_REJECTED",
): unknown {
  try {
    validateJsonValue(value, 0, { nodes: 0 });
    const encoded = JSON.stringify(value);
    if (
      encoded === undefined ||
      UTF8_ENCODER.encode(encoded).byteLength > maxBytes
    ) {
      throw new Error("Value exceeds the IPC byte limit.");
    }
    return JSON.parse(encoded) as unknown;
  } catch {
    throw new StudyAiDesktopIpcError(
      code,
      code === "IPC_REQUEST_REJECTED"
        ? "Desktop IPC request is invalid or exceeds its limit."
        : "Desktop IPC response is invalid or exceeds its limit.",
    );
  }
}

function validateJsonValue(
  value: unknown,
  depth: number,
  state: { nodes: number },
): void {
  state.nodes += 1;
  if (
    depth > STUDYAI_DESKTOP_IPC_LIMITS.maxDepth ||
    state.nodes > STUDYAI_DESKTOP_IPC_LIMITS.maxNodes
  ) {
    throw new Error("IPC structure exceeds its limit.");
  }
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    return;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) {
      throw new Error("IPC number is not an unambiguous integer.");
    }
    return;
  }
  if (Array.isArray(value)) {
    if (
      Object.getPrototypeOf(value) !== Array.prototype ||
      Reflect.ownKeys(value).some(
        (key) =>
          key !== "length" &&
          (typeof key !== "string" ||
            !/^(?:0|[1-9]\d*)$/u.test(key)),
      )
    ) {
      throw new Error("IPC array is not plain.");
    }
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(
        value,
        String(index),
      );
      if (
        descriptor === undefined ||
        !descriptor.enumerable ||
        !("value" in descriptor)
      ) {
        throw new Error("Sparse IPC arrays are not allowed.");
      }
      validateJsonValue(descriptor.value, depth + 1, state);
    }
    return;
  }
  if (typeof value !== "object") {
    throw new Error("IPC value is not JSON-compatible.");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error("IPC object is not plain.");
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") {
      throw new Error("Symbol IPC keys are not allowed.");
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      descriptor === undefined ||
      !descriptor.enumerable ||
      !("value" in descriptor)
    ) {
      throw new Error("Accessor IPC fields are not allowed.");
    }
    validateJsonValue(descriptor.value, depth + 1, state);
  }
}
