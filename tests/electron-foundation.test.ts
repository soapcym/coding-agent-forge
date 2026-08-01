import { readFileSync } from "node:fs";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";

import {
  STUDYAI_DESKTOP_BRIDGE_NAME,
  STUDYAI_DESKTOP_IPC_CHANNELS,
  resolveStudyAiDesktopBridge,
} from "../src/gui-prototype/desktop-bridge.js";
import {
  GuiTransportError,
  HttpGuiInspectorTransport,
  HttpGuiTransport,
} from "../src/gui-prototype/transport.js";
import {
  ApprovalTransportError,
  HttpGuiApprovalTransport,
} from "../src/gui-approval/approval-transport.js";
import {
  GuiCheckpointReplayTransportError,
  HttpGuiCheckpointReplayTransport,
} from "../src/gui-replay/replay-transport.js";
import {
  HttpGuiContextResumeTransport,
} from "../src/gui-context/context-resume-transport.js";
import {
  startStudyAiElectronDesktop,
} from "../src/electron/desktop-main.js";
import type {
  ElectronBrowserWindowPort,
  ElectronDesktopPorts,
  ElectronEventPort,
  ElectronSessionPort,
  ElectronWebContentsPort,
  SecureBrowserWindowOptions,
} from "../src/electron/electron-ports.js";
import {
  STUDYAI_DESKTOP_IPC_LIMITS,
  StudyAiDesktopIpcError,
  registerStudyAiDesktopIpc,
} from "../src/electron/ipc-router.js";
import type { LocalGuiHostResources } from "../src/gui-host/runtime-resources.js";

class FakeApp {
  readonly listeners = new Map<
    string,
    Array<(...args: unknown[]) => void>
  >();
  readonly exitCodes: number[] = [];
  quitCalls = 0;
  hasLock = true;

  constructor(readonly userData: string) {}

  requestSingleInstanceLock(): boolean {
    return this.hasLock;
  }

  async whenReady(): Promise<void> {}

  getPath(name: "userData"): string {
    expect(name).toBe("userData");
    return this.userData;
  }

  on(
    event: string,
    listener: (...args: unknown[]) => void,
  ): void {
    const listeners = this.listeners.get(event) ?? [];
    listeners.push(listener);
    this.listeners.set(event, listeners);
  }

  quit(): void {
    this.quitCalls += 1;
  }

  exit(code: number): void {
    this.exitCodes.push(code);
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener(...args);
    }
  }
}

class FakeSession implements ElectronSessionPort {
  readonly listeners = new Map<
    string,
    Array<(...args: unknown[]) => void>
  >();
  permissionRequest:
    | ((
        webContents: unknown,
        permission: string,
        callback: (allowed: boolean) => void,
        details: unknown,
      ) => void)
    | undefined;
  permissionCheck:
    | ((
        webContents: unknown,
        permission: string,
        requestingOrigin: string,
        details: unknown,
      ) => boolean)
    | undefined;

  on(
    event: string,
    listener: (...args: unknown[]) => void,
  ): void {
    const listeners = this.listeners.get(event) ?? [];
    listeners.push(listener);
    this.listeners.set(event, listeners);
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener(...args);
    }
  }

  setPermissionRequestHandler(
    handler: (
      webContents: unknown,
      permission: string,
      callback: (allowed: boolean) => void,
      details: unknown,
    ) => void,
  ): void {
    this.permissionRequest = handler;
  }

  setPermissionCheckHandler(
    handler: (
      webContents: unknown,
      permission: string,
      requestingOrigin: string,
      details: unknown,
    ) => boolean,
  ): void {
    this.permissionCheck = handler;
  }
}

class FakeWebContents implements ElectronWebContentsPort {
  readonly session = new FakeSession();
  readonly listeners = new Map<
    string,
    Array<(...args: unknown[]) => void>
  >();
  windowOpenHandler:
    | ((details: unknown) => { action: "deny" })
    | undefined;

  constructor(readonly id: number) {}

  on(
    event: string,
    listener: (...args: unknown[]) => void,
  ): void {
    const listeners = this.listeners.get(event) ?? [];
    listeners.push(listener);
    this.listeners.set(event, listeners);
  }

  setWindowOpenHandler(
    handler: (details: unknown) => { action: "deny" },
  ): void {
    this.windowOpenHandler = handler;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener(...args);
    }
  }
}

