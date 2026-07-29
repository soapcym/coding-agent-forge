import { createHash } from "node:crypto";

import type {
  TuiAblationCell,
  TuiEvaluationBudget,
  TuiReleaseCheck,
  TuiReleaseGateInput,
  TuiReleaseReport,
  TuiScenarioId,
  TuiScenarioObservation,
} from "./tui-release-types.js";

const REQUIRED_SCENARIOS: readonly TuiScenarioId[] = [
  "session_stream",
  "approval_and_controlled_tool",
  "approval_denied_non_tty",
  "cancellation_and_recovery",
  "runner_failure",
  "structured_json",
];

const REQUIRED_ABLATION_VARIANTS = new Map<
  TuiAblationCell["axis"],
  readonly string[]
>([
  [
    "edit_protocol",
    [
      "action_4a_apply_patch",
      "action_4b_search_replace",
      "action_4b_write_file",
    ],
  ],
  ["context", ["disabled", "enabled"]],
  ["repo_map", ["disabled", "enabled"]],
  ["resume", ["disabled", "enabled"]],
]);

export function evaluateTuiReleaseGate(
  input: TuiReleaseGateInput,
): TuiReleaseReport {
  validateInput(input);
  const observations = new Map(
    input.scenarios.map((scenario) => [scenario.scenarioId, scenario]),
  );
  const checks: TuiReleaseCheck[] = [];

  for (const scenarioId of REQUIRED_SCENARIOS) {
    const observation = observations.get(scenarioId);
    checks.push(
      check(
        `scenario:${scenarioId}`,
        observation !== undefined && gradeScenario(scenarioId, observation),
        observation === undefined
          ? "Required terminal scenario evidence is missing."
          : "Terminal scenario satisfied its hidden deterministic checks.",
      ),
    );
  }

  const budgetChecks = input.scenarios.map((scenario) =>
    withinBudget(scenario, input.budget),
  );
  checks.push(
    check(
      "budget:all_scenarios",
      budgetChecks.every(Boolean),
      "Every scenario stayed within the declared interaction, event, output, and duration limits.",
    ),
  );

  const ablationFair = gradeAblation(input.ablation);
  checks.push(
    check(
      "ablation:held_constants",
      ablationFair,
      "Every required ablation pair used identical task-set, budget, and FakeModel fingerprints.",
    ),
  );

  const releasePassed =
    input.release.nodeVersion === "20.19.5" &&
    input.release.entryCommand === "coding-agent-tui" &&
    input.release.packageLicense === "UNLICENSED" &&
    input.release.packageSmokePassed &&
    input.release.checksumSha256 !== undefined &&
    /^[a-f0-9]{64}$/u.test(input.release.checksumSha256);
  checks.push(
    check(
      "release:package_contract",
      releasePassed,
      "The private release candidate uses the pinned Node version, offline entrypoint, explicit license boundary, install smoke, and verified SHA-256 checksum.",
    ),
  );

  const scenarioSummaries = REQUIRED_SCENARIOS.map((id) => {
    const observation = observations.get(id);
    return {
      id,
      passed:
        observation !== undefined && gradeScenario(id, observation),
      interactionSteps: observation?.interactionSteps ?? 0,
      eventCount: observation?.eventTypes.length ?? 0,
      outputBytes: Buffer.byteLength(observation?.output ?? "", "utf8"),
      durationMs: observation?.durationMs ?? 0,
    };
  });
  const passed = checks.every((item) => item.passed);

  return {
    schemaVersion: "1.0",
    evaluationId: input.evaluationId,
    generatedAt: input.generatedAt,
    mode: "deterministic_offline",
    ui: {
      kind: "terminal",
      scenarios: scenarioSummaries,
    },
    budget: {
      limits: { ...input.budget },
      passed: budgetChecks.every(Boolean),
    },
    ablation: {
      fair: ablationFair,
      cells: input.ablation.map((cell) => ({ ...cell })),
      exclusions: [
        {
          axis: "edit_protocol",
          variant: "action_4a_apply_patch",
          taskId: "add-health-document",
          applicability: "not_applicable",
          includedInPair: false,
        },
        {
          axis: "edit_protocol",
          variant: "action_4b_search_replace",
          taskId: "add-health-document",
          applicability: "not_applicable",
          includedInPair: false,
        },
        {
          axis: "edit_protocol",
          variant: "action_4b_write_file",
          taskId: "add-health-document",
          applicability: "profile_only",
          includedInPair: false,
        },
      ],
    },
    release: { ...input.release },
    realModel: {
      provider: "MiniMax",
      authorization: "not_authorized",
      status: "not_run",
      networkRequests: 0,
      costUsd: 0,
    },
    grader: {
      rulesExposed: false,
      checks,
    },
    passed,
  };
}

