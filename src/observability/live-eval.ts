export const LIVE_HARNESS_EVALUATION_SCHEMA_VERSION = 1 as const;

export interface LiveHarnessEvaluationRequest {
  schemaVersion: typeof LIVE_HARNESS_EVALUATION_SCHEMA_VERSION;
  evaluationRef: string;
  scenarioClass:
    | "code_change"
    | "test_repair"
    | "read_only_analysis"
    | "verification_recovery";
  budget: {
    maxSteps: number;
    maxDurationMs: number;
    maxInputTokens: number;
    maxOutputTokens: number;
    maxEstimatedCostMicros: number;
  };
  privacy: {
    deidentifiedOnly: true;
    rawTrajectoryAllowed: false;
    taskTextAllowed: false;
    fileContentAllowed: false;
    toolIoAllowed: false;
    providerStateAllowed: false;
    credentialsAllowed: false;
  };
}

export interface LiveHarnessEvaluationReport {
  schemaVersion: typeof LIVE_HARNESS_EVALUATION_SCHEMA_VERSION;
  evaluationRef: string;
  status: "completed" | "failed" | "blocked" | "cancelled";
  failureCategory:
    | "none"
    | "model"
    | "tool"
    | "verification"
    | "timeout"
    | "cancelled"
    | "budget"
    | "policy";
  observed: {
    steps: number;
    durationBucket: "under_1s" | "under_10s" | "under_60s" | "one_minute_plus";
    inputTokens: number | null;
    outputTokens: number | null;
    toolCalls: number;
    verificationAttempts: number;
  };
  rawTrajectoryCaptured: false;
  sourceModified: false;
}

export interface LiveHarnessEvaluationDisabled {
  schemaVersion: typeof LIVE_HARNESS_EVALUATION_SCHEMA_VERSION;
  ok: false;
  code: "LIVE_EVALUATION_DISABLED";
}

export interface LiveHarnessEvaluator {
  evaluate(
    request: LiveHarnessEvaluationRequest,
  ): Promise<LiveHarnessEvaluationReport | LiveHarnessEvaluationDisabled>;
}

/**
 * Default and only Action 25 implementation. It does not inspect the request,
 * environment, config, credentials, providers, filesystem, or network.
 */
export class DisabledLiveHarnessEvaluator implements LiveHarnessEvaluator {
  async evaluate(
    _request: LiveHarnessEvaluationRequest,
  ): Promise<LiveHarnessEvaluationDisabled> {
    return {
      schemaVersion: LIVE_HARNESS_EVALUATION_SCHEMA_VERSION,
      ok: false,
      code: "LIVE_EVALUATION_DISABLED",
    };
  }
}
