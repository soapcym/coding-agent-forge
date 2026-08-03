import {
  isSafeExtensionIdentifier,
  isSemanticVersion,
  type ExtensionManifestV1,
} from "../extensions/contracts.js";

export const HOOK_MANIFEST_SCHEMA_VERSION = 1 as const;
export const HOOK_PROJECTION_SCHEMA_VERSION = 1 as const;
export const HOOK_EVENT_SCHEMA_VERSION = 1 as const;

export const HOOK_LIMITS = {
  maxManifestBytes: 16 * 1024,
  maxSubscriptions: 10,
  maxHooks: 128,
  maxHooksPerDispatch: 32,
  maxQueuedDispatches: 32,
  maxDeliveriesPerRun: 1_024,
  maxTimeoutMs: 2_000,
} as const;

export type HookEventKind =
  | "session_started"
  | "session_ended"
  | "task_updated"
  | "plan_updated"
  | "tool_requested"
  | "tool_finished"
  | "verification_finished"
  | "mcp_lifecycle"
  | "subagent_lifecycle"
  | "task_terminal";

export type HookSource =
  | { type: "builtin"; trust: "builtin" }
  | { type: "trusted_host"; trust: "trusted_local"; sourceRef: string }
  | { type: "plugin"; trust: "builtin" | "trusted_local"; pluginRef: string };

export interface HookBudgetV1 {
  maxDeliveriesPerRun: number;
  timeoutMs: number;
}

export interface HookDeliveryContractV1 {
  mode: "read_only_observer";
  result: "ignored";
  failure: "isolated";
  ordering: "strict";
  replay: "fresh_only";
  backpressure: "skip_newest";
}

export interface HookManifestV1 {
  schemaVersion: typeof HOOK_MANIFEST_SCHEMA_VERSION;
  id: string;
  version: string;
  kind: "observer";
  source: HookSource;
  scope: "session";
  subscriptions: HookEventKind[];
  budget: HookBudgetV1;
  delivery: HookDeliveryContractV1;
}

export interface PluginHookDeclarationV1 {
  hookId: string;
  subscriptions: HookEventKind[];
  scope: "session";
  budget: HookBudgetV1;
  delivery: HookDeliveryContractV1;
}

export class HookManifestDecodeError extends Error {
  constructor(public readonly code: "HOOK_MANIFEST_INVALID") {
    super("Hook manifest is invalid.");
    this.name = "HookManifestDecodeError";
  }
}

export function decodeHookManifest(input: unknown): HookManifestV1 {
  try {
    const value = exactRecord(input, [
      "schemaVersion", "id", "version", "kind", "source", "scope",
      "subscriptions", "budget", "delivery",
    ]);
    if (value.schemaVersion !== HOOK_MANIFEST_SCHEMA_VERSION || value.kind !== "observer" || value.scope !== "session") invalid();
    const decoded: HookManifestV1 = {
      schemaVersion: HOOK_MANIFEST_SCHEMA_VERSION,
      id: identifier(value.id),
      version: semanticVersion(value.version),
      kind: "observer",
      source: decodeSource(value.source),
      scope: "session",
      subscriptions: decodeSubscriptions(value.subscriptions),
      budget: decodeBudget(value.budget),
      delivery: decodeDelivery(value.delivery),
    };
    if (byteLength(decoded) > HOOK_LIMITS.maxManifestBytes) invalid();
    return structuredClone(decoded);
  } catch (error) {
    if (error instanceof HookManifestDecodeError) throw error;
    throw new HookManifestDecodeError("HOOK_MANIFEST_INVALID");
  }
}

export function decodePluginHookDeclaration(input: unknown): PluginHookDeclarationV1 {
  try {
    const value = exactRecord(input, ["hookId", "subscriptions", "scope", "budget", "delivery"]);
    if (value.scope !== "session") invalid();
    return {
      hookId: identifier(value.hookId),
      subscriptions: decodeSubscriptions(value.subscriptions),
      scope: "session",
      budget: decodeBudget(value.budget),
      delivery: decodeDelivery(value.delivery),
    };
  } catch (error) {
    if (error instanceof HookManifestDecodeError) throw error;
    throw new HookManifestDecodeError("HOOK_MANIFEST_INVALID");
  }
}

