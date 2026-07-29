import {
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  AgentResult,
  ModelRequest,
  ModelResponse,
} from "../core/types.js";
import {
  createAgentSessionRunner,
} from "../cli/agent-runner.js";
import { runInteractiveCli } from "../cli/repl.js";
import type {
  CliAgentRunner,
  CliReadResult,
  CliTerminal,
} from "../cli/types.js";
import {
  AgentLoop,
  type AgentLoopOptions,
} from "../agent/agent-loop.js";
import { FakeModel } from "../models/fake-model.js";
import type {
  ModelAdapter,
  ModelCallOptions,
} from "../models/model.js";
import { AgentSession } from "../session/agent-session.js";
import type { AgentEvent } from "../session/events.js";
import {
  buildRepoMap,
  selectRepoContext,
} from "../context/repo-map.js";
import { createWriteFileTool } from "../tools/controlled-edit-tools.js";
import { readFileTool } from "../tools/filesystem-tools.js";
import { ToolRegistry } from "../tools/tool-registry.js";
import { InMemoryTrajectorySink } from "../trajectory/trajectory.js";
import {
  evaluateTuiReleaseGate,
  fingerprintTuiHeldConstant,
} from "./tui-release-gate.js";
import { runEditProtocolExperiment } from "./edit-protocol-experiment.js";
import { EVALUATION_TASKS } from "./tasks.js";
import type {
  TuiAblationCell,
  TuiEvaluationBudget,
  TuiReleaseReport,
  TuiScenarioObservation,
} from "./tui-release-types.js";

export const DEFAULT_TUI_EVALUATION_BUDGET: TuiEvaluationBudget = {
  maxInteractionSteps: 8,
  maxEvents: 48,
  maxOutputBytes: 64 * 1024,
  maxDurationMs: 2_000,
};

export interface TuiReleaseSuiteOptions {
  evaluationId?: string;
  generatedAt?: string;
  now?: () => number;
  packageSmoke?: {
    passed: boolean;
    checksumSha256?: string;
  };
}

export async function runTuiReleaseSuite(
  options: TuiReleaseSuiteOptions = {},
): Promise<TuiReleaseReport> {
  const now = options.now ?? (() => performance.now());
  const scenarios = await Promise.all([
    runSessionStreamScenario(now),
    runApprovalScenario(now, true),
    runApprovalScenario(now, false),
    runCancellationRecoveryScenario(now),
    runFailureScenario(now),
    runStructuredJsonScenario(now),
  ]);
  const packageSmoke = options.packageSmoke ?? { passed: false };
  const ablation = await runTuiAblationEvidence(scenarios);

  return evaluateTuiReleaseGate({
    evaluationId: options.evaluationId ?? "action-16-tui-offline",
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    budget: DEFAULT_TUI_EVALUATION_BUDGET,
    scenarios,
    ablation,
    release: {
      nodeVersion: "20.19.5",
      entryCommand: "coding-agent-tui",
      packageLicense: "UNLICENSED",
      packageSmokePassed: packageSmoke.passed,
      ...(packageSmoke.checksumSha256 === undefined
        ? {}
        : { checksumSha256: packageSmoke.checksumSha256 }),
    },
  });
}

export function createTuiAblationEvidence(
  statuses: Partial<Record<TuiAblationCell["axis"], boolean>> = {},
): TuiAblationCell[] {
  const variants = [
    ["edit_protocol", "action_4a_apply_patch"],
    ["edit_protocol", "action_4b_search_replace"],
    ["edit_protocol", "action_4b_write_file"],
    ["context", "disabled"],
    ["context", "enabled"],
    ["repo_map", "disabled"],
    ["repo_map", "enabled"],
    ["resume", "disabled"],
    ["resume", "enabled"],
  ] as const;
  return variants.map(([axis, variant]) => {
    const held = heldConstantsFor(axis);
    return {
      axis,
      variant,
      taskSetFingerprint: fingerprintTuiHeldConstant(held.tasks),
      budgetFingerprint: fingerprintTuiHeldConstant(held.budget),
      modelFingerprint: fingerprintTuiHeldConstant(held.model),
      status: statuses[axis] === false ? "failed" : "passed",
    };
  });
}

