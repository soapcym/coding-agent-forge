import { describe, expect, it } from "vitest";

import {
  DEFAULT_LIVE_EVALUATION_POLICY,
  DisabledLiveEvaluationMetricsSink,
  LiveEvaluationDisabledError,
  decodeLiveEvaluationMetric,
  type LiveEvaluationMetricV1,
} from "../src/evaluation/live-evaluation-policy.js";

function metric(): LiveEvaluationMetricV1 {
  return {
    schemaVersion: 1,
    evaluationId: "evaluation-opaque-1",
    scenarioClass: "verification_recovery",
    frontend: "gui",
    attempt: 1,
    repetition: 1,
    outcome: "failed",
    failureCategory: "verification_failed",
    latencyMs: 1_234,
    inputTokens: 100,
    outputTokens: 20,
    estimatedCostMicros: 345,
    toolCallCount: 3,
    verificationAttempts: 2,
    recordedAt: "2026-08-02T14:00:00.000Z",
  };
}

describe("disabled live evaluation design", () => {
  it("keeps execution and capture disabled without an executable fallback", async () => {
    expect(DEFAULT_LIVE_EVALUATION_POLICY).toMatchObject({
      status: "disabled",
      executionWired: false,
      metricsCaptureWired: false,
      explicitAuthorizationPerEvaluation: true,
      ordinaryLiveSessionAuthorizationReusable: false,
      providerFallbackAllowed: false,
      webSearchAllowed: false,
      rawTrajectoryCaptureAllowed: false,
    });
    await expect(
      new DisabledLiveEvaluationMetricsSink().record(metric()),
    ).rejects.toBeInstanceOf(LiveEvaluationDisabledError);
  });

  it("accepts only de-identified bounded metrics", () => {
    expect(decodeLiveEvaluationMetric(metric())).toEqual(metric());
    expect(DEFAULT_LIVE_EVALUATION_POLICY.metricAllowlist).toEqual(
      expect.arrayContaining([
        "repetition",
        "estimated_cost_micros",
        "latency_ms",
        "failure_category",
      ]),
    );
  });

  it.each([
    "rawTaskText",
    "fileContent",
    "toolInput",
    "toolOutput",
    "reasoning",
    "providerState",
    "requestHeaders",
    "apiKey",
  ])("rejects forbidden capture field %s", (field) => {
    expect(() =>
      decodeLiveEvaluationMetric({
        ...metric(),
        [field]: "must-not-be-captured",
      }),
    ).toThrow(/de-identified allowlist/u);
  });

  it("rejects inconsistent, unbounded, or non-fresh-looking metric shapes", () => {
    expect(() =>
      decodeLiveEvaluationMetric({
        ...metric(),
        outcome: "passed",
        failureCategory: "verification_failed",
      }),
    ).toThrow(/invalid or inconsistent/u);
    expect(() =>
      decodeLiveEvaluationMetric({
        ...metric(),
        repetition: 101,
      }),
    ).toThrow(/invalid or inconsistent/u);
    expect(() =>
      decodeLiveEvaluationMetric({
        ...metric(),
        recordedAt: "not-a-timestamp",
      }),
    ).toThrow(/invalid or inconsistent/u);
  });
});
