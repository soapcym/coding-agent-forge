import { isAbsolute, join } from "node:path";

import type { TrustedDirectoryPicker } from "../gui-host/directory-picker-contract.js";
import type { TrustedExportFilePicker } from "../gui-host/local-export.js";
import type { DesktopModelProviderOptions } from "../gui-host/desktop-model-provider.js";
import {
  createLocalGuiHostResources,
  type LocalGuiHostResources,
} from "../gui-host/runtime-resources.js";
import type {
  ElectronBrowserWindowPort,
  ElectronDesktopPorts,
  ElectronEventPort,
  SecureBrowserWindowOptions,
} from "./electron-ports.js";
import { registerStudyAiDesktopIpc } from "./ipc-router.js";

const PRIVATE_STORAGE_DIRECTORY = "desktop-host";
const PRIVATE_STORAGE_PARENT = "studyai";

export interface StudyAiElectronDesktopOptions {
  rendererFile: string;
  preloadFile: string;
  createResources?: (options: {
    storageDirectory: string;
    directoryPicker: TrustedDirectoryPicker;
    exportFilePicker: TrustedExportFilePicker;
    provider: DesktopModelProviderOptions;
  }) => Promise<LocalGuiHostResources>;
  provider?: DesktopModelProviderOptions;
}

export interface StudyAiElectronDesktopController {
  primaryInstance: boolean;
  storageDirectory?: string;
  window?: ElectronBrowserWindowPort;
  shutdown(exitCode?: number): Promise<void>;
}

/**
 * Start the conservative local-only Electron shell.
 *
 * The trusted caller supplies fixed packaged renderer/preload paths. Renderer
 * requests never select either path or the private Host storage root.
 */
export async function startStudyAiElectronDesktop(
  ports: ElectronDesktopPorts,
  options: StudyAiElectronDesktopOptions,
): Promise<StudyAiElectronDesktopController> {
  assertTrustedFile(options.rendererFile, "renderer");
  assertTrustedFile(options.preloadFile, "preload");
  if (!ports.app.requestSingleInstanceLock()) {
    ports.app.quit();
    return {
      primaryInstance: false,
      shutdown: async () => undefined,
    };
  }

  await ports.app.whenReady();
  const userDataDirectory = ports.app.getPath("userData");
  if (!isAbsolute(userDataDirectory)) {
    throw new Error("Electron userData path must be absolute.");
  }
  const storageDirectory = join(
    userDataDirectory,
    PRIVATE_STORAGE_PARENT,
    PRIVATE_STORAGE_DIRECTORY,
  );
  const directoryPicker = new ElectronTrustedDirectoryPicker(ports);
  const exportFilePicker = new ElectronTrustedExportFilePicker(ports);
  const createResources =
    options.createResources ?? createLocalGuiHostResources;
  let resources: LocalGuiHostResources | undefined;
  let removeIpcHandlers: (() => void) | undefined;
  let window: ElectronBrowserWindowPort | undefined;
  let shutdownPromise: Promise<void> | undefined;
  let exitStarted = false;
  let shutdownRequested = false;
  let requestedExitCode = 0;
  let settleStartup: (() => void) | undefined;
  const startupSettled = new Promise<void>((resolve) => {
    settleStartup = resolve;
  });

  const shutdown = (exitCode = 0): Promise<void> => {
    shutdownRequested = true;
    requestedExitCode = Math.max(requestedExitCode, exitCode);
    shutdownPromise ??= (async () => {
      await startupSettled;
      removeIpcHandlers?.();
      removeIpcHandlers = undefined;
      try {
        await resources?.close();
      } catch {
        requestedExitCode = 1;
      } finally {
        resources = undefined;
        if (!exitStarted) {
          exitStarted = true;
          ports.app.exit(requestedExitCode);
        }
      }
    })();
    return shutdownPromise;
  };

  const startShutdown = (exitCode: number): void => {
    void shutdown(exitCode);
  };

  ports.app.on("before-quit", (...args) => {
    const event = args[0] as ElectronEventPort | undefined;
    if (!exitStarted) {
      event?.preventDefault();
      startShutdown(0);
    }
  });
  ports.app.on("window-all-closed", () => {
    if (!exitStarted) {
      startShutdown(0);
    }
  });
  ports.app.on("second-instance", () => {
    if (window && !window.isDestroyed() && !exitStarted) {
      window.show();
      window.focus();
    }
  });

  let startupError: unknown;
  try {
    resources = await createResources({
      storageDirectory,
      directoryPicker,
      exportFilePicker,
      provider: options.provider ?? { mode: "offline_fake" },
    });
    assertStartupActive(shutdownRequested);
    window = ports.createBrowserWindow(
      secureWindowOptions(options.preloadFile),
    );
    configureWindowSecurity(window, () => startShutdown(1));
    removeIpcHandlers = registerStudyAiDesktopIpc(
      ports.ipcMain,
      resources,
      window.webContents.id,
    );
    window.once("ready-to-show", () => {
      if (!exitStarted && window && !window.isDestroyed()) {
        window.show();
      }
    });
    window.on("close", (...args) => {
      if (!exitStarted) {
        const event = args[0] as ElectronEventPort | undefined;
        event?.preventDefault();
        startShutdown(0);
      }
    });
    await window.loadFile(options.rendererFile);
    assertStartupActive(shutdownRequested);
  } catch (error) {
    if (!(error instanceof StudyAiElectronStartupCancelled)) {
      startupError = error;
      requestedExitCode = 1;
    }
  } finally {
    settleStartup?.();
    settleStartup = undefined;
  }
  if (startupError !== undefined) {
    await shutdown(1);
    throw startupError;
  }
  if (shutdownRequested) {
    await shutdown(requestedExitCode);
    return {
      primaryInstance: true,
      storageDirectory,
      window,
      shutdown,
    };
  }

  return {
    primaryInstance: true,
    storageDirectory,
    window,
    shutdown,
  };
}

