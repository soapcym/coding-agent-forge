import { describe, expect, it } from "vitest";

import type { GuiSnapshot } from "../src/gui-prototype/core-contract.js";
import { createCoreGuiState } from "../src/gui-prototype/core-state.js";
import { buildCoreGuiView } from "../src/gui-prototype/core-view.js";
import { serializeGuiViewForTest } from "../src/gui-prototype/view.js";
import type { GuiThreadBrowserState } from "../src/gui-thread/thread-browser-state.js";

const snapshot: GuiSnapshot = {
  selectedProjectId: "project-layout",
  projects: [
    {
      projectId: "project-layout",
      grantId: "grant-layout",
      displayName: "Layout project",
      authorization: "granted",
      selected: true,
      selectedSessionId: "session-thread",
      session: {
        sessionId: "session-thread",
        status: "running",
        taskState: "running",
        providerMode: "offline_fake",
      },
      sessions: [
        {
          sessionId: "session-stale",
          status: "idle",
          providerMode: "offline_fake",
        },
        {
          sessionId: "session-thread",
          status: "running",
          taskState: "running",
          providerMode: "offline_fake",
        },
      ],
    },
  ],
};

const threads: GuiThreadBrowserState = {
  project: { projectId: "project-layout", grantId: "grant-layout" },
  catalog: [
    {
      threadId: "thread-selected",
      title: "Selected Thread",
      createdAt: "2026-08-02T00:00:00.000Z",
      updatedAt: "2026-08-02T00:01:00.000Z",
      messageCount: 2,
      runCount: 1,
    },
    {
      threadId: "thread-other",
      title: "Other Thread",
      createdAt: "2026-08-02T00:00:00.000Z",
      updatedAt: "2026-08-02T00:00:30.000Z",
      messageCount: 0,
      runCount: 0,
    },
  ],
  catalogTruncated: false,
  selected: {
    threadId: "thread-selected",
    title: "Selected Thread",
    createdAt: "2026-08-02T00:00:00.000Z",
    updatedAt: "2026-08-02T00:01:00.000Z",
    messageCount: 2,
    runCount: 1,
    messages: [
      {
        role: "user",
        content: "first safe turn",
        createdAt: "2026-08-02T00:00:10.000Z",
        redacted: false,
        truncated: false,
      },
      {
        role: "assistant",
        content: "safe answer",
        createdAt: "2026-08-02T00:00:20.000Z",
        redacted: false,
        truncated: false,
      },
    ],
    historyTruncated: false,
    continuation: {
      createsFreshSession: true,
      createsFreshRun: true,
      revalidatesWorkspaceAndPermissions: true,
      requiresFreshApproval: true,
      restoresProviderState: false,
      restoresToolCalls: false,
      restoresApprovals: false,
      restoresGrants: false,
    },
  },
  currentSessionId: "session-thread",
  busy: false,
};

describe("GUI persistent Thread desktop layout", () => {
  it("manages the Thread catalog under the selected project only", () => {
    const html = render(threads);
    const sidebar = sectionBetween(html, '<aside class="projects-panel"', "</aside>");
    const center = sectionBetween(html, '<main class="chat-panel"', "</main>");

    expect(sidebar).toContain('class="project-threads"');
    expect(sidebar).toContain('data-action="thread-create"');
    expect(sidebar).toContain('data-action="thread-open"');
    expect(sidebar).toContain("Selected Thread");
    expect(sidebar).toContain("Other Thread");
    expect(sidebar).not.toContain("first safe turn");

    expect(center).toContain("first safe turn");
    expect(center).toContain("safe answer");
    expect(center).toContain('data-render-key="timeline-session-thread"');
    expect(center).toContain('data-render-key="composer-project-layout"');
    expect(center).not.toContain('data-action="thread-create"');
    expect(center).not.toContain('data-action="thread-open"');
    expect(center).not.toContain('class="session-strip"');
    expect(center).not.toContain('data-action="select-session"');
    expect(center).not.toContain('data-action="request-new-session"');
    expect(center).not.toContain('data-action="request-reset-session"');
  });

  it("does not show an unrelated process-local Session after opening history", () => {
    const html = render({ ...threads, currentSessionId: undefined });
    const center = sectionBetween(html, '<main class="chat-panel"', "</main>");

    expect(center).toContain("Selected Thread");
    expect(center).toContain("还没有当前 Run");
    expect(center).not.toContain("timeline-session-thread");
    expect(center).not.toContain("session-stale");
  });

  it("preserves the Projects, center, Inspector column order and Inspector UI", () => {
    const html = render(threads);
    const sidebarIndex = html.indexOf('class="projects-panel"');
    const centerIndex = html.indexOf('class="chat-panel"');
    const inspectorIndex = html.indexOf('class="inspector-panel"');

    expect(sidebarIndex).toBeGreaterThan(-1);
    expect(centerIndex).toBeGreaterThan(sidebarIndex);
    expect(inspectorIndex).toBeGreaterThan(centerIndex);
    expect(html).toContain("Workspace Inspector");
    expect(html).toContain('data-action="open-inspector"');
    expect(html).toContain(
      "路径解析、读取与 diff 均在 Host；renderer 只回传 opaque ID。",
    );
  });
});

function render(threadState: GuiThreadBrowserState): string {
  return serializeGuiViewForTest(
    buildCoreGuiView(
      createCoreGuiState(snapshot),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      threadState,
    ),
  );
}

function sectionBetween(
  source: string,
  startMarker: string,
  endMarker: string,
): string {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  if (start < 0 || end < 0) {
    throw new Error(`Missing serialized section ${startMarker}`);
  }
  return source.slice(start, end + endMarker.length);
}
