export const GUI_DISPLAY_PREFERENCES_SCHEMA_VERSION = 1;
export const GUI_DISPLAY_PREFERENCES_MAX_BYTES = 4 * 1024;
const UTF8_ENCODER = new TextEncoder();
const DEFAULT_GUI_DISPLAY_PREFERENCES = {
    schemaVersion: GUI_DISPLAY_PREFERENCES_SCHEMA_VERSION,
    theme: "system",
    fontScale: "default",
    panelLayout: "balanced",
};
/**
 * Return a fresh renderer-only default. This function has no storage or Core
 * side effect and cannot delete or reset a session.
 */
export function defaultGuiDisplayPreferences() {
    return { ...DEFAULT_GUI_DISPLAY_PREFERENCES };
}
/**
 * Reset only the renderer display projection. Core sessions, checkpoints,
 * provider configuration, approvals, grants, and tool policy are out of scope.
 */
export function resetGuiDisplayPreferences() {
    return defaultGuiDisplayPreferences();
}
/**
 * Apply one renderer-only display change through the same exact schema gate.
 *
 * The input may originate from a DOM data attribute, so its shape and enum are
 * treated as untrusted. Any unknown key/value resets the whole display
 * projection to the safe default and cannot affect Core state.
 */
export function applyGuiDisplayPreferenceChange(preferences, change) {
    let current;
    try {
        current = parsePreferences(preferences);
    }
    catch {
        return invalid("INVALID_VALUE", "$", "Current display preferences are invalid.");
    }
    if (!isRecord(change)) {
        return invalid("INVALID_TYPE", "$change", "Display preference change must be an object.");
    }
    let keys;
    let key;
    let value;
    try {
        keys = Object.keys(change).sort();
        key = change.key;
        value = change.value;
    }
    catch {
        return invalid("INVALID_TYPE", "$change", "Display preference change cannot be inspected.");
    }
    if (keys.length !== 2 ||
        keys[0] !== "key" ||
        keys[1] !== "value") {
        return invalid("UNKNOWN_FIELD", "$change", "Display preference change has an unsupported shape.");
    }
    let candidate;
    switch (key) {
        case "theme":
            if (typeof value !== "string" ||
                !["system", "light", "dark"].includes(value)) {
                return invalidChangeValue();
            }
            candidate = {
                ...current,
                theme: value,
            };
            break;
        case "fontScale":
            if (typeof value !== "string" ||
                !["small", "default", "large"].includes(value)) {
                return invalidChangeValue();
            }
            candidate = {
                ...current,
                fontScale: value,
            };
            break;
        case "panelLayout":
            if (typeof value !== "string" ||
                !["balanced", "focus_chat", "focus_inspector"].includes(value)) {
                return invalidChangeValue();
            }
            candidate = {
                ...current,
                panelLayout: value,
            };
            break;
        default:
            return invalid("INVALID_VALUE", "$change.key", "Display preference key is not supported.");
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
export function decodeGuiDisplayPreferencesJson(json) {
    if (typeof json !== "string") {
        return invalid("INVALID_TYPE", "$", "Display preferences must be encoded as JSON text.");
    }
    if (UTF8_ENCODER.encode(json).byteLength >
        GUI_DISPLAY_PREFERENCES_MAX_BYTES) {
        return invalid("PREFERENCES_TOO_LARGE", "$", `Display preferences exceed ${GUI_DISPLAY_PREFERENCES_MAX_BYTES} bytes.`);
    }
    let value;
    try {
        value = JSON.parse(json);
    }
    catch {
        return invalid("MALFORMED_JSON", "$", "Display preferences are not valid JSON.");
    }
    try {
        return {
            ok: true,
            preferences: parsePreferences(value),
            issues: [],
        };
    }
    catch (error) {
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
export function serializeGuiDisplayPreferences(preferences) {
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
export function projectGuiDisplayPreferences(preferences) {
    const validated = parsePreferences(preferences);
    return {
        "data-gui-theme": validated.theme,
        "data-gui-font-scale": validated.fontScale,
        "data-gui-panel-layout": validated.panelLayout,
    };
}
function parsePreferences(value) {
    if (!isRecord(value)) {
        fail("INVALID_TYPE", "$", "Display preferences must be an object.");
    }
    if (!Object.hasOwn(value, "schemaVersion")) {
        fail("MISSING_FIELD", "$.schemaVersion", "Display preferences are missing a required field.");
    }
    if (!Number.isSafeInteger(value.schemaVersion) ||
        value.schemaVersion < 1) {
        fail("INVALID_VALUE", "$.schemaVersion", "Display preference schemaVersion must be a positive integer.");
    }
    if (value.schemaVersion !==
        GUI_DISPLAY_PREFERENCES_SCHEMA_VERSION) {
        fail("UNKNOWN_SCHEMA_VERSION", "$.schemaVersion", "Display preference schema version is not supported.");
    }
    const expected = [
        "schemaVersion",
        "theme",
        "fontScale",
        "panelLayout",
    ];
    for (const key of Object.keys(value)) {
        if (!expected.includes(key)) {
            fail("UNKNOWN_FIELD", "$", "Display preferences contain an unsupported field.");
        }
    }
    for (const key of expected) {
        if (!Object.hasOwn(value, key)) {
            fail("MISSING_FIELD", `$.${key}`, "Display preferences are missing a required field.");
        }
    }
    return {
        schemaVersion: GUI_DISPLAY_PREFERENCES_SCHEMA_VERSION,
        theme: expectOneOf(value.theme, ["system", "light", "dark"], "$.theme"),
        fontScale: expectOneOf(value.fontScale, ["small", "default", "large"], "$.fontScale"),
        panelLayout: expectOneOf(value.panelLayout, ["balanced", "focus_chat", "focus_inspector"], "$.panelLayout"),
    };
}
function expectOneOf(value, allowed, path) {
    if (typeof value !== "string" || !allowed.includes(value)) {
        fail("INVALID_VALUE", path, "Display preference value is not supported.");
    }
    return value;
}
function invalid(code, path, message) {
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
function invalidChangeValue() {
    return invalid("INVALID_VALUE", "$change.value", "Display preference value is not supported.");
}
function fail(code, path, message) {
    throw new PreferenceValidationFailure({
        code,
        path,
        message,
        fallbackApplied: true,
    });
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
class PreferenceValidationFailure extends Error {
    issue;
    constructor(issue) {
        super(issue.message);
        this.issue = issue;
        this.name = "PreferenceValidationFailure";
    }
}