export function hookExtensionManifest(manifest: HookManifestV1): ExtensionManifestV1 {
  return {
    schemaVersion: 1,
    id: manifest.id,
    version: manifest.version,
    kind: "hook",
    source: manifest.source.trust === "builtin"
      ? { type: "builtin", trust: "builtin" }
      : {
          type: "local",
          trust: "trusted_local",
          reference: ("sourceRef" in manifest.source ? manifest.source.sourceRef : manifest.source.pluginRef).slice(0, 64),
        },
    contributions: [{ kind: "hook", id: manifest.id }],
    capabilityRequests: [],
    configSchema: { kind: "none" },
    dependencies: [],
    compatibility: {
      coreApi: { min: "1.0.0", max: "1.0.0" },
      platforms: ["darwin", "linux", "win32"],
      architectures: ["arm64", "x64"],
    },
  };
}

const EVENTS = [
  "session_started", "session_ended", "task_updated", "plan_updated",
  "tool_requested", "tool_finished", "verification_finished",
  "mcp_lifecycle", "task_terminal",
  "subagent_lifecycle",
] as const;

function decodeSource(input: unknown): HookSource {
  const source = plainRecord(input);
  if (source.type === "builtin") {
    const value = exactRecord(input, ["type", "trust"]);
    if (value.trust !== "builtin") invalid();
    return { type: "builtin", trust: "builtin" };
  }
  if (source.type === "trusted_host") {
    const value = exactRecord(input, ["type", "trust", "sourceRef"]);
    if (value.trust !== "trusted_local") invalid();
    return { type: "trusted_host", trust: "trusted_local", sourceRef: digest(value.sourceRef) };
  }
  const value = exactRecord(input, ["type", "trust", "pluginRef"]);
  if (value.type !== "plugin" || (value.trust !== "builtin" && value.trust !== "trusted_local")) invalid();
  return { type: "plugin", trust: value.trust, pluginRef: digest(value.pluginRef) };
}

function decodeSubscriptions(input: unknown): HookEventKind[] {
  const values = denseArray(input, HOOK_LIMITS.maxSubscriptions).map((value) => enumeration(value, EVENTS));
  if (values.length === 0 || new Set(values).size !== values.length) invalid();
  return values;
}

function decodeBudget(input: unknown): HookBudgetV1 {
  const value = exactRecord(input, ["maxDeliveriesPerRun", "timeoutMs"]);
  return {
    maxDeliveriesPerRun: boundedInteger(value.maxDeliveriesPerRun, 1, HOOK_LIMITS.maxDeliveriesPerRun),
    timeoutMs: boundedInteger(value.timeoutMs, 1, HOOK_LIMITS.maxTimeoutMs),
  };
}

function decodeDelivery(input: unknown): HookDeliveryContractV1 {
  const value = exactRecord(input, ["mode", "result", "failure", "ordering", "replay", "backpressure"]);
  if (value.mode !== "read_only_observer" || value.result !== "ignored" || value.failure !== "isolated" ||
      value.ordering !== "strict" || value.replay !== "fresh_only" || value.backpressure !== "skip_newest") invalid();
  return {
    mode: "read_only_observer", result: "ignored", failure: "isolated",
    ordering: "strict", replay: "fresh_only", backpressure: "skip_newest",
  };
}

function exactRecord(input: unknown, keys: readonly string[]): Record<string, unknown> {
  const value = plainRecord(input);
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) invalid();
  return value;
}

function plainRecord(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) invalid();
  if (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null) invalid();
  if (Object.getOwnPropertySymbols(input).length !== 0 || Object.values(Object.getOwnPropertyDescriptors(input)).some((descriptor) => descriptor.get || descriptor.set || !descriptor.enumerable)) invalid();
  return input as Record<string, unknown>;
}

function denseArray(input: unknown, maximum: number): unknown[] {
  if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype || input.length > maximum || Object.keys(input).length !== input.length || Object.getOwnPropertySymbols(input).length !== 0) invalid();
  for (let index = 0; index < input.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(input, String(index));
    if (!descriptor || descriptor.get || descriptor.set || !descriptor.enumerable) invalid();
  }
  return input;
}

function identifier(value: unknown): string { if (!isSafeExtensionIdentifier(value)) invalid(); return value; }
function semanticVersion(value: unknown): string { if (!isSemanticVersion(value)) invalid(); return value; }
function digest(value: unknown): string { if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) invalid(); return value; }
function boundedInteger(value: unknown, min: number, max: number): number { if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) invalid(); return Number(value); }
function enumeration<const T extends readonly string[]>(value: unknown, allowed: T): T[number] { if (typeof value !== "string" || !allowed.includes(value as T[number])) invalid(); return value as T[number]; }
function byteLength(value: unknown): number { return new TextEncoder().encode(JSON.stringify(value)).byteLength; }
function invalid(): never { throw new HookManifestDecodeError("HOOK_MANIFEST_INVALID"); }
