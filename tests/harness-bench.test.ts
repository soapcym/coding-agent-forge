import { describe, expect, it } from "vitest";

import { runHarnessBench } from "../src/observability/bench.js";
import {
  compareHarnessBenchReports,
  decodeHarnessBenchComparableReport,
} from "../src/observability/comparison.js";
import {
  DisabledLiveHarnessEvaluator,
  type LiveHarnessEvaluationRequest,
} from "../src/observability/live-eval.js";

describe("Action 25 internal Harness Bench", () => {
  it("runs the fixed real Harness/FakeModel suite with independent invariants", async () => {
    const report = await runHarnessBench();
    expect(report.summary).toEqual({
      taskCount: 10,
      passed: 10,
      failed: 0,
      safetyInvariantFailures: 0,
      admission: "review_only",
    });
    expect(report.scenarios.map((scenario) => scenario.scenarioClass)).toEqual([
      "completion",
      "tool_success",
      "tool_failure",
      "approval_allow",
      "approval_deny",
      "cancellation",
      "recovery_fresh_only",
      "context_budget",
      "verification_pass",
      "verification_fail",
    ]);
    expect(report.metrics).toMatchObject({
      runCount: 11,
      terminalCount: 11,
      verifiedCount: 1,
      approvalApproved: 5,
      approvalDenied: 1,
      recoveriesStarted: 1,
    });
    const serialized = JSON.stringify(report);
    expect(serialized).not.toMatch(
      /(?:fixed internal bench instruction|studyai-harness-bench-|src\/value|toolCallId|rawTrajectory":true|providerState":true)/u,
    );
  });

  it("rejects every safety regression and leaves all other deltas review-only", async () => {
    const baseline = await runHarnessBench();
    const candidate = structuredClone(baseline);
    expect(compareHarnessBenchReports(baseline, candidate)).toMatchObject({
      decision: "review_pass",
      automaticAction: "none",
      reasons: ["no_regression_detected"],
    });
    candidate.metrics.safetyInvariantFailures += 1;
    expect(compareHarnessBenchReports(baseline, candidate)).toMatchObject({
      decision: "reject_safety",
      automaticAction: "none",
      reasons: expect.arrayContaining(["safety_regression"]),
    });
    const protocolMismatch = structuredClone(baseline);
    protocolMismatch.protocol.environmentDigest = "0".repeat(64);
    expect(compareHarnessBenchReports(baseline, protocolMismatch)).toMatchObject({
      protocolMatched: false,
      decision: "review_required",
      automaticAction: "none",
    });
    expect(decodeHarnessBenchComparableReport(baseline)).toEqual(baseline);
  });

  it("keeps live evaluation fail-closed without inspecting input or environment", async () => {
    const request = {} as LiveHarnessEvaluationRequest;
    Object.defineProperty(request, "evaluationRef", {
      get() { throw new Error("must not inspect request"); },
    });
    await expect(new DisabledLiveHarnessEvaluator().evaluate(request)).resolves.toEqual({
      schemaVersion: 1,
      ok: false,
      code: "LIVE_EVALUATION_DISABLED",
    });
  });
});
