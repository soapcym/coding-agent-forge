import { describe, expect, it } from "vitest";

import {
  applyGuiCheckpointReplayCatalog,
  applyGuiCheckpointReplayOpen,
  beginGuiCheckpointReplayCatalogList,
  beginGuiCheckpointReplayOpen,
  bindGuiCheckpointReplayBrowserState,
  createGuiCheckpointReplayBrowserState,
  failGuiCheckpointReplayOperation,
} from "../src/gui-replay/replay-browser-state.js";
import { renderGuiCheckpointReplayBrowserPanel } from "../src/gui-replay/replay-browser-view.js";
import type {
  GuiCheckpointReplayProjection,
  GuiCheckpointSessionCatalogProjection,
} from "../src/gui-replay/replay-contract.js";
import type { GuiSnapshot } from "../src/gui-prototype/core-contract.js";
import { createCoreGuiState } from "../src/gui-prototype/core-state.js";
import { buildCoreGuiView } from "../src/gui-prototype/core-view.js";
import { serializeGuiViewForTest } from "../src/gui-prototype/view.js";

const project = {
  projectId: "project-browser",
  grantId: "grant-browser",
};

describe("G5 read-only replay browser wiring", () => {
  it("keeps only the newest project-and-grant-bound catalog response", () => {
    const initial = createGuiCheckpointReplayBrowserState(project);
    const first = beginGuiCheckpointReplayCatalogList(initial);
    const second = beginGuiCheckpointReplayCatalogList(first.state);
    const catalog = validCatalog();

    expect(
      applyGuiCheckpointReplayCatalog(
        second.state,
        first.token,
        catalog,
      ),
    ).toBe(second.state);

    const applied = applyGuiCheckpointReplayCatalog(
      second.state,
      second.token,
      catalog,
    );
    expect(applied).toMatchObject({
      status: "catalog",
      project,
      catalog,
    });

    const replacementScope = createGuiCheckpointReplayBrowserState({
      projectId: project.projectId,
      grantId: "grant-replacement",
    });
    expect(
      applyGuiCheckpointReplayCatalog(
        replacementScope,
        second.token,
        catalog,
      ),
    ).toBe(replacementScope);
  });

  it("discards opened sensitive content on project or grant switch", () => {
    const started = beginGuiCheckpointReplayOpen(
      listedState(),
      "checkpoint-browser",
    );
    const opened = applyGuiCheckpointReplayOpen(
      started.state,
      started.token!,
      validReplay(),
    );
    expect(opened.replay?.messages).toHaveLength(1);

    const otherProject = bindGuiCheckpointReplayBrowserState(
      opened,
      {
        projectId: "project-other",
        grantId: "grant-other",
      },
    );
    expect(otherProject).toMatchObject({
      project: {
        projectId: "project-other",
        grantId: "grant-other",
      },
      status: "idle",
    });
    expect(otherProject?.replay).toBeUndefined();
    expect(otherProject?.catalog).toBeUndefined();

    expect(
      bindGuiCheckpointReplayBrowserState(opened, project),
    ).toBe(opened);
    expect(
      bindGuiCheckpointReplayBrowserState(opened, undefined),
    ).toBeUndefined();
  });

  it("reconstructs the full open binding from current memory and rejects forged DOM selection", () => {
    const listed = listedState();
    const started = beginGuiCheckpointReplayOpen(
      listed,
      "checkpoint-browser",
    );

    expect(started.binding).toEqual(
      validCatalog().sessions[0]!.binding,
    );
    expect(started.token).toBeDefined();
    expect(started.state).toMatchObject({
      status: "opening",
      pendingBinding: validCatalog().sessions[0]!.binding,
    });
    expect(started.state.replay).toBeUndefined();

    const forged = beginGuiCheckpointReplayOpen(
      listed,
      "../untrusted-checkpoint",
    );
    expect(forged.binding).toBeUndefined();
    expect(forged.token).toBeUndefined();
    expect(forged.state).toMatchObject({
      status: "error",
      errorCode: "INVALID_REQUEST",
    });
  });

  it("accepts only the exact pending replay response and clears content on current failure", () => {
    const listed = listedState();
    const started = beginGuiCheckpointReplayOpen(
      listed,
      "checkpoint-browser",
    );
    const opened = applyGuiCheckpointReplayOpen(
      started.state,
      started.token!,
      validReplay(),
    );
    expect(opened).toMatchObject({
      status: "opened",
      replay: {
        binding: validCatalog().sessions[0]!.binding,
        mode: "read_only",
        canResume: false,
      },
    });

    const refreshed = beginGuiCheckpointReplayCatalogList(opened);
    expect(refreshed.state.replay).toBeUndefined();
    expect(refreshed.state.catalog).toBeUndefined();

    const failed = failGuiCheckpointReplayOperation(
      refreshed.state,
      refreshed.token,
      "PROJECT_GRANT_REQUIRED",
    );
    expect(failed).toMatchObject({
      status: "error",
      errorCode: "PROJECT_GRANT_REQUIRED",
    });
    expect(failed.replay).toBeUndefined();
    expect(failed.catalog).toBeUndefined();
    expect(
      failGuiCheckpointReplayOperation(
        failed,
        refreshed.token,
        "STORE_UNAVAILABLE",
      ),
    ).toBe(failed);
  });

  it("fails closed on a response whose exact replay binding changed", () => {
    const listed = listedState();
    const started = beginGuiCheckpointReplayOpen(
      listed,
      "checkpoint-browser",
    );
    const changed = {
      ...validReplay(),
      binding: {
        ...validReplay().binding,
        payloadDigest: "b".repeat(64),
      },
    };

    const rejected = applyGuiCheckpointReplayOpen(
      started.state,
      started.token!,
      changed,
    );
    expect(rejected).toMatchObject({
      status: "error",
      errorCode: "INVALID_RESPONSE",
    });
    expect(rejected.replay).toBeUndefined();
  });

  it("renders an explicit user-triggered list/open surface without DOM authority fields", () => {
    const html = serializeGuiViewForTest(
      renderGuiCheckpointReplayBrowserPanel(listedState()),
    );

    expect(html).toContain('data-action="replay-list"');
    expect(html).toContain('data-action="replay-open"');
    expect(html).toContain(
      'data-replay-checkpoint-id="checkpoint-browser"',
    );
    expect(html).not.toContain("grant-browser");
    expect(html).not.toContain("a".repeat(64));
    expect(html).not.toMatch(
      /data-(?:path|digest|grant|session-id|action)="(?:resume|delete|export)/u,
    );
    expect(html).toContain('data-replay-mode="read-only"');
    expect(html).toContain('data-executes-model="false"');
    expect(html).toContain('data-mutates-workspace="false"');
  });

  it("adds replay beside the existing Core timeline and Inspector without changing Core state", () => {
    const snapshot: GuiSnapshot = {
      projects: [
        {
          projectId: project.projectId,
          grantId: project.grantId,
          displayName: "Replay integration",
          authorization: "granted",
          selected: true,
          selectedSessionId: "session-live",
          session: { sessionId: "session-live", status: "idle" },
          sessions: [
            { sessionId: "session-live", status: "idle" },
          ],
        },
      ],
      selectedProjectId: project.projectId,
    };
    const core = createCoreGuiState(snapshot);
    const before = structuredClone(core);
    const html = serializeGuiViewForTest(
      buildCoreGuiView(core, undefined, listedState()),
    );

    expect(html).toContain("Replay integration");
    expect(html).toContain("Read-only Replay");
    expect(html).toContain("Workspace Inspector");
    expect(html).toContain('data-action="replay-open"');
    expect(core).toEqual(before);
  });

  it("mounts sensitive replay text only as escaped read-only evidence with blocked recovery", () => {
    const started = beginGuiCheckpointReplayOpen(
      listedState(),
      "checkpoint-browser",
    );
    const opened = applyGuiCheckpointReplayOpen(
      started.state,
      started.token!,
      validReplay(),
    );
    const html = serializeGuiViewForTest(
      renderGuiCheckpointReplayBrowserPanel(opened),
    );

    expect(html).toContain(
      "&lt;img src=x onerror=alert(1)&gt;",
    );
    expect(html).not.toContain("<img src=x");
    expect(html).toContain('data-recovery-state="blocked"');
    expect(html).toContain('data-can-resume="false"');
    expect(html).toContain('data-can-delete="false"');
    expect(html).toContain('data-can-export="false"');
    expect(html).not.toMatch(
      /data-action="(?:resume|delete|export|approve|run|send)"/u,
    );
    expect(html).toContain("不重放旧 tool call");
  });
});

