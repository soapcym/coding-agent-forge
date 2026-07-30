import { describe, expect, it } from "vitest";

import type {
  GuiEventEnvelope,
  GuiSnapshot,
} from "../src/gui-prototype/core-contract.js";
import {
  applyCoreEventPage,
  applyInspectorData,
  createCoreGuiState,
  mergeCoreSnapshot,
  selectCoreSession,
  selectedCoreProject,
  selectedCoreSession,
} from "../src/gui-prototype/core-state.js";
import { buildCoreGuiView } from "../src/gui-prototype/core-view.js";
import type { GuiInspectorDirectory } from "../src/gui-prototype/inspector-contract.js";
import { serializeGuiViewForTest } from "../src/gui-prototype/view.js";

const snapshot: GuiSnapshot = {
  projects: [
    {
      projectId: "project-integration",
      grantId: "grant-integration",
      displayName: "Integration",
      authorization: "granted",
      selected: true,
      selectedSessionId: "session-a",
      session: { sessionId: "session-a", status: "idle" },
      sessions: [
        { sessionId: "session-a", status: "idle" },
        { sessionId: "session-b", status: "idle" },
      ],
    },
  ],
  selectedProjectId: "project-integration",
};

const event: GuiEventEnvelope = {
  schemaVersion: 1,
  sessionId: "session-a",
  runId: "run-integration",
  sequence: 0,
  timestamp: "2026-07-30T00:00:00.000Z",
  type: "assistant_text",
  step: 1,
  text: "G2 timeline remains visible with G3 Inspector.",
  truncated: false,
  redacted: false,
};

const directory: GuiInspectorDirectory = {
  inspectionId: "inspection-integration",
  directoryId: "entry-root",
  displayPath: ".",
  entries: [
    {
      entryId: "entry-readme",
      name: "README.md",
      kind: "file",
      access: "readable",
      expandable: false,
    },
  ],
  truncated: false,
  omittedEntriesLowerBound: 0,
  limits: { maxEntries: 100 },
};

describe("GUI G2 + G3 integration", () => {
  it("preserves per-session timeline state and per-project Inspector state across snapshots", () => {
    let state = createCoreGuiState(snapshot);
    state = applyCoreEventPage(
      state,
      "project-integration",
      "session-a",
      [event],
      {
        retainedFirstSequence: 0,
        latestSequence: 0,
        hasOlder: false,
        historyComplete: true,
      },
      "latest",
    );
    state = applyInspectorData(state, {
      kind: "workspace_inspector_opened",
      projectId: "project-integration",
      directory,
    });
    state = applyInspectorData(state, {
      kind: "file_inspected",
      projectId: "project-integration",
      preview: {
        inspectionId: "inspection-integration",
        entryId: "entry-readme",
        availability: "available",
        previewId: "preview-readme",
        displayPath: "README.md",
        encoding: "utf-8",
        byteSize: 18,
        digest: "a".repeat(64),
        content: "bounded host read\n",
        truncated: false,
        evidence: "host_read",
      },
    });

    state = selectCoreSession(
      state,
      "project-integration",
      "session-b",
    );
    state = mergeCoreSnapshot(state, {
      ...snapshot,
      projects: snapshot.projects.map((project) => ({
        ...project,
        selectedSessionId: "session-b",
        session: { sessionId: "session-b", status: "idle" },
      })),
    });

    const project = selectedCoreProject(state);
    expect(project?.inspector).toMatchObject({
      inspectionId: "inspection-integration",
      preview: {
        previewId: "preview-readme",
        content: "bounded host read\n",
      },
    });
    expect(selectedCoreSession(project!)?.sessionId).toBe("session-b");

    state = selectCoreSession(
      state,
      "project-integration",
      "session-a",
    );
    expect(selectedCoreSession(selectedCoreProject(state)!)?.events).toEqual([
      event,
    ]);

    const html = serializeGuiViewForTest(buildCoreGuiView(state));
    expect(html).toContain("G2 timeline remains visible with G3 Inspector.");
    expect(html).toContain("Workspace Inspector");
    expect(html).toContain("bounded host read");
  });
});
