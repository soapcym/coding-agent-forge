import { createHash, randomUUID } from "node:crypto";

import type { ToolCall, ToolObservation } from "../core/types.js";
import type { ToolRuntimeDescription } from "../tools/tool.js";
import type { VerificationCompletionEvidence } from "../verification/contracts.js";
import type { VerificationAuthority } from "../verification/authority.js";
import type { ToolRegistry } from "../tools/tool-registry.js";
import {
  PLAN_LIMITS,
  PLAN_PROJECTION_SCHEMA_VERSION,
  PLAN_PROPOSAL_TOOL_NAME,
  PLAN_SCHEMA_VERSION,
  type Plan,
  type PlanAuthority,
  type PlanBeginOptions,
  type PlanBlockerCategory,
  type PlanCompletionDecision,
  type PlanEvidenceReference,
  type PlanProjection,
  type PlanProposal,
  type PlanRiskLevel,
  type PlanStep,
  type PlanStepProposal,
  type PlanStepStatus,
  type PlanToolCategory,
} from "./contracts.js";

export interface PlanCoordinatorOptions {
  toolDescriptions: () => ToolRuntimeDescription[];
  nowFactory?: () => Date;
  planIdFactory?: () => string;
  evidenceIdFactory?: () => string;
  workspaceRevision?: () => number;
  maxProposals?: number;
  maxReplans?: number;
  maxNoProgressUpdates?: number;
}

export function createPlanCoordinator(
  tools: ToolRegistry,
  verification?: VerificationAuthority,
): PlanCoordinator {
  return new PlanCoordinator({
    toolDescriptions: () => tools.descriptions(),
    ...(verification ? { workspaceRevision: () => verification.revision } : {}),
  });
}

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const TOOL_CATEGORIES = new Set<PlanToolCategory>(["read", "write", "verification", "control"]);
const RISK_LEVELS = new Set<PlanRiskLevel>(["low", "medium", "high"]);
const APPROVAL_WAIT = new Set(["APPROVAL_REQUIRED", "APPROVAL_TIMEOUT"]);
const APPROVAL_DENIED = new Set([
  "APPROVAL_DENIED", "APPROVAL_CANCELLED", "APPROVAL_FAILED", "APPROVAL_STALE", "PERMISSION_DENIED",
]);

export class PlanCoordinator implements PlanAuthority {
  private current?: Plan;
  private readonly nowFactory: () => Date;
  private readonly planIdFactory: () => string;
  private readonly evidenceIdFactory: () => string;
  private verification?: VerificationCompletionEvidence;

  constructor(private readonly options: PlanCoordinatorOptions) {
    this.nowFactory = options.nowFactory ?? (() => new Date());
    this.planIdFactory = options.planIdFactory ?? (() => `plan-${randomUUID()}`);
    this.evidenceIdFactory = options.evidenceIdFactory ?? (() => `evidence-${randomUUID()}`);
  }

  beginRun(task: string, runId: string, options: PlanBeginOptions = {}): PlanProjection {
    assertIdentifier(runId, "runId");
    const now = this.now();
    const workspaceRevision = options.workspaceRevision ?? this.workspaceRevision();
    const prior = options.freshOnlyRecovery ? this.current : undefined;
    const steps = prior
      ? prior.steps.map((step) => ({
          ...structuredClone(step),
          status: "pending" as const,
          statusReason: "context_invalidated" as const,
          blockerCategory: "context_stale" as const,
          evidence: [],
          freshness: { status: "stale" as const, workspaceRevision, reason: "recovery" as const },
        }))
      : [bootstrapStep(task, workspaceRevision)];
    this.current = {
      schemaVersion: PLAN_SCHEMA_VERSION,
      planId: this.planIdFactory(),
      runId,
      revision: 1,
      createdAt: now,
      updatedAt: now,
      status: "active",
      steps,
      budget: {
        proposalLimit: positiveLimit(this.options.maxProposals, PLAN_LIMITS.maxProposals),
        proposalsUsed: 0,
        replanLimit: positiveLimit(this.options.maxReplans, PLAN_LIMITS.maxReplans),
        replansUsed: 0,
        noProgressLimit: positiveLimit(this.options.maxNoProgressUpdates, PLAN_LIMITS.maxNoProgressUpdates),
        noProgressUpdates: 0,
        exhausted: false,
      },
    };
    this.verification = undefined;
    this.refreshRunnableSteps();
    return this.projection();
  }

