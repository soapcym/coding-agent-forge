import {
  access,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp } from "node:fs/promises";

import { afterEach, describe, expect, it } from "vitest";

import { AgentLoopEvaluationAdapter } from "../src/evaluation/agent-loop-adapter.js";
import { gradeWorkspace } from "../src/evaluation/grader.js";
import { EvaluationRunner } from "../src/evaluation/runner.js";
import { serializeEvaluationReport } from "../src/evaluation/report.js";
import {
  EVALUATION_TASKS,
  PUBLIC_EVALUATION_TASKS,
} from "../src/evaluation/tasks.js";
import type {
  EvaluationAgent,
  EvaluationAgentInput,
  EvaluationAgentOutcome,
  EvaluationTask,
} from "../src/evaluation/types.js";
import {
  cleanupWorkspace,
  createIsolatedWorkspace,
  diffWorkspace,
  snapshotWorkspace,
} from "../src/evaluation/workspace.js";
import { FakeModel } from "../src/models/fake-model.js";
import type { Tool } from "../src/tools/tool.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((path) =>
      rm(path, { recursive: true, force: true }),
    ),
  );
});

describe("Evaluation Harness", () => {
  it("ships six credible public tasks without exposing hidden checks", () => {
    expect(PUBLIC_EVALUATION_TASKS).toHaveLength(6);
    expect(EVALUATION_TASKS).toHaveLength(6);
    expect(PUBLIC_EVALUATION_TASKS.map((task) => task.id)).toEqual(
      EVALUATION_TASKS.map((task) => task.id),
    );

    const publicPayload = JSON.stringify(PUBLIC_EVALUATION_TASKS);
    expect(publicPayload).not.toContain("graderRules");
    expect(publicPayload).not.toContain("fixturePath");
    expect(publicPayload).not.toContain("greeting-value");
    expect(publicPayload).not.toContain("queue-preserved");
  });

  it("copies every run into a distinct workspace without mutating the fixture", async () => {
    const root = await createTemporaryRoot();
    const task = getTask("update-greeting");
    const fixtureBefore = await readFile(
      join(task.fixturePath, "config/app.json"),
      "utf8",
    );

    const first = await createIsolatedWorkspace(task.fixturePath, root);
    const second = await createIsolatedWorkspace(task.fixturePath, root);
    await writeFile(
      join(first.path, "config/app.json"),
      '{"greeting":"changed","port":3000}\n',
      "utf8",
    );

    expect(first.path).not.toBe(second.path);
    expect(
      await readFile(join(second.path, "config/app.json"), "utf8"),
    ).toBe(fixtureBefore);
    expect(
      await readFile(join(task.fixturePath, "config/app.json"), "utf8"),
    ).toBe(fixtureBefore);

    await cleanupWorkspace(first.path);
    await cleanupWorkspace(second.path);
  });

  it("returns deterministic grader evidence for success and failure", async () => {
    const root = await createTemporaryRoot();
    const task = getTask("update-greeting");
    const workspace = await createIsolatedWorkspace(task.fixturePath, root);

    const failure = await gradeWorkspace({
      workspacePath: workspace.path,
      rules: task.graderRules,
      diff: [],
    });
    expect(failure.passed).toBe(false);
    expect(failure.checks[0]).toMatchObject({
      id: "greeting-value",
      passed: false,
      evidence: {
        actual: "Hello, world!",
        expected: "Hello, agent!",
      },
    });

    await writeFile(
      join(workspace.path, "config/app.json"),
      '{"greeting":"Hello, agent!","port":3000}\n',
      "utf8",
    );
    const after = await snapshotWorkspace(workspace.path);
    const success = await gradeWorkspace({
      workspacePath: workspace.path,
      rules: task.graderRules,
      diff: diffWorkspace(workspace.baseline, after),
    });
    expect(success.passed).toBe(true);
    expect(success.checks.every((check) => check.passed)).toBe(true);
  });

  it("does not accept unhealthy text for the exact healthy status line", async () => {
    const root = await createTemporaryRoot();
    const task = getTask("add-health-document");
    const workspace = await createIsolatedWorkspace(task.fixturePath, root);
    await writeFile(
      join(workspace.path, "docs/health.md"),
      "Status: unhealthy\n",
      "utf8",
    );
    const after = await snapshotWorkspace(workspace.path);

    const result = await gradeWorkspace({
      workspacePath: workspace.path,
      rules: task.graderRules,
      diff: diffWorkspace(workspace.baseline, after),
    });

    expect(result.passed).toBe(false);
    expect(
      result.checks.find((check) => check.id === "health-content"),
    ).toMatchObject({ passed: false });
  });

  it("rejects collateral README content inside the allowed file", async () => {
    const root = await createTemporaryRoot();
    const task = getTask("document-command");
    const workspace = await createIsolatedWorkspace(task.fixturePath, root);
    await writeFile(
      join(workspace.path, "README.md"),
      "# Example Service\n\nThis fixture intentionally omits its offline verification command.\n\nRun `npm test` for offline verification.\n\nUnrequested content.\n",
      "utf8",
    );
    const after = await snapshotWorkspace(workspace.path);

    const result = await gradeWorkspace({
      workspacePath: workspace.path,
      rules: task.graderRules,
      diff: diffWorkspace(workspace.baseline, after),
    });

    expect(result.passed).toBe(false);
    expect(
      result.checks.find(
        (check) => check.id === "document-exact-result",
      ),
    ).toMatchObject({ passed: false });
  });

  it("does not pass hidden checks or fixture metadata to the agent", async () => {
    const root = await createTemporaryRoot();
    let received: EvaluationAgentInput | undefined;
    const agent = fakeAgent(async (input) => {
      received = input;
      await writeGreeting(input);
      return completedOutcome();
    });

    const report = await deterministicRunner(agent, root).run(
      getTask("update-greeting"),
    );

    expect(report.passed).toBe(true);
    const serializedInput = JSON.stringify(received);
    expect(serializedInput).not.toContain("graderRules");
    expect(serializedInput).not.toContain("fixturePath");
    expect(serializedInput).not.toContain("greeting-value");
    expect(serializedInput).not.toContain("unchanged-port");
  });

  it("runs the real AgentLoop with FakeModel and only registered allowed tools", async () => {
    const root = await createTemporaryRoot();
    const model = new FakeModel([
      {
        content: "Writing the requested config.",
        toolCalls: [
          {
            id: "write-1",
            name: "write_file",
            input: {
              path: "config/app.json",
              content: '{"greeting":"Hello, agent!","port":3000}\n',
            },
          },
        ],
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      {
        content: "Done.",
        toolCalls: [],
        usage: { inputTokens: 12, outputTokens: 2 },
      },
    ]);
    const adapter = new AgentLoopEvaluationAdapter(
      "fake-model-agent-loop",
      {
        modelFactory: () => model,
        tools: [testWriteFileTool],
        runIdFactory: () => "fake-agent-loop-run",
      },
    );
    const task = {
      ...getTask("update-greeting"),
      allowedTools: ["write_file"],
    };

    const report = await deterministicRunner(adapter, root).run(task);

    expect(report.passed).toBe(true);
    expect(report.agent.status).toBe("completed");
    expect(report.budget.observed.steps).toBe(2);
    expect(report.budget.observed.tokens).toEqual({
      available: true,
      inputTokens: 22,
      outputTokens: 7,
      totalTokens: 29,
    });
    expect(model.requests[0]?.tools.map((tool) => tool.name)).toEqual([
      "write_file",
    ]);
    expect(report.trajectory.summary).toBe("1:continued,2:completed");
  });

  it("maps an Action 6 cancelled AgentLoop result to a failed evaluation outcome", async () => {
    const root = await createTemporaryRoot();
    const controller = new AbortController();
    controller.abort();
    const adapter = new AgentLoopEvaluationAdapter("cancelled-agent-loop", {
      modelFactory: () =>
        new FakeModel([{ content: "must not run", toolCalls: [] }]),
      tools: [],
      runIdFactory: () => "cancelled-evaluation-run",
    });

    const outcome = await adapter.run({
      taskId: "cancelled-task",
      instruction: "Do not start after cancellation.",
      workspacePath: root,
      allowedTools: [],
      budget: {
        maxSteps: 1,
        maxDurationMs: 100,
        maxTokens: null,
      },
      signal: controller.signal,
    });

    expect(outcome).toMatchObject({
      status: "failed",
      steps: 0,
      stopReason: "cancelled",
    });
    expect(outcome.error).toContain("aborted");
  });

  it("counts a failed model attempt as a model call", async () => {
    const root = await createTemporaryRoot();
    const adapter = new AgentLoopEvaluationAdapter("failed-model-call", {
      modelFactory: () => ({
        name: "throwing-model",
        async complete() {
          throw new Error("deterministic model failure");
        },
      }),
      tools: [],
      runIdFactory: () => "failed-model-call-run",
    });

    const outcome = await adapter.run({
      taskId: "failed-model-call",
      instruction: "Exercise failed model-call accounting.",
      workspacePath: root,
      allowedTools: [],
      budget: {
        maxSteps: 2,
        maxDurationMs: 100,
        maxTokens: null,
      },
      signal: new AbortController().signal,
    });

    expect(outcome).toMatchObject({
      status: "failed",
      steps: 1,
      executionMetrics: { modelCalls: 1 },
    });
  });

  it("marks step budget exhaustion as failed even when checks happen to pass", async () => {
    const root = await createTemporaryRoot();
    const agent = fakeAgent(async (input) => {
      await writeGreeting(input);
      return {
        ...completedOutcome(),
        status: "max_steps",
        steps: input.budget.maxSteps,
      };
    });

    const report = await deterministicRunner(agent, root).run(
      getTask("update-greeting"),
    );

    expect(report.grader.passed).toBe(true);
    expect(report.passed).toBe(false);
    expect(report.stopReason).toBe("step_budget_exhausted");
    expect(report.workspace.retained).toBe(true);
    expect(report.workspace.retainedPath).toBeDefined();
  });

  it("bounds abort acknowledgement and marks timeout evidence incomplete", async () => {
    const root = await createTemporaryRoot();
    const agent = fakeAgent(
      async () =>
        await new Promise<EvaluationAgentOutcome>(() => {
          // Deliberately ignores AbortSignal to exercise the unsafe boundary.
        }),
    );
    const runner = new EvaluationRunner(agent, {
      workspaceRoot: root,
      abortGraceMs: 5,
      evaluationIdFactory: () => "timeout-eval",
      now: () => new Date("2026-07-27T00:00:00.000Z"),
      monotonicNow: (() => {
        let call = 0;
        return () => (call++ === 0 ? 0 : 10);
      })(),
    });
    const task = {
      ...getTask("update-greeting"),
      budget: {
        maxSteps: 8,
        maxDurationMs: 5,
        maxTokens: null,
      },
    };

    const report = await runner.run(task);

    expect(report.stopReason).toBe("time_budget_exhausted");
    expect(report.passed).toBe(false);
    expect(report.workspace).toMatchObject({
      retained: true,
      evidenceState: "incomplete_agent_active",
      agentMayStillBeRunning: true,
      diff: [],
    });
    expect(report.grader.checks[0]?.id).toBe(
      "harness-agent-still-active",
    );
  });

  it("records token unavailability explicitly and rejects token overrun", async () => {
    const root = await createTemporaryRoot();
    const task = {
      ...getTask("update-greeting"),
      budget: {
        maxSteps: 8,
        maxDurationMs: 30_000,
        maxTokens: 10,
      },
    };
    const agent = fakeAgent(async (input) => {
      await writeGreeting(input);
      return {
        ...completedOutcome(),
        tokenUsage: { inputTokens: 8, outputTokens: 4 },
      };
    });

    const report = await deterministicRunner(agent, root).run(task);

    expect(report.budget.observed.tokens).toEqual({
      available: true,
      inputTokens: 8,
      outputTokens: 4,
      totalTokens: 12,
    });
    expect(report.stopReason).toBe("token_budget_exhausted");
    expect(report.passed).toBe(false);
  });

  it("fails closed when a finite token budget cannot be observed", async () => {
    const root = await createTemporaryRoot();
    const task = {
      ...getTask("update-greeting"),
      budget: {
        maxSteps: 8,
        maxDurationMs: 30_000,
        maxTokens: 10,
      },
    };
    const agent = fakeAgent(async (input) => {
      await writeGreeting(input);
      return completedOutcome();
    });

    const report = await deterministicRunner(agent, root).run(task);

    expect(report.stopReason).toBe("token_budget_unavailable");
    expect(report.passed).toBe(false);
    expect(report.budget.observed.tokens).toMatchObject({ available: false });
  });

  it("rejects unexpected workspace changes even when target values pass", async () => {
    const root = await createTemporaryRoot();
    const agent = fakeAgent(async (input) => {
      await writeGreeting(input);
      await writeFile(join(input.workspacePath, "unexpected.txt"), "extra\n");
      return completedOutcome();
    });

    const report = await deterministicRunner(agent, root).run(
      getTask("update-greeting"),
    );

    expect(report.passed).toBe(false);
    expect(
      report.grader.checks.find(
        (check) => check.id === "only-app-config-changed",
      ),
    ).toMatchObject({
      passed: false,
      evidence: { unexpectedPaths: ["unexpected.txt"] },
    });
  });

  it("returns a retained failure report when evidence capture rejects a symlink", async () => {
    const root = await createTemporaryRoot();
    const agent = fakeAgent(async (input) => {
      await symlink(
        join(input.workspacePath, "config/app.json"),
        join(input.workspacePath, "linked-config.json"),
      );
      return completedOutcome();
    });

    const report = await deterministicRunner(agent, root).run(
      getTask("update-greeting"),
    );

    expect(report.passed).toBe(false);
    expect(report.agent.status).toBe("failed");
    expect(report.agent.error).toContain("symbolic link");
    expect(report.workspace.retained).toBe(true);
    expect(report.grader.checks).toEqual([
      expect.objectContaining({
        id: "harness-evidence-capture",
        passed: false,
      }),
    ]);
  });

  it("produces a stable report for identical deterministic runs", async () => {
    const root = await createTemporaryRoot();
    const makeAgent = () =>
      fakeAgent(async (input) => {
        await writeGreeting(input);
        return completedOutcome();
      });

    const first = await deterministicRunner(makeAgent(), root).run(
      getTask("update-greeting"),
    );
    const second = await deterministicRunner(makeAgent(), root).run(
      getTask("update-greeting"),
    );

    expect(first).toEqual(second);
    expect(serializeEvaluationReport(first)).toBe(
      serializeEvaluationReport(second),
    );
    expect(first.workspace.retained).toBe(false);
    expect(first.workspace.diff).toHaveLength(1);
    expect(first.budget.observed.tokens).toEqual({
      available: false,
      reason: "Agent adapter did not provide complete token usage.",
    });
  });

  it("retains a failed workspace, diff, grader reason, and trajectory summary", async () => {
    const root = await createTemporaryRoot();
    const agent = fakeAgent(async (input) => {
      await writeFile(
        join(input.workspacePath, "config/app.json"),
        '{"greeting":"wrong","port":3000}\n',
        "utf8",
      );
      return {
        ...completedOutcome(),
        trajectory: {
          reference: "trajectory://fake/run-1",
          summary: "One deterministic write attempt.",
        },
      };
    });

    const report = await deterministicRunner(agent, root).run(
      getTask("update-greeting"),
    );

    expect(report.passed).toBe(false);
    expect(report.stopReason).toBe("agent_completed");
    expect(report.workspace.retained).toBe(true);
    expect(report.workspace.diff[0]).toMatchObject({
      path: "config/app.json",
      status: "modified",
    });
    expect(report.grader.checks[0]?.reason).toContain("did not match");
    expect(report.trajectory).toEqual({
      reference: "trajectory://fake/run-1",
      summary: "One deterministic write attempt.",
    });
    await expect(access(report.workspace.retainedPath!)).resolves.toBeUndefined();
  });
});

function getTask(id: string): EvaluationTask {
  const task = EVALUATION_TASKS.find((candidate) => candidate.id === id);
  if (!task) {
    throw new Error(`Missing test task: ${id}`);
  }
  return task;
}

function fakeAgent(
  run: (input: EvaluationAgentInput) => Promise<EvaluationAgentOutcome>,
): EvaluationAgent {
  return {
    name: "deterministic-fake-eval-agent",
    run,
  };
}

function completedOutcome(): EvaluationAgentOutcome {
  return {
    status: "completed",
    steps: 2,
    finalAnswer: "Fixture updated.",
  };
}

async function writeGreeting(input: EvaluationAgentInput): Promise<void> {
  await writeFile(
    join(input.workspacePath, "config/app.json"),
    '{"greeting":"Hello, agent!","port":3000}\n',
    "utf8",
  );
}

function deterministicRunner(
  agent: EvaluationAgent,
  workspaceRoot: string,
): EvaluationRunner {
  return new EvaluationRunner(agent, {
    workspaceRoot,
    evaluationIdFactory: () => "eval-fixed",
    now: () => new Date("2026-07-27T00:00:00.000Z"),
    monotonicNow: (() => {
      let call = 0;
      return () => (call++ === 0 ? 100 : 125);
    })(),
  });
}

async function createTemporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "action-7-tests-"));
  temporaryRoots.push(root);
  return root;
}

const testWriteFileTool: Tool = {
  permission: {
    mode: "allow",
    reason: "isolated_evaluation_fixture",
  },
  definition: {
    name: "write_file",
    description: "Test-only bounded file writer.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  async execute(input, context) {
    if (
      typeof input !== "object" ||
      input === null ||
      !("path" in input) ||
      !("content" in input) ||
      typeof input.path !== "string" ||
      typeof input.content !== "string"
    ) {
      throw new Error("Invalid test write input.");
    }
    if (input.path !== "config/app.json") {
      throw new Error("Test writer only permits config/app.json.");
    }
    await writeFile(join(context.cwd, input.path), input.content, "utf8");
    return { output: "updated config/app.json" };
  },
};
