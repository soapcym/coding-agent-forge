import { createHash } from "node:crypto";

import type { PlanToolCategory } from "../planning/contracts.js";
import type { ExtensionManifestV1 } from "../extensions/contracts.js";

export const SUBAGENT_SCHEMA_VERSION = 1 as const;

export const SUBAGENT_LIMITS = {
  maxTasksPerRun: 8,
  maxConcurrent: 1,
  maxObjectiveBytes: 4 * 1024,
  maxScopeItems: 16,
  maxScopeItemBytes: 512,
  minContextBytes: 512,
  maxContextBytes: 16 * 1024,
  maxStepsPerTask: 32,
  maxTotalSteps: 128,
  minTimeBudgetMs: 1,
  maxTimeBudgetMs: 30_000,
  maxTotalTimeBudgetMs: 120_000,
  maxResultBytes: 16 * 1024,
  maxSummaryItems: 24,
  maxSummaryItemBytes: 512,
  maxEvidence: 32,
  maxPluginRoleMetadata: 16,
} as const;

export type SubagentRole = "research" | "implement" | "review" | "verify";
export type SubagentState =
  | "created"
  | "queued"
  | "running"
  | "awaiting_approval"
  | "verifying"
  | "completed"
  | "failed"
  | "cancelled"
  | "blocked";
export type SubagentFailureCategory =
  | "none"
  | "approval"
  | "budget"
  | "cancelled"
  | "contract"
  | "context"
  | "loop"
  | "plugin_disabled"
  | "policy"
  | "runtime"
  | "timeout"
  | "validation"
  | "verification";

export interface SubagentTaskContractV1 {
  schemaVersion: typeof SUBAGENT_SCHEMA_VERSION;
  taskId: string;
  role: SubagentRole;
  roleBinding:
    | { source: "core" }
    | { source: "plugin_metadata"; roleRef: string };
  objective: string;
  scope: { kind: "parent_plan_step"; boundaries: string[] };
  allowedToolCategories: PlanToolCategory[];
  contextBudgetBytes: number;
  stepBudget: number;
  timeBudgetMs: number;
  cancelRef: string;
  deadline: string;
  expectedVerification: {
    required: boolean;
    gateKinds: Array<"focused" | "full">;
  };
  resultSchema: {
    kind: "structured_summary_v1";
    maxSummaryBytes: number;
    evidenceRequired: boolean;
  };
  parent: {
    runRef: string;
    planId: string;
    planRevision: number;
    stepId: string;
    workspaceRevision: number;
  };
  delegationDepth: 1;
  workspaceMode: "isolated_child";
}

export interface PluginSubagentRoleDeclarationV1 {
  role: SubagentRole;
  roleRef: string;
}

export interface SubagentResultV1 {
  schemaVersion: typeof SUBAGENT_SCHEMA_VERSION;
  taskId: string;
  role: SubagentRole;
  outcome: "succeeded" | "failed" | "blocked" | "cancelled";
  stepsUsed: number;
  summary: {
    disposition: "ready" | "changes_proposed" | "issues_found" | "verified" | "inconclusive";
    findings: Array<{ category: "fact" | "change" | "risk" | "verification"; statement: string }>;
  };
  evidence: Array<{
    evidenceRef: string;
    kind: "context" | "plan" | "tool" | "verification";
    fresh: boolean;
    parentOwned: boolean;
  }>;
}

export class SubagentContractError extends Error {
  constructor(public readonly code: "SUBAGENT_CONTRACT_INVALID" | "SUBAGENT_RESULT_INVALID") {
    super("Sub-Agent contract was rejected.");
    this.name = "SubagentContractError";
  }
}