  proposalToolDefinition() {
    return {
      name: PLAN_PROPOSAL_TOOL_NAME,
      description: "Propose or locally revise a bounded task plan. Core validates the DAG and owns every status, evidence, approval, verification, and completion transition.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["schemaVersion", "steps"],
        properties: {
          schemaVersion: { const: PLAN_SCHEMA_VERSION },
          steps: { type: "array", minItems: 1, maxItems: PLAN_LIMITS.maxSteps },
        },
      },
    } as const;
  }

  applyProposal(input: unknown): ToolObservation {
    const plan = this.requirePlan();
    const call = { toolCallId: "plan-proposal", toolName: PLAN_PROPOSAL_TOOL_NAME } as const;
    if (plan.budget.exhausted || plan.budget.proposalsUsed >= plan.budget.proposalLimit) {
      this.exhaustBudget();
      return { ...call, ok: false, output: "", errorCode: "PLAN_BUDGET_EXHAUSTED", error: "Plan proposal budget is exhausted." };
    }
    plan.budget.proposalsUsed += 1;
    try {
      const proposal = decodeProposal(input, this.availableCategories());
      const isReplan = plan.steps.some((step) => step.status !== "pending" && step.status !== "in_progress");
      if (isReplan && plan.budget.replansUsed >= plan.budget.replanLimit) {
        this.exhaustBudget();
        throw new PlanProposalError("PLAN_BUDGET_EXHAUSTED", "Plan replan budget is exhausted.");
      }
      const next = reconcileSteps(plan.steps, proposal.steps, this.workspaceRevision());
      const before = structuralDigest(plan.steps.map(projectStructure));
      const after = structuralDigest(next.map(projectStructure));
      if (before === after) plan.budget.noProgressUpdates += 1;
      else plan.budget.noProgressUpdates = 0;
      if (plan.budget.noProgressUpdates >= plan.budget.noProgressLimit) {
        this.exhaustBudget();
        throw new PlanProposalError("PLAN_LOOP_BLOCKED", "Repeated plan proposals made no progress.");
      }
      if (isReplan) plan.budget.replansUsed += 1;
      plan.steps = next;
      plan.status = "active";
      this.bump();
      this.refreshRunnableSteps();
      return { ...call, ok: true, output: JSON.stringify({ accepted: true, plan: this.projection() }) };
    } catch (error) {
      if (error instanceof PlanProposalError) {
        if (error.code !== "PLAN_BUDGET_EXHAUSTED" && error.code !== "PLAN_LOOP_BLOCKED") {
          this.markInvalidProposal();
        }
        return { ...call, ok: false, output: "", errorCode: error.code, error: error.message };
      }
      this.markInvalidProposal();
      return { ...call, ok: false, output: "", errorCode: "INVALID_PLAN_PROPOSAL", error: "Plan proposal was rejected." };
    }
  }

  recordToolBatch(calls: readonly ToolCall[], observations: readonly ToolObservation[]): void {
    const plan = this.requirePlan();
    for (const [index, call] of calls.entries()) {
      if (call.name === PLAN_PROPOSAL_TOOL_NAME) continue;
      const observation = observations[index];
      if (!observation) continue;
      const category = this.categoryFor(call.name);
      const step = firstEligibleStep(plan.steps, category);
      if (!step) {
        this.blockFirstRunnable("invalid_proposal", "tool_failed");
        continue;
      }
      if (!observation.ok) {
        if (APPROVAL_WAIT.has(observation.errorCode ?? "")) {
          transition(step, "awaiting_approval", "approval_required", "approval");
        } else if (APPROVAL_DENIED.has(observation.errorCode ?? "")) {
          transition(step, "blocked", "approval_denied", "approval");
        } else {
          transition(step, "blocked", "tool_failed", "tool_failure");
        }
        this.addEvidence(step, call, observation, "tool_result");
        this.bump();
        continue;
      }
      transition(step, category === "verification" ? "verifying" : "in_progress", category === "verification" ? "verification_required" : "work_started");
      this.addEvidence(step, call, observation, category === "verification" ? "verification" : "tool_result");
      if (!step.verification.required && category !== "write" && category !== "verification") {
        transition(step, "completed", "completed_by_core");
      }
      this.bump();
      this.refreshRunnableSteps();
    }
  }

  recordVerification(evidence: VerificationCompletionEvidence): void {
    this.verification = structuredClone(evidence);
    const plan = this.requirePlan();
    for (const step of plan.steps) {
      if (step.status !== "in_progress" && step.status !== "verifying") continue;
      if (
        !step.verification.required &&
        !(evidence.required && step.allowedToolCategories.some((category) => category === "write" || category === "verification"))
      ) continue;
      if (
        evidence.status === "verified" ||
        (evidence.status === "not_required" && !step.verification.required)
      ) {
        this.addVerificationEvidence(step, evidence);
        transition(step, "completed", "verification_passed");
        step.freshness = { status: "current", workspaceRevision: evidence.workspaceRevision };
      } else if (evidence.status === "blocked") {
        this.addVerificationEvidence(step, evidence);
        transition(step, "blocked", "tool_failed", "verification");
      } else {
        transition(step, "verifying", "verification_required", "verification");
      }
    }
    this.bump();
    this.refreshRunnableSteps();
  }

  recordWorkspaceMutation(): void {
    const plan = this.requirePlan();
    let changed = false;
    for (const step of plan.steps) {
      if (step.status !== "completed") continue;
      step.evidence = step.evidence.map((item) => ({ ...item, fresh: false }));
      step.freshness = {
        status: "stale",
        workspaceRevision: this.workspaceRevision(),
        reason: "workspace_changed",
      };
      transition(step, "pending", "context_invalidated", "context_stale");
      changed = true;
    }
    if (changed) this.bump();
  }

  invalidateContext(): void {
    const plan = this.requirePlan();
    for (const step of plan.steps) {
      if (step.status === "cancelled") continue;
      step.evidence = step.evidence.map((item) => ({ ...item, fresh: false }));
      step.freshness = { status: "stale", workspaceRevision: this.workspaceRevision(), reason: "context_invalidated" };
      transition(step, "pending", "context_invalidated", "context_stale");
    }
    this.verification = undefined;
    this.bump();
    this.refreshRunnableSteps();
  }

  assessCompletion(evidence = this.verification): PlanCompletionDecision {
    const plan = this.requirePlan();
    if (evidence) this.recordVerification(evidence);
    if (plan.budget.exhausted) return { action: "block", reason: "budget", projection: this.projection() };
    const current = plan.steps.find((step) => step.status === "in_progress");
    if (current) {
      if (current.verification.required || evidence?.required) {
        if (
          !evidence ||
          (evidence.status !== "verified" &&
            !(evidence.status === "not_required" && !current.verification.required))
        ) {
          transition(current, evidence?.status === "blocked" ? "blocked" : "verifying", "verification_required", "verification");
          this.bump();
          return evidence?.status === "blocked"
            ? { action: "block", reason: "verification", projection: this.projection() }
            : { action: "continue", instruction: "Core plan requires fresh verification evidence before this step or task can complete.", projection: this.projection() };
        }
      }
      transition(current, "completed", evidence?.required ? "verification_passed" : "completed_by_core");
      this.bump();
      this.refreshRunnableSteps();
    }
    const blocked = plan.steps.find((step) => step.status === "blocked");
    if (blocked) {
      plan.status = "blocked";
      this.bump();
      return { action: "block", reason: blocked.blockerCategory ?? "tool_failure", projection: this.projection() };
    }
    const unfinished = plan.steps.some((step) => step.status !== "completed" && step.status !== "cancelled");
    if (unfinished) return { action: "continue", instruction: "Continue with the next Core-validated plan step. Do not claim completion yet.", projection: this.projection() };
    if (plan.steps.some((step) => step.status === "cancelled")) return { action: "block", reason: "cancelled", projection: this.projection() };
    plan.status = "completed";
    this.bump();
    return { action: "allow_completion", projection: this.projection() };
  }

  stop(reason: "cancelled" | "max_steps" | "failed"): void {
    const plan = this.current;
    if (!plan || plan.status === "completed") return;
    if (reason === "cancelled") {
      for (const step of plan.steps) if (step.status !== "completed") transition(step, "cancelled", "cancelled_by_core", "cancelled");
      plan.status = "cancelled";
    } else {
      this.blockFirstRunnable(reason === "max_steps" ? "budget" : "tool_failure", reason === "max_steps" ? "budget_exhausted" : "tool_failed");
      plan.status = "blocked";
    }
    this.bump();
  }

  modelContext(): string {
    return [
      "Current Core-owned task plan projection (safe structured state; not approval or execution authority):",
      "Use propose_plan only to propose bounded objectives/dependencies/risk/tool categories/verification conditions. Never provide status or evidence; Core owns them.",
      JSON.stringify(this.projection()),
    ].join("\n");
  }

  projection(): PlanProjection {
    const plan = this.requirePlan();
    return {
      schemaVersion: PLAN_PROJECTION_SCHEMA_VERSION,
      planId: plan.planId,
      revision: plan.revision,
      status: plan.status,
      stepCount: plan.steps.length,
      completedCount: count(plan.steps, "completed"),
      pendingCount: count(plan.steps, "pending") + count(plan.steps, "in_progress"),
      awaitingApprovalCount: count(plan.steps, "awaiting_approval"),
      verifyingCount: count(plan.steps, "verifying"),
      blockedCount: count(plan.steps, "blocked"),
      staleCount: plan.steps.filter((step) => step.freshness.status === "stale").length,
      budget: {
        proposalsRemaining: Math.max(0, plan.budget.proposalLimit - plan.budget.proposalsUsed),
        replansRemaining: Math.max(0, plan.budget.replanLimit - plan.budget.replansUsed),
        noProgressRemaining: Math.max(0, plan.budget.noProgressLimit - plan.budget.noProgressUpdates),
        exhausted: plan.budget.exhausted,
      },
      steps: plan.steps.map((step, ordinal) => ({
        stepId: step.stepId,
        ordinal,
        status: step.status,
        risk: step.risk.level,
        toolCategories: [...step.allowedToolCategories],
        dependencyCount: step.dependsOn.length,
        evidenceCount: step.evidence.length,
        verification: !step.verification.required ? "not_required" : step.status === "completed" ? "passed" : "pending",
        freshness: step.freshness.status,
        ...(step.blockerCategory ? { blockerCategory: step.blockerCategory } : {}),
      })),
    };
  }

  snapshot(): Plan { return structuredClone(this.requirePlan()); }
  private requirePlan(): Plan { if (!this.current) throw new Error("Plan run has not started."); return this.current; }
  private now(): string { return this.nowFactory().toISOString(); }
  private workspaceRevision(): number { const value = this.options.workspaceRevision?.() ?? this.verification?.workspaceRevision ?? 0; return Number.isSafeInteger(value) && value >= 0 ? value : 0; }
  private bump(): void { const plan = this.requirePlan(); plan.revision += 1; plan.updatedAt = this.now(); }
  private availableCategories(): Set<PlanToolCategory> { const result = new Set<PlanToolCategory>(["control"]); for (const item of this.options.toolDescriptions()) result.add(categoryFromDescription(item)); return result; }
  private categoryFor(name: string): PlanToolCategory { const found = this.options.toolDescriptions().find((item) => item.definition.name === name); return found ? categoryFromDescription(found) : "control"; }
  private addEvidence(step: PlanStep, call: ToolCall, observation: ToolObservation, kind: PlanEvidenceReference["kind"]): void {
    const evidence: PlanEvidenceReference = { evidenceId: this.evidenceIdFactory(), kind, digest: structuralDigest({ tool: call.name, callId: call.id, ok: observation.ok, errorCode: observation.errorCode ?? null }), recordedAt: this.now(), workspaceRevision: this.workspaceRevision(), fresh: true };
    step.evidence = [...step.evidence, evidence].slice(-PLAN_LIMITS.maxEvidencePerStep);
    step.freshness = { status: "current", workspaceRevision: evidence.workspaceRevision };
  }
  private addVerificationEvidence(step: PlanStep, evidence: VerificationCompletionEvidence): void {
    const digest = structuralDigest({
      planId: evidence.planId ?? null,
      planDigest: evidence.planDigest ?? null,
      workspaceRevision: evidence.workspaceRevision,
      status: evidence.status,
      reasonCode: evidence.reasonCode,
      requiredGateIds: evidence.requiredGateIds,
      passedGateIds: evidence.passedGateIds,
    });
    if (step.evidence.some((item) => item.kind === "verification" && item.digest === digest)) return;
    const reference: PlanEvidenceReference = {
      evidenceId: this.evidenceIdFactory(),
      kind: "verification",
      digest,
      recordedAt: this.now(),
      workspaceRevision: evidence.workspaceRevision,
      fresh: evidence.status === "verified" || evidence.status === "not_required",
    };
    step.evidence = [...step.evidence, reference].slice(-PLAN_LIMITS.maxEvidencePerStep);
  }
  private refreshRunnableSteps(): void {
    const plan = this.requirePlan();
    for (const step of plan.steps) {
      if (step.status !== "pending") continue;
      const ready = step.dependsOn.every((id) => plan.steps.find((candidate) => candidate.stepId === id)?.status === "completed");
      step.statusReason = ready ? "ready" : "dependency_pending";
      if (ready && !plan.steps.some((candidate) => candidate.status === "in_progress" || candidate.status === "awaiting_approval" || candidate.status === "verifying")) transition(step, "in_progress", "work_started");
    }
  }
  private blockFirstRunnable(category: PlanBlockerCategory, reason: PlanStep["statusReason"]): void { const step = this.requirePlan().steps.find((item) => !["completed", "cancelled"].includes(item.status)); if (step) transition(step, "blocked", reason, category); }
  private exhaustBudget(): void { const plan = this.requirePlan(); plan.budget.exhausted = true; this.blockFirstRunnable("budget", "budget_exhausted"); plan.status = "blocked"; this.bump(); }
  private markInvalidProposal(): void { this.blockFirstRunnable("invalid_proposal", "tool_failed"); this.bump(); }
}

