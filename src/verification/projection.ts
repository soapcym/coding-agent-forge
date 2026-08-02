import type {
  VerificationPlan,
  VerificationPlanProjection,
  VerificationResult,
  VerificationResultProjection,
} from "./contracts.js";

export function projectVerificationPlan(
  plan: VerificationPlan,
  currentWorkspaceRevision = plan.freshness.workspaceRevision,
): VerificationPlanProjection {
  return {
    schemaVersion: plan.schemaVersion,
    planId: plan.planId,
    planDigest: plan.planDigest,
    selectionStatus: plan.selection.status,
    workspaceRevision: plan.freshness.workspaceRevision,
    changedFileCount: plan.changeScope.fileCount,
    changeCategories: [...plan.changeScope.categories],
    unknownMutation: plan.changeScope.unknownMutation,
    requiredGates: plan.candidates
      .filter((candidate) => candidate.selected && candidate.required)
      .map((candidate) => ({
        gateId: candidate.gateId,
        kind: candidate.kind,
        risk: candidate.risk.level,
        cost: candidate.risk.cost,
        approvalRequired: candidate.risk.approval.required,
      })),
    reasonCodes: [...plan.selection.reasonCodes],
    fresh: plan.freshness.workspaceRevision === currentWorkspaceRevision,
  };
}

export function projectVerificationResult(
  result: VerificationResult,
): VerificationResultProjection {
  return {
    schemaVersion: result.schemaVersion,
    resultId: result.resultId,
    planId: result.planId,
    planDigest: result.planDigest,
    gateId: result.gateId,
    status: result.status,
    reason: result.reason,
    workspaceRevision: result.freshness.workspaceRevision,
    durationMs: result.durationMs,
    commandCount: result.commands.length,
    fresh: result.freshness.fresh,
    diagnosticAvailable: result.commands.some(
      (command) => command.diagnostic !== undefined,
    ),
  };
}
