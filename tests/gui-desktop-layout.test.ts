import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { GuiSnapshot } from "../src/gui-prototype/core-contract.js";
import { createCoreGuiState } from "../src/gui-prototype/core-state.js";
import { buildCoreGuiView } from "../src/gui-prototype/core-view.js";
import { serializeGuiViewForTest } from "../src/gui-prototype/view.js";

const snapshot: GuiSnapshot = {
  selectedProjectId: "project-layout",
  projects: [
    {
      projectId: "project-layout",
      grantId: "grant-layout",
      displayName: "Layout project",
      authorization: "granted",
      selected: true,
      selectedSessionId: "session-layout-a",
      session: {
        sessionId: "session-layout-a",
        status: "idle",
        providerMode: "offline_fake",
      },
      sessions: [
        {
          sessionId: "session-layout-a",
          status: "idle",
          providerMode: "offline_fake",
        },
        {
          sessionId: "session-layout-b",
          status: "idle",
          providerMode: "offline_fake",
        },
      ],
    },
  ],
};

describe("Electron desktop GUI layout round 1", () => {
  it("keeps project and session management in the left sidebar", () => {
    const html = serializeGuiViewForTest(
      buildCoreGuiView(createCoreGuiState(snapshot)),
    );
    const sidebar = sectionBetween(
      html,
      '<aside class="projects-panel"',
      "</aside>",
    );
    const chatHeader = sectionBetween(
      html,
      '<header class="chat-header">',
      "</header>",
    );

    expect(sidebar).toContain('class="project-sessions"');
    expect(sidebar).toContain('class="session-list"');
    expect(sidebar).toContain('data-action="select-session"');
    expect(sidebar).toContain('data-action="request-new-session"');
    expect(sidebar).toContain('data-action="request-reset-session"');
    expect(sidebar).toContain("会话 1");
    expect(sidebar).toContain("会话 2");
    expect(chatHeader).toContain("会话 1");
    expect(chatHeader).not.toContain("request-new-session");
    expect(chatHeader).not.toContain("request-reset-session");
    expect(html).not.toContain('class="session-strip"');
  });

  it("keeps the center between the stable sidebar and existing Inspector", () => {
    const html = serializeGuiViewForTest(
      buildCoreGuiView(createCoreGuiState(snapshot)),
    );
    const sidebarIndex = html.indexOf('class="projects-panel"');
    const chatIndex = html.indexOf('class="chat-panel"');
    const inspectorIndex = html.indexOf('class="inspector-panel"');

    expect(sidebarIndex).toBeGreaterThan(-1);
    expect(chatIndex).toBeGreaterThan(sidebarIndex);
    expect(inspectorIndex).toBeGreaterThan(chatIndex);
    expect(html).toContain('data-render-key="timeline-session-layout-a"');
    expect(html).toContain('data-render-key="composer-project-layout"');
    expect(html).toContain("Workspace Inspector");
    expect(html).toContain('data-action="open-inspector"');
    expect(html).toContain(
      "路径解析、读取与 diff 均在 Host；renderer 只回传 opaque ID。",
    );
  });

  it("fills the desktop viewport without the Web prototype frame", () => {
    const css = readFileSync(
      join(process.cwd(), "gui-prototype", "styles.css"),
      "utf8",
    );
    const body = cssRule(css, "body");
    const shell = cssRule(css, ".app-shell");
    const chat = cssRule(css, ".chat-panel");
    const timeline = cssRule(css, ".timeline-scroll");
    const composer = cssRule(css, ".composer-wrap");

    expect(body).toContain("margin: 0;");
    expect(body).toContain("padding: 0;");
    expect(body).toContain("overflow: hidden;");
    expect(shell).toContain("width: 100vw;");
    expect(shell).toContain("height: 100dvh;");
    expect(shell).toContain("margin: 0;");
    expect(shell).toContain("border: 0;");
    expect(shell).toContain("border-radius: 0;");
    expect(shell).toContain("box-shadow: none;");
    expect(chat).toContain("overflow: hidden;");
    expect(timeline).toContain("overflow-y: auto;");
    expect(composer).toContain("flex: 0 0 auto;");
    expect(css).not.toContain("width: min(1540px, 100%);");
  });
});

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

function cssRule(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = source.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, "u"));
  if (!match?.[1]) throw new Error(`Missing CSS rule ${selector}`);
  return match[1];
}
