import {
  MCP_LIMITS,
  MCP_PROJECTION_SCHEMA_VERSION,
  type McpProjection,
} from "./contracts.js";

export function decodeMcpProjection(input: unknown): McpProjection {
  const value = exactRecord(input, ["schemaVersion", "readyCount", "failedCount", "entries"]);
  if (value.schemaVersion !== MCP_PROJECTION_SCHEMA_VERSION || !count(value.readyCount) || !count(value.failedCount) || !Array.isArray(value.entries) || value.entries.length > MCP_LIMITS.maxServers) invalid();
  const entries = value.entries.map((entryInput) => {
    const entry = exactRecord(entryInput, [
      "serverRef", "trust", "transport", "status", "health", "failureCategory", "toolCount",
      "activeCallCount", "completedCallCount", "failedCallCount",
    ]);
    if (!digest(entry.serverRef) || !oneOf(entry.trust, ["builtin", "trusted_local"]) ||
      !oneOf(entry.transport, ["fixture", "local_stdio"]) || !oneOf(entry.status, ["declared", "connecting", "ready", "closed", "failed"]) ||
      !oneOf(entry.health, ["unknown", "healthy", "unavailable"]) ||
      !oneOf(entry.failureCategory, ["none", "disabled", "policy", "approval", "protocol", "version", "schema", "transport", "timeout", "cancelled", "output_budget", "server"]) ||
      !count(entry.toolCount) || !count(entry.activeCallCount) || !count(entry.completedCallCount) || !count(entry.failedCallCount)) invalid();
    return {
      serverRef: entry.serverRef as string,
      trust: entry.trust as McpProjection["entries"][number]["trust"],
      transport: entry.transport as McpProjection["entries"][number]["transport"],
      status: entry.status as McpProjection["entries"][number]["status"],
      health: entry.health as McpProjection["entries"][number]["health"],
      failureCategory: entry.failureCategory as McpProjection["entries"][number]["failureCategory"],
      toolCount: entry.toolCount as number,
      activeCallCount: entry.activeCallCount as number,
      completedCallCount: entry.completedCallCount as number,
      failedCallCount: entry.failedCallCount as number,
    };
  });
  if (value.readyCount !== entries.filter((entry) => entry.status === "ready").length || value.failedCount !== entries.filter((entry) => entry.status === "failed").length) invalid();
  return { schemaVersion: MCP_PROJECTION_SCHEMA_VERSION, readyCount: value.readyCount as number, failedCount: value.failedCount as number, entries };
}

export function projectGuiMcpProjection(input: McpProjection): McpProjection { return decodeMcpProjection(structuredClone(input)); }
export function formatTuiMcpProjection(input: McpProjection): string { return JSON.stringify(decodeMcpProjection(input)); }

function exactRecord(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) invalid();
  const value = input as Record<string, unknown>;
  if (Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) invalid();
  return value;
}
function count(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) >= 0; }
function digest(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function oneOf<const T extends readonly string[]>(value: unknown, options: T): value is T[number] { return typeof value === "string" && options.includes(value as T[number]); }
function invalid(): never { throw new Error("MCP projection is invalid."); }