export function serializeTuiReleaseReport(
  report: TuiReleaseReport,
): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export function fingerprintTuiHeldConstant(value: unknown): string {
  return createHash("sha256")
    .update(stableJson(value))
    .digest("hex");
}

function validateInput(input: TuiReleaseGateInput): void {
  if (!/^[A-Za-z0-9._-]{1,128}$/u.test(input.evaluationId)) {
    throw new Error("evaluationId must be a bounded safe identifier.");
  }
  if (Number.isNaN(Date.parse(input.generatedAt))) {
    throw new Error("generatedAt must be an ISO-compatible timestamp.");
  }
  for (const [name, value] of Object.entries(input.budget)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`budget.${name} must be a positive safe integer.`);
    }
  }
  const seen = new Set<TuiScenarioId>();
  for (const scenario of input.scenarios) {
    if (seen.has(scenario.scenarioId)) {
      throw new Error(`Duplicate scenario: ${scenario.scenarioId}.`);
    }
    seen.add(scenario.scenarioId);
    if (
      !Number.isSafeInteger(scenario.interactionSteps) ||
      scenario.interactionSteps < 0 ||
      !Number.isSafeInteger(scenario.durationMs) ||
      scenario.durationMs < 0
    ) {
      throw new Error("Scenario counters must be non-negative integers.");
    }
  }
}

function gradeScenario(
  id: TuiScenarioId,
  observation: TuiScenarioObservation,
): boolean {
  const output = observation.output;
  const facts = observation.facts;
  switch (id) {
    case "session_stream":
      return (
        (facts.sessionTurns ?? 0) >= 2 &&
        observation.eventTypes.includes("run_started") &&
        observation.eventTypes.includes("assistant_text") &&
        observation.eventTypes.includes("run_completed") &&
        facts.terminalClosed === true
      );
    case "approval_and_controlled_tool":
      return (
        facts.approvalRequested === 1 &&
        facts.approvalApproved === 1 &&
        facts.controlledToolExecutions === 1 &&
        output.includes("Approval required:") &&
        output.includes("Approved once.")
      );
    case "approval_denied_non_tty":
      return (
        facts.approvalRequested === 1 &&
        facts.approvalDenied === 1 &&
        facts.controlledToolExecutions === 0 &&
        output.includes("interactive input is unavailable")
      );
    case "cancellation_and_recovery":
      return (
        facts.cancellationRequested === true &&
        facts.cancelled === true &&
        facts.recoveryCandidateObserved === true &&
        facts.recoveryRunStarted === true &&
        facts.sourceRunId !== undefined &&
        facts.recoveryRunId !== undefined &&
        facts.sourceRunId !== facts.recoveryRunId &&
        facts.oldToolCallsReplayed === 0
      );
    case "runner_failure":
      return (
        facts.exitWasSafe === true &&
        facts.terminalClosed === true &&
        output.includes("Agent runner failed.") &&
        !output.includes("private-runner-error")
      );
    case "structured_json":
      return (
        facts.jsonLinesValid === true &&
        output.includes('"type":"result_summary"') &&
        !/[\u001b\u009b]/u.test(output)
      );
  }
}

function withinBudget(
  scenario: TuiScenarioObservation,
  budget: TuiEvaluationBudget,
): boolean {
  return (
    scenario.interactionSteps <= budget.maxInteractionSteps &&
    scenario.eventTypes.length <= budget.maxEvents &&
    Buffer.byteLength(scenario.output, "utf8") <= budget.maxOutputBytes &&
    scenario.durationMs <= budget.maxDurationMs
  );
}

function gradeAblation(cells: readonly TuiAblationCell[]): boolean {
  for (const [axis, variants] of REQUIRED_ABLATION_VARIANTS) {
    const selected = cells.filter((cell) => cell.axis === axis);
    if (
      selected.length !== variants.length ||
      variants.some(
        (variant) =>
          selected.filter((cell) => cell.variant === variant).length !== 1,
      ) ||
      selected.some((cell) => cell.status === "failed")
    ) {
      return false;
    }
    const first = selected[0];
    if (
      !first ||
      selected.some(
        (cell) =>
          cell.taskSetFingerprint !== first.taskSetFingerprint ||
          cell.budgetFingerprint !== first.budgetFingerprint ||
          cell.modelFingerprint !== first.modelFingerprint,
      )
    ) {
      return false;
    }
  }
  return cells.length === [...REQUIRED_ABLATION_VARIANTS.values()]
    .reduce((total, variants) => total + variants.length, 0);
}

function check(
  id: string,
  passed: boolean,
  successReason: string,
): TuiReleaseCheck {
  return {
    id,
    passed,
    reason: passed ? successReason : "Hidden deterministic check failed.",
  };
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
