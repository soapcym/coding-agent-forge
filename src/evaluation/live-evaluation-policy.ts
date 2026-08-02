export const LIVE_EVALUATION_METRICS_SCHEMA_VERSION = 1 as const;

export const LIVE_EVALUATION_METRICS_LIMITS = {
  maxRepetition: 100,
  maxLatencyMs: 24 * 60 * 60 * 1_000,
  maxTokens: 1_000_000_000,
  maxEstimatedCostMicros: 1_000_000_000,
  maxToolCalls: 100_000,
  maxVerificationAttempts: 10_000,
} as const;

/**
 * Design-only policy. No live adapter, credentials, network transport, task
 * source, or persistent metrics writer is attached to this value.
 */
export const DEFAULT_LIVE_EVALUATION_POLICY = Object.freeze({
  schemaVersion: LIVE_EVALUATION_METRICS_SCHEMA_VERSION,
  status: "disabled" as const,
  executionWired: false as const,
  metricsCaptureWired: false as const,
  explicitAuthorizationPerEvaluation: true as const,
  ordinaryLiveSessionAuthorizationReusable: false as const,
  providerFallbackAllowed: false as const,
  webSearchAllowed: false as const,
  rawTrajectoryCaptureAllowed: false as const,
  localOnlyIfFutureAuthorized: true as const,
  gitIgnoredIfFutureAuthorized: true as const,
  retentionPolicy: "must_be_set_by_future_authorization" as const,
  excludedData: [
    "raw_task_text",
    "file_content",
    "tool_input",
    "tool_output",
    "reasoning",
    "provider_state",
    "request_headers",
    "credentials",
  ] as const,
  metricAllowlist: [
    "schema_version",
    "evaluation_id",
    "scenario_class",
    "frontend",
    "attempt",
    "repetition",
    "outcome",
    "failure_category",
    "latency_ms",
    "input_tokens",
    "output_tokens",
    "estimated_cost_micros",
    "tool_call_count",
    "verification_attempts",
    "recorded_at",
  ] as const,
});

export type LiveEvaluationScenarioClass =
  | "code_change"
  | "test_repair"
  | "documentation_change"
  | "read_only_analysis"
  | "verification_recovery";

export type LiveEvaluationFailureCategory =
  | "none"
  | "model_error"
  | "tool_error"
  | "verification_failed"
  | "verification_unavailable"
  | "timeout"
  | "cancelled"
  | "budget_exhausted"
  | "policy_blocked"
  | "grader_failed";

export interface LiveEvaluationMetricV1 {
  schemaVersion: typeof LIVE_EVALUATION_METRICS_SCHEMA_VERSION;
  evaluationId: string;
  scenarioClass: LiveEvaluationScenarioClass;
  frontend: "cli" | "tui" | "gui";
  attempt: number;
  repetition: number;
  outcome: "passed" | "failed" | "blocked" | "cancelled";
  failureCategory: LiveEvaluationFailureCategory;
  latencyMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  estimatedCostMicros: number | null;
  toolCallCount: number;
  verificationAttempts: number;
  recordedAt: string;
}

export interface LiveEvaluationMetricsSink {
  record(metric: LiveEvaluationMetricV1): Promise<void>;
}

export class LiveEvaluationDisabledError extends Error {
  readonly code = "LIVE_EVALUATION_DISABLED" as const;

  constructor() {
    super(
      "Live evaluation metrics capture is disabled and requires a separate future authorization.",
    );
    this.name = "LiveEvaluationDisabledError";
  }
}

/** Default sink for every current CLI/TUI/GUI entrypoint. */
export class DisabledLiveEvaluationMetricsSink
  implements LiveEvaluationMetricsSink
{
  async record(_metric: LiveEvaluationMetricV1): Promise<void> {
    throw new LiveEvaluationDisabledError();
  }
}

export function decodeLiveEvaluationMetric(
  value: unknown,
): LiveEvaluationMetricV1 {
  if (!isRecord(value)) {
    throw new Error("Live evaluation metric must be an object.");
  }
  assertExactKeys(value, [
    "schemaVersion",
    "evaluationId",
    "scenarioClass",
    "frontend",
    "attempt",
    "repetition",
    "outcome",
    "failureCategory",
    "latencyMs",
    "inputTokens",
    "outputTokens",
    "estimatedCostMicros",
    "toolCallCount",
    "verificationAttempts",
    "recordedAt",
  ]);
  if (
    value.schemaVersion !== LIVE_EVALUATION_METRICS_SCHEMA_VERSION ||
    !isIdentifier(value.evaluationId) ||
    ![
      "code_change",
      "test_repair",
      "documentation_change",
      "read_only_analysis",
      "verification_recovery",
    ].includes(value.scenarioClass as string) ||
    !["cli", "tui", "gui"].includes(value.frontend as string) ||
    !positiveBoundedInteger(value.attempt, LIVE_EVALUATION_METRICS_LIMITS.maxRepetition) ||
    !positiveBoundedInteger(value.repetition, LIVE_EVALUATION_METRICS_LIMITS.maxRepetition) ||
    !["passed", "failed", "blocked", "cancelled"].includes(value.outcome as string) ||
    ![
      "none",
      "model_error",
      "tool_error",
      "verification_failed",
      "verification_unavailable",
      "timeout",
      "cancelled",
      "budget_exhausted",
      "policy_blocked",
      "grader_failed",
    ].includes(value.failureCategory as string) ||
    !nonNegativeBoundedInteger(value.latencyMs, LIVE_EVALUATION_METRICS_LIMITS.maxLatencyMs) ||
    !nullableBoundedInteger(value.inputTokens, LIVE_EVALUATION_METRICS_LIMITS.maxTokens) ||
    !nullableBoundedInteger(value.outputTokens, LIVE_EVALUATION_METRICS_LIMITS.maxTokens) ||
    !nullableBoundedInteger(
      value.estimatedCostMicros,
      LIVE_EVALUATION_METRICS_LIMITS.maxEstimatedCostMicros,
    ) ||
    !nonNegativeBoundedInteger(value.toolCallCount, LIVE_EVALUATION_METRICS_LIMITS.maxToolCalls) ||
    !nonNegativeBoundedInteger(
      value.verificationAttempts,
      LIVE_EVALUATION_METRICS_LIMITS.maxVerificationAttempts,
    ) ||
    !isIsoTimestamp(value.recordedAt) ||
    (value.outcome === "passed" && value.failureCategory !== "none") ||
    (value.outcome !== "passed" && value.failureCategory === "none")
  ) {
    throw new Error("Live evaluation metric is invalid or inconsistent.");
  }
  return structuredClone(value) as unknown as LiveEvaluationMetricV1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): void {
  if (
    Object.keys(value).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(value, key))
  ) {
    throw new Error(
      "Live evaluation metrics accept only the de-identified allowlist.",
    );
  }
}

function isIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)
  );
}

function positiveBoundedInteger(value: unknown, maximum: number): boolean {
  return Number.isSafeInteger(value) && Number(value) >= 1 && Number(value) <= maximum;
}

function nonNegativeBoundedInteger(value: unknown, maximum: number): boolean {
  return Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= maximum;
}

function nullableBoundedInteger(value: unknown, maximum: number): boolean {
  return value === null || nonNegativeBoundedInteger(value, maximum);
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}
