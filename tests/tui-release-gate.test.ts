import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";

import {
  evaluateTuiReleaseGate,
  serializeTuiReleaseReport,
} from "../src/evaluation/tui-release-gate.js";
import {
  createTuiAblationEvidence,
  DEFAULT_TUI_EVALUATION_BUDGET,
  runTuiReleaseSuite,
} from "../src/evaluation/tui-release-suite.js";
import type {
  TuiReleaseGateInput,
  TuiScenarioObservation,
} from "../src/evaluation/tui-release-types.js";

describe("Action 16 TUI evaluation and release gate", () => {
  it("runs the deterministic offline Session/Event/Approval/Tool/Recovery chain", async () => {
    let tick = 0;
    const report = await runTuiReleaseSuite({
      evaluationId: "action-16-focused",
      generatedAt: "2026-07-29T00:00:00.000Z",
      now: () => tick++,
      packageSmoke: {
        passed: true,
        checksumSha256: "a".repeat(64),
      },
    });

    expect(report.passed).toBe(true);
    expect(report.ui.scenarios).toEqual([
      expect.objectContaining({ id: "session_stream", passed: true }),
      expect.objectContaining({
        id: "approval_and_controlled_tool",
        passed: true,
      }),
      expect.objectContaining({
        id: "approval_denied_non_tty",
        passed: true,
      }),
      expect.objectContaining({
        id: "cancellation_and_recovery",
        passed: true,
      }),
      expect.objectContaining({ id: "runner_failure", passed: true }),
      expect.objectContaining({ id: "structured_json", passed: true }),
    ]);
    expect(report.realModel).toEqual({
      provider: "MiniMax",
      authorization: "not_authorized",
      status: "not_run",
      networkRequests: 0,
      costUsd: 0,
    });
    expect(report.grader.rulesExposed).toBe(false);
    expect(report.ablation.fair).toBe(true);
    expect(report.ablation.exclusions).toEqual([
      expect.objectContaining({
        taskId: "add-health-document",
        applicability: "not_applicable",
      }),
      expect.objectContaining({
        taskId: "add-health-document",
        applicability: "not_applicable",
      }),
      expect.objectContaining({
        taskId: "add-health-document",
        applicability: "profile_only",
      }),
    ]);
  });

  it("publishes a stable public report without hidden rules or private runner errors", async () => {
    let tick = 0;
    const report = await runTuiReleaseSuite({
      evaluationId: "stable-report",
      generatedAt: "2026-07-29T00:00:00.000Z",
      now: () => tick++,
      packageSmoke: {
        passed: true,
        checksumSha256: "b".repeat(64),
      },
    });
    const first = serializeTuiReleaseReport(report);
    const second = serializeTuiReleaseReport(report);

    expect(first).toBe(second);
    expect(first).not.toContain("private-runner-error");
    expect(first).not.toContain("expected:");
    expect(first).not.toContain("gradeScenario");
    expect(first).toContain('"rulesExposed": false');
  });

  it("fails closed on a missing scenario, exceeded budget, or unfair ablation", () => {
    const scenarios = validObservations();
    scenarios.splice(
      scenarios.findIndex(
        (item) => item.scenarioId === "runner_failure",
      ),
      1,
    );
    scenarios[0] = {
      ...scenarios[0]!,
      output: "x".repeat(
        DEFAULT_TUI_EVALUATION_BUDGET.maxOutputBytes + 1,
      ),
    };
    const ablation = createTuiAblationEvidence();
    ablation[1] = {
      ...ablation[1]!,
      budgetFingerprint: "different",
    };
    const report = evaluateTuiReleaseGate(
      gateInput({ scenarios, ablation }),
    );

    expect(report.passed).toBe(false);
    expect(report.budget.passed).toBe(false);
    expect(report.ablation.fair).toBe(false);
    expect(
      report.grader.checks.find(
        (check) => check.id === "scenario:runner_failure",
      ),
    ).toMatchObject({ passed: false });
  });

  it("does not accept a release candidate without an install smoke result", () => {
    const input = gateInput();
    input.release.packageSmokePassed = false;
    const report = evaluateTuiReleaseGate(input);

    expect(report.passed).toBe(false);
    expect(
      report.grader.checks.find(
        (check) => check.id === "release:package_contract",
      ),
    ).toMatchObject({ passed: false });
  });

  it("requires a verified checksum even when a caller claims package smoke passed", () => {
    const input = gateInput();
    delete input.release.checksumSha256;
    const report = evaluateTuiReleaseGate(input);

    expect(report.passed).toBe(false);
    expect(
      report.grader.checks.find(
        (check) => check.id === "release:package_contract",
      ),
    ).toMatchObject({ passed: false });
  });

  it("keeps the versioned JSON schema strict below the top level", async () => {
    const schema = JSON.parse(
      await readFile(
        new URL(
          "../evaluation/tui-release-report.schema.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as {
      properties: Record<
        string,
        {
          additionalProperties?: boolean;
          required?: string[];
          properties?: Record<string, unknown>;
        }
      >;
    };

    for (const key of [
      "ui",
      "budget",
      "ablation",
      "release",
      "realModel",
      "grader",
    ]) {
      expect(schema.properties[key]?.additionalProperties).toBe(false);
      expect(schema.properties[key]?.required?.length).toBeGreaterThan(0);
    }
    expect(schema.properties.release?.required).toContain(
      "checksumSha256",
    );
  });
});

function gateInput(
  overrides: Partial<TuiReleaseGateInput> = {},
): TuiReleaseGateInput {
  return {
    evaluationId: "gate-unit",
    generatedAt: "2026-07-29T00:00:00.000Z",
    budget: DEFAULT_TUI_EVALUATION_BUDGET,
    scenarios: validObservations(),
    ablation: createTuiAblationEvidence(),
    release: {
      nodeVersion: "20.19.5",
      entryCommand: "coding-agent-tui",
      packageLicense: "UNLICENSED",
      packageSmokePassed: true,
      checksumSha256: "c".repeat(64),
    },
    ...overrides,
  };
}

function validObservations(): TuiScenarioObservation[] {
  const common = {
    interactionSteps: 1,
    durationMs: 1,
  };
  return [
    {
      scenarioId: "session_stream",
      ...common,
      eventTypes: ["run_started", "assistant_text", "run_completed"],
      output: "safe",
      facts: { sessionTurns: 2, terminalClosed: true },
    },
    {
      scenarioId: "approval_and_controlled_tool",
      ...common,
      eventTypes: [],
      output: "Approval required:\nApproved once.",
      facts: {
        approvalRequested: 1,
        approvalApproved: 1,
        controlledToolExecutions: 1,
      },
    },
    {
      scenarioId: "approval_denied_non_tty",
      ...common,
      eventTypes: [],
      output: "interactive input is unavailable",
      facts: {
        approvalRequested: 1,
        approvalDenied: 1,
        controlledToolExecutions: 0,
      },
    },
    {
      scenarioId: "cancellation_and_recovery",
      ...common,
      eventTypes: [],
      output: "safe",
      facts: {
        cancellationRequested: true,
        cancelled: true,
        recoveryCandidateObserved: true,
        recoveryRunStarted: true,
        sourceRunId: "run-1",
        recoveryRunId: "run-2",
        oldToolCallsReplayed: 0,
      },
    },
    {
      scenarioId: "runner_failure",
      ...common,
      eventTypes: [],
      output: "Agent runner failed.",
      facts: { exitWasSafe: true, terminalClosed: true },
    },
    {
      scenarioId: "structured_json",
      ...common,
      eventTypes: [],
      output: '{"type":"result_summary"}',
      facts: { jsonLinesValid: true },
    },
  ];
}
