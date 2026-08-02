export const VERIFICATION_SCHEMA_VERSION = 1 as const;

export const VERIFICATION_LIMITS = {
  maxChangedFiles: 64,
  maxGateCandidates: 2,
  maxCommandsPerGate: 3,
  maxArgumentsPerCommand: 32,
  maxArgumentBytes: 1_024,
  maxDiagnosticBytes: 4 * 1_024,
  maxResultBytes: 32 * 1_024,
  maxFingerprintFileBytes: 2 * 1_024 * 1_024,
  maxFingerprintTotalBytes: 8 * 1_024 * 1_024,
} as const;

export type VerificationTaskCategory =
  | "source_change"
  | "test_change"
  | "configuration_change"
  | "documentation_change"
  | "mixed_change"
  | "unknown";

export type VerificationChangeCategory =
  | "source"
  | "test"
  | "configuration"
  | "documentation"
  | "generated"
  | "unknown";

export interface VerificationChangeScope {
  workspaceRevision: number;
  fileCount: number;
  paths: string[];
  categories: VerificationChangeCategory[];
  unknownMutation: boolean;
  truncated: boolean;
}

export type VerificationGateKind = "focused" | "full";

export interface VerificationCommand {
  executable: string;
  argv: string[];
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
  networkAccess: "denied";
  environment: "minimal_no_secrets";
}

export interface VerificationGateCandidate {
  gateId: string;
  kind: VerificationGateKind;
  available: boolean;
  selected: boolean;
  required: boolean;
  reasonCodes: string[];
  risk: {
    level: "low" | "moderate" | "high";
    cost: "small" | "bounded" | "expensive";
    approval: {
      required: boolean;
      reason: "executes_project_code";
    };
  };
  commands: VerificationCommand[];
}

export type VerificationSelectionStatus =
  | "not_required"
  | "ready"
  | "no_reliable_gate"
  | "needs_user_decision";

export interface VerificationPlan {
  schemaVersion: typeof VERIFICATION_SCHEMA_VERSION;
  planId: string;
  planDigest: string;
  createdAt: string;
  taskCategory: VerificationTaskCategory;
  changeScope: VerificationChangeScope;
  candidates: VerificationGateCandidate[];
  selection: {
    status: VerificationSelectionStatus;
    reasonCodes: string[];
  };
  freshness: {
    workspaceRevision: number;
    changeSetDigest: string;
    capturedAt: string;
  };
}

export type VerificationResultStatus =
  | "passed"
  | "failed"
  | "timed_out"
  | "cancelled"
  | "skipped";

export type VerificationResultReason =
  | "all_commands_passed"
  | "non_zero_exit"
  | "command_timed_out"
  | "command_cancelled"
  | "command_start_failed"
  | "stale_plan"
  | "workspace_changed"
  | "approval_denied"
  | "isolation_unavailable"
  | "gate_not_selected";

export interface VerificationCommandSummary {
  index: number;
  status: Exclude<VerificationResultStatus, "skipped">;
  exitCode: number | null;
  durationMs: number;
  stdoutBytes: number;
  stderrBytes: number;
  outputTruncated: boolean;
  diagnostic?: string;
  diagnosticTruncated: boolean;
  diagnosticRedacted: boolean;
}

export interface VerificationResult {
  schemaVersion: typeof VERIFICATION_SCHEMA_VERSION;
  resultId: string;
  planId: string;
  planDigest: string;
  gateId: string;
  status: VerificationResultStatus;
  reason: VerificationResultReason;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  commands: VerificationCommandSummary[];
  freshness: {
    workspaceRevision: number;
    changeSetDigest: string;
    fresh: boolean;
  };
}

/**
 * The only verification data allowed to cross the TUI/GUI renderer boundary.
 * Paths, cwd, argv, diagnostics, raw output, provider state, and authorization
 * objects are intentionally not representable.
 */
export interface VerificationPlanProjection {
  schemaVersion: typeof VERIFICATION_SCHEMA_VERSION;
  planId: string;
  planDigest: string;
  selectionStatus: VerificationSelectionStatus;
  workspaceRevision: number;
  changedFileCount: number;
  changeCategories: VerificationChangeCategory[];
  unknownMutation: boolean;
  requiredGates: Array<{
    gateId: string;
    kind: VerificationGateKind;
    risk: VerificationGateCandidate["risk"]["level"];
    cost: VerificationGateCandidate["risk"]["cost"];
    approvalRequired: boolean;
  }>;
  reasonCodes: string[];
  fresh: boolean;
}

export interface VerificationResultProjection {
  schemaVersion: typeof VERIFICATION_SCHEMA_VERSION;
  resultId: string;
  planId: string;
  planDigest: string;
  gateId: string;
  status: VerificationResultStatus;
  reason: VerificationResultReason;
  workspaceRevision: number;
  durationMs: number;
  commandCount: number;
  fresh: boolean;
  diagnosticAvailable: boolean;
}

export interface VerificationCompletionEvidence {
  schemaVersion: typeof VERIFICATION_SCHEMA_VERSION;
  required: boolean;
  status: "not_required" | "verified" | "blocked" | "incomplete";
  planId?: string;
  planDigest?: string;
  workspaceRevision: number;
  requiredGateIds: string[];
  passedGateIds: string[];
  reasonCode:
    | "no_workspace_change"
    | "fresh_required_gates_passed"
    | "verification_failed"
    | "verification_cancelled"
    | "verification_timed_out"
    | "verification_skipped"
    | "missing_fresh_evidence"
    | "no_reliable_gate"
    | "needs_user_decision";
}

export interface RunVerificationRequest {
  planId: string;
  planDigest: string;
  gateId: string;
  workspaceRevision: number;
}