export function decodeSubagentTaskContract(input: unknown): SubagentTaskContractV1 {
  try {
    const value = exactRecord(input, [
      "schemaVersion", "taskId", "role", "roleBinding", "objective", "scope",
      "allowedToolCategories", "contextBudgetBytes", "stepBudget", "timeBudgetMs",
      "cancelRef", "deadline", "expectedVerification", "resultSchema", "parent",
      "delegationDepth", "workspaceMode",
    ]);
    if (value.schemaVersion !== SUBAGENT_SCHEMA_VERSION || value.delegationDepth !== 1 || value.workspaceMode !== "isolated_child") invalidTask();
    const role = enumeration(value.role, ROLES, invalidTask);
    const roleBinding = decodeRoleBinding(value.roleBinding);
    const scope = exactRecord(value.scope, ["kind", "boundaries"]);
    if (scope.kind !== "parent_plan_step") invalidTask();
    const boundaries = denseArray(scope.boundaries, SUBAGENT_LIMITS.maxScopeItems, invalidTask)
      .map((item) => boundedSafeText(item, SUBAGENT_LIMITS.maxScopeItemBytes, invalidTask));
    if (boundaries.length === 0 || new Set(boundaries).size !== boundaries.length) invalidTask();
    const categories = denseArray(value.allowedToolCategories, 4, invalidTask)
      .map((item) => enumeration(item, TOOL_CATEGORIES, invalidTask));
    if (categories.length === 0 || new Set(categories).size !== categories.length || categories.includes("control")) invalidTask();
    const verification = exactRecord(value.expectedVerification, ["required", "gateKinds"]);
    if (typeof verification.required !== "boolean") invalidTask();
    const gateKinds = denseArray(verification.gateKinds, 2, invalidTask)
      .map((item) => enumeration(item, GATE_KINDS, invalidTask));
    if (new Set(gateKinds).size !== gateKinds.length || verification.required !== (gateKinds.length > 0)) invalidTask();
    const resultSchema = exactRecord(value.resultSchema, ["kind", "maxSummaryBytes", "evidenceRequired"]);
    if (resultSchema.kind !== "structured_summary_v1" || typeof resultSchema.evidenceRequired !== "boolean") invalidTask();
    const parent = exactRecord(value.parent, ["runRef", "planId", "planRevision", "stepId", "workspaceRevision"]);
    const decoded: SubagentTaskContractV1 = {
      schemaVersion: SUBAGENT_SCHEMA_VERSION,
      taskId: identifier(value.taskId, invalidTask),
      role,
      roleBinding,
      objective: boundedSafeText(value.objective, SUBAGENT_LIMITS.maxObjectiveBytes, invalidTask),
      scope: { kind: "parent_plan_step", boundaries },
      allowedToolCategories: categories,
      contextBudgetBytes: boundedInteger(value.contextBudgetBytes, SUBAGENT_LIMITS.minContextBytes, SUBAGENT_LIMITS.maxContextBytes, invalidTask),
      stepBudget: boundedInteger(value.stepBudget, 1, SUBAGENT_LIMITS.maxStepsPerTask, invalidTask),
      timeBudgetMs: boundedInteger(value.timeBudgetMs, SUBAGENT_LIMITS.minTimeBudgetMs, SUBAGENT_LIMITS.maxTimeBudgetMs, invalidTask),
      cancelRef: digest(value.cancelRef, invalidTask),
      deadline: timestamp(value.deadline, invalidTask),
      expectedVerification: { required: verification.required, gateKinds },
      resultSchema: {
        kind: "structured_summary_v1",
        maxSummaryBytes: boundedInteger(resultSchema.maxSummaryBytes, 1, SUBAGENT_LIMITS.maxResultBytes, invalidTask),
        evidenceRequired: resultSchema.evidenceRequired,
      },
      parent: {
        runRef: identifier(parent.runRef, invalidTask),
        planId: identifier(parent.planId, invalidTask),
        planRevision: boundedInteger(parent.planRevision, 1, 1_000_000, invalidTask),
        stepId: identifier(parent.stepId, invalidTask),
        workspaceRevision: boundedInteger(parent.workspaceRevision, 0, 1_000_000, invalidTask),
      },
      delegationDepth: 1,
      workspaceMode: "isolated_child",
    };
    if (byteLength(decoded) > SUBAGENT_LIMITS.maxResultBytes) invalidTask();
    return structuredClone(decoded);
  } catch (error) {
    if (error instanceof SubagentContractError) throw error;
    throw new SubagentContractError("SUBAGENT_CONTRACT_INVALID");
  }
}

