export type TuiScenarioId =
  | "session_stream"
  | "approval_and_controlled_tool"
  | "approval_denied_non_tty"
  | "cancellation_and_recovery"
  | "runner_failure"
  | "structured_json";

export interface TuiEvaluationBudget {
  maxInteractionSteps: number;
  maxEvents: number;
  maxOutputBytes: number;
  maxDurationMs: number;
}

export interface TuiScenarioObservation {
  scenarioId: TuiScenarioId;
  interactionSteps: number;
  eventTypes: string[];
  output: string;
  durationMs: number;
  facts: {
    sessionTurns?: number;
    approvalRequested?: number;
    approvalApproved?: number;
    approvalDenied?: number;
    controlledToolExecutions?: number;
    cancellationRequested?: boolean;
    cancelled?: boolean;
    recoveryCandidateObserved?: boolean;
    recoveryRunStarted?: boolean;
    sourceRunId?: string;
    recoveryRunId?: string;
    oldToolCallsReplayed?: number;
    terminalClosed?: boolean;
    exitWasSafe?: boolean;
    jsonLinesValid?: boolean;
  };
}

export interface TuiAblationCell {
  axis: "edit_protocol" | "context" | "repo_map" | "resume";
  variant: string;
  taskSetFingerprint: string;
  budgetFingerprint: string;
  modelFingerprint: string;
  status: "passed" | "failed" | "not_applicable";
}

export interface TuiReleaseGateInput {
  evaluationId: string;
  generatedAt: string;
  budget: TuiEvaluationBudget;
  scenarios: TuiScenarioObservation[];
  ablation: TuiAblationCell[];
  release: {
    nodeVersion: string;
    entryCommand: string;
    packageLicense: "UNLICENSED";
    packageSmokePassed: boolean;
    checksumSha256?: string;
  };
}

export interface TuiReleaseCheck {
  id: string;
  passed: boolean;
  reason: string;
}

export interface TuiReleaseReport {
  schemaVersion: "1.0";
  evaluationId: string;
  generatedAt: string;
  mode: "deterministic_offline";
  ui: {
    kind: "terminal";
    scenarios: Array<{
      id: TuiScenarioId;
      passed: boolean;
      interactionSteps: number;
      eventCount: number;
      outputBytes: number;
      durationMs: number;
    }>;
  };
  budget: {
    limits: TuiEvaluationBudget;
    passed: boolean;
  };
  ablation: {
    fair: boolean;
    cells: TuiAblationCell[];
    exclusions: Array<{
      axis: "edit_protocol";
      variant: string;
      taskId: string;
      applicability: "not_applicable" | "profile_only";
      includedInPair: false;
    }>;
  };
  release: TuiReleaseGateInput["release"];
  realModel: {
    provider: "MiniMax";
    authorization: "not_authorized";
    status: "not_run";
    networkRequests: 0;
    costUsd: 0;
  };
  grader: {
    rulesExposed: false;
    checks: TuiReleaseCheck[];
  };
  passed: boolean;
}
