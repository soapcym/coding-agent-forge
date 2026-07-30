import { describe, expect, it } from "vitest";

import {
  applyGuiDisplayPreferenceChange,
  defaultGuiDisplayPreferences,
  projectGuiDisplayPreferences,
  resetGuiDisplayPreferences,
} from "../src/gui-preferences/renderer-display-preferences.js";
import type { GuiSnapshot } from "../src/gui-prototype/core-contract.js";
import { createCoreGuiState } from "../src/gui-prototype/core-state.js";
import {
  buildCoreGuiView,
  displayPreferencesPanel,
} from "../src/gui-prototype/core-view.js";
import { serializeGuiViewForTest } from "../src/gui-prototype/view.js";

const snapshot: GuiSnapshot = {
  projects: [
    {
      projectId: "project-display",
      grantId: "grant-display",
      displayName: "Display settings",
      authorization: "granted",
      selected: true,
      selectedSessionId: "session-display",
      session: { sessionId: "session-display", status: "idle" },
      sessions: [
        { sessionId: "session-display", status: "idle" },
      ],
    },
  ],
  selectedProjectId: "project-display",
};

describe("G5 in-memory display preferences browser wiring", () => {
  it("projects only fixed root attributes and declared enum controls", () => {
    const preferences = {
      schemaVersion: 1 as const,
      theme: "dark" as const,
      fontScale: "large" as const,
      panelLayout: "focus_inspector" as const,
    };
    const html = serializeGuiViewForTest(
      buildCoreGuiView(
        createCoreGuiState(snapshot),
        undefined,
        undefined,
        preferences,
      ),
    );

    expect(html).toContain('data-gui-theme="dark"');
    expect(html).toContain('data-gui-font-scale="large"');
    expect(html).toContain(
      'data-gui-panel-layout="focus_inspector"',
    );
    expect(html).toContain(
      'data-action="set-display-preference"',
    );
    expect(html).toContain(
      'data-action="reset-display-preferences"',
    );
    expect(html).toContain('aria-pressed="true"');
  });

  it("keeps reset and display changes independent from Core session state", () => {
    const core = createCoreGuiState(snapshot);
    const before = structuredClone(core);
    const changed = applyGuiDisplayPreferenceChange(
      defaultGuiDisplayPreferences(),
      { key: "panelLayout", value: "focus_chat" },
    );
    const reset = resetGuiDisplayPreferences();

    expect(changed).toMatchObject({
      ok: true,
      preferences: { panelLayout: "focus_chat" },
    });
    expect(reset).toEqual(defaultGuiDisplayPreferences());
    expect(core).toEqual(before);
  });

  it("fails unknown DOM fields and values to the complete safe display default", () => {
    for (const change of [
      { key: "theme", value: "url(https://evil.invalid)" },
      { key: "provider", value: "MiniMax" },
      { key: "theme", value: "dark", path: "/tmp/workspace" },
    ]) {
      const result = applyGuiDisplayPreferenceChange(
        {
          schemaVersion: 1,
          theme: "dark",
          fontScale: "large",
          panelLayout: "focus_inspector",
        },
        change,
      );
      expect(result.ok).toBe(false);
      expect(result.preferences).toEqual(
        defaultGuiDisplayPreferences(),
      );
      expect(JSON.stringify(result)).not.toContain("evil.invalid");
      expect(JSON.stringify(result)).not.toContain("MiniMax");
      expect(JSON.stringify(result)).not.toContain("/tmp/workspace");
    }
  });

  it("renders no storage, Core mutation, provider, or capability control", () => {
    const html = serializeGuiViewForTest(
      displayPreferencesPanel(defaultGuiDisplayPreferences()),
    );

    expect(html).not.toMatch(
      /data-action="(?:save|load|delete|resume|approve|grant|set-provider|set-tool-policy)"/u,
    );
    expect(html).not.toMatch(
      /(?:localStorage|sessionStorage|indexedDB|apiKey|providerState|workspace path)/u,
    );
    expect(html).toContain("仅影响当前 renderer 内存显示");
  });

  it("keeps the default projection deterministic and fresh", () => {
    const first = defaultGuiDisplayPreferences();
    const second = defaultGuiDisplayPreferences();
    first.theme = "dark";

    expect(second.theme).toBe("system");
    expect(projectGuiDisplayPreferences(second)).toEqual({
      "data-gui-theme": "system",
      "data-gui-font-scale": "default",
      "data-gui-panel-layout": "balanced",
    });
  });
});
