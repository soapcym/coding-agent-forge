import { describe, expect, it } from "vitest";

import * as preferenceModule from "../src/gui-preferences/renderer-display-preferences.js";
import {
  GUI_DISPLAY_PREFERENCES_MAX_BYTES,
  applyGuiDisplayPreferenceChange,
  decodeGuiDisplayPreferencesJson,
  defaultGuiDisplayPreferences,
  projectGuiDisplayPreferences,
  resetGuiDisplayPreferences,
  serializeGuiDisplayPreferences,
} from "../src/gui-preferences/renderer-display-preferences.js";

describe("G5 renderer-only display preferences", () => {
  it("provides fresh safe defaults and a fixed inert projection", () => {
    const first = defaultGuiDisplayPreferences();
    const second = resetGuiDisplayPreferences();
    first.theme = "dark";

    expect(second).toEqual({
      schemaVersion: 1,
      theme: "system",
      fontScale: "default",
      panelLayout: "balanced",
    });
    expect(projectGuiDisplayPreferences(second)).toEqual({
      "data-gui-theme": "system",
      "data-gui-font-scale": "default",
      "data-gui-panel-layout": "balanced",
    });
  });

  it("strictly round-trips the exact versioned display schema", () => {
    const serialized = serializeGuiDisplayPreferences({
      schemaVersion: 1,
      theme: "dark",
      fontScale: "large",
      panelLayout: "focus_inspector",
    });

    expect(serialized).toBe(
      '{"schemaVersion":1,"theme":"dark","fontScale":"large","panelLayout":"focus_inspector"}',
    );
    expect(decodeGuiDisplayPreferencesJson(serialized)).toEqual({
      ok: true,
      preferences: {
        schemaVersion: 1,
        theme: "dark",
        fontScale: "large",
        panelLayout: "focus_inspector",
      },
      issues: [],
    });
  });

  it("applies one exact renderer-only change and fails forged DOM input to the whole default", () => {
    const current = {
      schemaVersion: 1 as const,
      theme: "dark" as const,
      fontScale: "large" as const,
      panelLayout: "focus_chat" as const,
    };
    expect(
      applyGuiDisplayPreferenceChange(current, {
        key: "theme",
        value: "light",
      }),
    ).toEqual({
      ok: true,
      preferences: {
        ...current,
        theme: "light",
      },
      issues: [],
    });

    const forged = applyGuiDisplayPreferenceChange(current, {
      key: "toolPolicy",
      value: "allow-all",
      apiKey: "sk-forged",
    });
    expect(forged).toMatchObject({
      ok: false,
      preferences: defaultGuiDisplayPreferences(),
      issues: [{ code: "UNKNOWN_FIELD", fallbackApplied: true }],
    });
    expect(JSON.stringify(forged)).not.toContain("toolPolicy");
    expect(JSON.stringify(forged)).not.toContain("sk-forged");

    const hostile = Object.defineProperties({}, {
      key: {
        enumerable: true,
        get: () => {
          throw new Error("untrusted getter");
        },
      },
      value: { enumerable: true, value: "dark" },
    });
    expect(
      applyGuiDisplayPreferenceChange(current, hostile),
    ).toMatchObject({
      ok: false,
      preferences: defaultGuiDisplayPreferences(),
      issues: [{ code: "INVALID_TYPE", fallbackApplied: true }],
    });
  });

  it.each([
    [
      '{"schemaVersion":1,"theme":"dark","fontScale":"default","panelLayout":"balanced","apiKey":"sk-test-secret"}',
      "UNKNOWN_FIELD",
      "$",
    ],
    [
      '{"schemaVersion":2,"theme":"dark","fontScale":"default","panelLayout":"balanced","futureField":"future-value"}',
      "UNKNOWN_SCHEMA_VERSION",
      "$.schemaVersion",
    ],
    [
      '{"schemaVersion":1,"theme":"dark","panelLayout":"balanced"}',
      "MISSING_FIELD",
      "$.fontScale",
    ],
    [
      '{"schemaVersion":1,"theme":"neon; background:url(https://example.invalid)","fontScale":"default","panelLayout":"balanced"}',
      "INVALID_VALUE",
      "$.theme",
    ],
  ])(
    "fails closed to the whole default for unsupported input",
    (json, code, path) => {
      const result = decodeGuiDisplayPreferencesJson(json);

      expect(result).toEqual({
        ok: false,
        preferences: defaultGuiDisplayPreferences(),
        issues: [
          expect.objectContaining({
            code,
            path,
            fallbackApplied: true,
          }),
        ],
      });
      expect(JSON.stringify(result)).not.toContain("sk-test-secret");
      expect(JSON.stringify(result)).not.toContain("example.invalid");
      expect(JSON.stringify(result)).not.toContain("futureField");
    },
  );

  it("does not echo an untrusted unknown field name", () => {
    const result = decodeGuiDisplayPreferencesJson(
      '{"schemaVersion":1,"theme":"system","fontScale":"default","panelLayout":"balanced","sk-test-secret-as-key":true}',
    );

    expect(result).toMatchObject({
      ok: false,
      issues: [{ code: "UNKNOWN_FIELD", path: "$" }],
    });
    expect(JSON.stringify(result)).not.toContain(
      "sk-test-secret-as-key",
    );
  });

  it("rejects malformed and oversized documents before projection", () => {
    expect(decodeGuiDisplayPreferencesJson("{")).toMatchObject({
      ok: false,
      preferences: defaultGuiDisplayPreferences(),
      issues: [{ code: "MALFORMED_JSON" }],
    });
    expect(
      decodeGuiDisplayPreferencesJson(
        " ".repeat(GUI_DISPLAY_PREFERENCES_MAX_BYTES + 1),
      ),
    ).toMatchObject({
      ok: false,
      preferences: defaultGuiDisplayPreferences(),
      issues: [{ code: "PREFERENCES_TOO_LARGE" }],
    });
  });

  it("exports no storage, Core-session, provider, or authority operation", () => {
    const exports = Object.keys(preferenceModule);
    expect(exports).not.toContain("save");
    expect(exports).not.toContain("load");
    expect(exports).not.toContain("deleteSession");
    expect(exports).not.toContain("setApiKey");
    expect(exports).not.toContain("setToolPolicy");
    expect(exports).not.toContain("grant");
  });
});
