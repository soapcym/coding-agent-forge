import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
} from "electron";

import { startStudyAiElectronDesktop } from "../dist-electron/electron/desktop-main.js";
import { createLocalGuiHostResources } from "../dist-electron/gui-host/runtime-resources.js";

void runSmoke();

async function runSmoke() {
process.stderr.write("STUDYAI_ELECTRON_SMOKE_STEP main-loaded\n");
app.on("will-finish-launching", () => {
  process.stderr.write(
    "STUDYAI_ELECTRON_SMOKE_STEP will-finish-launching\n",
  );
});
app.on("ready", () => {
  process.stderr.write("STUDYAI_ELECTRON_SMOKE_STEP ready-event\n");
});
const root = resolve(fileURLToPath(new URL("../", import.meta.url)));
const temporaryRoot = await mkdtemp(
  join(tmpdir(), "studyai-electron-runtime-"),
);
const userDataDirectory = join(temporaryRoot, "user-data");
const projectDirectory = join(temporaryRoot, "project");
const exportDirectory = join(temporaryRoot, "exports");
const exportPath = join(exportDirectory, "session.json");
await mkdir(userDataDirectory, { recursive: true, mode: 0o700 });
await mkdir(projectDirectory, { recursive: true, mode: 0o700 });
await mkdir(exportDirectory, { recursive: true, mode: 0o700 });
app.setPath("userData", userDataDirectory);
process.stderr.write("STUDYAI_ELECTRON_SMOKE_STEP paths-ready\n");

let requestedExitCode;
let resolveExit;
const exitRequested = new Promise((resolveExitPromise) => {
  resolveExit = resolveExitPromise;
});
const appPort = {
  requestSingleInstanceLock: () => {
    const acquired = app.requestSingleInstanceLock();
    process.stderr.write(
      `STUDYAI_ELECTRON_SMOKE_STEP lock-${acquired ? "acquired" : "denied"}\n`,
    );
    return acquired;
  },
  whenReady: async () => {
    await app.whenReady();
    process.stderr.write("STUDYAI_ELECTRON_SMOKE_STEP app-ready\n");
  },
  getPath: (name) => {
    const path = app.getPath(name);
    process.stderr.write("STUDYAI_ELECTRON_SMOKE_STEP user-data-read\n");
    return path;
  },
  on: (event, listener) => app.on(event, listener),
  quit: () => app.quit(),
  exit: (code) => {
    requestedExitCode = Math.max(requestedExitCode ?? 0, code);
    resolveExit?.();
  },
};

let controller;
let finalExitCode = 1;
try {
  process.stderr.write("STUDYAI_ELECTRON_SMOKE_STEP desktop-start\n");
  controller = await startStudyAiElectronDesktop(
    {
      app: appPort,
      dialog,
      ipcMain,
      createBrowserWindow: (options) => new BrowserWindow(options),
    },
    {
      rendererFile: join(root, "electron", "renderer.html"),
      preloadFile: join(root, "electron", "preload.cjs"),
      createResources: ({ storageDirectory }) =>
        createLocalGuiHostResources({
          storageDirectory,
          directoryPicker: {
            pickDirectory: async () => projectDirectory,
          },
          exportFilePicker: {
            pickExportFile: async () => exportPath,
          },
        }),
    },
  );
  if (!controller.primaryInstance || !controller.window) {
    throw new Error("Primary Electron window was not created.");
  }
  process.stderr.write("STUDYAI_ELECTRON_SMOKE_STEP renderer-loaded\n");

  const result = await controller.window.webContents.executeJavaScript(
    `(
      async () => {
        const bridge = window.studyAIDesktop;
        const bridgeKeys = bridge ? Object.keys(bridge).sort() : [];
        const invokeCore = (requestId, command) =>
          bridge.core({ schemaVersion: 1, requestId, ...command });
        const waitFor = async (read, label) => {
          for (let attempt = 0; attempt < 100; attempt += 1) {
            const value = await read(attempt);
            if (value) return value;
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          throw new Error(\`Timed out waiting for \${label}.\`);
        };
        const addProject = await waitFor(
          () =>
            document.querySelector(
              '[data-action="request-add-directory"]'
            ),
          "project button"
        );
        addProject.click();
        const newSession = await waitFor(
          () => document.querySelector('[data-action="thread-create"]'),
          "new Thread button"
        );
        newSession.click();
        const textarea = await waitFor(
          () => {
            const candidate = document.querySelector(
              'textarea[data-role="task-input"]'
            );
            return candidate && !candidate.disabled ? candidate : undefined;
          },
          "enabled task textarea"
        );
        const timeline = document.querySelector(
          '[data-render-key^="timeline-"]'
        );
        textarea.focus();
        textarea.value = "完成 Electron 离线 FakeModel smoke";
        textarea.selectionStart = 3;
        textarea.selectionEnd = 8;
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 900));
        const send = document.querySelector('[data-focus-key="send"]');
        const uiDraftStable =
          document.querySelector('textarea[data-role="task-input"]') ===
            textarea &&
          document.querySelector('[data-render-key^="timeline-"]') ===
            timeline &&
          document.activeElement === textarea &&
          textarea.value === "完成 Electron 离线 FakeModel smoke" &&
          textarea.selectionStart === 3 &&
          textarea.selectionEnd === 8 &&
          send &&
          !send.disabled;
        if (!uiDraftStable) {
          throw new Error("GUI draft lost identity, focus, or value during poll.");
        }
        send.click();
        const snapshot = await waitFor(
          async (attempt) => {
            const response = await invokeCore(
              \`runtime-snapshot-\${attempt}\`,
              {
                command: "get_snapshot"
              }
            );
            const selected = response.data?.snapshot?.projects?.find(
              (candidate) => candidate.selected
            );
            return selected?.session ? response : undefined;
          },
          "selected project session"
        );
        const project = snapshot.data.snapshot.projects.find(
          (candidate) => candidate.selected
        );
        const sessionId = project.session.sessionId;
        const contextSettings = await bridge.contextResume({
          schemaVersion: 1,
          requestId: "runtime-context-settings",
          command: "get_shared_settings"
        });
        const recoveryCandidates = await bridge.contextResume({
          schemaVersion: 1,
          requestId: "runtime-context-list",
          command: "list_recovery_candidates",
          projectId: project.projectId,
          grantId: project.grantId
        });
        const forgedPath = await invokeCore("runtime-forged-path", {
          command: "get_snapshot",
          path: "/renderer/must/not/select"
        });
        const forbiddenApproval = await bridge.approval({
          schemaVersion: 2,
          requestId: "runtime-forbidden-approval",
          command: "close_session",
          projectId: project.projectId,
          grantId: project.grantId,
          sessionId,
          confirmed: true
        });
        let events = [];
        for (let attempt = 0; attempt < 60; attempt += 1) {
          const polled = await invokeCore(\`runtime-poll-\${attempt}\`, {
            command: "poll_events",
            projectId: project.projectId,
            grantId: project.grantId,
            sessionId,
            afterSequence: -1
          });
          events = polled.data.events;
          if (events.some((event) => event.type === "run_completed")) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        const runId = events.find(
          (event) => event.type === "run_started"
        )?.runId;
        if (!runId) throw new Error("GUI submission did not create a run.");
        const preparedExport = await bridge.localExport({
          schemaVersion: 1,
          requestId: "runtime-export-prepare",
          command: "prepare_session_export",
          projectId: project.projectId,
          grantId: project.grantId,
          sessionId,
          runId,
          format: "json"
        });
        const exportProjection = preparedExport.data?.projection;
        const completedExport = await bridge.localExport({
          schemaVersion: 1,
          requestId: "runtime-export-confirm",
          command: "confirm_session_export",
          projectId: project.projectId,
          grantId: project.grantId,
          sessionId,
          runId,
          intentId: exportProjection.intentId,
          exportDigest: exportProjection.exportDigest,
          decision: "approve",
          overwrite: false,
          sensitiveContentConfirmed: true
        });
        const csp = document.querySelector(
          'meta[http-equiv="Content-Security-Policy"]'
        )?.content ?? "";
        return {
          bridgeKeys,
          nodeType: typeof process,
          requireType: typeof require,
          protocol: location.protocol,
          csp,
          windowOpenDenied: window.open("about:blank") === null,
          grantJson: JSON.stringify(snapshot),
          uiDraftStable,
          contextSettingsKind: contextSettings.data?.kind,
          recoveryCandidatesKind: recoveryCandidates.data?.kind,
          forgedPathCode: forgedPath.error?.code,
          submittedKind: runId ? "task_accepted" : "missing",
          forbiddenApprovalCode: forbiddenApproval.error?.code,
          preparedExportStatus: exportProjection?.status,
          completedExportStatus:
            completedExport.data?.projection?.status,
          exportProjectionJson: JSON.stringify([
            preparedExport,
            completedExport
          ]),
          terminal: events.some((event) => event.type === "run_completed"),
          assistantText: events.find(
            (event) => event.type === "assistant_text"
          )?.text
        };
      }
    )()`,
    true,
  );
  process.stderr.write("STUDYAI_ELECTRON_SMOKE_STEP renderer-verified\n");

  const expected = {
    bridgeKeys: [
      "approval",
      "contextResume",
      "core",
      "inspector",
      "localExport",
      "replay",
      "thread"
    ],
    nodeType: "undefined",
    requireType: "undefined",
    protocol: "file:",
    uiDraftStable: true,
    forgedPathCode: "INVALID_REQUEST",
    contextSettingsKind: "shared_settings",
    recoveryCandidatesKind: "recovery_candidates",
    submittedKind: "task_accepted",
    forbiddenApprovalCode: "UNKNOWN_COMMAND",
    preparedExportStatus: "approval_required",
    completedExportStatus: "written",
    terminal: true,
    assistantText: "FakeModel 已完成本地 GUI 任务。",
  };
  for (const [key, value] of Object.entries(expected)) {
    if (JSON.stringify(result[key]) !== JSON.stringify(value)) {
      throw new Error(`Electron runtime assertion failed: ${key}.`);
    }
  }
  if (
    !result.csp.includes("default-src 'none'") ||
    !result.csp.includes("connect-src 'none'") ||
    !result.windowOpenDenied ||
    result.grantJson.includes(projectDirectory)
  ) {
    throw new Error("Electron renderer security boundary assertion failed.");
  }
  if (
    result.exportProjectionJson.includes(exportPath) ||
    result.exportProjectionJson.includes(
      "FakeModel 已完成本地 GUI 任务。"
    )
  ) {
    throw new Error("Electron export projection leaked private authority.");
  }
  const exportedContent = await readFile(exportPath, "utf8");
  const exportedFile = await stat(exportPath);
  if (
    !exportedContent.includes("FakeModel 已完成本地 GUI 任务。") ||
    exportedContent.includes(projectDirectory) ||
    (exportedFile.mode & 0o7777) !== 0o600
  ) {
    throw new Error("Electron secure local export write assertion failed.");
  }
  await controller.shutdown(0);
  await exitRequested;
  process.stderr.write("STUDYAI_ELECTRON_SMOKE_STEP host-closed\n");
  finalExitCode = requestedExitCode ?? 0;
  const smokeResult = {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    platform: process.platform,
    arch: process.arch,
    bridgeMethods: result.bridgeKeys.length,
    fakeModelTerminal: result.terminal,
    uiDraftStable: result.uiDraftStable,
    rendererNode: result.nodeType,
    rendererRequire: result.requireType,
    networkCsp: "none",
    navigationDenied: result.windowOpenDenied,
    secureLocalExport: true,
  };
  const resultPath = process.env.STUDYAI_ELECTRON_SMOKE_RESULT;
  if (resultPath !== join(tmpdir(), "electron-smoke-result.json")) {
    throw new Error("Electron smoke result path is not Host-owned.");
  }
  await writeFile(resultPath, `${JSON.stringify(smokeResult)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  process.stdout.write(
    `STUDYAI_ELECTRON_SMOKE_OK ${JSON.stringify(smokeResult)}\n`,
  );
} catch (error) {
  await controller?.shutdown(1).catch(() => undefined);
  const message =
    error instanceof Error ? error.message : "Unknown runtime smoke failure.";
  process.stderr.write(
    `studyAI Electron runtime smoke failed: ${message.slice(0, 300)}\n`,
  );
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
  app.exit(finalExitCode);
}
}
