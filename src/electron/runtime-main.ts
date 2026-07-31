import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
} from "electron";

import { startStudyAiElectronDesktop } from "./desktop-main.js";
import type {
  ElectronAppPort,
  ElectronBrowserWindowPort,
  ElectronDialogPort,
  ElectronIpcMainPort,
  SecureBrowserWindowOptions,
} from "./electron-ports.js";

const repositoryRoot = resolve(
  fileURLToPath(new URL("../../", import.meta.url)),
);

try {
  await startStudyAiElectronDesktop(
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
      rendererFile: join(repositoryRoot, "electron", "renderer.html"),
      preloadFile: join(repositoryRoot, "electron", "preload.cjs"),
    },
  );
} catch {
  process.stderr.write(
    "studyAI Electron desktop failed to start safely.\n",
  );
  (app as ElectronAppPort).exit(1);
}
