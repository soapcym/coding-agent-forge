import {
  HOOK_LIMITS,
  HOOK_PROJECTION_SCHEMA_VERSION,
  type HookEventKind,
  type HookManifestV1,
} from "./contracts.js";

export interface HookProjectionEntry {
  hookRef: string;
  source: HookManifestV1["source"]["type"];
  trust: HookManifestV1["source"]["trust"];
  scope: "session";
  subscriptions: HookEventKind[];
  observerBound: boolean;
  deliveryCount: number;
  deliveryBudget: number;
  timeoutMs: number;
}

export interface HookProjection {
  schemaVersion: typeof HOOK_PROJECTION_SCHEMA_VERSION;
  trusted: boolean;
  registeredCount: number;
  observerCount: number;
  entries: HookProjectionEntry[];
}

export function decodeHookProjection(input: unknown): HookProjection {
  const value = exactRecord(input, ["schemaVersion", "trusted", "registeredCount", "observerCount", "entries"]);
  if (value.schemaVersion !== HOOK_PROJECTION_SCHEMA_VERSION || typeof value.trusted !== "boolean") invalid();
  const entries = denseArray(value.entries, HOOK_LIMITS.maxHooks).map((entryInput) => {
    const entry = exactRecord(entryInput, [
      "hookRef", "source", "trust", "scope", "subscriptions", "observerBound",
      "deliveryCount", "deliveryBudget", "timeoutMs",
    ]);
    const source = enumeration(entry.source, ["builtin", "trusted_host", "plugin"] as const);
    const trust = enumeration(entry.trust, ["builtin", "trusted_local"] as const);
    if ((source === "builtin") !== (trust === "builtin") && source !== "plugin") invalid();
    const subscriptions = denseArray(entry.subscriptions, HOOK_LIMITS.maxSubscriptions).map((event) => enumeration(event, [
      "session_started", "session_ended", "task_updated", "plan_updated", "tool_requested",
      "tool_finished", "verification_finished", "mcp_lifecycle", "task_terminal",
      "subagent_lifecycle",
    ] as const));
    if (subscriptions.length === 0 || new Set(subscriptions).size !== subscriptions.length) invalid();
    const deliveryCount = count(entry.deliveryCount, HOOK_LIMITS.maxDeliveriesPerRun);
    const deliveryBudget = count(entry.deliveryBudget, HOOK_LIMITS.maxDeliveriesPerRun, 1);
    if (deliveryCount > deliveryBudget) invalid();
    return {
      hookRef: digest(entry.hookRef), source, trust,
      scope: literal(entry.scope, "session"), subscriptions,
      observerBound: booleanValue(entry.observerBound), deliveryCount, deliveryBudget,
      timeoutMs: count(entry.timeoutMs, HOOK_LIMITS.maxTimeoutMs, 1),
    };
  });
  if (new Set(entries.map((entry) => entry.hookRef)).size !== entries.length ||
      entries.length !== count(value.registeredCount, HOOK_LIMITS.maxHooks) ||
      entries.filter((entry) => entry.observerBound).length !== count(value.observerCount, HOOK_LIMITS.maxHooks)) invalid();
  return {
    schemaVersion: HOOK_PROJECTION_SCHEMA_VERSION,
    trusted: value.trusted,
    registeredCount: entries.length,
    observerCount: entries.filter((entry) => entry.observerBound).length,
    entries,
  };
}

export function projectGuiHookProjection(input: HookProjection): HookProjection { return decodeHookProjection(structuredClone(input)); }
export function formatTuiHookProjection(input: HookProjection): string { return JSON.stringify(decodeHookProjection(input)); }

function exactRecord(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input) || Object.getPrototypeOf(input) !== Object.prototype) invalid();
  const value = input as Record<string, unknown>;
  if (Object.getOwnPropertySymbols(value).length !== 0 || Object.values(Object.getOwnPropertyDescriptors(value)).some((descriptor) => descriptor.get || descriptor.set || !descriptor.enumerable)) invalid();
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) invalid();
  return value;
}
function denseArray(value: unknown, max: number): unknown[] { if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > max || Object.keys(value).length !== value.length) invalid(); return value; }
function enumeration<const T extends readonly string[]>(value: unknown, allowed: T): T[number] { if (typeof value !== "string" || !allowed.includes(value as T[number])) invalid(); return value as T[number]; }
function digest(value: unknown): string { if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) invalid(); return value; }
function count(value: unknown, maximum: number, minimum = 0): number { if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum) invalid(); return Number(value); }
function booleanValue(value: unknown): boolean { if (typeof value !== "boolean") invalid(); return value; }
function literal<const T extends string>(value: unknown, expected: T): T { if (value !== expected) invalid(); return expected; }
function invalid(): never { throw new Error("Hook projection is invalid."); }
