import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ElectronTrustedExportFilePicker,
} from "../src/electron/desktop-main.js";
import type { ElectronDesktopPorts } from "../src/electron/electron-ports.js";
import type {
  GuiLocalExportProjection,
  GuiLocalExportResponse,
} from "../src/gui-export/local-export-contract.js";
import {
  GUI_CORE_SCHEMA_VERSION,
  type GuiCoreResponse,
} from "../src/gui-prototype/core-contract.js";
import { FixedDirectoryPicker } from "../src/gui-host/directory-picker.js";
import type { LocalGuiCoreHost } from "../src/gui-host/local-core-host.js";
import { createLocalGuiHostResources } from "../src/gui-host/runtime-resources.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) =>
      rm(root, { recursive: true, force: true }),
    ),
  );
});

describe("secure local export desktop wiring", () => {
  it("exports only Host-owned current terminal data after sensitive confirmation", async () => {
    const root = await temporaryRoot();
    const workspace = join(root, "workspace");
    const output = join(root, "session.json");
    await mkdir(workspace);
    const resources = await createLocalGuiHostResources({
      storageDirectory: join(root, "private-host"),
      directoryPicker: new FixedDirectoryPicker(workspace),
      exportFilePicker: {
        pickExportFile: async () => output,
      },
    });
    const current = await completedRun(resources.host);

    const forged = await resources.host.executeLocalExport({
      schemaVersion: 1,
      requestId: "forged-path",
      command: "prepare_session_export",
      ...current,
      format: "json",
      path: output,
    });
    expect(forged).toMatchObject({
      ok: false,
      error: { code: "EXPORT_INVALID_REQUEST" },
    });

    const prepared = await exportRequest(resources.host, {
      schemaVersion: 1,
      requestId: "prepare-export",
      command: "prepare_session_export",
      ...current,
      format: "json",
    });
    expect(prepared).toMatchObject({
      status: "approval_required",
      destinationState: "new_file",
      overwriteRequired: false,
      messageCount: 2,
    });
    const rendererJson = JSON.stringify(prepared);
    expect(rendererJson).not.toContain(output);
    expect(rendererJson).not.toContain(current.grantId);
    expect(rendererJson).not.toContain("FakeModel");
    await expect(readFile(output)).rejects.toMatchObject({
      code: "ENOENT",
    });

    const unconfirmed = await resources.host.executeLocalExport({
      schemaVersion: 1,
      requestId: "missing-sensitive-confirmation",
      command: "confirm_session_export",
      ...current,
      intentId: prepared.intentId,
      exportDigest: prepared.exportDigest,
      decision: "approve",
      overwrite: false,
      sensitiveContentConfirmed: false,
    });
    expect(unconfirmed).toMatchObject({
      ok: false,
      error: { code: "EXPORT_INVALID_REQUEST" },
    });

    const written = await exportRequest(resources.host, {
      schemaVersion: 1,
      requestId: "confirmed-export",
      command: "confirm_session_export",
      ...current,
      intentId: prepared.intentId,
      exportDigest: prepared.exportDigest,
      decision: "approve",
      overwrite: false,
      sensitiveContentConfirmed: true,
    });
    expect(written.status).toBe("written");
    expect(JSON.stringify(written)).not.toContain(output);
    const file = await stat(output);
    expect(file.mode & 0o7777).toBe(0o600);
    const content = await readFile(output, "utf8");
    expect(content).toContain("FakeModel 已完成本地 GUI 任务。");
    expect(content).toContain("offline export wiring test");
    expect(content).not.toContain(workspace);

    const replayed = await resources.host.executeLocalExport({
      schemaVersion: 1,
      requestId: "replayed-confirmation",
      command: "confirm_session_export",
      ...current,
      intentId: prepared.intentId,
      exportDigest: prepared.exportDigest,
      decision: "approve",
      overwrite: false,
      sensitiveContentConfirmed: true,
    });
    expect(replayed).toMatchObject({
      ok: false,
      error: { code: "EXPORT_APPROVAL_REQUIRED" },
    });
    await resources.close();
  });

  it("invalidates a prepared intent when a fresh run replaces the current binding", async () => {
    const root = await temporaryRoot();
    const workspace = join(root, "workspace");
    const output = join(root, "stale.md");
    await mkdir(workspace);
    const resources = await createLocalGuiHostResources({
      storageDirectory: join(root, "private-host"),
      directoryPicker: new FixedDirectoryPicker(workspace),
      exportFilePicker: {
        pickExportFile: async () => output,
      },
    });
    const first = await completedRun(resources.host);
    const prepared = await exportRequest(resources.host, {
      schemaVersion: 1,
      requestId: "prepare-stale",
      command: "prepare_session_export",
      ...first,
      format: "markdown",
    });

    const submitted = await guiRequest(resources.host, {
      schemaVersion: GUI_CORE_SCHEMA_VERSION,
      requestId: "new-run",
      command: "submit_task",
      projectId: first.projectId,
      grantId: first.grantId,
      sessionId: first.sessionId,
      task: "new state after export selection",
    });
    if (submitted.kind !== "task_accepted") {
      throw new Error("Expected a fresh run.");
    }
    await waitForTerminal(
      resources.host,
      first,
      submitted.runId,
    );

    const stale = await resources.host.executeLocalExport({
      schemaVersion: 1,
      requestId: "confirm-stale",
      command: "confirm_session_export",
      ...first,
      intentId: prepared.intentId,
      exportDigest: prepared.exportDigest,
      decision: "approve",
      overwrite: false,
      sensitiveContentConfirmed: true,
    });
    expect(stale).toMatchObject({
      ok: false,
      error: { code: "EXPORT_BINDING_STALE" },
    });
    await expect(readFile(output)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await resources.close();
  });

  it("adapts the native save picker without exposing paths and honors abort", async () => {
    const selected = join(tmpdir(), "studyai-native-export.json");
    const showSaveDialog = vi.fn(async () => ({
      canceled: false,
      filePath: selected,
    }));
    const picker = new ElectronTrustedExportFilePicker({
      dialog: {
        showOpenDialog: async () => ({
          canceled: true,
          filePaths: [],
        }),
        showSaveDialog,
      },
    } as unknown as ElectronDesktopPorts);
    const controller = new AbortController();
    await expect(
      picker.pickExportFile({
        format: "json",
        suggestedFileName: "studyai-session-export.json",
        allowedExtension: ".json",
        signal: controller.signal,
      }),
    ).resolves.toBe(selected);
    expect(showSaveDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultPath: "studyai-session-export.json",
        filters: [{ name: "JSON", extensions: ["json"] }],
      }),
    );

    let release:
      | ((value: { canceled: boolean; filePath?: string }) => void)
      | undefined;
    const blockedPicker = new ElectronTrustedExportFilePicker({
      dialog: {
        showOpenDialog: async () => ({
          canceled: true,
          filePaths: [],
        }),
        showSaveDialog: () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      },
    } as unknown as ElectronDesktopPorts);
    const aborted = new AbortController();
    const pending = blockedPicker.pickExportFile({
      format: "markdown",
      suggestedFileName: "studyai-session-export.md",
      allowedExtension: ".md",
      signal: aborted.signal,
    });
    aborted.abort();
    await expect(pending).resolves.toBeUndefined();
    release?.({ canceled: false, filePath: selected });
  });
});

