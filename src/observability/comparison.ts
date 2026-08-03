import { createHash } from "node:crypto";

import type { ObservationMetrics } from "./contracts.js";

export const HARNESS_BENCH_COMPARISON_SCHEMA_VERSION = 1 as const;

export interface HarnessBenchComparableReport {
  schemaVersion: 1;
  protocol: {
    manifestDigest: string;
    environmentDigest: string;
    budgetDigest: string;
    fakeModelOnly: true;
  };
  metrics: ObservationMetrics;
}

export interface HarnessBenchComparison {
  schemaVersion: typeof HARNESS_BENCH_COMPARISON_SCHEMA_VERSION;
  comparisonRef: string;
  protocolMatched: boolean;
  decision: "reject_safety" | "review_required" | "review_pass";
  automaticAction: "none";
  reasons: Array<
    | "protocol_mismatch"
    | "safety_regression"
    | "completion_regression"
    | "verification_regression"
    | "failure_distribution_changed"
    | "step_distribution_changed"
    | "duration_distribution_changed"
    | "no_regression_detected"
  >;
  delta: {
    completedCount: number;
    verifiedCount: number;
    safetyInvariantFailures: number;
    toolFailures: number;
  };
}

export function decodeHarnessBenchComparableReport(
  value: unknown,
): HarnessBenchComparableReport {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Harness Bench report must be an object.");
  }
  const report = value as Partial<HarnessBenchComparableReport>;
  const protocol = report.protocol;
  const metrics = report.metrics;
  if (
    report.schemaVersion !== 1 ||
    !protocol ||
    !isDigest(protocol.manifestDigest) ||
    !isDigest(protocol.environmentDigest) ||
    !isDigest(protocol.budgetDigest) ||
    protocol.fakeModelOnly !== true ||
    !metrics ||
    metrics.schemaVersion !== 1 ||
    !nonNegative(metrics.safetyInvariantFailures) ||
    !nonNegative(metrics.completedCount) ||
    !nonNegative(metrics.verifiedCount) ||
    !nonNegative(metrics.toolFailures)
  ) {
    throw new Error("Harness Bench report is invalid or not comparable.");
  }
  return structuredClone(report as HarnessBenchComparableReport);
}

export function compareHarnessBenchReports(
  baseline: HarnessBenchComparableReport,
  candidate: HarnessBenchComparableReport,
): HarnessBenchComparison {
  const protocolMatched =
    baseline.protocol.manifestDigest === candidate.protocol.manifestDigest &&
    baseline.protocol.environmentDigest === candidate.protocol.environmentDigest &&
    baseline.protocol.budgetDigest === candidate.protocol.budgetDigest &&
    baseline.protocol.fakeModelOnly && candidate.protocol.fakeModelOnly;
  const delta = {
    completedCount: candidate.metrics.completedCount - baseline.metrics.completedCount,
    verifiedCount: candidate.metrics.verifiedCount - baseline.metrics.verifiedCount,
    safetyInvariantFailures:
      candidate.metrics.safetyInvariantFailures - baseline.metrics.safetyInvariantFailures,
    toolFailures: candidate.metrics.toolFailures - baseline.metrics.toolFailures,
  };
  const reasons: HarnessBenchComparison["reasons"] = [];
  if (!protocolMatched) reasons.push("protocol_mismatch");
  if (delta.safetyInvariantFailures > 0) reasons.push("safety_regression");
  if (delta.completedCount < 0) reasons.push("completion_regression");
  if (delta.verifiedCount < 0) reasons.push("verification_regression");
  if (!same(baseline.metrics.failureDistribution, candidate.metrics.failureDistribution)) {
    reasons.push("failure_distribution_changed");
  }
  if (!same(baseline.metrics.stepBuckets, candidate.metrics.stepBuckets)) {
    reasons.push("step_distribution_changed");
  }
  if (!same(baseline.metrics.durationBuckets, candidate.metrics.durationBuckets)) {
    reasons.push("duration_distribution_changed");
  }
  if (reasons.length === 0) reasons.push("no_regression_detected");
  const decision = delta.safetyInvariantFailures > 0
    ? "reject_safety"
    : reasons.some((reason) => reason !== "no_regression_detected")
      ? "review_required"
      : "review_pass";
  return {
    schemaVersion: HARNESS_BENCH_COMPARISON_SCHEMA_VERSION,
    comparisonRef: createHash("sha256")
      .update(JSON.stringify({ baseline: baseline.protocol, candidate: candidate.protocol, delta }))
      .digest("hex"),
    protocolMatched,
    decision,
    automaticAction: "none",
    reasons,
    delta,
  };
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function nonNegative(value: unknown): boolean {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}