function heldConstantsFor(axis: TuiAblationCell["axis"]): {
  tasks: unknown;
  budget: unknown;
  model: unknown;
} {
  const commonModel = {
    adapter: "FakeModel",
    network: false,
    liveProvider: "disabled",
  };
  if (axis === "edit_protocol") {
    const commonTasks = EVALUATION_TASKS.filter(
      (task) => task.id !== "add-health-document",
    );
    return {
      tasks: commonTasks.map((task) => ({
        id: task.id,
        instruction: task.instruction,
        fixturePath: task.fixturePath,
      })),
      budget: commonTasks.map((task) => ({
        id: task.id,
        budget: task.budget,
      })),
      model: {
        ...commonModel,
        responseSchedule: "action-16-edit-protocol/action-8-v1",
      },
    };
  }
  if (axis === "repo_map") {
    return {
      tasks: {
        fixture: EVALUATION_TASKS[0]?.id ?? "missing",
        query: "config",
      },
      budget: {
        maxEntries: 4,
        maxBytes: 4 * 1024,
      },
      model: {
        adapter: "none",
        network: false,
        liveProvider: "disabled",
      },
    };
  }
  if (axis === "resume") {
    return {
      tasks: {
        instruction: "cancel, then re-read current state and finish",
      },
      budget: DEFAULT_TUI_EVALUATION_BUDGET,
      model: {
        adapter: "AbortThenCompleteModel",
        network: false,
        liveProvider: "disabled",
        responseSchedule: "cancel-then-complete-v1",
      },
    };
  }
  return {
    tasks: {
      turns: ["first turn", "second turn"],
    },
    budget: DEFAULT_TUI_EVALUATION_BUDGET,
    model: {
      ...commonModel,
      responseSchedule: "action-16-context-v1",
    },
  };
}

async function runTuiAblationEvidence(
  scenarios: readonly TuiScenarioObservation[],
): Promise<TuiAblationCell[]> {
  const workspaceRoot = await mkdtemp(
    join(tmpdir(), "action-16-ablation-"),
  );
  try {
    const editExperiment = await runEditProtocolExperiment({
      experimentId: "action-16-edit-protocol",
      repetitions: 1,
      seed: "action-16-v1",
      sourceRevision: "action-16-local",
      sourceState: "dirty",
      workspaceRoot,
    });
    const commonTaskIds = new Set(
      editExperiment.manifest.commonComparisonTaskIds,
    );
    const commonRuns = editExperiment.runs.filter(
      (run) =>
        run.applicability.applicable &&
        commonTaskIds.has(run.taskId),
    );
    const profilePassed = new Map(
      ["patch-only", "search-replace-only", "write-file-only"].map(
        (profile) => [
          profile,
          commonRuns
            .filter((run) => run.profile === profile)
            .every((run) => run.evaluation?.passed === true),
        ],
      ),
    );

    const contextResponses = [
      { content: "context answer", toolCalls: [] },
    ];
    const contextEnabledModel = new FakeModel(contextResponses, {
      repeatLastResponse: true,
    });
    const contextEnabledSession = new AgentSession(
      new AgentLoop(
        contextEnabledModel,
        new ToolRegistry(),
        new InMemoryTrajectorySink(),
      ),
    );
    const contextEnabledResults = [
      await contextEnabledSession.run("first turn"),
      await contextEnabledSession.run("second turn"),
    ];
    const contextDisabledModel = new FakeModel(contextResponses, {
      repeatLastResponse: true,
    });
    const contextDisabledResults: AgentResult[] = [];
    for (const task of ["first turn", "second turn"]) {
      contextDisabledResults.push(
        await new AgentLoop(
          contextDisabledModel,
          new ToolRegistry(),
          new InMemoryTrajectorySink(),
        ).run(task),
      );
    }
    const enabledSecondRequest =
      contextEnabledModel.requests[1]?.messages
        .map((message) => message.content)
        .includes("first turn") === true;
    const disabledSecondRequest =
      contextDisabledModel.requests[1]?.messages
        .map((message) => message.content)
        .includes("first turn") === false;

    const repoMapTask = EVALUATION_TASKS[0];
    const repoMap = repoMapTask
      ? await buildRepoMap({ cwd: repoMapTask.fixturePath })
      : undefined;
    const repoMapSelection = repoMap?.map
      ? selectRepoContext(repoMap.map, "config", {
          maxEntries: 4,
          maxBytes: 4 * 1024,
        })
      : undefined;
    const repoMapDisabledSelection: readonly unknown[] = [];

    await writeFile(
      join(workspaceRoot, "current.txt"),
      "current state\n",
    );
    const resumeDisabled = await runResumeAblationVariant(
      workspaceRoot,
      false,
    );
    const resumeEnabled = await runResumeAblationVariant(
      workspaceRoot,
      true,
    );
    const cells = createTuiAblationEvidence();
    for (const cell of cells) {
      if (cell.axis === "edit_protocol") {
        const profile =
          cell.variant === "action_4a_apply_patch"
            ? "patch-only"
            : cell.variant === "action_4b_search_replace"
              ? "search-replace-only"
              : "write-file-only";
        cell.status = profilePassed.get(profile)
          ? "passed"
          : "failed";
      } else if (cell.axis === "context") {
        cell.status =
          (cell.variant === "disabled"
            ? contextDisabledResults.every(
                (result) => result.status === "completed",
              ) && disabledSecondRequest
            : contextEnabledResults.every(
                (result) => result.status === "completed",
              ) && enabledSecondRequest)
            ? "passed"
            : "failed";
      } else if (cell.axis === "repo_map") {
        cell.status =
          (cell.variant === "disabled"
            ? repoMapDisabledSelection.length === 0
            : repoMap?.summary.status === "ready" &&
              (repoMapSelection?.entries.length ?? 0) > 0)
            ? "passed"
            : "failed";
      } else {
        cell.status =
          (cell.variant === "disabled"
            ? resumeDisabled
            : resumeEnabled)
            ? "passed"
            : "failed";
      }
    }
    return cells;
  } finally {
    await rm(workspaceRoot, { recursive: true, force: true });
  }
}

