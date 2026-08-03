import type { ToolCall, ToolObservation } from "../core/types.js";
import type { VerificationCompletionEvidence } from "../verification/contracts.js";

export const PLAN_SCHEMA_VERSION = 1 as const;
export const PLAN_PROJECTION_SCHEMA_VERSION = 1 as const;
export const PLAN_PROPOSAL_TOOL_NAME = "propose_plan" as const;

export const PLAN_LIMITS = {
  maxSteps: 24,
  maxDependenciesPerStep: 12,
  maxObjectiveBytes: 4 * 1024,
  maxConditionBytes: 1024,
  maxConditionsPerStep: 12,
  maxEvidencePerStep: 24,
  maxProposals: 6,
  maxReplans: 4,
  maxNoProgressUpdates: 3,
} as const;

export type PlanStepStatus =
  | "pending"
  | "in_progress"
  | "awaiting_approval"
  | "verifying"
  | "completed"
  | "blocked"
  | "cancelled";

export type PlanStatus = "active" | "completed" | "blocked" | "cancelled";
export type PlanRiskLevel = "low" | "medium" | "high";
export type PlanToolCategory = "read" | "write" | "verification" | "control";
export type PlanBlockerCategory =
  | "approval"
  | "dependency"
  | "tool_failure"
  | "verification"
  | "context_stale"
  | "budget"
  | "invalid_proposal"
  | "cancelled";

export interface PlanEvidenceReference {
  evidenceId: string;
  kind: "tool_result" | "verification" | "context";
  digest: string;
  recordedAt: string;
  workspaceRevision: number;
  fresh: boolean;
}

export interface PlanStep {
  stepId: string;
  objective: string;
  dependsOn: string[];
  risk: { level: PlanRiskLevel; reason: string };
  allowedToolCategories: PlanToolCategory[];
  verification: { required: boolean; conditions: string[] };
  status: PlanStepStatus;
  statusReason:
    | "ready"
    | "dependency_pending"
    | "work_started"
    | "approval_required"
    | "approval_denied"
    | "tool_failed"
    | "verification_required"
    | "verification_passed"
    | "context_invalidated"
    | "completed_by_core"
    | "cancelled_by_core"
    | "budget_exhausted";
  blockerCategory?: PlanBlockerCategory;
  evidence: PlanEvidenceReference[];
  freshness: {
    status: "current" | "stale";
    workspaceRevision: number;
    reason?: "recovery" | "workspace_changed" | "context_invalidated";
  };
}

export interface Plan {
  schemaVersion: typeof PLAN_SCHEMA_VERSION;
  planId: string;
  runId: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  status: PlanStatus;
  steps: PlanStep[];
  budget: {
    proposalLimit: number;
    proposalsUsed: number;
    replanLimit: number;
    replansUsed: number;
    noProgressLimit: number;
    noProgressUpdates: number;
    exhausted: boolean;
  };
}

export interface PlanStepProposal {
  stepId: string;
  objective: string;
  dependsOn: string[];
  risk: { level: PlanRiskLevel; reason: string };
  allowedToolCategories: PlanToolCategory[];
  verification: { required: boolean; conditions: string[] };
}

export interface PlanProposal {
  schemaVersion: typeof PLAN_SCHEMA_VERSION;
  steps: PlanStepProposal[];
}

export interface PlanStepProjection {
  stepId: string;
  ordinal: number;
  status: PlanStepStatus;
  risk: PlanRiskLevel;
  toolCategories: PlanToolCategory[];
  dependencyCount: number;
  evidenceCount: number;
  verification: "not_required" | "pending" | "passed";
  freshness: "current" | "stale";
  blockerCategory?: PlanBlockerCategory;
}

export interface PlanProjection {
  schemaVersion: typeof PLAN_PROJECTION_SCHEMA_VERSION;
  planId: string;
  revision: number;
  status: PlanStatus;
  stepCount: number;
  completedCount: number;
  pendingCount: number;
  awaitingApprovalCount: number;
  verifyingCount: number;
  blockedCount: number;
  staleCount: number;
  budget: {
    proposalsRemaining: number;
    replansRemaining: number;
    noProgressRemaining: number;
    exhausted: boolean;
  };
  steps: PlanStepProjection[];
}

export type PlanCompletionDecision =
  | { action: "allow_completion"; projection: PlanProjection }
  | { action: "continue"; instruction: string; projection: PlanProjection }
  | { action: "block"; reason: PlanBlockerCategory; projection: PlanProjection };

export interface PlanBeginOptions {
  freshOnlyRecovery?: boolean;
  workspaceRevision?: number;
}

export interface PlanAuthority {
  beginRun(task: string, runId: string, options?: PlanBeginOptions): PlanProjection;
  modelContext(): string;
  proposalToolDefinition(): {
    name: typeof PLAN_PROPOSAL_TOOL_NAME;
    description: string;
    inputSchema: Record<string, unknown>;
  };
  applyProposal(input: unknown): ToolObservation;
  recordToolBatch(calls: readonly ToolCall[], observations: readonly ToolObservation[]): void;
  recordWorkspaceMutation(): void;
  recordVerification(evidence: VerificationCompletionEvidence): void;
  invalidateContext(): void;
  assessCompletion(evidence?: VerificationCompletionEvidence): PlanCompletionDecision;
  stop(reason: "cancelled" | "max_steps" | "failed"): void;
  projection(): PlanProjection;
  snapshot(): Plan;
}
