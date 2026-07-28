import type { EvaluationStopReason } from "./types.js";
import type {
  EditProtocolAggregateReport,
  EditProtocolExperimentManifest,
  EditProtocolProfileAggregate,
  EditProtocolProfileId,
  EditProtocolRunReport,
} from "./edit-protocol-types.js";
import { EDIT_PROTOCOL_AGGREGATE_SCHEMA_VERSION } from "./edit-protocol-types.js";

export function aggregateEditProtocolRuns(
  manifest: EditProtocolExperimentManifest,
  runs: readonly EditProtocolRunReport[],
): EditProtocolAggregateReport {
  const profiles = manifest.profiles.map((profile) =>
    aggregateProfile(
      profile.id,
      runs.filter(
        (run) =>
          run.profile === profile.id &&
          run.applicability.comparisonScope === "common",
      ),
    ),
  );
  const notApplicableByProfile = Object.fromEntries(
    manifest.profiles.map((profile) => [
      profile.id,
      runs.filter(
        (run) =>
          run.profile === profile.id && !run.applicability.applicable,
      ).length,
    ]),
  ) as Record<EditProtocolProfileId, number>;
  return {
    schemaVersion: EDIT_PROTOCOL_AGGREGATE_SCHEMA_VERSION,
    experimentId: manifest.experimentId,
    mode: "offline_fake_model",
    seed: manifest.seed,
    repetitions: manifest.repetitions,
    primaryComparison: {
      scope: "common_tasks_only",
      taskIds: [...manifest.commonComparisonTaskIds],
      profiles,
    },
    applicability: {
      applicableRuns: runs.filter((run) => run.applicability.applicable).length,
      notApplicableRuns: runs.filter((run) => !run.applicability.applicable)
        .length,
      notApplicableByProfile,
    },
    interpretation: [
      "This baseline validates experiment plumbing with FakeModel; it does not rank real model editing quality.",
      "Primary profile comparisons include only tasks supported by all three editing protocols.",
      "Not-applicable cells are recorded and excluded from success, failure, recovery, and latency denominators.",
      "A seed-derived alternating schedule injects one deterministic write-free edit failure before a successful retry in half of the repetitions, equally across profiles.",
      "Token totals are reported only when every included run supplies complete input and output usage.",
    ],
    liveModel: {
      executed: false,
      authorizationRequired: true,
    },
  };
}

function aggregateProfile(
  profile: EditProtocolProfileId,
  runs: readonly EditProtocolRunReport[],
): EditProtocolProfileAggregate {
  const metrics = runs.map((run) => {
    if (!run.metrics) {
      throw new Error(`Applicable run "${run.runId}" has no metrics.`);
    }
    return run.metrics;
  });
  const successes = metrics.filter((metric) => metric.taskSuccess).length;
  const editAttempts = sum(metrics.map((metric) => metric.editAttempts));
  const editFailures = sum(metrics.map((metric) => metric.editFailures));
  const recoveryOpportunityRuns = metrics.filter(
    (metric) => metric.editFailures > 0,
  ).length;
  const recoveredRuns = metrics.filter(
    (metric) => metric.recoveredAfterEditFailure,
  ).length;
  const unexpectedDiffRuns = metrics.filter(
    (metric) => metric.unexpectedDiff,
  ).length;
  const stopReasons: Partial<Record<EvaluationStopReason, number>> = {};
  for (const metric of metrics) {
    stopReasons[metric.stopReason] =
      (stopReasons[metric.stopReason] ?? 0) + 1;
  }
  const allTokensAvailable = metrics.every(
    (metric) => metric.tokens.available,
  );
  return {
    profile,
    comparisonScope: "common_tasks",
    applicableRuns: metrics.length,
    successes,
    taskSuccessRate: ratio(successes, metrics.length),
    editAttempts,
    editFailures,
    editFailureRate: ratio(editFailures, editAttempts),
    recoveryOpportunityRuns,
    recoveredRuns,
    recoveryRate:
      recoveryOpportunityRuns === 0
        ? null
        : ratio(recoveredRuns, recoveryOpportunityRuns),
    averageAgentSteps: average(metrics.map((metric) => metric.agentSteps)),
    averageModelCalls: average(metrics.map((metric) => metric.modelCalls)),
    averageDurationMs: average(metrics.map((metric) => metric.durationMs)),
    averageEdits: average(metrics.map((metric) => metric.editAttempts)),
    unexpectedDiffRuns,
    unexpectedDiffRate: ratio(unexpectedDiffRuns, metrics.length),
    tokens: allTokensAvailable
      ? {
          availability: "available",
          inputTokens: sum(
            metrics.map((metric) =>
              metric.tokens.available ? metric.tokens.inputTokens : 0,
            ),
          ),
          outputTokens: sum(
            metrics.map((metric) =>
              metric.tokens.available ? metric.tokens.outputTokens : 0,
            ),
          ),
          totalTokens: sum(
            metrics.map((metric) =>
              metric.tokens.available ? metric.tokens.totalTokens : 0,
            ),
          ),
        }
      : {
          availability: "unavailable",
          reason:
            "At least one included run did not provide complete token usage.",
        },
    stopReasons,
  };
}