class PlanProposalError extends Error { constructor(readonly code: "INVALID_PLAN_PROPOSAL" | "PLAN_BUDGET_EXHAUSTED" | "PLAN_LOOP_BLOCKED", message: string) { super(message); } }
function positiveLimit(value: number | undefined, fallback: number): number { return Number.isSafeInteger(value) && (value ?? 0) > 0 ? value! : fallback; }
function bootstrapStep(task: string, revision: number): PlanStep { const objective = boundedText(task, PLAN_LIMITS.maxObjectiveBytes, "task"); return { stepId: "task", objective, dependsOn: [], risk: { level: "medium", reason: "Core bootstrap step; model may propose a more specific bounded plan." }, allowedToolCategories: ["read", "write", "verification", "control"], verification: { required: false, conditions: [] }, status: "pending", statusReason: "ready", evidence: [], freshness: { status: "current", workspaceRevision: revision } }; }
function decodeProposal(raw: unknown, available: Set<PlanToolCategory>): PlanProposal { if (!isRecord(raw) || raw.schemaVersion !== PLAN_SCHEMA_VERSION || !Array.isArray(raw.steps) || raw.steps.length < 1 || raw.steps.length > PLAN_LIMITS.maxSteps || Object.keys(raw).some((key) => !["schemaVersion", "steps"].includes(key))) throw new PlanProposalError("INVALID_PLAN_PROPOSAL", "Invalid plan proposal envelope."); const steps = raw.steps.map((step) => decodeStep(step, available)); const ids = new Set(steps.map((step) => step.stepId)); if (ids.size !== steps.length) throw new PlanProposalError("INVALID_PLAN_PROPOSAL", "Plan step identifiers must be unique."); for (const step of steps) for (const dependency of step.dependsOn) if (!ids.has(dependency) || dependency === step.stepId) throw new PlanProposalError("INVALID_PLAN_PROPOSAL", "Plan dependency is invalid."); assertAcyclic(steps); return { schemaVersion: PLAN_SCHEMA_VERSION, steps }; }
function decodeStep(raw: unknown, available: Set<PlanToolCategory>): PlanStepProposal { if (!isRecord(raw) || Object.keys(raw).some((key) => !["stepId", "objective", "dependsOn", "risk", "allowedToolCategories", "verification"].includes(key))) throw new PlanProposalError("INVALID_PLAN_PROPOSAL", "Plan step contains unsupported fields."); assertIdentifier(raw.stepId, "stepId"); const objective = boundedText(raw.objective, PLAN_LIMITS.maxObjectiveBytes, "objective"); if (!Array.isArray(raw.dependsOn) || raw.dependsOn.length > PLAN_LIMITS.maxDependenciesPerStep || raw.dependsOn.some((id) => typeof id !== "string" || !IDENTIFIER.test(id))) throw new PlanProposalError("INVALID_PLAN_PROPOSAL", "Invalid step dependencies."); if (!isRecord(raw.risk) || !RISK_LEVELS.has(raw.risk.level as PlanRiskLevel)) throw new PlanProposalError("INVALID_PLAN_PROPOSAL", "Invalid step risk."); const reason = boundedText(raw.risk.reason, PLAN_LIMITS.maxConditionBytes, "risk reason"); if (!Array.isArray(raw.allowedToolCategories) || raw.allowedToolCategories.length < 1) throw new PlanProposalError("INVALID_PLAN_PROPOSAL", "At least one tool category is required."); const categories = [...new Set(raw.allowedToolCategories)] as unknown[]; if (categories.some((item) => typeof item !== "string" || !TOOL_CATEGORIES.has(item as PlanToolCategory) || !available.has(item as PlanToolCategory))) throw new PlanProposalError("INVALID_PLAN_PROPOSAL", "Plan requests an unavailable tool category."); if (!isRecord(raw.verification) || typeof raw.verification.required !== "boolean" || !Array.isArray(raw.verification.conditions) || raw.verification.conditions.length > PLAN_LIMITS.maxConditionsPerStep) throw new PlanProposalError("INVALID_PLAN_PROPOSAL", "Invalid verification conditions."); const conditions = raw.verification.conditions.map((item) => boundedText(item, PLAN_LIMITS.maxConditionBytes, "verification condition")); return { stepId: raw.stepId as string, objective, dependsOn: [...raw.dependsOn] as string[], risk: { level: raw.risk.level as PlanRiskLevel, reason }, allowedToolCategories: categories as PlanToolCategory[], verification: { required: raw.verification.required, conditions } }; }
function reconcileSteps(current: PlanStep[], proposals: PlanStepProposal[], revision: number): PlanStep[] { const byId = new Map(current.map((step) => [step.stepId, step])); const proposedIds = new Set(proposals.map((step) => step.stepId)); for (const step of current) if ((step.status === "completed" || step.status === "cancelled") && !proposedIds.has(step.stepId)) throw new PlanProposalError("INVALID_PLAN_PROPOSAL", "Terminal plan history cannot be removed."); return proposals.map((proposal) => { const prior = byId.get(proposal.stepId); if (prior?.status === "completed" || prior?.status === "cancelled") { if (structuralDigest(projectStructure(prior)) !== structuralDigest(projectStructure(proposal))) throw new PlanProposalError("INVALID_PLAN_PROPOSAL", "Terminal plan history cannot be rewritten."); return structuredClone(prior); } return { ...structuredClone(proposal), status: "pending", statusReason: "ready", evidence: prior ? structuredClone(prior.evidence) : [], freshness: prior ? structuredClone(prior.freshness) : { status: "current", workspaceRevision: revision } } as PlanStep; }); }
function projectStructure(step: PlanStep | PlanStepProposal) { return { stepId: step.stepId, objective: step.objective, dependsOn: step.dependsOn, risk: step.risk, allowedToolCategories: step.allowedToolCategories, verification: step.verification }; }
function transition(step: PlanStep, status: PlanStepStatus, reason: PlanStep["statusReason"], blocker?: PlanBlockerCategory): void { const allowed: Record<PlanStepStatus, PlanStepStatus[]> = { pending: ["in_progress", "blocked", "cancelled"], in_progress: ["pending", "awaiting_approval", "verifying", "completed", "blocked", "cancelled"], awaiting_approval: ["in_progress", "blocked", "cancelled"], verifying: ["in_progress", "completed", "blocked", "cancelled"], completed: ["pending"], blocked: ["pending", "cancelled"], cancelled: [] }; if (step.status !== status && !allowed[step.status].includes(status)) throw new Error(`Illegal Core plan transition: ${step.status} -> ${status}.`); step.status = status; step.statusReason = reason; if (blocker) step.blockerCategory = blocker; else delete step.blockerCategory; }
function firstEligibleStep(steps: PlanStep[], category: PlanToolCategory): PlanStep | undefined { return steps.find((step) => ["in_progress", "awaiting_approval", "verifying"].includes(step.status) && (step.allowedToolCategories.includes(category) || (category === "verification" && step.verification.required))); }
function categoryFromDescription(item: ToolRuntimeDescription): PlanToolCategory { if (item.definition.name === PLAN_PROPOSAL_TOOL_NAME) return "control"; if (item.safety.readOnly) return "read"; return item.definition.name === "run_verification" ? "verification" : "write"; }
function count(steps: PlanStep[], status: PlanStepStatus): number { return steps.filter((step) => step.status === status).length; }
function boundedText(value: unknown, maxBytes: number, label: string): string { if (typeof value !== "string" || value.trim().length === 0 || Buffer.byteLength(value, "utf8") > maxBytes) throw new PlanProposalError("INVALID_PLAN_PROPOSAL", `Invalid ${label}.`); return value; }
function assertIdentifier(value: unknown, label: string): asserts value is string { if (typeof value !== "string" || !IDENTIFIER.test(value)) throw new PlanProposalError("INVALID_PLAN_PROPOSAL", `Invalid ${label}.`); }
function assertAcyclic(steps: PlanStepProposal[]): void { const byId = new Map(steps.map((step) => [step.stepId, step])); const visiting = new Set<string>(); const visited = new Set<string>(); const visit = (id: string) => { if (visiting.has(id)) throw new PlanProposalError("INVALID_PLAN_PROPOSAL", "Plan dependencies contain a cycle."); if (visited.has(id)) return; visiting.add(id); for (const dependency of byId.get(id)?.dependsOn ?? []) visit(dependency); visiting.delete(id); visited.add(id); }; for (const step of steps) visit(step.stepId); }
function structuralDigest(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