export function decodeSubagentResult(input: unknown): SubagentResultV1 {
  try {
    const value = exactRecord(input, ["schemaVersion", "taskId", "role", "outcome", "stepsUsed", "summary", "evidence"], invalidResult);
    if (value.schemaVersion !== SUBAGENT_SCHEMA_VERSION) invalidResult();
    const summaryValue = exactRecord(value.summary, ["disposition", "findings"], invalidResult);
    const findings = denseArray(summaryValue.findings, SUBAGENT_LIMITS.maxSummaryItems, invalidResult).map((item) => {
      const finding = exactRecord(item, ["category", "statement"], invalidResult);
      return {
        category: enumeration(finding.category, FINDING_CATEGORIES, invalidResult),
        statement: boundedSafeText(finding.statement, SUBAGENT_LIMITS.maxSummaryItemBytes, invalidResult),
      };
    });
    const evidence = denseArray(value.evidence, SUBAGENT_LIMITS.maxEvidence, invalidResult).map((item) => {
      const entry = exactRecord(item, ["evidenceRef", "kind", "fresh", "parentOwned"], invalidResult);
      if (typeof entry.fresh !== "boolean" || typeof entry.parentOwned !== "boolean") invalidResult();
      return {
        evidenceRef: digest(entry.evidenceRef, invalidResult),
        kind: enumeration(entry.kind, EVIDENCE_KINDS, invalidResult),
        fresh: entry.fresh,
        parentOwned: entry.parentOwned,
      };
    });
    if (new Set(evidence.map((item) => item.evidenceRef)).size !== evidence.length) invalidResult();
    const decoded: SubagentResultV1 = {
      schemaVersion: SUBAGENT_SCHEMA_VERSION,
      taskId: identifier(value.taskId, invalidResult),
      role: enumeration(value.role, ROLES, invalidResult),
      outcome: enumeration(value.outcome, RESULT_OUTCOMES, invalidResult),
      stepsUsed: boundedInteger(value.stepsUsed, 0, SUBAGENT_LIMITS.maxStepsPerTask, invalidResult),
      summary: {
        disposition: enumeration(summaryValue.disposition, DISPOSITIONS, invalidResult),
        findings,
      },
      evidence,
    };
    if (byteLength(decoded) > SUBAGENT_LIMITS.maxResultBytes) invalidResult();
    return structuredClone(decoded);
  } catch (error) {
    if (error instanceof SubagentContractError) throw error;
    throw new SubagentContractError("SUBAGENT_RESULT_INVALID");
  }
}

export function decodePluginSubagentRoleDeclaration(input: unknown): PluginSubagentRoleDeclarationV1 {
  try {
    const value = exactRecord(input, ["role", "roleRef"]);
    return {
      role: enumeration(value.role, ROLES, invalidTask),
      roleRef: digest(value.roleRef, invalidTask),
    };
  } catch {
    throw new SubagentContractError("SUBAGENT_CONTRACT_INVALID");
  }
}

export function subagentTaskFingerprint(contract: SubagentTaskContractV1): string {
  return createHash("sha256").update(JSON.stringify({
    role: contract.role,
    objective: contract.objective,
    scope: contract.scope,
    parent: contract.parent,
  })).digest("hex");
}