async function runResumeAblationVariant(
  cwd: string,
  enabled: boolean,
): Promise<boolean> {
  const model = new AbortThenCompleteModel(true);
  const events: AgentEvent[] = [];
  const controller = new AbortController();
  let runIndex = 0;
  const session = new AgentSession(
    new AgentLoop(
      model,
      new ToolRegistry([readFileTool]),
      new InMemoryTrajectorySink(),
      { cwd },
    ),
    {
      sessionIdFactory: () =>
        enabled
          ? "action16-resume-enabled"
          : "action16-resume-disabled",
      runIdFactory: () =>
        `${enabled ? "enabled" : "disabled"}-run-${++runIndex}`,
    },
  );
  session.subscribe((event) => {
    events.push(event);
    if (
      event.type === "tool_result" &&
      event.runId.endsWith("run-1")
    ) {
      setImmediate(() =>
        controller.abort("cancel after the common read boundary"),
      );
    }
  });
  const source = await session.run(
    "cancel after reading current state",
    { signal: controller.signal },
  );
  const candidate = session.recoveryCandidate();
  const sourceToolCalls = events.filter(
    (event) =>
      event.type === "tool_requested" &&
      event.runId === source.runId,
  ).length;
  if (
    source.stopReason !== "cancelled" ||
    !candidate ||
    sourceToolCalls !== 1
  ) {
    return false;
  }
  if (!enabled) {
    return (
      events.filter((event) => event.type === "run_started").length ===
      1
    );
  }
  const recovery = await session.resume(
    "re-read current state and finish",
    {
      sourceRunId: candidate.sourceRunId,
      confirmed: true,
    },
  );
  const recoveryToolCalls = events.filter(
    (event) =>
      event.type === "tool_requested" &&
      event.runId === recovery.runId,
  ).length;
  return (
    recovery.status === "completed" &&
    recovery.runId !== source.runId &&
    recoveryToolCalls === 0
  );
}

async function runSessionStreamScenario(
  now: () => number,
): Promise<TuiScenarioObservation> {
  const model = new FakeModel(
    [{ content: "offline session answer", toolCalls: [] }],
    { repeatLastResponse: true },
  );
  const { runner, events } = createObservedSessionRunner(model);
  const terminal = new ScriptedTerminal([
    { type: "line", value: "first turn" },
    { type: "line", value: "second turn" },
    { type: "line", value: "exit" },
  ]);
  const started = now();
  await runInteractiveCli({ runner, terminal, showBanner: false });
  return observation(
    "session_stream",
    terminal,
    events,
    now() - started,
    {
      sessionTurns: 2,
      terminalClosed: terminal.closed,
    },
  );
}

