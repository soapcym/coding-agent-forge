export const GUI_DISPLAY_PREFERENCES_SCHEMA_VERSION = 1 as const;

export const GUI_DISPLAY_PREFERENCES_MAX_BYTES = 4 * 1024;

const UTF8_ENCODER = new TextEncoder();

export type GuiThemePreference = "system" | "light" | "dark";
export type GuiFontScalePreference = "small" | "default" | "large";
export type GuiPanelLayoutPreference =
  | "balanced"
  | "focus_chat"
  | "focus_inspector";

export interface GuiDisplayPreferencesV1 {
  schemaVersion: typeof GUI_DISPLAY_PREFERENCES_SCHEMA_VERSION;
  theme: GuiThemePreference;
  fontScale: GuiFontScalePreference;
  panelLayout: GuiPanelLayoutPreference;
}

export type GuiDisplayPreferenceIssueCode =
  | "PREFERENCES_TOO_LARGE"
  | "MALFORMED_JSON"
  | "INVALID_TYPE"
  | "UNKNOWN_FIELD"
  | "MISSING_FIELD"
  | "UNKNOWN_SCHEMA_VERSION"
  | "INVALID_VALUE";

export interface GuiDisplayPreferenceIssue {
  code: GuiDisplayPreferenceIssueCode;
  path: string;
  message: string;
  fallbackApplied: true;
}

export type GuiDisplayPreferenceDecodeResult =
  | {
      ok: true;
      preferences: GuiDisplayPreferencesV1;
      issues: [];
    }
  | {
      ok: false;
      preferences: GuiDisplayPreferencesV1;
      issues: [GuiDisplayPreferenceIssue];
    };

export interface GuiDisplayPreferenceProjection {
  "data-gui-theme": GuiThemePreference;
  "data-gui-font-scale": GuiFontScalePreference;
  "data-gui-panel-layout": GuiPanelLayoutPreference;
}

export type GuiDisplayPreferenceChange =
  | { key: "theme"; value: GuiThemePreference }
  | { key: "fontScale"; value: GuiFontScalePreference }
  | { key: "panelLayout"; value: GuiPanelLayoutPreference };

const DEFAULT_GUI_DISPLAY_PREFERENCES: GuiDisplayPreferencesV1 = {
  schemaVersion: GUI_DISPLAY_PREFERENCES_SCHEMA_VERSION,
  theme: "system",
  fontScale: "default",
  panelLayout: "balanced",
};

/**
 * Return a fresh renderer-only default. This function has no storage or Core
 * side effect and cannot delete or reset a session.
 */
export function defaultGuiDisplayPreferences(): GuiDisplayPreferencesV1 {
  return { ...DEFAULT_GUI_DISPLAY_PREFERENCES };
}

/**
 * Reset only the renderer display projection. Core sessions, checkpoints,
 * provider configuration, approvals, grants, and tool policy are out of scope.
 */
export function resetGuiDisplayPreferences(): GuiDisplayPreferencesV1 {
  return defaultGuiDisplayPreferences();
}

/**
 * Apply one renderer-only display change through the same exact schema gate.
 *
 * The input may originate from a DOM data attribute, so its shape and enum are
 * treated as untrusted. Any unknown key/value resets the whole display
 * projection to the safe default and cannot affect Core state.
 */
export function applyGuiDisplayPreferenceChange(
  preferences: GuiDisplayPreferencesV1,
  change: unknown,
): GuiDisplayPreferenceDecodeResult {
  let current: GuiDisplayPreferencesV1;
  try {
    current = parsePreferences(preferences);
  } catch {
    return invalid(
      "INVALID_VALUE",
      "$",
      "Current display preferences are invalid.",
    );
  }
  if (!isRecord(change)) {
    return invalid(
      "INVALID_TYPE",
      "$change",
      "Display preference change must be an object.",
    );
  }
  let keys: string[];
  let key: unknown;
  let value: unknown;
  try {
    keys = Object.keys(change).sort();
    key = change.key;
    value = change.value;
  } catch {
    return invalid(
      "INVALID_TYPE",
      "$change",
      "Display preference change cannot be inspected.",
    );
  }
  if (
    keys.length !== 2 ||
    keys[0] !== "key" ||
    keys[1] !== "value"
  ) {
    return invalid(
      "UNKNOWN_FIELD",
      "$change",
      "Display preference change has an unsupported shape.",
    );
  }

  let candidate: GuiDisplayPreferencesV1;
  switch (key) {
    case "theme":
      if (
        typeof value !== "string" ||
        !["system", "light", "dark"].includes(value)
      ) {
        return invalidChangeValue();
      }
      candidate = {
        ...current,
        theme: value as GuiThemePreference,
      };
      break;
    case "fontScale":
      if (
        typeof value !== "string" ||
        !["small", "default", "large"].includes(value)
      ) {
        return invalidChangeValue();
      }
      candidate = {
        ...current,
        fontScale: value as GuiFontScalePreference,
      };
      break;
    case "panelLayout":
      if (
        typeof value !== "string" ||
        !["balanced", "focus_chat", "focus_inspector"].includes(
          value,
        )
      ) {
        return invalidChangeValue();
      }
      candidate = {
        ...current,
        panelLayout: value as GuiPanelLayoutPreference,
      };
      break;
    default:
      return invalid(
        "INVALID_VALUE",
        "$change.key",
        "Display preference key is not supported.",
      );
  }

  return {
    ok: true,
    preferences: parsePreferences(candidate),
    issues: [],
  };
}

