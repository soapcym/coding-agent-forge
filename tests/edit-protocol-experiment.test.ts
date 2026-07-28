import { access, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp } from "node:fs/promises";

import { afterEach, describe, expect, it } from "vitest";

import {
  deriveEditProtocolRunMetrics,
  runEditProtocolExperiment,
  writeEditProtocolExperiment,
} from "../src/evaluation/edit-protocol-experiment.js";
import {
  createEditProtocolManifest,
  EDIT_PROTOCOL_PROFILES,
  EDIT_PROTOCOL_READ_ONLY_TOOLS,
} from "../src/evaluation/edit-protocol-matrix.js";
import { validateLivePlan } from "../src/evaluation/live-edit-protocol-config.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((path) =>
      rm(path, { recursive: true, force: true }),
    ),
  );
});

describe("Action 8 offline edit-protocol ablation", () => {
  it("builds a fair matrix and records creation tasks as not applicable", () => {
    const manifest = createEditProtocolManifest({
      experimentId: "matrix-test",
      repetitions: 2,
    });

    expect(manifest.cells).toHaveLength(36);
    expect(manifest.commonComparisonTaskIds).toHaveLength(5);
    expect(manifest.readOnlyTools).toEqual([
      "list_files",
      "read_file",
      "search_code",
    ]);
    expect(manifest.profiles).toEqual([
      { id: "patch-only", editTool: "apply_patch" },
      { id: "search-replace-only", editTool: "search_replace" },
      { id: "write-file-only", editTool: "write_file" },
    ]);
    expect(
      manifest.cells.filter((cell) => !cell.applicability.applicable),
    ).toEqual([
      expect.objectContaining({
        taskId: "add-health-document",
        profile: "patch-only",
      }),
      expect.objectContaining({
        taskId: "add-health-document",
        profile: "patch-only",
      }),
      expect.objectContaining({
        taskId: "add-health-document",
        profile: "search-replace-only",
      }),
      expect.objectContaining({
        taskId: "add-health-document",
        profile: "search-replace-only",
      }),
    ]);
    expect(
      new Set(
        Object.values(manifest.budgetsByTask).map((budget) =>
          JSON.stringify(budget),
        ),
      ),
    ).toEqual(new Set(['{"maxSteps":8,"maxDurationMs":30000,"maxTokens":null}']));
    expect(manifest.fairness.changedVariable).toBe("edit_tool_profile");
    expect(manifest.liveModel.executed).toBe(false);
    expect(manifest.provenance.implementationVersion).toBe(
      "action-8-edit-protocol-v1",
    );
    expect(() =>
      createEditProtocolManifest({ experimentId: "../../outside" }),
    ).toThrow("safe slug");
  });

  it("runs every applicable profile in isolated fixtures with deterministic recovery metrics", async () => {
    const root = await temporaryRoot("action-8-runs-");
    const result = await runEditProtocolExperiment({
      experimentId: "offline-fixed",
      repetitions: 2,
      workspaceRoot: root,
      runnerOptionsFactory: deterministicRunnerOptions,
    });

    expect(result.runs).toHaveLength(36);
    expect(
      result.manifest.provenance.fingerprints.protocolSha256,
    ).toMatch(/^[a-f0-9]{64}$/u);
    expect(
      Object.keys(
        result.manifest.provenance.fingerprints.fixtureSha256ByTask,
      ),
    ).toHaveLength(6);
    expect(
      result.runs.filter((run) => run.applicability.applicable),
    ).toHaveLength(32);
    expect(
      result.runs.filter((run) => !run.applicability.applicable),
    ).toHaveLength(4);
    expect(
      result.runs
        .filter((run) => run.applicability.applicable)
        .every((run) => run.evaluation?.passed),
    ).toBe(true);

    for (const profile of EDIT_PROTOCOL_PROFILES) {
      const aggregate = result.aggregate.primaryComparison.profiles.find(
        (candidate) => candidate.profile === profile.id,
      );
      expect(aggregate).toMatchObject({
        applicableRuns: 10,
        successes: 10,
        taskSuccessRate: 1,
        editAttempts: 15,
        editFailures: 5,
        editFailureRate: 0.333333,
        recoveryOpportunityRuns: 5,
        recoveredRuns: 5,
        recoveryRate: 1,
        averageAgentSteps: 2.5,
        averageModelCalls: 2.5,
        averageDurationMs: 25,
        averageEdits: 1.5,
        unexpectedDiffRuns: 0,
        unexpectedDiffRate: 0,
        stopReasons: { agent_completed: 10 },
        tokens: {
          availability: "available",
          inputTokens: 2500,
          outputTokens: 1000,
          totalTokens: 3500,
        },
      });
      const profileRuns = result.runs.filter(
        (run) =>
          run.profile === profile.id &&
          run.applicability.comparisonScope === "common",
      );
      expect(
        profileRuns.every(
          (run) =>
            run.evaluation?.agent.executionMetrics?.toolCalls.byTool.some(
              (metric) => metric.name === profile.editTool,
            ) &&
            !run.evaluation?.agent.executionMetrics?.toolCalls.byTool.some(
              (metric) =>
                ![...EDIT_PROTOCOL_READ_ONLY_TOOLS, profile.editTool].includes(
                  metric.name as never,
                ),
            ),
        ),
      ).toBe(true);
    }
  });

  it("is reproducible when clocks, seed, and experiment id are fixed", async () => {
    const firstRoot = await temporaryRoot("action-8-repeat-a-");
    const secondRoot = await temporaryRoot("action-8-repeat-b-");
    const first = await runEditProtocolExperiment({
      experimentId: "repeatable",
      repetitions: 1,
      seed: "fixed-seed",
      workspaceRoot: firstRoot,
      runnerOptionsFactory: deterministicRunnerOptions,
    });
    const second = await runEditProtocolExperiment({
      experimentId: "repeatable",
      repetitions: 1,
      seed: "fixed-seed",
      workspaceRoot: secondRoot,
      runnerOptionsFactory: deterministicRunnerOptions,
    });

    expect(first).toEqual(second);
  });

  it("writes versioned raw and aggregate artifacts without overwriting", async () => {
    const workspaceRoot = await temporaryRoot("action-8-artifacts-runs-");
    const outputRoot = await temporaryRoot("action-8-artifacts-output-");
    const outputDirectory = join(outputRoot, "experiment");
    const result = await runEditProtocolExperiment({
      experimentId: "artifact-test",
      repetitions: 1,
      workspaceRoot,
      runnerOptionsFactory: deterministicRunnerOptions,
    });

    await writeEditProtocolExperiment(result, outputDirectory);

    const aggregate = JSON.parse(
      await readFile(join(outputDirectory, "aggregate.json"), "utf8"),
    ) as { schemaVersion: string; liveModel: { executed: boolean } };
    const markdown = await readFile(
      join(outputDirectory, "aggregate.md"),
      "utf8",
    );
    const notApplicable = result.runs.find(
      (run) => !run.applicability.applicable,
    );
    expect(aggregate).toEqual(
      expect.objectContaining({
        schemaVersion: "1.0",
        liveModel: { executed: false, authorizationRequired: true },
      }),
    );
    expect(markdown).toContain("FakeModel");
    expect(markdown).toContain("not applicable");
    expect(notApplicable?.evaluation).toBeUndefined();
    await expect(
      access(join(outputDirectory, "raw", `${notApplicable?.runId}.json`)),
    ).resolves.toBeUndefined();
    await expect(
      writeEditProtocolExperiment(result, outputDirectory),
    ).rejects.toMatchObject({ code: "EEXIST" });
  });

  it("derives unexpected-diff and unavailable-token evidence honestly", async () => {
    const root = await temporaryRoot("action-8-metric-");
    const result = await runEditProtocolExperiment({
      experimentId: "metric-test",
      repetitions: 1,
      workspaceRoot: root,
      runnerOptionsFactory: deterministicRunnerOptions,
    });
    const evaluation = structuredClone(
      result.runs.find((run) => run.evaluation)?.evaluation,
    );
    if (!evaluation) {
      throw new Error("Expected an applicable evaluation.");
    }
    evaluation.budget.observed.tokens = {
      available: false,
      reason: "adapter omitted usage",
    };
    evaluation.grader.checks.push({
      id: "unexpected-change",
      kind: "allowed_changes",
      passed: false,
      reason: "Unexpected path",
      evidence: { unexpectedPaths: ["extra.txt"] },
    });

    expect(
      deriveEditProtocolRunMetrics(evaluation, "apply_patch"),
    ).toMatchObject({
      tokens: { available: false, reason: "adapter omitted usage" },
      unexpectedDiff: true,
    });
    evaluation.grader.checks = [
      {
        id: "original-description-preserved",
        kind: "file_content",
        passed: false,
        reason: "Original content was removed.",
        evidence: { path: "README.md" },
      },
    ];
    expect(
      deriveEditProtocolRunMetrics(evaluation, "apply_patch").unexpectedDiff,
    ).toBe(true);
  });

  it("keeps future live planning fail-closed behind authorization and budgets", () => {
    const example = {
      schemaVersion: "1.0",
      mode: "live",
      provider: "provider",
      model: "model",
      repetitions: 1,
      authorization: {
        confirmed: false,
        approvedBy: "",
        approvedAt: "",
      },
      budget: {
        maxRuns: 15,
        maxInputTokens: 150000,
        maxOutputTokens: 30000,
        maxEstimatedUsd: 10,
      },
    };
    expect(() => validateLivePlan(example)).toThrow("authorization");
    expect(() =>
      validateLivePlan({
        ...example,
        apiKey: "must-not-be-accepted",
      }),
    ).toThrow("unsupported field");
    expect(() =>
      validateLivePlan({
        ...example,
        authorization: {
          confirmed: true,
          approvedBy: "explicit-user-authorization",
          approvedAt: "2026-07-27T00:00:00.000Z",
        },
      }),
    ).not.toThrow();
    expect(
      validateLivePlan({
        ...example,
        authorization: {
          confirmed: true,
          approvedBy: "explicit-user-authorization",
          approvedAt: "2026-07-27T00:00:00.000Z",
        },
      }),
    ).not.toHaveProperty("apiKey");
  });
});

function deterministicRunnerOptions(): {
  now: () => Date;
  monotonicNow: () => number;
} {
  let monotonicCall = 0;
  return {
    now: () => new Date("2026-07-27T00:00:00.000Z"),
    monotonicNow: () => (monotonicCall++ === 0 ? 100 : 125),
  };
}

async function temporaryRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  temporaryRoots.push(root);
  return root;
}
