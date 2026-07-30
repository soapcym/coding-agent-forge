import { describe, expect, it } from "vitest";

import {
  applyGuiCheckpointReplayCatalog,
  applyGuiCheckpointReplayCatalogFilter,
  beginGuiCheckpointReplayCatalogList,
  beginGuiCheckpointReplayOpen,
  bindGuiCheckpointReplayBrowserState,
  createGuiCheckpointReplayBrowserState,
  selectGuiCheckpointReplayCatalogSessions,
} from "../src/gui-replay/replay-browser-state.js";
import { renderGuiCheckpointReplayBrowserPanel } from "../src/gui-replay/replay-browser-view.js";
import type { GuiCheckpointSessionCatalogProjection } from "../src/gui-replay/replay-contract.js";
import { serializeGuiViewForTest } from "../src/gui-prototype/view.js";

const project = {
  projectId: "project-filter",
  grantId: "grant-filter",
};

describe("G5 renderer-only checkpoint session filter", () => {
  it("filters only already decoded catalog metadata through closed values", () => {
    const listed = listedState();
    expect(listed.catalogFilter).toBe("all");
    expect(selectGuiCheckpointReplayCatalogSessions(listed)).toHaveLength(
      3,
    );

    const complete = applyGuiCheckpointReplayCatalogFilter(
      listed,
      "complete",
    );
    expect(
      selectGuiCheckpointReplayCatalogSessions(complete).map(
        (session) => session.binding.sessionId,
      ),
    ).toEqual(["session-complete"]);

    const partial = applyGuiCheckpointReplayCatalogFilter(
      complete,
      "partial",
    );
    expect(
      selectGuiCheckpointReplayCatalogSessions(partial).map(
        (session) => session.binding.sessionId,
      ),
    ).toEqual(["session-partial", "session-interrupted"]);

    const interrupted = applyGuiCheckpointReplayCatalogFilter(
      partial,
      "interrupted",
    );
    expect(
      selectGuiCheckpointReplayCatalogSessions(interrupted).map(
        (session) => session.binding.sessionId,
      ),
    ).toEqual(["session-interrupted"]);
    expect(interrupted.generation).toBe(listed.generation);
    expect(interrupted.catalog).toBe(listed.catalog);
  });

  it("fails forged filter values to all without changing operation generation", () => {
    const listed = applyGuiCheckpointReplayCatalogFilter(
      listedState(),
      "partial",
    );
    const forged = applyGuiCheckpointReplayCatalogFilter(
      listed,
      "../path?resume=true",
    );

    expect(forged.catalogFilter).toBe("all");
    expect(forged.generation).toBe(listed.generation);
    expect(selectGuiCheckpointReplayCatalogSessions(forged)).toHaveLength(
      3,
    );
    expect(JSON.stringify(forged)).not.toContain("../path?resume=true");
    expect(
      selectGuiCheckpointReplayCatalogSessions({
        ...forged,
        catalogFilter: "forged-runtime-value" as never,
      }),
    ).toHaveLength(3);
  });

  it("preserves the filter across refresh but resets it on project or grant change", () => {
    const filtered = applyGuiCheckpointReplayCatalogFilter(
      listedState(),
      "interrupted",
    );
    const refreshing = beginGuiCheckpointReplayCatalogList(filtered);
    expect(refreshing.state.catalogFilter).toBe("interrupted");
    const refreshed = applyGuiCheckpointReplayCatalog(
      refreshing.state,
      refreshing.token,
      validCatalog(),
    );
    expect(refreshed.catalogFilter).toBe("interrupted");
    expect(selectGuiCheckpointReplayCatalogSessions(refreshed)).toHaveLength(
      1,
    );

    expect(
      bindGuiCheckpointReplayBrowserState(refreshed, {
        projectId: project.projectId,
        grantId: "grant-replacement",
      })?.catalogFilter,
    ).toBe("all");
  });

  it("opens only a checkpoint represented by the current filtered view", () => {
    const filtered = applyGuiCheckpointReplayCatalogFilter(
      listedState(),
      "complete",
    );
    const hidden = beginGuiCheckpointReplayOpen(
      filtered,
      "checkpoint-partial",
    );
    expect(hidden.binding).toBeUndefined();
    expect(hidden.token).toBeUndefined();
    expect(hidden.state).toMatchObject({
      status: "error",
      errorCode: "INVALID_REQUEST",
      catalogFilter: "complete",
    });

    const visible = beginGuiCheckpointReplayOpen(
      filtered,
      "checkpoint-complete",
    );
    expect(visible.binding).toMatchObject({
      sessionId: "session-complete",
      checkpointId: "checkpoint-complete",
    });
    expect(visible.state.catalogFilter).toBe("complete");
  });

  it("renders fixed local filter controls without adding Host or execution authority", () => {
    const filtered = applyGuiCheckpointReplayCatalogFilter(
      listedState(),
      "complete",
    );
    const html = serializeGuiViewForTest(
      renderGuiCheckpointReplayBrowserPanel(filtered),
    );

    for (const value of [
      "all",
      "complete",
      "partial",
      "interrupted",
    ]) {
      expect(html).toContain(
        `data-replay-filter-value="${value}"`,
      );
    }
    expect(html).toContain('data-action="replay-filter"');
    expect(html).toContain("显示 1 / 3 个 session");
    expect(html).toContain("checkpoint-complete");
    expect(html).not.toContain("checkpoint-partial");
    expect(html).not.toContain("checkpoint-interrupted");
    expect(html).not.toMatch(
      /data-(?:path|grant|digest|resume|delete|export)/u,
    );
    expect(html).not.toMatch(
      /data-action="(?:resume|delete|export|approve|send|run)"/u,
    );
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
      summary({
        sessionId: "session-complete",
        checkpointId: "checkpoint-complete",
        digest: "a".repeat(64),
        createdAt: "2026-07-31T09:03:00.000Z",
        lifecycle: "idle",
        historyStatus: "complete",
      }),
      summary({
        sessionId: "session-partial",
        checkpointId: "checkpoint-partial",
        digest: "b".repeat(64),
        createdAt: "2026-07-31T09:02:00.000Z",
        lifecycle: "idle",
        historyStatus: "partial",
      }),
      summary({
        sessionId: "session-interrupted",
        checkpointId: "checkpoint-interrupted",
        digest: "c".repeat(64),
        createdAt: "2026-07-31T09:01:00.000Z",
        lifecycle: "interrupted",
        historyStatus: "partial",
      }),
    ],
    containsMessageContent: false,
    exposesStoragePaths: false,
  };
}

function summary(values: {
  sessionId: string;
  checkpointId: string;
  digest: string;
  createdAt: string;
  lifecycle: "idle" | "interrupted";
  historyStatus: "complete" | "partial";
}) {
  return {
    binding: {
      projectId: project.projectId,
      sessionId: values.sessionId,
      checkpointId: values.checkpointId,
      payloadDigest: values.digest,
    },
    sequence: 1,
    createdAt: values.createdAt,
    reason:
      values.lifecycle === "interrupted"
        ? ("crash_boundary" as const)
        : ("terminal" as const),
    lifecycle: values.lifecycle,
    historyStatus: values.historyStatus,
    availableCheckpointCount: 1,
  };
}