/**
 * Decode a tiny renderer-owned display preference document.
 *
 * Any malformed, unknown-version, unknown-field, missing, or invalid input
 * returns the complete safe default. The decoder never preserves a partially
 * valid value and never echoes untrusted field values into its issue.
 */
export function decodeGuiDisplayPreferencesJson(
  json: string,
): GuiDisplayPreferenceDecodeResult {
  if (typeof json !== "string") {
    return invalid(
      "INVALID_TYPE",
      "$",
      "Display preferences must be encoded as JSON text.",
    );
  }
  if (
    UTF8_ENCODER.encode(json).byteLength >
    GUI_DISPLAY_PREFERENCES_MAX_BYTES
  ) {
    return invalid(
      "PREFERENCES_TOO_LARGE",
      "$",
      `Display preferences exceed ${GUI_DISPLAY_PREFERENCES_MAX_BYTES} bytes.`,
    );
  }

  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return invalid(
      "MALFORMED_JSON",
      "$",
      "Display preferences are not valid JSON.",
    );
  }

  try {
    return {
      ok: true,
      preferences: parsePreferences(value),
      issues: [],
    };
  } catch (error) {
    if (error instanceof PreferenceValidationFailure) {
      return {
        ok: false,
        preferences: defaultGuiDisplayPreferences(),
        issues: [error.issue],
      };
    }
    throw error;
  }
}

export function serializeGuiDisplayPreferences(
  preferences: GuiDisplayPreferencesV1,
): string {
  const validated = parsePreferences(preferences);
  return JSON.stringify({
    schemaVersion: validated.schemaVersion,
    theme: validated.theme,
    fontScale: validated.fontScale,
    panelLayout: validated.panelLayout,
  });
}

/**
 * Produce only fixed enumerated attributes. No arbitrary style, class, path,
 * command, channel, or capability value can enter the projection.
 */
export function projectGuiDisplayPreferences(
  preferences: GuiDisplayPreferencesV1,
): GuiDisplayPreferenceProjection {
  const validated = parsePreferences(preferences);
  return {
    "data-gui-theme": validated.theme,
    "data-gui-font-scale": validated.fontScale,
    "data-gui-panel-layout": validated.panelLayout,
  };
}

function parsePreferences(value: unknown): GuiDisplayPreferencesV1 {
  if (!isRecord(value)) {
    fail(
      "INVALID_TYPE",
      "$",
      "Display preferences must be an object.",
    );
  }

  if (!Object.hasOwn(value, "schemaVersion")) {
    fail(
      "MISSING_FIELD",
      "$.schemaVersion",
      "Display preferences are missing a required field.",
    );
  }
  if (
    !Number.isSafeInteger(value.schemaVersion) ||
    (value.schemaVersion as number) < 1
  ) {
    fail(
      "INVALID_VALUE",
      "$.schemaVersion",
      "Display preference schemaVersion must be a positive integer.",
    );
  }
  if (
    value.schemaVersion !==
    GUI_DISPLAY_PREFERENCES_SCHEMA_VERSION
  ) {
    fail(
      "UNKNOWN_SCHEMA_VERSION",
      "$.schemaVersion",
      "Display preference schema version is not supported.",
    );
  }

  const expected = [
    "schemaVersion",
    "theme",
    "fontScale",
    "panelLayout",
  ] as const;
  for (const key of Object.keys(value)) {
    if (!(expected as readonly string[]).includes(key)) {
      fail(
        "UNKNOWN_FIELD",
        "$",
        "Display preferences contain an unsupported field.",
      );
    }
  }
  for (const key of expected) {
    if (!Object.hasOwn(value, key)) {
      fail(
        "MISSING_FIELD",
        `$.${key}`,
        "Display preferences are missing a required field.",
      );
    }
  }

  return {
    schemaVersion: GUI_DISPLAY_PREFERENCES_SCHEMA_VERSION,
    theme: expectOneOf(
      value.theme,
      ["system", "light", "dark"],
      "$.theme",
    ),
    fontScale: expectOneOf(
      value.fontScale,
      ["small", "default", "large"],
      "$.fontScale",
    ),
    panelLayout: expectOneOf(
      value.panelLayout,
      ["balanced", "focus_chat", "focus_inspector"],
      "$.panelLayout",
    ),
  };
}

function expectOneOf<const T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    fail(
      "INVALID_VALUE",
      path,
      "Display preference value is not supported.",
    );
  }
  return value as T;
}

function invalid(
  code: GuiDisplayPreferenceIssueCode,
  path: string,
  message: string,
): GuiDisplayPreferenceDecodeResult {
  return {
    ok: false,
    preferences: defaultGuiDisplayPreferences(),
    issues: [
      {
        code,
        path,
        message,
        fallbackApplied: true,
      },
    ],
  };
}

function invalidChangeValue(): GuiDisplayPreferenceDecodeResult {
  return invalid(
    "INVALID_VALUE",
    "$change.value",
    "Display preference value is not supported.",
  );
}

function fail(
  code: GuiDisplayPreferenceIssueCode,
  path: string,
  message: string,
): never {
  throw new PreferenceValidationFailure({
    code,
    path,
    message,
    fallbackApplied: true,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class PreferenceValidationFailure extends Error {
  constructor(readonly issue: GuiDisplayPreferenceIssue) {
    super(issue.message);
    this.name = "PreferenceValidationFailure";
  }
}