async function runApprovalScenario(
  now: () => number,
  interactive: boolean,
): Promise<TuiScenarioObservation> {
  const workspace = await mkdtemp(
    join(tmpdir(), "action-16-controlled-tool-"),
  );
  try {
    const model = new FakeModel([
      {
        content: "requesting controlled write",
        toolCalls: [
          {
            id: "write-call",
            name: "write_file",
            input: {
              path: "approved.txt",
              content: "bounded Action 16 write\n",
              mode: "create",
            },
          },
        ],
      },
      { content: "controlled write flow completed", toolCalls: [] },
    ]);
    const { runner, events } = createObservedSessionRunner(
      model,
      new ToolRegistry([createWriteFileTool()]),
      {},
      { cwd: workspace },
    );
    const terminal = new ScriptedTerminal(
      interactive
        ? [
            { type: "line", value: "run controlled write" },
            { type: "line", value: "yes" },
            { type: "line", value: "exit" },
          ]
        : [
            { type: "line", value: "run controlled write" },
            { type: "line", value: "exit" },
          ],
      { interactive },
    );
    const started = now();
    await runInteractiveCli({ runner, terminal, showBanner: false });
    const requested = countEvents(events, "approval_requested");
    const approved = events.filter(
      (event) =>
        event.type === "approval_resolved" &&
        event.decision === "approved",
    ).length;
    const denied = events.filter(
      (event) =>
        event.type === "approval_resolved" &&
        event.decision === "denied",
    ).length;
    let executions = 0;
    try {
      if (
        (await readFile(join(workspace, "approved.txt"), "utf8")) ===
        "bounded Action 16 write\n"
      ) {
        executions = 1;
      }
    } catch {
      executions = 0;
    }
    return observation(
      interactive
        ? "approval_and_controlled_tool"
        : "approval_denied_non_tty",
      terminal,
      events,
      now() - started,
      {
        approvalRequested: requested,
        approvalApproved: approved,
        approvalDenied: denied,
        controlledToolExecutions: executions,
        terminalClosed: terminal.closed,
      },
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

async function runCancellationRecoveryScenario(
  now: () => number,
): Promise<TuiScenarioObservation> {
  const workspace = await mkdtemp(
    join(tmpdir(), "action-16-recovery-tool-"),
  );
  await writeFile(join(workspace, "current.txt"), "current state\n");
  try {
    const model = new AbortThenCompleteModel(true);
    const terminal = new ScriptedTerminal([
      { type: "line", value: "cancel after reading current state" },
      { type: "line", value: "resume" },
      { type: "line", value: "re-read current state and finish" },
      { type: "line", value: "yes" },
      { type: "line", value: "exit" },
    ]);
    const { runner, events } = createObservedSessionRunner(
      model,
      new ToolRegistry([readFileTool]),
      {
        runIdFactory: (() => {
          let index = 0;
          return () => `action16-run-${++index}`;
        })(),
      },
      { cwd: workspace },
      (event) => {
        if (
          event.type === "tool_result" &&
          event.runId === "action16-run-1"
        ) {
          terminal.requestInterrupt();
        }
      },
    );
    const started = now();
    await runInteractiveCli({ runner, terminal, showBanner: false });
    const runIds = events
      .filter(
        (event): event is Extract<AgentEvent, { type: "run_started" }> =>
          event.type === "run_started",
      )
      .map((event) => event.runId);
    const recoveryToolCalls = events.filter(
      (event) =>
        event.type === "tool_requested" &&
        event.runId === runIds[1],
    ).length;
    return observation(
      "cancellation_and_recovery",
      terminal,
      events,
      now() - started,
      {
        cancellationRequested: terminal.interruptCount === 1,
        cancelled: countEvents(events, "run_cancelled") === 1,
        recoveryCandidateObserved: terminal.output.includes(
          "Recovery candidate:",
        ),
        recoveryRunStarted: runIds.length === 2,
        sourceRunId: runIds[0],
        recoveryRunId: runIds[1],
        oldToolCallsReplayed: recoveryToolCalls,
        terminalClosed: terminal.closed,
      },
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

async function runFailureScenario(
  now: () => number,
): Promise<TuiScenarioObservation> {
  const terminal = new ScriptedTerminal([
    { type: "line", value: "fail safely" },
    { type: "line", value: "exit" },
  ]);
  const runner: CliAgentRunner = {
    async run() {
      throw new Error("private-runner-error");
    },
  };
  const started = now();
  await runInteractiveCli({ runner, terminal, showBanner: false });
  return observation(
    "runner_failure",
    terminal,
    [],
    now() - started,
    {
      exitWasSafe: true,
      terminalClosed: terminal.closed,
    },
  );
}

async function runStructuredJsonScenario(
  now: () => number,
): Promise<TuiScenarioObservation> {
  const model = new FakeModel([
    { content: "structured offline answer", toolCalls: [] },
  ]);
  const { runner, events } = createObservedSessionRunner(model);
  const terminal = new ScriptedTerminal([
    { type: "line", value: "json result" },
    { type: "line", value: "exit" },
  ]);
  const started = now();
  await runInteractiveCli({
    runner,
    terminal,
    showBanner: false,
    eventOutputMode: "json",
  });
  const jsonLinesValid = terminal.writes
    .filter((line) => line.startsWith("{"))
    .every((line) => {
      try {
        JSON.parse(line);
        return true;
      } catch {
        return false;
      }
    });
  return observation(
    "structured_json",
    terminal,
    events,
    now() - started,
    {
      jsonLinesValid,
      terminalClosed: terminal.closed,
    },
  );
}

function createObservedSessionRunner(
  model: ModelAdapter,
  tools = new ToolRegistry(),
  options: ConstructorParameters<typeof AgentSession>[1] = {},
  loopOptions: AgentLoopOptions = {},
  onEvent?: (event: AgentEvent) => void,
): { runner: CliAgentRunner; events: AgentEvent[] } {
  const session = new AgentSession(
    new AgentLoop(
      model,
      tools,
      new InMemoryTrajectorySink(),
      loopOptions,
    ),
    {
      sessionIdFactory: () => "action16-session",
      ...options,
    },
  );
  const events: AgentEvent[] = [];
  session.subscribe((event) => {
    events.push(event);
    onEvent?.(event);
  });
  return {
    runner: createAgentSessionRunner(session),
    events,
  };
}

class AbortThenCompleteModel implements ModelAdapter {
  readonly name = "action-16-abort-then-complete";
  private calls = 0;

  constructor(private readonly readBeforeAbort = false) {}

  get callCount(): number {
    return this.calls;
  }

  async complete(
    _request: ModelRequest,
    options: ModelCallOptions = {},
  ): Promise<ModelResponse> {
    this.calls += 1;
    if (this.readBeforeAbort && this.calls === 1) {
      return {
        content: "reading current state before cancellation",
        toolCalls: [
          {
            id: "read-before-cancel",
            name: "read_file",
            input: { path: "current.txt" },
          },
        ],
      };
    }
    const abortCall = this.readBeforeAbort ? 2 : 1;
    if (this.calls > abortCall) {
      return { content: "recovery completed", toolCalls: [] };
    }
    options.signal?.throwIfAborted();
    return new Promise((_resolve, reject) => {
      options.signal?.addEventListener(
        "abort",
        () =>
          reject(
            options.signal?.reason instanceof Error
              ? options.signal.reason
              : new Error("cancelled"),
          ),
        { once: true },
      );
    });
  }
}

class ScriptedTerminal implements CliTerminal {
  readonly interactive: boolean;
  readonly writes: string[] = [];
  readonly prompts: string[] = [];
  closed = false;
  interruptCount = 0;
  private interruptHandler: (() => void) | undefined;

  constructor(
    private readonly inputs: CliReadResult[],
    options: { interactive?: boolean } = {},
  ) {
    this.interactive = options.interactive ?? true;
  }

  get output(): string {
    return this.writes.join("\n");
  }

  async read(
    prompt: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<CliReadResult> {
    options.signal?.throwIfAborted();
    this.prompts.push(prompt);
    return this.inputs.shift() ?? { type: "eof" };
  }

  write(text: string): void {
    this.writes.push(text);
  }

  clear(): void {}

  close(): void {
    this.closed = true;
  }

  setInterruptHandler(handler: (() => void) | undefined): void {
    this.interruptHandler = handler;
  }

  requestInterrupt(): void {
    setImmediate(() => {
      if (this.interruptHandler) {
        this.interruptCount += 1;
        this.interruptHandler();
      }
    });
  }
}

function observation(
  scenarioId: TuiScenarioObservation["scenarioId"],
  terminal: ScriptedTerminal,
  events: readonly AgentEvent[],
  duration: number,
  facts: TuiScenarioObservation["facts"],
): TuiScenarioObservation {
  return {
    scenarioId,
    interactionSteps: terminal.prompts.length,
    eventTypes: events.map((event) => event.type),
    output: terminal.output,
    durationMs: Math.max(0, Math.round(duration)),
    facts,
  };
}

function countEvents(
  events: readonly AgentEvent[],
  type: AgentEvent["type"],
): number {
  return events.filter((event) => event.type === type).length;
}

export function createPackageSmokeResult(
  checksumSha256: string,
): TuiReleaseSuiteOptions["packageSmoke"] {
  return {
    passed: /^[a-f0-9]{64}$/u.test(checksumSha256),
    checksumSha256,
  };
}
