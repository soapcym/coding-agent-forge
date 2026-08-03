import { createHash } from "node:crypto";

import type { ProjectContextSnapshot } from "../context/project-context.js";
import type { HookEventProjection } from "../hooks/dispatcher.js";
import type { PlanProjection } from "../planning/contracts.js";
import type { SkillProjection } from "../skills/projection.js";
import { SUBAGENT_SCHEMA_VERSION, type SubagentTaskContractV1 } from "./contracts.js";

const PREPARED_CONTEXTS = new WeakSet<object>();

export interface SubagentDelegatedContextV1 {
  schemaVersion: typeof SUBAGENT_SCHEMA_VERSION;
  contextRef: string;
  parent: { runRef: string; planId: string; planRevision: number; stepRef: string };
  workingSet: {
    sourceRef: string;
    constraintCount: number;
    confirmedFactCount: number;
    readFileCount: number;
    modifiedFileCount: number;
    openItemCount: number;
    riskCount: number;
    verification: "not_required" | "pending" | "passed" | "failed" | "blocked";
    freshness: "rebuilt";
  };
  plan: {
    status: PlanProjection["status"];
    stepCount: number;
    completedCount: number;
    blockedCount: number;
    staleCount: number;
    budgetExhausted: boolean;
    step: PlanProjection["steps"][number];
  };
  skills: {
    selectedCount: number;
    instructionBytes: number;
    selections: SkillProjection["selections"];
  };
  observations: Array<{
    eventRef: string;
    correlationRef: string;
    event: HookEventProjection["event"];
    sourceSequence: number;
  }>;
  budget: { usedBytes: number; maxBytes: number; trimmed: boolean };
  authority: {
    rawChat: false;
    pathsOrContent: false;
    rawToolIo: false;
    providerState: false;
    secrets: false;
    priorGrants: false;
    childSpawn: false;
    mainWorkspaceMutation: false;
    execution: "parent_core_mediated_only";
  };
}

export function buildSubagentDelegatedContext(input: {
  contract: SubagentTaskContractV1;
  project: ProjectContextSnapshot;
  plan: PlanProjection;
  skills?: SkillProjection;
  observations?: readonly HookEventProjection[];
}): SubagentDelegatedContextV1 {
  const step = input.plan.steps.find((candidate) => candidate.stepId === input.contract.parent.stepId);
  if (!step || input.plan.planId !== input.contract.parent.planId || input.plan.revision < input.contract.parent.planRevision) {
    throw new Error("SUBAGENT_PARENT_PLAN_STALE");
  }
  const safeWorkingSet = {
    sourceRef: digest(`working-set:${input.project.workspaceId}:${input.project.capturedAt}:${input.project.budget.workingSetBytes}`),
    constraintCount: input.project.workingSet.constraints.length,
    confirmedFactCount: input.project.workingSet.confirmedFacts.length,
    readFileCount: input.project.workingSet.files.read.length,
    modifiedFileCount: input.project.workingSet.files.modified.length,
    openItemCount: input.project.workingSet.openItems.length,
    riskCount: input.project.workingSet.risks.length,
    verification: input.project.workingSet.verification.status,
    freshness: "rebuilt" as const,
  };
  const safePlan = {
    status: input.plan.status,
    stepCount: input.plan.stepCount,
    completedCount: input.plan.completedCount,
    blockedCount: input.plan.blockedCount,
    staleCount: input.plan.staleCount,
    budgetExhausted: input.plan.budget.exhausted,
    step: structuredClone(step),
  };
  const skills = {
    selectedCount: input.skills?.selectedCount ?? 0,
    instructionBytes: input.skills?.instructionBytes ?? 0,
    selections: structuredClone(input.skills?.selections ?? []),
  };
  const observations = (input.observations ?? []).slice(-16).map((event) => ({
    eventRef: assertDigest(event.eventRef),
    correlationRef: assertDigest(event.correlationRef),
    event: event.event,
    sourceSequence: safeCount(event.sourceSequence),
  }));
  let trimmed = (input.observations?.length ?? 0) > observations.length;
  const base = {
    schemaVersion: SUBAGENT_SCHEMA_VERSION,
    contextRef: "0".repeat(64),
    parent: {
      runRef: input.contract.parent.runRef,
      planId: input.contract.parent.planId,
      planRevision: input.plan.revision,
      stepRef: digest(`plan-step:${input.plan.planId}:${step.stepId}`),
    },
    workingSet: safeWorkingSet,
    plan: safePlan,
    skills,
    observations,
    budget: { usedBytes: 0, maxBytes: input.contract.contextBudgetBytes, trimmed },
    authority: {
      rawChat: false as const,
      pathsOrContent: false as const,
      rawToolIo: false as const,
      providerState: false as const,
      secrets: false as const,
      priorGrants: false as const,
      childSpawn: false as const,
      mainWorkspaceMutation: false as const,
      execution: "parent_core_mediated_only" as const,
    },
  };
  while (true) {
    base.budget.trimmed = trimmed;
    base.budget.usedBytes = 0;
    base.contextRef = digest(JSON.stringify({ ...base, contextRef: undefined, budget: { ...base.budget, usedBytes: undefined } }));
    let measuredBytes = byteLength(base);
    while (base.budget.usedBytes !== measuredBytes) {
      base.budget.usedBytes = measuredBytes;
      measuredBytes = byteLength(base);
    }
    if (measuredBytes <= input.contract.contextBudgetBytes) break;
    if (base.observations.length > 0) base.observations.shift();
    else if (base.skills.selections.length > 0) base.skills.selections.pop();
    else throw new Error("SUBAGENT_CONTEXT_BUDGET_EXCEEDED");
    trimmed = true;
  }
  const prepared = deepFreeze(structuredClone(base)) as SubagentDelegatedContextV1;
  PREPARED_CONTEXTS.add(prepared);
  return prepared;
}

export function assertPreparedSubagentContext(input: unknown): asserts input is SubagentDelegatedContextV1 {
  if (typeof input !== "object" || input === null || !PREPARED_CONTEXTS.has(input)) throw new Error("SUBAGENT_CONTEXT_INVALID");
}

function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function assertDigest(value: unknown): string { if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) throw new Error("SUBAGENT_CONTEXT_INVALID"); return value; }
function safeCount(value: unknown): number { if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > 1_000_000) throw new Error("SUBAGENT_CONTEXT_INVALID"); return Number(value); }
function byteLength(value: unknown): number { return Buffer.byteLength(JSON.stringify(value), "utf8"); }
function deepFreeze<T>(value: T): Readonly<T> { if (value && typeof value === "object") { Object.freeze(value); for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child); } return value; }
