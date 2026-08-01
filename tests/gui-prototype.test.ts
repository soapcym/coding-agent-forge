import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join, relative } from "node:path";

import {
  GUI_FIXTURE_CONTRACT_VERSION,
  type GuiFixtureSnapshot,
} from "../src/gui-prototype/contract.js";
import { decodeFixtureEvent } from "../src/gui-prototype/decode.js";
import { LocalFixtureTransport } from "../src/gui-prototype/fixtures.js";
import {
  createGuiAppState,
  getSelectedProject,
  reduceGuiState,
} from "../src/gui-prototype/state.js";
import {
  buildGuiView,
  serializeGuiViewForTest,
} from "../src/gui-prototype/view.js";

async function fixtureState() {
  return createGuiAppState(await new LocalFixtureTransport().load());
}

function oneProjectSnapshot(events: readonly unknown[]): GuiFixtureSnapshot {
  return {
    contractVersion: GUI_FIXTURE_CONTRACT_VERSION,
    selectedProjectId: "safe-project",
    projects: [
      {
        project: {
          id: "safe-project",
          displayName: "Safe fixture",
          authorizationLabel: "Fixture only",
        },
        sessionLabel: "Fixture session",
        runState: "idle",
        events,
      },
    ],
  };
}

describe("G1A GUI fixture renderer", () => {
  it("renders the two-column Projects + Chat shell and every fixture event kind", async () => {
    const alpha = serializeGuiViewForTest(buildGuiView(await fixtureState()));

    expect(alpha).toContain('class="projects-panel"');
    expect(alpha).toContain('class="chat-panel"');
    expect(alpha).toContain('data-event-type="user"');
    expect(alpha).toContain('data-event-type="assistant"');
    expect(alpha).toContain('data-event-type="tool"');
    expect(alpha).toContain('data-event-type="status"');
    expect(alpha).toContain("任务输入");
    expect(alpha).toContain("发送");
    expect(alpha).toContain("停止");

    const betaState = reduceGuiState(await fixtureState(), {
      type: "select-project",
      projectId: "project-beta",
    });
    const beta = serializeGuiViewForTest(buildGuiView(betaState));
    expect(beta).toContain('data-event-type="approval"');
    expect(beta).toContain('data-event-type="error"');
    expect(beta).toContain("需要 Core host");
  });

  it("sorts decoded events by sequence and renders unknown events as safe errors", () => {
    const state = createGuiAppState(
      oneProjectSnapshot([
        {
          schemaVersion: 1,
          id: "later",
          sequence: 9,
          type: "assistant",
          text: "later",
        },
        {
          schemaVersion: 1,
          id: "unknown",
          sequence: 3,
          type: "future_event",
          text: "must not render as trusted content",
        },
        {
          schemaVersion: 1,
          id: "earlier",
          sequence: 1,
          type: "user",
          text: "earlier",
        },
      ]),
    );
    const selected = getSelectedProject(state);

    expect(selected.events.map((event) => event.type)).toEqual([
      "user",
      "error",
      "assistant",
    ]);
    const html = serializeGuiViewForTest(buildGuiView(state));
    expect(html.indexOf("earlier")).toBeLessThan(
      html.indexOf("无法显示 fixture event"),
    );
    expect(html.indexOf("无法显示 fixture event")).toBeLessThan(
      html.indexOf("later"),
    );
    expect(html).not.toContain("must not render as trusted content");
  });

  it("rejects extra raw fields at the renderer boundary", () => {
    expect(
      decodeFixtureEvent({
        schemaVersion: 1,
        id: "unsafe",
        sequence: 1,
        type: "tool",
        toolLabel: "write_file",
        status: "completed",
        summary: "bounded",
        rawOutput: "secret",
      }),
    ).toEqual({
      ok: false,
      reason: "事件包含缺失、越界或未授权字段。",
    });
  });

  it("rejects unsafe or duplicate fixture project identifiers", () => {
    const base = oneProjectSnapshot([]);
    expect(() =>
      createGuiAppState({
        ...base,
        projects: [
          {
            ...base.projects[0]!,
            project: {
              ...base.projects[0]!.project,
              id: 'bad-id"] [data-action="request-send',
            },
          },
        ],
      }),
    ).toThrow("Invalid GUI fixture project view");
    expect(() =>
      createGuiAppState({
        ...base,
        projects: [base.projects[0]!, base.projects[0]!],
      }),
    ).toThrow("Invalid GUI fixture project view");
  });

  it("rejects extra sensitive-looking fields anywhere in the snapshot", () => {
    const base = oneProjectSnapshot([]);
    expect(() =>
      createGuiAppState({
        ...base,
        providerState: { secret: "must-not-enter-renderer" },
      }),
    ).toThrow("Invalid GUI fixture snapshot");
    expect(() =>
      createGuiAppState({
        ...base,
        projects: [
          {
            ...base.projects[0]!,
            project: {
              ...base.projects[0]!.project,
              path: "/private/workspace",
            },
          },
        ],
      }),
    ).toThrow("Invalid GUI fixture project view");
  });

  it("escapes untrusted fixture and user text instead of injecting HTML", () => {
    let state = createGuiAppState(
      oneProjectSnapshot([
        {
          schemaVersion: 1,
          id: "hostile",
          sequence: 1,
          type: "assistant",
          text: '<img src=x onerror="alert(1)"><script>bad()</script>',
        },
      ]),
    );
    state = reduceGuiState(state, {
      type: "set-draft",
      value: "</textarea><svg onload=alert(1)>",
    });
    const html = serializeGuiViewForTest(buildGuiView(state));

    expect(html).toContain(
      "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;",
    );
    expect(html).toContain("&lt;script&gt;bad()&lt;/script&gt;");
    expect(html).toContain(
      "&lt;/textarea&gt;&lt;svg onload=alert(1)&gt;",
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<svg");
  });

  it("keeps drafts and host-only notices isolated when switching projects", async () => {
    let state = await fixtureState();
    state = reduceGuiState(state, {
      type: "set-draft",
      value: "alpha-only draft",
    });
    state = reduceGuiState(state, { type: "request-send" });
    state = reduceGuiState(state, {
      type: "select-project",
      projectId: "project-beta",
    });

    expect(getSelectedProject(state).draft).toBe("");
    expect(getSelectedProject(state).notice).toBeUndefined();

    state = reduceGuiState(state, {
      type: "set-draft",
      value: "beta-only draft",
    });
    state = reduceGuiState(state, {
      type: "select-project",
      projectId: "project-alpha",
    });
    expect(getSelectedProject(state).draft).toBe("alpha-only draft");
    expect(getSelectedProject(state).notice).toContain("未提交 session");
  });

  it("renders deterministic button labels and disabled states", async () => {
    let state = await fixtureState();
    let html = serializeGuiViewForTest(buildGuiView(state));
    expect(html).toContain(
      'data-focus-key="stop" disabled aria-label="停止当前任务，需要 Core host"',
    );
    expect(html).toContain(
      'data-focus-key="send" disabled aria-label="发送任务，需要 Core host"',
    );

    state = reduceGuiState(state, {
      type: "set-draft",
      value: "fixture input",
    });
    html = serializeGuiViewForTest(buildGuiView(state));
    expect(html).toContain(
      'data-focus-key="send" aria-label="发送任务，需要 Core host"',
    );

    state = reduceGuiState(state, {
      type: "select-project",
      projectId: "project-beta",
    });
    html = serializeGuiViewForTest(buildGuiView(state));
    expect(html).toContain(
      'data-focus-key="stop" aria-label="停止当前任务，需要 Core host"',
    );
    expect(html).toContain(
      'data-focus-key="send" disabled aria-label="发送任务，需要 Core host"',
    );
  });

  it("renders an explicit accessible empty state", async () => {
    const state = reduceGuiState(await fixtureState(), {
      type: "select-project",
      projectId: "project-empty",
    });
    const html = serializeGuiViewForTest(buildGuiView(state));

    expect(html).toContain("还没有 fixture event");
    expect(html).toContain('role="log"');
    expect(html).toContain('aria-live="polite"');
  });

  it("keeps the static renderer local and free of Core/tool/model imports", () => {
    const sourceDirectory = join(process.cwd(), "src", "gui-prototype");
    const sources = readdirSync(sourceDirectory)
      .filter((name) => name.endsWith(".ts"))
      .map((name) => readFileSync(join(sourceDirectory, name), "utf8"))
      .join("\n");
    const html = readFileSync(
      join(process.cwd(), "gui-prototype", "index.html"),
      "utf8",
    );

    expect(sources).not.toMatch(
      /(?:agent-loop|model-adapter|tool-registry|approval-provider|providerState)/i,
    );
    expect(sources).not.toContain("innerHTML");
    expect(html).toContain("connect-src 'self'");
    expect(html).toContain('src="./assets/app.js"');
    expect(html).not.toMatch(/https?:\/\//);
  });

  it("keeps committed browser assets in sync with TypeScript sources", () => {
    const sourceRoot = join(process.cwd(), "src");
    const sourceDirectories = [
      join(sourceRoot, "gui-prototype"),
      join(sourceRoot, "gui-approval"),
      join(sourceRoot, "gui-context"),
      join(sourceRoot, "gui-export"),
      join(sourceRoot, "gui-preferences"),
      join(sourceRoot, "gui-thread"),
    ];
    const sourcePaths = [
      ...sourceDirectories.flatMap((directory) =>
        readdirSync(directory)
          .filter((entry) => entry.endsWith(".ts"))
          .map((entry) => join(directory, entry)),
      ),
      ...[
        "replay-browser-state.ts",
        "replay-browser-view.ts",
        "replay-contract.ts",
        "replay-transport.ts",
      ].map((entry) => join(sourceRoot, "gui-replay", entry)),
      join(sourceRoot, "approval", "approval-contract.ts"),
    ].sort();
    const assetDirectory = join(process.cwd(), "gui-prototype", "assets");
    const manifest = JSON.parse(
      readFileSync(
        join(assetDirectory, "source-manifest.json"),
        "utf8",
      ),
    ) as {
      schemaVersion?: unknown;
      sources?: Record<string, string>;
      outputs?: Record<string, string>;
    };
    expect(manifest.schemaVersion).toBe(1);
    const sourceNames = sourcePaths.map((path) =>
      relative(sourceRoot, path),
    );
    expect(Object.keys(manifest.sources ?? {}).sort()).toEqual(sourceNames);
    for (const [index, name] of sourceNames.entries()) {
      const actualHash = createHash("sha256")
        .update(readFileSync(sourcePaths[index]!))
        .digest("hex");
      expect(
        manifest.sources?.[name],
        `${name} must be regenerated by npm run build:gui`,
      ).toBe(actualHash);
    }
    const outputNames = readdirSync(assetDirectory)
      .filter((entry) => entry.endsWith(".js"))
      .sort();
    expect(outputNames).toEqual(
      sourceNames
        .map((name) =>
          basename(name).replace(/\.ts$/, ".js"),
        )
        .sort(),
    );
    expect(Object.keys(manifest.outputs ?? {}).sort()).toEqual(outputNames);
    for (const name of outputNames) {
      const actualHash = createHash("sha256")
        .update(readFileSync(join(assetDirectory, name)))
        .digest("hex");
      expect(
        manifest.outputs?.[name],
        `${name} does not match the recorded build output`,
      ).toBe(actualHash);
    }
  });

  it("keeps every relative browser-module import inside the committed asset bundle", () => {
    const assetDirectory = join(process.cwd(), "gui-prototype", "assets");
    for (const name of readdirSync(assetDirectory).filter((entry) =>
      entry.endsWith(".js"),
    )) {
      const source = readFileSync(join(assetDirectory, name), "utf8");
      for (const specifier of source.matchAll(
        /from\s+["'](\.[^"']+)["']/gu,
      )) {
        const resolved = join(assetDirectory, specifier[1]!);
        expect(
          existsSync(resolved),
          `${name} imports missing browser asset ${specifier[1]}`,
        ).toBe(true);
      }
    }
  });

  it("keeps the G1B renderer bundle free of Core implementations and live-provider access", () => {
    const assetDirectory = join(process.cwd(), "gui-prototype", "assets");
    const browserBundle = readdirSync(assetDirectory)
      .filter((entry) => entry.endsWith(".js"))
      .map((entry) => readFileSync(join(assetDirectory, entry), "utf8"))
      .join("\n");

    expect(browserBundle).not.toMatch(
      /(?:ToolRegistry|AgentLoop|AnthropicCompatibleModel|@anthropic-ai|api\.minimax|ANTHROPIC_API_KEY|process\.env|node:fs|node:child_process)/u,
    );
    expect(browserBundle).not.toMatch(
      /(?:node:crypto|Buffer|session-checkpoint|file-session-checkpoint-store)/u,
    );
    expect(browserBundle).not.toContain("canonicalPath");
    expect(browserBundle).not.toContain("grant-vault-v1.json");
    expect(browserBundle).not.toMatch(
      /(?:localStorage|sessionStorage|indexedDB|rawOutput|providerState)/u,
    );
    expect(browserBundle).toContain("/api/checkpoint-replay");
    expect(browserBundle).toContain('action === "replay-list"');
    expect(browserBundle).toContain('action === "replay-open"');
    expect(browserBundle).toContain('action === "replay-filter"');
    expect(browserBundle).toContain(
      'action === "set-display-preference"',
    );
    expect(browserBundle).toContain(
      'action === "reset-display-preferences"',
    );
  });
});