async function completedRun(host: LocalGuiCoreHost): Promise<{
  projectId: string;
  grantId: string;
  sessionId: string;
  runId: string;
}> {
  const granted = await guiRequest(host, {
    schemaVersion: 1,
    requestId: "grant",
    command: "request_project_grant",
  });
  if (granted.kind !== "project_granted") {
    throw new Error("Expected a project grant.");
  }
  const project = granted.project;
  const created = await guiRequest(host, {
    schemaVersion: 1,
    requestId: "session",
    command: "create_session",
    projectId: project.projectId,
    grantId: project.grantId,
  });
  if (created.kind !== "session_created") {
    throw new Error("Expected a session.");
  }
  const submitted = await guiRequest(host, {
    schemaVersion: 1,
    requestId: "task",
    command: "submit_task",
    projectId: project.projectId,
    grantId: project.grantId,
    sessionId: created.session.sessionId,
    task: "offline export wiring test",
  });
  if (submitted.kind !== "task_accepted") {
    throw new Error("Expected an accepted run.");
  }
  const binding = {
    projectId: project.projectId,
    grantId: project.grantId,
    sessionId: created.session.sessionId,
    runId: submitted.runId,
  };
  await waitForTerminal(host, binding, submitted.runId);
  return binding;
}

async function waitForTerminal(
  host: LocalGuiCoreHost,
  binding: {
    projectId: string;
    grantId: string;
    sessionId: string;
  },
  runId: string,
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const events = await guiRequest(host, {
      schemaVersion: 1,
      requestId: `poll-${attempt}`,
      command: "poll_events",
      projectId: binding.projectId,
      grantId: binding.grantId,
      sessionId: binding.sessionId,
      afterSequence: -1,
    });
    if (
      events.kind === "events" &&
      events.events.some(
        (event) =>
          event.runId === runId &&
          [
            "run_completed",
            "run_stopped",
            "run_failed",
            "run_cancelled",
          ].includes(event.type),
      )
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Run did not become terminal.");
}

async function guiRequest(
  host: LocalGuiCoreHost,
  command: unknown,
): Promise<Extract<GuiCoreResponse, { ok: true }>["data"]> {
  const response = await host.execute(command);
  if (!response.ok) {
    throw new Error(`${response.error.code}: ${response.error.message}`);
  }
  return response.data;
}

async function exportRequest(
  host: LocalGuiCoreHost,
  command: unknown,
): Promise<GuiLocalExportProjection> {
  const response =
    (await host.executeLocalExport(command)) as GuiLocalExportResponse;
  if (!response.ok) {
    throw new Error(`${response.error.code}: ${response.error.message}`);
  }
  return response.data.projection;
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(
    join(tmpdir(), "studyai-export-desktop-"),
  );
  roots.push(root);
  return root;
}
