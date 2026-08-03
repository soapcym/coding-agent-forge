import { PLUGIN_PROJECTION_SCHEMA_VERSION, type PluginDependencyStatus, type PluginHealth, type PluginLifecycleState, type PluginSource, type PluginTrust } from "./contracts.js";

export interface PluginUiProjectionEntry {
  metadataRef: string;
  surface: "settings" | "inspector" | "status";
  placement: "primary" | "secondary";
  visibility: "always" | "when_enabled";
}

export interface PluginProjectionEntry {
  pluginRef: string;
  version: string;
  source: PluginSource;
  trust: PluginTrust;
  state: PluginLifecycleState;
  health: PluginHealth;
  dependencies: PluginDependencyStatus;
  skillCount: number;
  mcpServerCount: number;
  subagentRoleCount: number;
  uiMetadataCount: number;
  rollbackAvailable: boolean;
  uiMetadata: PluginUiProjectionEntry[];
}

export interface PluginProjection {
  schemaVersion: typeof PLUGIN_PROJECTION_SCHEMA_VERSION;
  installedCount: number;
  enabledCount: number;
  degradedCount: number;
  entries: PluginProjectionEntry[];
}

export function decodePluginProjection(input: unknown): PluginProjection {
  const value = exactRecord(input, ["schemaVersion", "installedCount", "enabledCount", "degradedCount", "entries"]);
  if (value.schemaVersion !== PLUGIN_PROJECTION_SCHEMA_VERSION) invalid();
  const entries = denseArray(value.entries, 64).map((entryValue) => {
    const entry = exactRecord(entryValue, [
      "pluginRef", "version", "source", "trust", "state", "health", "dependencies",
      "skillCount", "mcpServerCount", "subagentRoleCount", "uiMetadataCount", "rollbackAvailable", "uiMetadata",
    ]);
    const uiMetadata = denseArray(entry.uiMetadata, 32).map((metadataValue) => {
      const metadata = exactRecord(metadataValue, ["metadataRef", "surface", "placement", "visibility"]);
      return {
        metadataRef: digest(metadata.metadataRef),
        surface: enumeration(metadata.surface, ["settings", "inspector", "status"] as const),
        placement: enumeration(metadata.placement, ["primary", "secondary"] as const),
        visibility: enumeration(metadata.visibility, ["always", "when_enabled"] as const),
      };
    });
    const decoded = {
      pluginRef: digest(entry.pluginRef),
      version: semanticVersion(entry.version),
      source: enumeration(entry.source, ["builtin", "local", "user_approved"] as const),
      trust: enumeration(entry.trust, ["builtin", "trusted_local", "explicit_user"] as const),
      state: enumeration(entry.state, ["installed", "enabled", "disabled"] as const),
      health: enumeration(entry.health, ["healthy", "degraded", "unavailable"] as const),
      dependencies: enumeration(entry.dependencies, ["resolved", "missing", "conflict"] as const),
      skillCount: count(entry.skillCount), mcpServerCount: count(entry.mcpServerCount),
      subagentRoleCount: count(entry.subagentRoleCount),
      uiMetadataCount: count(entry.uiMetadataCount), rollbackAvailable: booleanValue(entry.rollbackAvailable),
      uiMetadata,
    };
    const trustMatches = (decoded.source === "builtin" && decoded.trust === "builtin") ||
      (decoded.source === "local" && decoded.trust === "trusted_local") ||
      (decoded.source === "user_approved" && decoded.trust === "explicit_user");
    if (!trustMatches || (decoded.state === "enabled" ? uiMetadata.length !== decoded.uiMetadataCount : uiMetadata.length !== 0)) invalid();
    return decoded;
  });
  if (new Set(entries.map((entry) => entry.pluginRef)).size !== entries.length ||
      entries.reduce((count, entry) => count + (entry.state === "enabled" ? 1 : 0), 0) !== count(value.enabledCount) ||
      entries.reduce((count, entry) => count + (entry.health !== "healthy" ? 1 : 0), 0) !== count(value.degradedCount) ||
      entries.length !== count(value.installedCount)) invalid();
  return {
    schemaVersion: PLUGIN_PROJECTION_SCHEMA_VERSION,
    installedCount: count(value.installedCount), enabledCount: count(value.enabledCount), degradedCount: count(value.degradedCount), entries,
  };
}

export function projectGuiPluginProjection(value: PluginProjection): PluginProjection { return decodePluginProjection(structuredClone(value)); }
export function formatTuiPluginProjection(value: PluginProjection): string { return JSON.stringify(decodePluginProjection(value)); }

function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) invalid();
  const object = value as Record<string, unknown>;
  if (Object.getOwnPropertySymbols(object).length !== 0 || Object.values(Object.getOwnPropertyDescriptors(object)).some((descriptor) => descriptor.get || descriptor.set || !descriptor.enumerable)) invalid();
  if (Object.keys(object).length !== keys.length || keys.some((key) => !Object.hasOwn(object, key))) invalid();
  return object;
}
function denseArray(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > max || Object.keys(value).length !== value.length || Object.getOwnPropertySymbols(value).length !== 0) invalid();
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || descriptor.get || descriptor.set || !descriptor.enumerable) invalid();
  }
  return value;
}
function enumeration<const T extends readonly string[]>(value: unknown, allowed: T): T[number] { if (typeof value !== "string" || !allowed.includes(value as T[number])) invalid(); return value as T[number]; }
function digest(value: unknown): string { if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) invalid(); return value; }
function semanticVersion(value: unknown): string { if (typeof value !== "string" || value.length > 32 || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(value)) invalid(); return value; }
function count(value: unknown): number { if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > 1024) invalid(); return Number(value); }
function booleanValue(value: unknown): boolean { if (typeof value !== "boolean") invalid(); return value; }
function invalid(): never { throw new Error("Plugin projection is invalid."); }