class FakeWindow implements ElectronBrowserWindowPort {
  readonly webContents = new FakeWebContents(41);
  readonly listeners = new Map<
    string,
    Array<(...args: unknown[]) => void>
  >();
  readonly onceListeners = new Map<
    string,
    Array<(...args: unknown[]) => void>
  >();
  loadedFile: string | undefined;
  shown = 0;
  focused = 0;
  destroyed = false;

  async loadFile(path: string): Promise<void> {
    this.loadedFile = path;
  }

  on(
    event: string,
    listener: (...args: unknown[]) => void,
  ): void {
    const listeners = this.listeners.get(event) ?? [];
    listeners.push(listener);
    this.listeners.set(event, listeners);
  }

  once(
    event: string,
    listener: (...args: unknown[]) => void,
  ): void {
    const listeners = this.onceListeners.get(event) ?? [];
    listeners.push(listener);
    this.onceListeners.set(event, listeners);
  }

  show(): void {
    this.shown += 1;
  }

  focus(): void {
    this.focused += 1;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener(...args);
    }
    const once = this.onceListeners.get(event) ?? [];
    this.onceListeners.delete(event);
    for (const listener of once) {
      listener(...args);
    }
  }
}

class FakeIpcMain {
  readonly handlers = new Map<
    string,
    (
      event: { sender: { id: number } },
      value: unknown,
    ) => Promise<unknown>
  >();

  handle(
    channel: string,
    listener: (
      event: { sender: { id: number } },
      value: unknown,
    ) => Promise<unknown>,
  ): void {
    if (this.handlers.has(channel)) {
      throw new Error("Duplicate handler.");
    }
    this.handlers.set(channel, listener);
  }

  removeHandler(channel: string): void {
    this.handlers.delete(channel);
  }

  invoke(
    channel: string,
    senderId: number,
    value: unknown,
  ): Promise<unknown> {
    const handler = this.handlers.get(channel);
    if (!handler) {
      throw new Error("Missing IPC handler.");
    }
    return handler({ sender: { id: senderId } }, value);
  }
}

function fakeResources(overrides: {
  core?: (value: unknown) => Promise<unknown>;
  inspector?: (value: unknown) => Promise<unknown>;
  approval?: (value: unknown) => Promise<unknown>;
  replay?: (value: unknown) => Promise<unknown>;
  contextResume?: (value: unknown) => Promise<unknown>;
  localExport?: (value: unknown) => Promise<unknown>;
  thread?: (value: unknown) => Promise<unknown>;
  close?: () => Promise<void>;
} = {}): LocalGuiHostResources {
  return {
    host: {
      execute: overrides.core ?? (async (value) => ({ route: "core", value })),
      executeGuiApproval:
        overrides.approval ??
        (async (value) => ({ route: "approval", value })),
      executeCheckpointReplay:
        overrides.replay ??
        (async (value) => ({ route: "replay", value })),
      executeContextResume:
        overrides.contextResume ??
        (async (value) => ({ route: "context-resume", value })),
      executeLocalExport:
        overrides.localExport ??
        (async (value) => ({ route: "local-export", value })),
      executeThread:
        overrides.thread ??
        (async (value) => ({ route: "thread", value })),
    },
    inspector: {
      execute:
        overrides.inspector ??
        (async (value) => ({ route: "inspector", value })),
    },
    close: overrides.close ?? (async () => undefined),
  } as unknown as LocalGuiHostResources;
}

function fakeDesktopPorts(
  root: string,
  window: FakeWindow,
  ipcMain: FakeIpcMain,
): ElectronDesktopPorts & { app: FakeApp } {
  const app = new FakeApp(root);
  return {
    app,
    ipcMain,
    dialog: {
      showOpenDialog: async () => ({
        canceled: false,
        filePaths: [join(root, "project")],
      }),
      showSaveDialog: async () => ({
        canceled: true,
      }),
    },
    createBrowserWindow: () => window,
  };
}