function listedState() {
  const started = beginGuiCheckpointReplayCatalogList(
    createGuiCheckpointReplayBrowserState(project),
  );
  return applyGuiCheckpointReplayCatalog(
    started.state,
    started.token,
    validCatalog(),
  );
}

function validCatalog(): GuiCheckpointSessionCatalogProjection {
  return {
    schemaVersion: 1,
    projectId: project.projectId,
    sessions: [
      {
        binding: {
          projectId: project.projectId,
          sessionId: "session-browser",
          checkpointId: "checkpoint-browser",
          payloadDigest: "a".repeat(64),
        },
        sequence: 2,
        createdAt: "2026-07-30T12:00:00.000Z",
        reason: "crash_boundary",
        lifecycle: "interrupted",
        historyStatus: "partial",
        availableCheckpointCount: 2,
      },
    ],
    containsMessageContent: false,
    exposesStoragePaths: false,
  };
}

function validReplay(): GuiCheckpointReplayProjection {
  return {
    schemaVersion: 1,
    binding: { ...validCatalog().sessions[0]!.binding },
    createdAt: "2026-07-30T12:00:00.000Z",
    historyStatus: "partial",
    issues: [
      "unclean_shutdown",
      "tool_calls_omitted",
      "provider_state_omitted",
    ],
    messages: [
      {
        role: "user",
        content: "<img src=x onerror=alert(1)>",
        contentSafety: "sensitive_possible",
        runId: "run-browser",
      },
    ],
    contextBoundaries: [
      {
        runId: "run-browser",
        timestamp: "2026-07-30T11:59:00.000Z",
        reason: "max_messages",
        droppedMessages: 2,
        droppedTurns: 1,
        retainedMessages: 1,
        estimatedBytes: 128,
      },
    ],
    runReferences: [
      {
        runId: "run-browser",
        stopReason: "failed",
        terminalAt: "2026-07-30T11:59:30.000Z",
        evidence: "unavailable",
      },
    ],
    recovery: {
      candidateCount: 1,
      executable: false,
      freshRunRequired: true,
      explicitConfirmationRequired: true,
      freshInstructionRequired: true,
      freshApprovalRequired: true,
      workspaceRevalidationRequired: true,
      grantRevalidationRequired: true,
      restoresProviderState: false,
      restoresApprovals: false,
      restoresWorkspaceGrant: false,
      replaysToolCalls: false,
    },
    diff: {
      available: false,
      reason: "not_in_checkpoint",
    },
    contentMayContainSensitiveData: true,
    mode: "read_only",
    executesModel: false,
    executesTools: false,
    mutatesWorkspace: false,
    canResume: false,
    canDelete: false,
    canExport: false,
  };
}
