export const STUDYAI_DESKTOP_BRIDGE_NAME = "studyAIDesktop" as const;

export const STUDYAI_DESKTOP_IPC_CHANNELS = {
  core: "studyai:desktop:core",
  inspector: "studyai:desktop:inspector",
  approval: "studyai:desktop:approval",
  replay: "studyai:desktop:checkpoint-replay",
  contextResume: "studyai:desktop:context-resume",
  localExport: "studyai:desktop:local-export",
  thread: "studyai:desktop:thread",
} as const;

export type StudyAiDesktopIpcChannel =
  (typeof STUDYAI_DESKTOP_IPC_CHANNELS)[keyof typeof STUDYAI_DESKTOP_IPC_CHANNELS];

export type StudyAiDesktopCommandExecutor = (
  command: unknown,
) => Promise<unknown>;

/**
 * The complete renderer-visible desktop API.
 *
 * It deliberately exposes no generic channel, subscriptions, filesystem,
 * environment, shell, navigation, download, or persistence primitive.
 * Existing renderer transports still build and strictly decode the versioned
 * Core contracts around each invocation.
 */
export interface StudyAiDesktopBridge {
  core: StudyAiDesktopCommandExecutor;
  inspector: StudyAiDesktopCommandExecutor;
  approval: StudyAiDesktopCommandExecutor;
  replay: StudyAiDesktopCommandExecutor;
  contextResume: StudyAiDesktopCommandExecutor;
  localExport: StudyAiDesktopCommandExecutor;
  thread: StudyAiDesktopCommandExecutor;
}

const BRIDGE_KEYS = [
  "approval",
  "core",
  "contextResume",
  "inspector",
  "localExport",
  "replay",
  "thread",
] as const;

export function resolveStudyAiDesktopBridge(
  globalValue: unknown,
): StudyAiDesktopBridge | undefined {
  if (
    typeof globalValue !== "object" ||
    globalValue === null ||
    !Object.prototype.hasOwnProperty.call(
      globalValue,
      STUDYAI_DESKTOP_BRIDGE_NAME,
    )
  ) {
    return undefined;
  }
  const descriptor = Object.getOwnPropertyDescriptor(
    globalValue,
    STUDYAI_DESKTOP_BRIDGE_NAME,
  );
  if (
    descriptor === undefined ||
    !("value" in descriptor) ||
    !isExactBridge(descriptor.value)
  ) {
    return undefined;
  }
  return descriptor.value;
}

function isExactBridge(value: unknown): value is StudyAiDesktopBridge {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return false;
  }
  const ownKeys = Reflect.ownKeys(value);
  if (
    ownKeys.length !== BRIDGE_KEYS.length ||
    ownKeys.some(
      (key) =>
        typeof key !== "string" ||
        !BRIDGE_KEYS.includes(key as (typeof BRIDGE_KEYS)[number]),
    )
  ) {
    return false;
  }
  return BRIDGE_KEYS.every((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return (
      descriptor !== undefined &&
      "value" in descriptor &&
      typeof descriptor.value === "function"
    );
  });
}