/** A26 declaration for the built-in coordinator; it requests no capability and executes no contribution code. */
export function subagentExtensionManifest(): ExtensionManifestV1 {
  return {
    schemaVersion: 1,
    id: "core.subagents",
    version: "1.0.0",
    kind: "subagent",
    source: { type: "builtin", trust: "builtin" },
    contributions: ROLES.map((role) => ({ kind: "subagent" as const, id: role })),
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

const ROLES = ["research", "implement", "review", "verify"] as const;
const TOOL_CATEGORIES = ["read", "write", "verification", "control"] as const;
const GATE_KINDS = ["focused", "full"] as const;
const RESULT_OUTCOMES = ["succeeded", "failed", "blocked", "cancelled"] as const;
const DISPOSITIONS = ["ready", "changes_proposed", "issues_found", "verified", "inconclusive"] as const;
const FINDING_CATEGORIES = ["fact", "change", "risk", "verification"] as const;
const EVIDENCE_KINDS = ["context", "plan", "tool", "verification"] as const;

function decodeRoleBinding(input: unknown): SubagentTaskContractV1["roleBinding"] {
  const value = plainRecord(input, invalidTask);
  if (value.source === "core") {
    exactRecord(input, ["source"]);
    return { source: "core" };
  }
  const plugin = exactRecord(input, ["source", "roleRef"]);
  if (plugin.source !== "plugin_metadata") invalidTask();
  return { source: "plugin_metadata", roleRef: digest(plugin.roleRef, invalidTask) };
}

function boundedSafeText(value: unknown, maximum: number, fail: () => never): string {
  if (typeof value !== "string") fail();
  const text = value.normalize("NFC").trim();
  if (!text || byteLength(text) > maximum || /\p{C}/u.test(text)) fail();
  if (/(?:\b(?:api[_ -]?key|access[_ -]?token|password|secret)\s*[:=]|-----BEGIN|file:\/\/|(?:^|\s)(?:\/Users\/|\/home\/|[A-Za-z]:\\)|(?:^|\s)[A-Za-z0-9_.-]+\/[A-Za-z0-9_.\/-]+|\.\.\/|raw (?:tool|model|provider) (?:input|output|state))/iu.test(text)) fail();
  return text;
}

function exactRecord(input: unknown, keys: readonly string[], fail: () => never = invalidTask): Record<string, unknown> {
  const value = plainRecord(input, fail);
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) fail();
  return value;
}

function plainRecord(input: unknown, fail: () => never): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) fail();
  if (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null) fail();
  if (Object.getOwnPropertySymbols(input).length !== 0 || Object.values(Object.getOwnPropertyDescriptors(input)).some((descriptor) => descriptor.get || descriptor.set || !descriptor.enumerable)) fail();
  return input as Record<string, unknown>;
}

function denseArray(input: unknown, maximum: number, fail: () => never): unknown[] {
  if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype || input.length > maximum || Object.keys(input).length !== input.length || Object.getOwnPropertySymbols(input).length !== 0) fail();
  for (let index = 0; index < input.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(input, String(index));
    if (!descriptor || descriptor.get || descriptor.set || !descriptor.enumerable) fail();
  }
  return input;
}

function identifier(value: unknown, fail: () => never): string { if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)) fail(); return value; }
function digest(value: unknown, fail: () => never): string { if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) fail(); return value; }
function timestamp(value: unknown, fail: () => never): string { if (typeof value !== "string" || Number.isNaN(Date.parse(value)) || new Date(value).toISOString() !== value) fail(); return value; }
function boundedInteger(value: unknown, minimum: number, maximum: number, fail: () => never): number { if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum) fail(); return Number(value); }
function enumeration<const T extends readonly string[]>(value: unknown, allowed: T, fail: () => never): T[number] { if (typeof value !== "string" || !allowed.includes(value as T[number])) fail(); return value as T[number]; }
function byteLength(value: unknown): number { return Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8"); }
function invalidTask(): never { throw new SubagentContractError("SUBAGENT_CONTRACT_INVALID"); }
function invalidResult(): never { throw new SubagentContractError("SUBAGENT_RESULT_INVALID"); }
