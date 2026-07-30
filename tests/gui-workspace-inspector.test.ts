import { mkdtemp, mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { LocalWorkspaceInspector } from "../src/gui-host/workspace-inspector.js";
import { ProjectGrantStore } from "../src/gui-host/project-grants.js";
import {
  GUI_INSPECTOR_SCHEMA_VERSION,
  decodeGuiInspectorCommand,
  decodeGuiInspectorResponse,
  type GuiInspectorCommand,
  type GuiInspectorDirectory,
  type GuiInspectorResponseData,
} from "../src/gui-prototype/inspector-contract.js";
import {
  applyInspectorData,
  createCoreGuiState,
  selectCoreProject,
  setProjectInspectorBusy,
  setProjectInspectorError,
} from "../src/gui-prototype/core-state.js";
import { buildCoreGuiView } from "../src/gui-prototype/core-view.js";
import { serializeGuiViewForTest } from "../src/gui-prototype/view.js";
import { inspectorResponseMatchesCommand } from "../src/gui-prototype/transport.js";

const cleanup: string[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const workspace = await mkdtemp(join(tmpdir(), "studyai-g3-"));
  cleanup.push(workspace);
  await mkdir(join(workspace, "src"));
  await mkdir(join(workspace, "node_modules"));
  await mkdir(join(workspace, ".npm-cache"));
  await writeFile(join(workspace, "src", "safe.ts"), "export const value = 1;\n", "utf8");
  await writeFile(join(workspace, ".env"), "SECRET=never-render\n", "utf8");
  await writeFile(join(workspace, "node_modules", "ignored.js"), "ignored\n", "utf8");
  await symlink(join(workspace, "src", "safe.ts"), join(workspace, "link.ts"));
  const store = await ProjectGrantStore.create();
  const project = await store.grantDirectory(workspace);
  const inspector = new LocalWorkspaceInspector(store);
  return { workspace, store, project, inspector };
}

type InspectorCommandBody = GuiInspectorCommand extends infer Command
  ? Command extends GuiInspectorCommand
    ? Omit<Command, "schemaVersion" | "requestId" | "projectId" | "grantId">
    : never
  : never;

function command(
  project: { projectId: string; grantId: string },
  body: InspectorCommandBody,
): Record<string, unknown> {
  return {
    schemaVersion: GUI_INSPECTOR_SCHEMA_VERSION,
    requestId: "request-test",
    projectId: project.projectId,
    grantId: project.grantId,
    ...body,
  };
}

async function openFixture() {
  const value = await fixture();
  const response = await value.inspector.execute(command(value.project, {
    command: "open_workspace_inspector",
  }));
  expect(response.ok).toBe(true);
  if (!response.ok || response.data.kind !== "workspace_inspector_opened") {
    throw new Error("Inspector did not open.");
  }
  return { ...value, directory: response.data.directory };
}

function entry(directory: GuiInspectorDirectory, name: string) {
  const found = directory.entries.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`Missing fixture entry: ${name}`);
  return found;
}