export function renderEditProtocolAggregateMarkdown(
  aggregate: EditProtocolAggregateReport,
): string {
  const lines = [
    "# Action 8 Offline Edit-Protocol Ablation",
    "",
    `Experiment: \`${aggregate.experimentId}\``,
    "",
    `Mode: \`${aggregate.mode}\` (no live API)`,
    "",
    `Primary comparison: ${aggregate.primaryComparison.taskIds.length} common tasks × ${aggregate.repetitions} repetitions. Not-applicable runs are excluded.`,
    "",
    "| Profile | Runs | Success | Edit failure | Recovery | Avg steps | Avg model calls | Avg duration ms | Avg edits | Unexpected diff | Input tokens | Output tokens | Total tokens | Stop reasons |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|",
    ...aggregate.primaryComparison.profiles.map(
      (profile) =>
        `| ${[
          profile.profile,
          profile.applicableRuns,
          percent(profile.taskSuccessRate),
          `${profile.editFailures}/${profile.editAttempts} (${percent(profile.editFailureRate)})`,
          profile.recoveryRate === null
            ? "unavailable"
            : `${profile.recoveredRuns}/${profile.recoveryOpportunityRuns} (${percent(profile.recoveryRate)})`,
          profile.averageAgentSteps,
          profile.averageModelCalls,
          profile.averageDurationMs,
          profile.averageEdits,
          `${profile.unexpectedDiffRuns}/${profile.applicableRuns} (${percent(profile.unexpectedDiffRate)})`,
          profile.tokens.availability === "available"
            ? profile.tokens.inputTokens
            : "unavailable",
          profile.tokens.availability === "available"
            ? profile.tokens.outputTokens
            : "unavailable",
          profile.tokens.availability === "available"
            ? profile.tokens.totalTokens
            : "unavailable",
          Object.entries(profile.stopReasons)
            .map(([reason, count]) => `${reason}: ${count}`)
            .join(", "),
        ].join(" | ")} |`,
    ),
    "",
    "## Applicability",
    "",
    `Applicable runs: ${aggregate.applicability.applicableRuns}; not applicable: ${aggregate.applicability.notApplicableRuns}.`,
    "",
    ...Object.entries(aggregate.applicability.notApplicableByProfile).map(
      ([profile, count]) => `- ${profile}: ${count} not-applicable run(s)`,
    ),
    "",
    "## Interpretation boundary",
    "",
    ...aggregate.interpretation.map((item) => `- ${item}`),
    "",
    "Live model executed: no. A future live run requires explicit user authorization and a reviewed budget.",
    "",
  ];
  return `${lines.join("\n")}\n`;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function average(values: readonly number[]): number {
  return values.length === 0 ? 0 : round(sum(values) / values.length);
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : round(numerator / denominator);
}

function round(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function percent(value: number): string {
  return `${round(value * 100)}%`;
}
