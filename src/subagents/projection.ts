import type { SubagentFailureCategory, SubagentRole, SubagentState } from "./contracts.js";

export const SUBAGENT_PROJECTION_SCHEMA_VERSION = 1 as const;
const MAX_TASKS = 8;
const MAX_EVIDENCE = 32;

export interface SubagentProjectionEntry {
  taskRef: string;
  parentStepRef: string;
  role: SubagentRole;
  state: SubagentState;
  failureCategory: SubagentFailureCategory;
  evidenceCount: number;
  generation: number;
}

export interface SubagentProjection {
  schemaVersion: typeof SUBAGENT_PROJECTION_SCHEMA_VERSION;
  generation: number;
  totalCount: number;
  activeCount: number;
  completedCount: number;
  failedCount: number;
  blockedCount: number;
  cancelledCount: number;
  maxConcurrent: 1;
  entries: SubagentProjectionEntry[];
}

export function decodeSubagentProjection(input: unknown): SubagentProjection {
  const value = exactRecord(input, ["schemaVersion", "generation", "totalCount", "activeCount", "completedCount", "failedCount", "blockedCount", "cancelledCount", "maxConcurrent", "entries"]);
  if (value.schemaVersion !== SUBAGENT_PROJECTION_SCHEMA_VERSION || value.maxConcurrent !== 1) invalid();
  const entries = denseArray(value.entries, MAX_TASKS).map((inputEntry) => {
    const entry = exactRecord(inputEntry, ["taskRef", "parentStepRef", "role", "state", "failureCategory", "evidenceCount", "generation"]);
    return {
      taskRef: digest(entry.taskRef),
      parentStepRef: digest(entry.parentStepRef),
      role: enumeration(entry.role, ROLES),
      state: enumeration(entry.state, STATES),
      failureCategory: enumeration(entry.failureCategory, FAILURES),
      evidenceCount: count(entry.evidenceCount, MAX_EVIDENCE),
      generation: count(entry.generation, 1_000_000),
    };
  });
  if (new Set(entries.map((entry) => entry.taskRef)).size !== entries.length) invalid();
  const activeCount = entries.filter((entry) => ["running", "awaiting_approval", "verifying"].includes(entry.state)).length;
  const completedCount = entries.filter((entry) => entry.state === "completed").length;
  const failedCount = entries.filter((entry) => entry.state === "failed").length;
  const blockedCount = entries.filter((entry) => entry.state === "blocked").length;
  const cancelledCount = entries.filter((entry) => entry.state === "cancelled").length;
  if (entries.length !== count(value.totalCount, MAX_TASKS) || activeCount !== count(value.activeCount, 1) ||
      completedCount !== count(value.completedCount, MAX_TASKS) || failedCount !== count(value.failedCount, MAX_TASKS) ||
      blockedCount !== count(value.blockedCount, MAX_TASKS) || cancelledCount !== count(value.cancelledCount, MAX_TASKS)) invalid();
  return {
    schemaVersion: SUBAGENT_PROJECTION_SCHEMA_VERSION,
    generation: count(value.generation, 1_000_000),
    totalCount: entries.length,
    activeCount,
    completedCount,
    failedCount,
    blockedCount,
    cancelledCount,
    maxConcurrent: 1,
    entries,
  };
}

export function projectGuiSubagentProjection(input: SubagentProjection): SubagentProjection { return decodeSubagentProjection(structuredClone(input)); }
export function formatTuiSubagentProjection(input: SubagentProjection): string { return JSON.stringify(decodeSubagentProjection(input)); }

const ROLES = ["research", "implement", "review", "verify"] as const;
const STATES = ["created", "queued", "running", "awaiting_approval", "verifying", "completed", "failed", "cancelled", "blocked"] as const;
const FAILURES = ["none", "approval", "budget", "cancelled", "contract", "context", "loop", "plugin_disabled", "policy", "runtime", "timeout", "validation", "verification"] as const;
function exactRecord(input: unknown, keys: readonly string[]): Record<string, unknown> { if (typeof input !== "object" || input === null || Array.isArray(input) || Object.getPrototypeOf(input) !== Object.prototype) invalid(); const value = input as Record<string, unknown>; if (Object.getOwnPropertySymbols(value).length !== 0 || Object.values(Object.getOwnPropertyDescriptors(value)).some((descriptor) => descriptor.get || descriptor.set || !descriptor.enumerable) || Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) invalid(); return value; }
function denseArray(value: unknown, maximum: number): unknown[] { if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > maximum || Object.keys(value).length !== value.length || Object.getOwnPropertySymbols(value).length !== 0) invalid(); return value; }
function digest(value: unknown): string { if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) invalid(); return value; }
function count(value: unknown, maximum: number): number { if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > maximum) invalid(); return Number(value); }
function enumeration<const T extends readonly string[]>(value: unknown, allowed: T): T[number] { if (typeof value !== "string" || !allowed.includes(value as T[number])) invalid(); return value as T[number]; }
function invalid(): never { throw new Error("Sub-Agent projection is invalid."); }