describe("GUI G3 Workspace/File/Diff Inspector", () => {
  it("uses a strict opaque-ID request contract with no renderer path or cwd input", () => {
    expect(() => decodeGuiInspectorCommand({
      schemaVersion: 1,
      requestId: "request-1",
      projectId: "project-1",
      grantId: "grant-1",
      command: "open_workspace_inspector",
      path: "/private/outside",
    })).toThrow(/extra fields/u);
    expect(() => decodeGuiInspectorCommand({
      schemaVersion: 1,
      requestId: "request-1",
      projectId: "project-1",
      grantId: "grant-1",
      command: "inspect_entry",
      inspectionId: "inspection-1",
      entryId: "entry-1",
      cwd: "..",
    })).toThrow(/extra fields/u);
    expect(() => decodeGuiInspectorCommand({
      schemaVersion: 2,
      requestId: "request-1",
      projectId: "project-1",
      grantId: "grant-1",
      command: "open_workspace_inspector",
    })).toThrow(/schema/u);
  });

  it("returns a bounded lazy root page and locks ignored, protected, and symlink entries", async () => {
    const { directory } = await openFixture();
    expect(directory.displayPath).toBe(".");
    expect(directory.entries.length).toBeLessThanOrEqual(100);
    expect(entry(directory, "src")).toMatchObject({
      kind: "directory",
      access: "readable",
      expandable: true,
    });
    expect(entry(directory, ".env")).toMatchObject({
      kind: "file",
      access: "protected",
      expandable: false,
    });
    expect(entry(directory, "node_modules")).toMatchObject({
      kind: "directory",
      access: "ignored",
      expandable: false,
    });
    expect(entry(directory, ".npm-cache")).toMatchObject({
      kind: "directory",
      access: "ignored",
      expandable: false,
    });
    expect(entry(directory, "link.ts")).toMatchObject({
      kind: "symlink",
      access: "blocked",
      expandable: false,
    });
    expect(JSON.stringify(directory)).not.toContain(tmpdir());
  });

  it("reads only Host-granted UTF-8 files and emits a bounded unified diff from an opaque preview", async () => {
    const value = await openFixture();
    const srcResponse = await value.inspector.execute(command(value.project, {
      command: "inspect_entry",
      inspectionId: value.directory.inspectionId,
      entryId: entry(value.directory, "src").entryId,
    }));
    expect(srcResponse.ok).toBe(true);
    if (!srcResponse.ok || srcResponse.data.kind !== "directory_inspected") throw new Error("Missing src page.");
    const fileEntry = entry(srcResponse.data.directory, "safe.ts");
    const previewResponse = await value.inspector.execute(command(value.project, {
      command: "inspect_entry",
      inspectionId: value.directory.inspectionId,
      entryId: fileEntry.entryId,
    }));
    expect(previewResponse.ok).toBe(true);
    if (!previewResponse.ok || previewResponse.data.kind !== "file_inspected") throw new Error("Missing preview.");
    expect(previewResponse.data.preview).toMatchObject({
      availability: "available",
      displayPath: "src/safe.ts",
      encoding: "utf-8",
      content: "export const value = 1;\n",
      truncated: false,
      evidence: "host_read",
    });
    if (previewResponse.data.preview.availability !== "available") throw new Error("Expected text preview.");
    await writeFile(join(value.workspace, "src", "safe.ts"), "export const value = 2;\n", "utf8");
    const diffResponse = await value.inspector.execute(command(value.project, {
      command: "inspect_diff",
      inspectionId: value.directory.inspectionId,
      previewId: previewResponse.data.preview.previewId,
    }));
    expect(diffResponse.ok).toBe(true);
    if (!diffResponse.ok || diffResponse.data.kind !== "diff_inspected") throw new Error("Missing diff.");
    expect(diffResponse.data.diff).toMatchObject({
      changed: true,
      stalePreview: true,
      evidence: { level: "unified_text", truncated: false },
    });
    if (diffResponse.data.diff.evidence.level !== "unified_text") throw new Error("Expected text diff.");
    expect(diffResponse.data.diff.evidence.unifiedDiff).toContain("-export const value = 1;");
    expect(diffResponse.data.diff.evidence.unifiedDiff).toContain("+export const value = 2;");
    expect(Buffer.byteLength(diffResponse.data.diff.evidence.unifiedDiff)).toBeLessThanOrEqual(64 * 1024);
  });

  it("fails closed for stale or forged inspection, entry, preview, project, and grant IDs", async () => {
    const value = await openFixture();
    const second = await value.inspector.execute(command(value.project, {
      command: "open_workspace_inspector",
    }));
    expect(second.ok).toBe(true);
    const stale = await value.inspector.execute(command(value.project, {
      command: "inspect_entry",
      inspectionId: value.directory.inspectionId,
      entryId: entry(value.directory, "src").entryId,
    }));
    expect(stale).toMatchObject({ ok: false, error: { code: "INSPECTION_NOT_FOUND" } });
    const forgedGrant = await value.inspector.execute({
      ...command(value.project, { command: "open_workspace_inspector" }),
      grantId: "grant-forged",
    });
    expect(forgedGrant).toMatchObject({ ok: false, error: { code: "GRANT_NOT_FOUND" } });
    const forgedProject = await value.inspector.execute({
      ...command(value.project, { command: "open_workspace_inspector" }),
      projectId: "project-forged",
    });
    expect(forgedProject).toMatchObject({ ok: false, error: { code: "PROJECT_NOT_FOUND" } });
  });

  it("fails closed when a granted file identity is replaced", async () => {
    const value = await openFixture();
    const srcResponse = await value.inspector.execute(command(value.project, {
      command: "inspect_entry",
      inspectionId: value.directory.inspectionId,
      entryId: entry(value.directory, "src").entryId,
    }));
    if (!srcResponse.ok || srcResponse.data.kind !== "directory_inspected") throw new Error("Missing src page.");
    const fileEntry = entry(srcResponse.data.directory, "safe.ts");
    const replacement = join(value.workspace, "src", "replacement.ts");
    await writeFile(replacement, "replacement\n", "utf8");
    await rename(replacement, join(value.workspace, "src", "safe.ts"));
    const response = await value.inspector.execute(command(value.project, {
      command: "inspect_entry",
      inspectionId: value.directory.inspectionId,
      entryId: fileEntry.entryId,
    }));
    expect(response).toMatchObject({ ok: false, error: { code: "ENTRY_STALE" } });
  });

  it("applies root and layered gitignore rules and never returns ignored content", async () => {
    const value = await fixture();
    await writeFile(join(value.workspace, ".gitignore"), "private.txt\n private-leading.txt\n", "utf8");
    await writeFile(join(value.workspace, "private.txt"), "root secret\n", "utf8");
    await writeFile(join(value.workspace, " private-leading.txt"), "leading secret\n", "utf8");
    await writeFile(join(value.workspace, "src", ".gitignore"), "nested.txt\n", "utf8");
    await writeFile(join(value.workspace, "src", "nested.txt"), "nested secret\n", "utf8");
    const opened = await value.inspector.execute(command(value.project, {
      command: "open_workspace_inspector",
    }));
    if (!opened.ok || opened.data.kind !== "workspace_inspector_opened") throw new Error("Missing ignored root.");
    const rootIgnored = entry(opened.data.directory, "private.txt");
    expect(rootIgnored.access).toBe("ignored");
    const rootRead = await value.inspector.execute(command(value.project, {
      command: "inspect_entry",
      inspectionId: opened.data.directory.inspectionId,
      entryId: rootIgnored.entryId,
    }));
    expect(rootRead).toMatchObject({ ok: false, error: { code: "IGNORED_PATH" } });
    expect(JSON.stringify(rootRead)).not.toContain("root secret");
    expect(entry(opened.data.directory, " private-leading.txt").access).toBe("ignored");

    const srcRead = await value.inspector.execute(command(value.project, {
      command: "inspect_entry",
      inspectionId: opened.data.directory.inspectionId,
      entryId: entry(opened.data.directory, "src").entryId,
    }));
    if (!srcRead.ok || srcRead.data.kind !== "directory_inspected") throw new Error("Missing layered directory.");
    expect(entry(srcRead.data.directory, "nested.txt").access).toBe("ignored");
  });

  it("fails closed for malformed, oversized, and non-regular gitignore inputs", async () => {
    for (const setup of [
      async (workspace: string) => writeFile(join(workspace, ".gitignore"), "**/private.txt\n", "utf8"),
      async (workspace: string) => writeFile(join(workspace, ".gitignore"), "x".repeat(32 * 1024 + 1), "utf8"),
      async (workspace: string) => {
        await mkdir(join(workspace, "ignore-target"));
        await symlink(join(workspace, "ignore-target"), join(workspace, ".gitignore"));
      },
    ]) {
      const value = await fixture();
      await setup(value.workspace);
      const response = await value.inspector.execute(command(value.project, {
        command: "open_workspace_inspector",
      }));
      expect(response).toMatchObject({ ok: false, error: { code: "IGNORE_RULES_INVALID" } });
    }
  });

  it("escapes control and bidi characters before using a display path in diff evidence", async () => {
    const value = await fixture();
    const hostileName = "safe.ts\n+++ forged.ts\u202E\u061C\u200E\u200F";
    await writeFile(join(value.workspace, hostileName), "before\n", "utf8");
    const opened = await value.inspector.execute(command(value.project, {
      command: "open_workspace_inspector",
    }));
    if (!opened.ok || opened.data.kind !== "workspace_inspector_opened") throw new Error("Missing hostile root.");
    const hostileEntry = opened.data.directory.entries.find((candidate) => candidate.name.includes("forged"));
    if (!hostileEntry) throw new Error("Missing hostile entry.");
    expect(hostileEntry.name).toContain("\\u{000A}");
    expect(hostileEntry.name).toContain("\\u{202E}");
    expect(hostileEntry.name).toContain("\\u{061C}");
    expect(hostileEntry.name).toContain("\\u{200E}");
    expect(hostileEntry.name).toContain("\\u{200F}");
    expect(hostileEntry.name).not.toContain("\n");
    const preview = await value.inspector.execute(command(value.project, {
      command: "inspect_entry",
      inspectionId: opened.data.directory.inspectionId,
      entryId: hostileEntry.entryId,
    }));
    if (
      !preview.ok ||
      preview.data.kind !== "file_inspected" ||
      preview.data.preview.availability !== "available"
    ) throw new Error("Missing hostile preview.");
    await writeFile(join(value.workspace, hostileName), "after\n", "utf8");
    const diff = await value.inspector.execute(command(value.project, {
      command: "inspect_diff",
      inspectionId: opened.data.directory.inspectionId,
      previewId: preview.data.preview.previewId,
    }));
    if (
      !diff.ok ||
      diff.data.kind !== "diff_inspected" ||
      diff.data.diff.evidence.level !== "unified_text"
    ) throw new Error("Missing hostile diff.");
    expect(diff.data.diff.displayPath).not.toContain("\n");
    expect(diff.data.diff.evidence.unifiedDiff.match(/\n\+\+\+ /gu)).toHaveLength(1);
    expect(diff.data.diff.evidence.unifiedDiff).toContain("\\u{000A}");
  });

  it("reports binary, invalid UTF-8, oversize, and directory truncation without returning content", async () => {
    const value = await fixture();
    await writeFile(join(value.workspace, "binary.bin"), Buffer.from([0, 1, 2]));
    await writeFile(join(value.workspace, "invalid.txt"), Buffer.from([0xff, 0xfe]));
    await writeFile(join(value.workspace, "large.txt"), "x".repeat(64 * 1024 + 1), "utf8");
    const opened = await value.inspector.execute(command(value.project, {
      command: "open_workspace_inspector",
    }));
    if (!opened.ok || opened.data.kind !== "workspace_inspector_opened") throw new Error("Missing root.");
    for (const [name, reason] of [
      ["binary.bin", "binary"],
      ["invalid.txt", "invalid_utf8"],
      ["large.txt", "too_large"],
    ] as const) {
      const target = entry(opened.data.directory, name);
      const response = await value.inspector.execute(command(value.project, {
        command: "inspect_entry",
        inspectionId: opened.data.directory.inspectionId,
        entryId: target.entryId,
      }));
      expect(response).toMatchObject({
        ok: true,
        data: {
          kind: "file_inspected",
          preview: { availability: "unavailable", reason },
        },
      });
      expect(JSON.stringify(response)).not.toContain("SECRET=");
    }
    for (let index = 0; index < 105; index += 1) {
      await writeFile(join(value.workspace, `many-${String(index).padStart(3, "0")}.txt`), "x", "utf8");
    }
    const crowded = await value.inspector.execute(command(value.project, {
      command: "open_workspace_inspector",
    }));
    if (!crowded.ok || crowded.data.kind !== "workspace_inspector_opened") throw new Error("Missing crowded root.");
    expect(crowded.data.directory).toMatchObject({
      truncated: true,
    });
    expect(crowded.data.directory.omittedEntriesLowerBound).toBeGreaterThanOrEqual(1);
  });

  it("renders hostile file and diff text as inert text with no edit controls", () => {
    const snapshot = {
      projects: [{
        projectId: "project-safe",
        grantId: "grant-safe",
        displayName: "Safe",
        authorization: "granted" as const,
        selected: true,
      }],
      selectedProjectId: "project-safe",
    };
    let state = createCoreGuiState(snapshot);
    const directory: GuiInspectorDirectory = {
      inspectionId: "inspection-safe",
      directoryId: "entry-root",
      displayPath: ".",
      entries: [{
        entryId: "entry-hostile",
        name: "<img src=x onerror=alert(1)>",
        kind: "file",
        access: "readable",
        expandable: false,
      }],
      truncated: false,
      omittedEntriesLowerBound: 0,
      limits: { maxEntries: 100 },
    };
    state = applyInspectorData(state, {
      kind: "workspace_inspector_opened",
      projectId: "project-safe",
      directory,
    });
    state = applyInspectorData(state, {
      kind: "file_inspected",
      projectId: "project-safe",
      preview: {
        inspectionId: "inspection-safe",
        entryId: "entry-hostile",
        previewId: "preview-safe",
        availability: "available",
        displayPath: "hostile.svg",
        encoding: "utf-8",
        byteSize: 29,
        digest: "a".repeat(64),
        content: "<svg onload=alert(1)></svg>",
        truncated: false,
        evidence: "host_read",
      },
    });
    const html = serializeGuiViewForTest(buildCoreGuiView(state));
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&lt;svg onload=alert(1)&gt;");
    expect(html).not.toContain("<svg onload=");
    expect(html).not.toContain("write_file");
    expect(html).not.toContain("apply_patch");
    expect(html).not.toContain("search_replace");
  });

  it("strictly decodes response allowlists and rejects extra content-bearing fields", async () => {
    const value = await openFixture();
    const response = await value.inspector.execute(command(value.project, {
      command: "open_workspace_inspector",
    }));
    expect(() => decodeGuiInspectorResponse({
      ...response,
      data: response.ok ? { ...response.data, absolutePath: value.workspace } : undefined,
    })).toThrow();
    expect(JSON.stringify(response)).not.toContain(value.workspace);
  });

  it("binds renderer response correlation to every opaque target ID and rejects contradictory diff evidence", () => {
    const commandInput = {
      command: "inspect_entry" as const,
      projectId: "project-safe",
      grantId: "grant-safe",
      inspectionId: "inspection-safe",
      entryId: "entry-safe",
    };
    const directoryData: GuiInspectorResponseData = {
      kind: "directory_inspected",
      projectId: "project-safe",
      directory: {
        inspectionId: "inspection-forged",
        directoryId: "entry-safe",
        displayPath: ".",
        entries: [],
        truncated: false,
        omittedEntriesLowerBound: 0,
        limits: { maxEntries: 100 },
      },
    };
    expect(inspectorResponseMatchesCommand(commandInput, directoryData)).toBe(false);
    expect(inspectorResponseMatchesCommand(commandInput, {
      ...directoryData,
      directory: { ...directoryData.directory, inspectionId: "inspection-safe" },
    })).toBe(true);

    expect(() => decodeGuiInspectorResponse({
      schemaVersion: 1,
      requestId: "request-safe",
      ok: true,
      data: {
        kind: "diff_inspected",
        projectId: "project-safe",
        diff: {
          inspectionId: "inspection-safe",
          previewId: "preview-safe",
          displayPath: "safe.ts",
          changed: false,
          stalePreview: false,
          evidence: {
            level: "unified_text",
            unifiedDiff: "--- a/safe.ts\n+++ b/safe.ts\n",
            truncated: false,
          },
        },
      },
    })).toThrow();
  });

  it("keeps async Inspector busy and error state bound to the originating project", () => {
    let state = createCoreGuiState({
      projects: [
        {
          projectId: "project-a",
          grantId: "grant-a",
          displayName: "A",
          authorization: "granted",
          selected: true,
        },
        {
          projectId: "project-b",
          grantId: "grant-b",
          displayName: "B",
          authorization: "granted",
          selected: false,
        },
      ],
      selectedProjectId: "project-a",
    });
    state = setProjectInspectorBusy(state, "project-a", true);
    state = selectCoreProject(state, "project-b");
    state = setProjectInspectorError(state, "project-a", "A failed");
    expect(state.projects.find((project) => project.projectId === "project-a")).toMatchObject({
      inspectorBusy: false,
      inspectorError: "A failed",
    });
    expect(state.projects.find((project) => project.projectId === "project-b")).not.toHaveProperty("inspectorError");
  });
});
