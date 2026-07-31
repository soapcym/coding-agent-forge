import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";

import { app, BrowserWindow, dialog, ipcMain } from "electron";

import type { DesktopModelProviderOptions } from "../gui-host/desktop-model-provider.js";
import { startStudyAiElectronDesktop } from "./desktop-main.js";
import type {
  ElectronAppPort,
  ElectronBrowserWindowPort,
  ElectronDialogPort,
  ElectronIpcMainPort,
  SecureBrowserWindowOptions,
} from "./electron-ports.js";

export const ELECTRON_REPOSITORY_ROOT = resolve(
  fileURLToPath(new URL("../../", import.meta.url)),
);

export function launchStudyAiElectronRuntime(
  provider: DesktopModelProviderOptions,
): void {
  void startStudyAiElectronDesktop(
    {
      app: app as ElectronAppPort,
      dialog: dialog as ElectronDialogPort,
      ipcMain: ipcMain as ElectronIpcMainPort,
      createBrowserWindow: (options: SecureBrowserWindowOptions) =>
        new (
          BrowserWindow as new (
            options: SecureBrowserWindowOptions,
          ) => ElectronBrowserWindowPort
        )(options),
    },
    {
      rendererFile: join(ELECTRON_REPOSITORY_ROOT, "electron", "renderer.html"),
      preloadFile: join(ELECTRON_REPOSITORY_ROOT, "electron", "preload.cjs"),
      provider,
    },
  ).catch(() => {
    process.stderr.write(
      "studyAI Electron desktop failed to start safely.\n",
    );
    (app as ElectronAppPort).exit(1);
  });
}