function assertStartupActive(shutdownRequested: boolean): void {
  if (shutdownRequested) {
    throw new StudyAiElectronStartupCancelled();
  }
}

class StudyAiElectronStartupCancelled extends Error {}

function secureWindowOptions(
  preloadFile: string,
): SecureBrowserWindowOptions {
  return {
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 620,
    show: false,
    autoHideMenuBar: true,
    title: "studyAI",
    webPreferences: {
      preload: preloadFile,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      devTools: false,
      navigateOnDragDrop: false,
      plugins: false,
      safeDialogs: true,
      spellcheck: false,
      partition: "studyai-desktop-memory",
    },
  };
}

function configureWindowSecurity(
  window: ElectronBrowserWindowPort,
  rendererFailure: () => void,
): void {
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.session.setPermissionRequestHandler(
    (_webContents, _permission, callback) => callback(false),
  );
  window.webContents.session.setPermissionCheckHandler(() => false);
  for (const eventName of [
    "will-navigate",
    "will-redirect",
    "will-attach-webview",
  ]) {
    window.webContents.on(eventName, (...args) => {
      const event = args[0] as ElectronEventPort | undefined;
      event?.preventDefault();
    });
  }
  window.webContents.session.on("will-download", (...args) => {
    const event = args[0] as ElectronEventPort | undefined;
    event?.preventDefault();
  });
  window.webContents.on("render-process-gone", rendererFailure);
  window.webContents.on("did-fail-load", rendererFailure);
  window.webContents.on("unresponsive", rendererFailure);
}

function assertTrustedFile(path: string, label: string): void {
  if (!isAbsolute(path)) {
    throw new Error(`Trusted Electron ${label} file must be absolute.`);
  }
}

class ElectronTrustedDirectoryPicker implements TrustedDirectoryPicker {
  constructor(private readonly ports: ElectronDesktopPorts) {}

  async pickDirectory(): Promise<string | undefined> {
    const result = await this.ports.dialog.showOpenDialog({
      title: "Authorize a project directory",
      properties: ["openDirectory", "dontAddToRecent"],
    });
    if (result.canceled || result.filePaths.length !== 1) {
      return undefined;
    }
    const selected = result.filePaths[0];
    return selected && isAbsolute(selected) ? selected : undefined;
  }
}

export class ElectronTrustedExportFilePicker
  implements TrustedExportFilePicker
{
  constructor(private readonly ports: ElectronDesktopPorts) {}

  async pickExportFile(options: {
    format: "markdown" | "json";
    suggestedFileName:
      | "studyai-session-export.md"
      | "studyai-session-export.json";
    allowedExtension: ".md" | ".json";
    signal: AbortSignal;
  }): Promise<string | undefined> {
    if (options.signal.aborted) return undefined;
    let resolveAborted: (() => void) | undefined;
    const aborted = new Promise<undefined>((resolve) => {
      resolveAborted = () => resolve(undefined);
      options.signal.addEventListener("abort", resolveAborted, {
        once: true,
      });
    });
    try {
      const selected = await Promise.race([
        this.ports.dialog.showSaveDialog({
          title: "Export sanitized local session",
          defaultPath: options.suggestedFileName,
          buttonLabel: "Choose export file",
          filters: [
            {
              name:
                options.format === "markdown"
                  ? "Markdown"
                  : "JSON",
              extensions:
                options.allowedExtension === ".md"
                  ? ["md"]
                  : ["json"],
            },
          ],
          properties: [
            "showOverwriteConfirmation",
            "createDirectory",
            "dontAddToRecent",
          ],
        }),
        aborted,
      ]);
      if (
        selected === undefined ||
        options.signal.aborted ||
        selected.canceled ||
        selected.filePath === undefined ||
        !isAbsolute(selected.filePath)
      ) {
        return undefined;
      }
      return selected.filePath;
    } finally {
      if (resolveAborted !== undefined) {
        options.signal.removeEventListener("abort", resolveAborted);
      }
    }
  }
}