describe("G6 Electron preload and renderer boundary", () => {
  it("pins the private Electron runtime to an integrity-locked official registry graph", () => {
    const manifest = JSON.parse(
      readFileSync(
        join(process.cwd(), "electron-runtime", "package.json"),
        "utf8",
      ),
    ) as {
      private: boolean;
      engines: { node: string };
      devDependencies: { electron: string };
    };
    const lock = JSON.parse(
      readFileSync(
        join(process.cwd(), "electron-runtime", "package-lock.json"),
        "utf8",
      ),
    ) as {
      lockfileVersion: number;
      packages: Record<
        string,
        {
          version?: string;
          resolved?: string;
          integrity?: string;
        }
      >;
    };
    expect(manifest).toMatchObject({
      private: true,
      engines: { node: ">=22.12.0" },
      devDependencies: { electron: "43.2.0" },
    });
    expect(lock.lockfileVersion).toBe(3);
    expect(lock.packages["node_modules/electron"]).toMatchObject({
      version: "43.2.0",
      resolved:
        "https://registry.npmjs.org/electron/-/electron-43.2.0.tgz",
      integrity:
        "sha512-80zvrgG7ZRXD+tD0IyLvrnN9n+veSxadMRsMaC9wKKP3iUbtC7rGM8+dVuCmOb0Rrwwv8ESW4awnUZh9Hbp1fA==",
    });
    for (const [path, entry] of Object.entries(lock.packages)) {
      if (path === "") {
        continue;
      }
      expect(entry.resolved).toMatch(
        /^https:\/\/registry\.npmjs\.org\//u,
      );
      expect(entry.integrity).toMatch(/^sha512-/u);
    }
  });

  it("keeps the real-runtime smoke local, FakeModel-only, and outside the production entry", () => {
    const app = readFileSync(
      join(process.cwd(), "scripts", "electron-runtime-smoke-app.mjs"),
      "utf8",
    );
    const runner = readFileSync(
      join(process.cwd(), "scripts", "run-electron-runtime-smoke.mjs"),
      "utf8",
    );
    expect(app).toContain("createLocalGuiHostResources");
    expect(app).toContain("FakeModel");
    expect(app).toContain("void runSmoke();");
    expect(app).toContain("async function runSmoke()");
    expect(app).toContain('command: "close_session"');
    expect(app).toContain('forbiddenApprovalCode: "UNKNOWN_COMMAND"');
    expect(app).not.toMatch(/\bhttps?:\/\//u);
    expect(app).not.toContain("MiniMax");
    expect(app).not.toContain("@anthropic-ai/sdk");
    expect(runner).not.toMatch(/\bhttps?:\/\//u);
    expect(runner).not.toContain("ELECTRON_RUN_AS_NODE");
    expect(runner).toContain("studyai-electron-disposable-");
    expect(runner).toContain("sourceRuntimeApp");
    expect(runner).toContain("disposableApp");
    expect(runner).toContain("verbatimSymlinks: true");
    expect(runner).toContain('"/usr/bin/codesign"');
    expect(runner).toContain('"--deep"');
    expect(runner).toContain('"--timestamp=none"');
    expect(runner).toContain("await cp(sourceRuntimeApp, disposableApp");
    expect(runner).toContain("await rm(temporaryRoot");
    expect(
      readFileSync(
        join(process.cwd(), "tsconfig.electron.json"),
        "utf8",
      ),
    ).not.toContain("electron-runtime-smoke-app");
  });

  it("packages and observes the actual production Electron entry", () => {
    const runner = readFileSync(
      join(
        process.cwd(),
        "scripts",
        "run-electron-production-entry-smoke.mjs",
      ),
      "utf8",
    );
    const rootPackage = JSON.parse(
      readFileSync(join(process.cwd(), "package.json"), "utf8"),
    ) as { main?: unknown };
    expect(rootPackage.main).toBe(
      "dist-electron/electron/runtime-main.js",
    );
    expect(runner).toContain('join(root, "package.json")');
    expect(runner).not.toContain(
      'main: "scripts/electron-runtime-smoke-app.mjs"',
    );
    expect(runner).toContain("Electron Helper (Renderer).app/");
    expect(runner).toContain("mainProcessObserved");
    expect(runner).toContain("browserWindowRenderer");
    expect(runner).toContain("verbatimSymlinks: true");
    expect(runner).toContain('"/usr/bin/codesign"');
    expect(runner).toContain('"--strict"');
    expect(runner).toContain('terminateDisposableApp("SIGTERM")');
    expect(runner).toContain('terminateDisposableApp("SIGKILL")');
    expect(runner).toContain(
      "await waitForDisposableAppExit(1_000)",
    );
    expect(runner).toContain(
      "await waitForDisposableAppExit(2_000)",
    );
    expect(runner).toContain('error.code === "ESRCH"');
    expect(runner).toContain(
      ".map((pid) => readDisposableProcessCommand(pid))",
    );
    expect(runner).toContain(
      "function readDisposableProcessCommand(pid)",
    );
    expect(runner).toMatch(
      /if \(hasExitStatus\(error, 1\)\) \{\s+return "";\s+\}\s+throw error;/u,
    );
    expect(runner).toContain(
      "Disposable Electron processes remained after SIGKILL",
    );
    expect(runner).toContain("await rm(temporaryRoot");
    expect(runner).not.toMatch(/\bhttps?:\/\//u);
    expect(runner).toContain('join(root, "package.json")');
    expect(runner).toContain('join(root, "node_modules", "@anthropic-ai", "sdk")');
    expect(runner).not.toContain("ANTHROPIC_API_KEY");
    expect(runner).not.toContain("demo:live");
    expect(runner).not.toContain("ELECTRON_RUN_AS_NODE");
  });

  it("starts the production desktop without blocking Electron readiness", () => {
    const entry = readFileSync(
      join(process.cwd(), "src", "electron", "runtime-main.ts"),
      "utf8",
    );
    const bootstrap = readFileSync(
      join(process.cwd(), "src", "electron", "runtime-bootstrap.ts"),
      "utf8",
    );
    expect(bootstrap).not.toMatch(
      /await\s+startStudyAiElectronDesktop\s*\(/u,
    );
    expect(bootstrap).toMatch(
      /void\s+startStudyAiElectronDesktop\s*\(/u,
    );
    expect(bootstrap).toContain(").catch(() => {");
    expect(bootstrap).toContain(
      '"studyAI Electron desktop failed to start safely.\\n"',
    );
    expect(bootstrap).toContain("app as ElectronAppPort).exit(1)");
    expect(bootstrap).not.toMatch(/catch\s*\(error/u);
    expect(entry).toContain('mode: "deepseek_live"');
    expect(entry).toContain('.getPath("appData")');
    expect(entry).toContain(
      'join(applicationSupportDirectory, "studyAI", "live.env")',
    );
    expect(entry).not.toContain("ELECTRON_REPOSITORY_ROOT");
    expect(entry).not.toContain('join(ELECTRON_REPOSITORY_ROOT, ".env")');
  });

  it("executes the actual preload as a frozen seven-method invoke-only bridge", async () => {
    const exposed = new Map<string, unknown>();
    const invoked: Array<{ channel: string; command: unknown }> = [];
    runInNewContext(
      readFileSync(
        join(process.cwd(), "electron", "preload.cjs"),
        "utf8",
      ),
      {
        require: (name: string) => {
          expect(name).toBe("electron");
          return {
            contextBridge: {
              exposeInMainWorld: (name: string, value: unknown) => {
                exposed.set(name, value);
              },
            },
            ipcRenderer: {
              invoke: async (channel: string, command: unknown) => {
                invoked.push({ channel, command });
                return { ok: true };
              },
            },
          };
        },
        Object,
      },
    );

    expect([...exposed.keys()]).toEqual([
      STUDYAI_DESKTOP_BRIDGE_NAME,
    ]);
    const bridge = exposed.get(
      STUDYAI_DESKTOP_BRIDGE_NAME,
    ) as Record<string, (value: unknown) => Promise<unknown>>;
    expect(Object.keys(bridge).sort()).toEqual([
      "approval",
      "contextResume",
      "core",
      "inspector",
      "localExport",
      "replay",
      "thread",
    ]);
    expect(Object.isFrozen(bridge)).toBe(true);
    await bridge.core!({ command: "get_snapshot" });
    await bridge.approval!({ command: "inspect_gui_approval_state" });
    await bridge.inspector!({ command: "open_workspace_inspector" });
    await bridge.replay!({ command: "list_checkpoint_sessions" });
    await bridge.contextResume!({ command: "get_shared_settings" });
    await bridge.localExport!({ command: "prepare_session_export" });
    await bridge.thread!({ command: "list_threads" });
    expect(invoked).toEqual([
      {
        channel: STUDYAI_DESKTOP_IPC_CHANNELS.core,
        command: { command: "get_snapshot" },
      },
      {
        channel: STUDYAI_DESKTOP_IPC_CHANNELS.approval,
        command: { command: "inspect_gui_approval_state" },
      },
      {
        channel: STUDYAI_DESKTOP_IPC_CHANNELS.inspector,
        command: { command: "open_workspace_inspector" },
      },
      {
        channel: STUDYAI_DESKTOP_IPC_CHANNELS.replay,
        command: { command: "list_checkpoint_sessions" },
      },
      {
        channel: STUDYAI_DESKTOP_IPC_CHANNELS.contextResume,
        command: { command: "get_shared_settings" },
      },
      {
        channel: STUDYAI_DESKTOP_IPC_CHANNELS.localExport,
        command: { command: "prepare_session_export" },
      },
      {
        channel: STUDYAI_DESKTOP_IPC_CHANNELS.thread,
        command: { command: "list_threads" },
      },
    ]);
  });

  it("accepts only the exact bridge surface and rejects accessors or extra authority", () => {
    const bridge = {
      approval: async () => undefined,
      contextResume: async () => undefined,
      core: async () => undefined,
      inspector: async () => undefined,
      localExport: async () => undefined,
      replay: async () => undefined,
      thread: async () => undefined,
    };
    expect(
      resolveStudyAiDesktopBridge({
        [STUDYAI_DESKTOP_BRIDGE_NAME]: bridge,
      }),
    ).toBe(bridge);
    expect(
      resolveStudyAiDesktopBridge({
        [STUDYAI_DESKTOP_BRIDGE_NAME]: {
          ...bridge,
          fs: {},
        },
      }),
    ).toBeUndefined();
    const hostile = {};
    Object.defineProperty(hostile, STUDYAI_DESKTOP_BRIDGE_NAME, {
      get: () => bridge,
    });
    expect(resolveStudyAiDesktopBridge(hostile)).toBeUndefined();
  });

  it("uses a file renderer CSP with no network, frames, workers, or forms", () => {
    const html = readFileSync(
      join(process.cwd(), "electron", "renderer.html"),
      "utf8",
    );
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("connect-src 'none'");
    expect(html).toContain("frame-src 'none'");
    expect(html).toContain("worker-src 'none'");
    expect(html).toContain("form-action 'none'");
    expect(html).not.toMatch(/\bhttps?:\/\//u);
  });

  it("routes existing strict renderer transports through IPC without falling back to fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      const coreExecutor = vi.fn(async (raw: unknown) => {
        const request = raw as { requestId: string };
        return {
          schemaVersion: 1,
          requestId: request.requestId,
          ok: true,
          data: {
            kind: "snapshot",
            snapshot: { projects: [] },
          },
        };
      });
      await expect(
        new HttpGuiTransport(coreExecutor).command({
          command: "get_snapshot",
        }),
      ).resolves.toEqual({
        kind: "snapshot",
        snapshot: { projects: [] },
      });

      const invalidExecutor = vi.fn(async () => ({ invalid: true }));
      await expect(
        new HttpGuiInspectorTransport(invalidExecutor).command({
          command: "open_workspace_inspector",
          projectId: "project",
          grantId: "grant",
        }),
      ).rejects.toBeInstanceOf(GuiTransportError);

      const approvalExecutor = vi.fn(async (raw: unknown) => {
        const request = raw as { requestId: string };
        return {
          schemaVersion: 2,
          requestId: request.requestId,
          ok: false,
          error: {
            code: "SESSION_NOT_FOUND",
            message: "Session unavailable.",
          },
        };
      });
      await expect(
        new HttpGuiApprovalTransport(approvalExecutor).inspect({
          projectId: "project",
          grantId: "grant",
          sessionId: "session",
        }),
      ).rejects.toBeInstanceOf(ApprovalTransportError);

      const replayExecutor = vi.fn(async (raw: unknown) => {
        const request = raw as { requestId: string };
        return {
          schemaVersion: 1,
          requestId: request.requestId,
          ok: false,
          error: { code: "STORE_UNAVAILABLE" },
        };
      });
      await expect(
        new HttpGuiCheckpointReplayTransport(
          replayExecutor,
        ).listSessions({
          projectId: "project",
          grantId: "grant",
        }),
      ).rejects.toBeInstanceOf(
        GuiCheckpointReplayTransportError,
      );
      const contextExecutor = vi.fn(async (raw: unknown) => {
        const request = raw as { requestId: string };
        return {
          schemaVersion: 1,
          requestId: request.requestId,
          ok: true,
          data: {
            kind: "shared_settings",
            snapshot: {
              settings: {
                schemaVersion: 1,
                revision: 0,
                updatedAt: "2026-07-31T00:00:00.000Z",
                values: {
                  contextMaxMessages: 128,
                  contextMaxBytes: 256 * 1024,
                  checkpointOnTerminal: true,
                },
              },
              issue: "none",
              writable: true,
            },
          },
        };
      });
      await expect(
        new HttpGuiContextResumeTransport(
          contextExecutor,
        ).getSettings(),
      ).resolves.toMatchObject({
        settings: { revision: 0 },
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(coreExecutor).toHaveBeenCalledOnce();
      expect(invalidExecutor).toHaveBeenCalledOnce();
      expect(approvalExecutor).toHaveBeenCalledOnce();
      expect(replayExecutor).toHaveBeenCalledOnce();
      expect(contextExecutor).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("G6 Electron IPC router", () => {
  it("registers only seven exact routes and binds them to one renderer sender", async () => {
    const ipcMain = new FakeIpcMain();
    const remove = registerStudyAiDesktopIpc(
      ipcMain,
      fakeResources(),
      41,
    );
    expect([...ipcMain.handlers.keys()].sort()).toEqual(
      Object.values(STUDYAI_DESKTOP_IPC_CHANNELS).sort(),
    );
    await expect(
      ipcMain.invoke(
        STUDYAI_DESKTOP_IPC_CHANNELS.core,
        41,
        { schemaVersion: 1, requestId: "r", command: "get_snapshot" },
      ),
    ).resolves.toMatchObject({ route: "core" });
    await expect(
      ipcMain.invoke(
        STUDYAI_DESKTOP_IPC_CHANNELS.approval,
        41,
        { schemaVersion: 2, requestId: "a", command: "close_session" },
      ),
    ).resolves.toMatchObject({ route: "approval" });
    await expect(
      ipcMain.invoke(
        STUDYAI_DESKTOP_IPC_CHANNELS.contextResume,
        41,
        {
          schemaVersion: 1,
          requestId: "context",
          command: "get_shared_settings",
        },
      ),
    ).resolves.toMatchObject({ route: "context-resume" });
    await expect(
      ipcMain.invoke(
        STUDYAI_DESKTOP_IPC_CHANNELS.localExport,
        41,
        {
          schemaVersion: 1,
          requestId: "export",
          command: "prepare_session_export",
        },
      ),
    ).resolves.toMatchObject({ route: "local-export" });
    await expect(
      ipcMain.invoke(
        STUDYAI_DESKTOP_IPC_CHANNELS.thread,
        41,
        {
          schemaVersion: 1,
          requestId: "thread",
          command: "list_threads",
        },
      ),
    ).resolves.toMatchObject({ route: "thread" });
    await expect(
      ipcMain.invoke(
        STUDYAI_DESKTOP_IPC_CHANNELS.core,
        99,
        { schemaVersion: 1, requestId: "r", command: "get_snapshot" },
      ),
    ).rejects.toMatchObject({
      code: "IPC_SENDER_REJECTED",
    });
    remove();
    expect(ipcMain.handlers.size).toBe(0);
  });

  it("rejects cyclic, accessor, sparse, ambiguous-number, and oversized IPC values", async () => {
    const ipcMain = new FakeIpcMain();
    registerStudyAiDesktopIpc(ipcMain, fakeResources(), 41);
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    const accessor = {};
    Object.defineProperty(accessor, "command", {
      enumerable: true,
      get: () => "get_snapshot",
    });
    const accessorArray: unknown[] = [];
    Object.defineProperty(accessorArray, "0", {
      enumerable: true,
      get: () => "unsafe",
    });
    accessorArray.length = 1;
    const values: unknown[] = [
      cyclic,
      accessor,
      accessorArray,
      new Array(1),
      { value: -0 },
      { value: 0.25 },
      {
        value: "x".repeat(
          STUDYAI_DESKTOP_IPC_LIMITS.maxRequestBytes + 1,
        ),
      },
    ];
    for (const value of values) {
      await expect(
        ipcMain.invoke(
          STUDYAI_DESKTOP_IPC_CHANNELS.core,
          41,
          value,
        ),
      ).rejects.toBeInstanceOf(StudyAiDesktopIpcError);
    }
  });

  it("caps each returned projection before it crosses into the renderer", async () => {
    const ipcMain = new FakeIpcMain();
    registerStudyAiDesktopIpc(
      ipcMain,
      fakeResources({
        inspector: async () => ({
          value: "x".repeat(
            STUDYAI_DESKTOP_IPC_LIMITS.maxInspectorResponseBytes,
          ),
        }),
      }),
      41,
    );
    await expect(
      ipcMain.invoke(
        STUDYAI_DESKTOP_IPC_CHANNELS.inspector,
        41,
        { schemaVersion: 1, requestId: "i", command: "x" },
      ),
    ).rejects.toMatchObject({
      code: "IPC_RESPONSE_REJECTED",
    });
  });
});

describe("G6 Electron main lifecycle", () => {
  it("uses private Host paths, secure BrowserWindow flags, deny-all navigation/permissions, and drained close", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-electron-main-"));
    await mkdir(join(root, "project"));
    const window = new FakeWindow();
    const ipcMain = new FakeIpcMain();
    const ports = fakeDesktopPorts(root, window, ipcMain);
    const close = vi.fn(async () => undefined);
    let browserOptions: SecureBrowserWindowOptions | undefined;
    let pickedDirectory: string | undefined;
    ports.createBrowserWindow = (options) => {
      browserOptions = options;
      return window;
    };

    const controller = await startStudyAiElectronDesktop(ports, {
      rendererFile: join(root, "renderer.html"),
      preloadFile: join(root, "preload.cjs"),
      createResources: async (options) => {
        pickedDirectory = await options.directoryPicker.pickDirectory();
        expect(options.storageDirectory).toBe(
          join(root, "studyai", "desktop-host"),
        );
        return fakeResources({ close });
      },
    });

    expect(controller.primaryInstance).toBe(true);
    expect(controller.storageDirectory).toBe(
      join(root, "studyai", "desktop-host"),
    );
    expect(pickedDirectory).toBe(join(root, "project"));
    expect(window.loadedFile).toBe(join(root, "renderer.html"));
    expect(browserOptions?.webPreferences).toMatchObject({
      preload: join(root, "preload.cjs"),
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
      partition: "studyai-desktop-memory",
    });
    expect(
      window.webContents.windowOpenHandler?.({ url: "https://example.com" }),
    ).toEqual({ action: "deny" });
    let permissionAllowed: boolean | undefined;
    window.webContents.session.permissionRequest?.(
      window.webContents,
      "filesystem",
      (allowed) => {
        permissionAllowed = allowed;
      },
      {},
    );
    expect(permissionAllowed).toBe(false);
    expect(
      window.webContents.session.permissionCheck?.(
        window.webContents,
        "clipboard-read",
        "file:///",
        {},
      ),
    ).toBe(false);
    for (const eventName of [
      "will-navigate",
      "will-redirect",
      "will-attach-webview",
    ]) {
      const event = { preventDefault: vi.fn() };
      window.webContents.emit(eventName, event);
      expect(event.preventDefault).toHaveBeenCalledOnce();
    }
    const downloadEvent = { preventDefault: vi.fn() };
    window.webContents.session.emit(
      "will-download",
      downloadEvent,
    );
    expect(downloadEvent.preventDefault).toHaveBeenCalledOnce();

    const closeEvent: ElectronEventPort = {
      preventDefault: vi.fn(),
    };
    window.emit("close", closeEvent);
    await vi.waitFor(() => {
      expect(close).toHaveBeenCalledOnce();
      expect(ports.app.exitCodes).toEqual([0]);
    });
    expect(closeEvent.preventDefault).toHaveBeenCalledOnce();
    expect(ipcMain.handlers.size).toBe(0);
  });

  it("fails closed on renderer loss and never starts Host resources in a secondary instance", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-electron-crash-"));
    const window = new FakeWindow();
    const ipcMain = new FakeIpcMain();
    const ports = fakeDesktopPorts(root, window, ipcMain);
    const close = vi.fn(async () => undefined);
    await startStudyAiElectronDesktop(ports, {
      rendererFile: join(root, "renderer.html"),
      preloadFile: join(root, "preload.cjs"),
      createResources: async () => fakeResources({ close }),
    });
    window.webContents.emit("render-process-gone", {});
    await vi.waitFor(() => {
      expect(close).toHaveBeenCalledOnce();
      expect(ports.app.exitCodes).toEqual([1]);
    });

    const secondaryWindow = new FakeWindow();
    const secondaryIpc = new FakeIpcMain();
    const secondaryPorts = fakeDesktopPorts(
      root,
      secondaryWindow,
      secondaryIpc,
    );
    secondaryPorts.app.hasLock = false;
    const createResources = vi.fn(
      async () => fakeResources(),
    );
    const secondary = await startStudyAiElectronDesktop(
      secondaryPorts,
      {
        rendererFile: join(root, "renderer.html"),
        preloadFile: join(root, "preload.cjs"),
        createResources,
      },
    );
    expect(secondary.primaryInstance).toBe(false);
    expect(secondaryPorts.app.quitCalls).toBe(1);
    expect(createResources).not.toHaveBeenCalled();
    expect(secondaryIpc.handlers.size).toBe(0);
  });

  it("drains resources acquired after a quit request races with startup", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-electron-race-"));
    const window = new FakeWindow();
    const ipcMain = new FakeIpcMain();
    const ports = fakeDesktopPorts(root, window, ipcMain);
    const close = vi.fn(async () => undefined);
    let releaseResources:
      | ((resources: LocalGuiHostResources) => void)
      | undefined;
    const resourcesReady = new Promise<LocalGuiHostResources>(
      (resolve) => {
        releaseResources = resolve;
      },
    );
    const createBrowserWindow = vi.fn(() => window);
    ports.createBrowserWindow = createBrowserWindow;
    const startup = startStudyAiElectronDesktop(ports, {
      rendererFile: join(root, "renderer.html"),
      preloadFile: join(root, "preload.cjs"),
      createResources: async () => resourcesReady,
    });
    await vi.waitFor(() => {
      expect(ports.app.listeners.has("before-quit")).toBe(true);
    });
    const quitEvent = { preventDefault: vi.fn() };
    ports.app.emit("before-quit", quitEvent);
    releaseResources?.(fakeResources({ close }));
    const controller = await startup;

    expect(controller.primaryInstance).toBe(true);
    expect(createBrowserWindow).not.toHaveBeenCalled();
    expect(quitEvent.preventDefault).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(ports.app.exitCodes).toEqual([0]);
    expect(ipcMain.handlers.size).toBe(0);
  });

  it("runs the real local FakeModel Host loop through the fixed desktop IPC route", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-electron-smoke-"));
    const project = join(root, "project");
    await mkdir(project);
    const window = new FakeWindow();
    const ipcMain = new FakeIpcMain();
    const ports = fakeDesktopPorts(root, window, ipcMain);
    ports.dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [project],
    });
    const controller = await startStudyAiElectronDesktop(ports, {
      rendererFile: join(root, "renderer.html"),
      preloadFile: join(root, "preload.cjs"),
    });
    const invokeCore = (value: unknown) =>
      ipcMain.invoke(
        STUDYAI_DESKTOP_IPC_CHANNELS.core,
        window.webContents.id,
        value,
      ) as Promise<Record<string, unknown>>;

    const grant = await invokeCore({
      schemaVersion: 1,
      requestId: "grant",
      command: "request_project_grant",
    });
    await expect(
      invokeCore({
        schemaVersion: 1,
        requestId: "forged-path",
        command: "get_snapshot",
        path: project,
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    expect(JSON.stringify(grant)).not.toContain(project);
    const grantData = grant.data as {
      project: { projectId: string; grantId: string };
    };
    const session = await invokeCore({
      schemaVersion: 1,
      requestId: "session",
      command: "create_session",
      projectId: grantData.project.projectId,
      grantId: grantData.project.grantId,
    });
    const sessionData = session.data as {
      session: { sessionId: string };
    };
    await invokeCore({
      schemaVersion: 1,
      requestId: "task",
      command: "submit_task",
      projectId: grantData.project.projectId,
      grantId: grantData.project.grantId,
      sessionId: sessionData.session.sessionId,
      task: "完成 Electron 离线 FakeModel smoke",
    });
    const forbiddenApproval = await ipcMain.invoke(
      STUDYAI_DESKTOP_IPC_CHANNELS.approval,
      window.webContents.id,
      {
        schemaVersion: 2,
        requestId: "forbidden-approval-management",
        command: "close_session",
        projectId: grantData.project.projectId,
        grantId: grantData.project.grantId,
        sessionId: sessionData.session.sessionId,
        confirmed: true,
      },
    );
    expect(forbiddenApproval).toMatchObject({
      ok: false,
      error: { code: "UNKNOWN_COMMAND" },
    });

    let terminal: Record<string, unknown> | undefined;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const response = await invokeCore({
        schemaVersion: 1,
        requestId: `poll-${attempt}`,
        command: "poll_events",
        projectId: grantData.project.projectId,
        grantId: grantData.project.grantId,
        sessionId: sessionData.session.sessionId,
        afterSequence: -1,
      });
      const data = response.data as {
        events: Array<{ type: string; text?: string }>;
      };
      if (data.events.some((event) => event.type === "run_completed")) {
        terminal = response;
        expect(
          data.events.find((event) => event.type === "assistant_text"),
        ).toMatchObject({
          text: "FakeModel 已完成本地 GUI 任务。",
        });
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(terminal).toBeDefined();
    expect(JSON.stringify(terminal)).not.toContain(project);
    await controller.shutdown(0);
  });
});
