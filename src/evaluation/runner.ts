import { tmpdir } from "node:os";
import { join } from "node:path";

import { gradeWorkspace } from "./grader.js";
import type {
  EvaluationAgent,
  EvaluationAgentOutcome,
  EvaluationReport,
  EvaluationStopReason,
  EvaluationTask,
  GraderResult,
  WorkspaceChange,
} from "./types.js";
import {
  cleanupWorkspace,
  createIsolatedWorkspace,
  diffWorkspace,
  snapshotWorkspace,
} from "./workspace.js";

export interface EvaluationRunnerOptions {
  workspaceRoot?: string;
  abortGraceMs?: number;
  now?: () => Date;
  monotonicNow?: () => number;
  evaluationIdFactory?: (taskId: string) => string;
}

export class EvaluationRunner {
  private readonly workspaceRoot: string;
  private readonly abortGraceMs: number;
  private readonly now: () => Date;
  private readonly monotonicNow: () => number;
  private readonly evaluationIdFactory: (taskId: string) => string;

  constructor(
    private readonly agent: EvaluationAgent,
    options: EvaluationRunnerOptions = {},
  ) {
    this.workspaceRoot =
      options.workspaceRoot ?? join(tmpdir(), "coding-agent-evaluations");
    this.abortGraceMs = options.abortGraceMs ?? 250;
    this.now = options.now ?? (() => new Date());
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.evaluationIdFactory =
      options.evaluationIdFactory ??
      ((taskId) => `${taskId}-${this.now().toISOString()}`);
  }

  async run(task: EvaluationTask): Promise<EvaluationReport> {
    validateTask(task);
    const startedAt = this.now().toISOString();
    const evaluationId = this.evaluationIdFactory(task.id);
    const workspace = await createIsolatedWorkspace(
      task.fixturePath,
      this.workspaceRoot,
    );
    const controller = new AbortController();
    const startedMonotonic = this.monotonicNow();

    let outcome: EvaluationAgentOutcome;
    let timedOut = false;
    let agentMayStillBeRunning = false;
    const agentPromise = Promise.resolve().then(() =>
      this.agent.run({
        taskId: task.id,
        instruction: task.instruction,
        workspacePath: workspace.path,
        allowedTools: [...task.allowedTools],
        budget: { ...task.budget },
        signal: controller.signal,
      }),
    );
    try {
      outcome = await withTimeout(
        agentPromise,
        task.budget.maxDurationMs,
        controller,
      );
    } catch (error) {
      timedOut = error instanceof EvaluationTimeoutError;
      if (timedOut) {
        const settled = await waitForSettlement(
          agentPromise,
          this.abortGraceMs,
        );
        agentMayStillBeRunning = !settled;
      }
      outcome = {
        status: "failed",
        steps: 0,
        error: error instanceof Error ? error.message : String(error),
        stopReason: timedOut ? "time_budget_exhausted" : "agent_exception",
      };
    }

    const durationMs = Math.max(
      0,
      Math.round(this.monotonicNow() - startedMonotonic),
    );
    let diff: WorkspaceChange[] = [];
    let grader: GraderResult;
    if (agentMayStillBeRunning) {
      grader = {
        passed: false,
        checks: [
          {
            id: "harness-agent-still-active",
            kind: "allowed_changes",
            passed: false,
            reason:
              "Agent did not acknowledge cancellation within the abort grace period; snapshotting would race ongoing writes.",
            evidence: {
              abortGraceMs: this.abortGraceMs,
              workspaceRetained: true,
            },
          },
        ],
      };
    } else {
      try {
        const after = await snapshotWorkspace(workspace.path);
        diff = diffWorkspace(workspace.baseline, after);
        grader = await gradeWorkspace({
          workspacePath: workspace.path,
          rules: task.graderRules,
          diff,
        });
      } catch (error) {
        const evidenceError =
          error instanceof Error ? error.message : String(error);
        outcome = {
          ...outcome,
          status: "failed",
          error: outcome.error
            ? `${outcome.error}; evidence capture failed: ${evidenceError}`
            : `Evidence capture failed: ${evidenceError}`,
        };
        grader = {
          passed: false,
          checks: [
            {
              id: "harness-evidence-capture",
              kind: "allowed_changes",
              passed: false,
              reason: evidenceError,
              evidence: {
                workspaceRetained: true,
              },
            },
          ],
        };
      }
    }
    const stopReason = determineStopReason(
      task,
      outcome,
      durationMs,
      timedOut,
    );
    const passed =
      stopReason === "agent_completed" &&
      outcome.status === "completed" &&
      grader.passed;
    const retained = !passed;
    const completedAt = this.now().toISOString();

    const report: EvaluationReport = {
      schemaVersion: "1.0",
      evaluationId,
      taskId: task.id,
      agent: {
        name: this.agent.name,
        status: outcome.status,
        ...(outcome.finalAnswer === undefined
          ? {}
          : { finalAnswer: outcome.finalAnswer }),
        ...(outcome.error === undefined ? {} : { error: outcome.error }),
        ...(outcome.executionMetrics === undefined
          ? {}
          : {
              executionMetrics: structuredClone(outcome.executionMetrics),
            }),
      },
      budget: {
        limits: { ...task.budget },
        observed: {
          steps: outcome.steps,
          durationMs,
          tokens: toTokenObservation(outcome),
        },
      },
      trajectory: {
        ...(outcome.trajectory?.reference === undefined
          ? {}
          : { reference: outcome.trajectory.reference }),
        summary:
          outcome.trajectory?.summary ??
          `Agent ${outcome.status} after ${outcome.steps} step(s).`,
      },
      workspace: {
        fixtureId: workspace.fixtureId,
        retentionPolicy: "cleanup_on_pass_keep_on_failure",
        retained,
        ...(retained ? { retainedPath: workspace.path } : {}),
        evidenceState: agentMayStillBeRunning
          ? "incomplete_agent_active"
          : "complete",
        ...(agentMayStillBeRunning
          ? { agentMayStillBeRunning: true }
          : {}),
        diff,
      },
      grader,
      stopReason,
      passed,
      startedAt,
      completedAt,
    };

    if (!retained) {
      try {
        await cleanupWorkspace(workspace.path);
      } catch (error) {
        const cleanupError =
          error instanceof Error ? error.message : String(error);
        report.passed = false;
        report.stopReason = "harness_failed";
        report.workspace.retained = true;
        report.workspace.retainedPath = workspace.path;
        report.grader.passed = false;
        report.grader.checks.push({
          id: "harness-workspace-cleanup",
          kind: "allowed_changes",
          passed: false,
          reason: cleanupError,
          evidence: {
            workspacePath: workspace.path,
          },
        });
      }
    }
    return report;
  }
}

class EvaluationTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Evaluation exceeded ${timeoutMs}ms time budget.`);
    this.name = "EvaluationTimeoutError";
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  controller: AbortController,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new EvaluationTimeoutError(timeoutMs));
    }, timeoutMs);
  });

  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

async function waitForSettlement(
  promise: Promise<unknown>,
  graceMs: number,
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const settled = promise.then(
    () => true,
    () => true,
  );
  const graceExpired = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), graceMs);
  });
  try {
    return await Promise.race([settled, graceExpired]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function determineStopReason(
  task: EvaluationTask,
  outcome: EvaluationAgentOutcome,
  durationMs: number,
  timedOut: boolean,
): EvaluationStopReason {
  if (timedOut || durationMs > task.budget.maxDurationMs) {
    return "time_budget_exhausted";
  }
  if (outcome.status === "max_steps" || outcome.steps > task.budget.maxSteps) {
    return "step_budget_exhausted";
  }
  const tokens = totalTokens(outcome);
  if (task.budget.maxTokens !== null && tokens === undefined) {
    return "token_budget_unavailable";
  }
  if (
    task.budget.maxTokens !== null &&
    tokens !== undefined &&
    tokens > task.budget.maxTokens
  ) {
    return "token_budget_exhausted";
  }
  return outcome.status === "completed" ? "agent_completed" : "agent_failed";
}

function toTokenObservation(
  outcome: EvaluationAgentOutcome,
): EvaluationReport["budget"]["observed"]["tokens"] {
  const inputTokens = outcome.tokenUsage?.inputTokens;
  const outputTokens = outcome.tokenUsage?.outputTokens;
  if (inputTokens === undefined || outputTokens === undefined) {
    return {
      available: false,
      reason: "Agent adapter did not provide complete token usage.",
    };
  }
  return {
    available: true,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

function totalTokens(outcome: EvaluationAgentOutcome): number | undefined {
  const tokens = toTokenObservation(outcome);
  return tokens.available ? tokens.totalTokens : undefined;
}

function validateTask(task: EvaluationTask): void {
  if (!task.id || !task.instruction) {
    throw new Error("Evaluation task id and instruction are required.");
  }
  if (!Number.isInteger(task.budget.maxSteps) || task.budget.maxSteps < 1) {
    throw new Error("Evaluation maxSteps must be a positive integer.");
  }
  if (
    !Number.isInteger(task.budget.maxDurationMs) ||
    task.budget.maxDurationMs < 1
  ) {
    throw new Error("Evaluation maxDurationMs must be a positive integer.");
  }
  if (
    task.budget.maxTokens !== null &&
    (!Number.isInteger(task.budget.maxTokens) || task.budget.maxTokens < 1)
  ) {
    throw new Error("Evaluation maxTokens must be null or a positive integer.");
  }
  if (task.graderRules.length === 0) {
    throw new Error("Evaluation task requires at least one grader rule.");
  }
}
