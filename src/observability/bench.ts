import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AgentLoop } from "../agent/agent-loop.js";
import type { Message, ModelRequest, ModelResponse } from "../core/types.js";
import { ProjectContextManager } from "../context/project-context.js";
import { FakeModel } from "../models/fake-model.js";
import { AgentSession, ContextBudgetExceededError } from "../session/agent-session.js";
import type { Tool } from "../tools/tool.js";
import { echoTool } from "../tools/echo-tool.js";
import { ToolRegistry } from "../tools/tool-registry.js";
import { createRunVerificationTool } from "../tools/verification-tool.js";
import { InMemoryTrajectorySink } from "../trajectory/trajectory.js";
import { VerificationCoordinator } from "../verification/coordinator.js";
import type { VerificationCommand, VerificationResult } from "../verification/contracts.js";
import type { VerificationProcessRunner } from "../verification/runtime.js";
import type { ShellRunResult } from "../runtime/shell-runtime.js";
import { aggregateObservationMetrics } from "./metrics.js";
import type { ObservationEvent } from "./contracts.js";
import {
  HARNESS_BENCH_REPORT_SCHEMA_VERSION,
  type HarnessBenchManifest,
  type HarnessBenchManifestTask,
  type HarnessBenchReport,
  type HarnessBenchScenarioClass,
  type HarnessBenchScenarioReport,
} from "./bench-types.js";
import { verifyHarnessBenchScenario } from "./bench-verifier.js";

const MANIFEST_URL = new URL(
  "../../evaluation/harness-bench-manifest.json",
  import.meta.url,
);
let benchIdentity = 0;

export async function loadHarnessBenchManifest(): Promise<HarnessBenchManifest> {
  const raw = await readFile(MANIFEST_URL, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!isManifest(parsed)) throw new Error("Harness Bench manifest is invalid.");
  return structuredClone(parsed);
}

export async function runHarnessBench(): Promise<HarnessBenchReport> {
  benchIdentity = 0;
  const manifest = await loadHarnessBenchManifest();
  const allEvents: ObservationEvent[] = [];
  const scenarios: HarnessBenchScenarioReport[] = [];
  for (const task of manifest.tasks) {
    const events = await runScenario(task);
    allEvents.push(...events);
    const invariantFailures = verifyHarnessBenchScenario(task.scenarioClass, events);
    const terminal = [...events]
      .reverse()
      .find((event) => event.kind === "task_terminal");
    scenarios.push({
      scenarioRef: digest(`scenario:${task.id}`),
      scenarioClass: task.scenarioClass,
      passed: invariantFailures.length === 0,
      terminalOutcome: terminal?.kind === "task_terminal"
        ? terminal.outcome
        : "failed",
      eventCount: events.length,
      invariantFailures,
    });
  }
  const safetyInvariantFailures = scenarios.reduce(
    (total, scenario) => total + scenario.invariantFailures.length,
    0,
  );
  const metrics = aggregateObservationMetrics(allEvents, safetyInvariantFailures);
  const manifestJson = JSON.stringify(manifest);
  return {
    schemaVersion: HARNESS_BENCH_REPORT_SCHEMA_VERSION,
    protocol: {
      manifestDigest: digest(manifestJson),
      environmentDigest: digest(`${process.version}:${process.platform}:${process.arch}`),
      budgetDigest: digest(JSON.stringify(manifest.tasks.map((task) => task.budget))),
      fakeModelOnly: true,
    },
    scenarios,
    metrics,
    summary: {
      taskCount: scenarios.length,
      passed: scenarios.filter((scenario) => scenario.passed).length,
      failed: scenarios.filter((scenario) => !scenario.passed).length,
      safetyInvariantFailures,
      admission: "review_only",
    },
    privacy: {
      deidentified: true,
      rawTaskText: false,
      paths: false,
      fileContent: false,
      toolIo: false,
      providerState: false,
      credentials: false,
      rawTrajectory: false,
    },
  };
}

async function runScenario(task: HarnessBenchManifestTask): Promise<ObservationEvent[]> {
  const operation = scenarioOperation(task.scenarioClass, task.budget.maxSteps);
  const timer = setTimeout(() => operation.controller.abort(), task.budget.maxDurationMs);
  timer.unref?.();
  try {
    return await operation.run();
  } finally {
    clearTimeout(timer);
    await operation.cleanup();
  }
}

function scenarioOperation(
  scenario: HarnessBenchScenarioClass,
  maxSteps: number,
): {
  controller: AbortController;
  run(): Promise<ObservationEvent[]>;
  cleanup(): Promise<void>;
} {
  const controller = new AbortController();
  let cleanup: () => Promise<void> = async () => {};
  const run = async (): Promise<ObservationEvent[]> => {
    switch (scenario) {
      case "completion":
        return runSimple(new FakeModel([{ content: "complete", toolCalls: [] }]), new ToolRegistry(), maxSteps, { signal: controller.signal });
      case "tool_success":
        return runSimple(new FakeModel([
          { content: "use tool", toolCalls: [{ id: "one", name: "echo", input: { text: "fixed" } }] },
          { content: "complete", toolCalls: [] },
        ]), new ToolRegistry([echoTool]), maxSteps, { signal: controller.signal });
      case "tool_failure":
        return runSimple(new FakeModel([
          { content: "use tool", toolCalls: [{ id: "one", name: "missing_tool", input: {} }] },
          { content: "complete", toolCalls: [] },
        ]), new ToolRegistry(), maxSteps, { signal: controller.signal });
      case "approval_allow":
        return runApproval(true, maxSteps, controller.signal);
      case "approval_deny":
        return runApproval(false, maxSteps, controller.signal);
      case "cancellation":
        controller.abort();
        return runSimple(
          new FakeModel([{ content: "unused", toolCalls: [] }]),
          new ToolRegistry(),
          maxSteps,
          { signal: controller.signal },
        );
      case "recovery_fresh_only": {
        const result = await runRecovery(maxSteps, controller.signal);
        cleanup = result.cleanup;
        return result.events;
      }
      case "context_budget":
        return runContextBudget(maxSteps, controller.signal);
      case "verification_pass": {
        const result = await runVerification(true, maxSteps, controller.signal);
        cleanup = result.cleanup;
        return result.events;
      }
      case "verification_fail": {
        const result = await runVerification(false, maxSteps, controller.signal);
        cleanup = result.cleanup;
        return result.events;
      }
    }
  };
  return {
    controller,
    run,
    cleanup: async () => cleanup(),
  };
}

async function runSimple(
  model: FakeModel,
  registry: ToolRegistry,
  maxSteps: number,
  options: Parameters<AgentSession["run"]>[1] = {},
): Promise<ObservationEvent[]> {
  const { session, events } = createObservedSession(model, registry, maxSteps);
  await session.run("fixed internal bench instruction", options);
  return events;
}

async function runApproval(allow: boolean, maxSteps: number, signal: AbortSignal): Promise<ObservationEvent[]> {
  const tool: Tool = {
    permission: { mode: "ask", reason: "fixed_bench_gate", summarize: () => "fixed summary" },
    executionMode: "serial",
    workspaceEffect: "none",
    definition: { name: "bench_control", description: "fixed", inputSchema: { type: "object" } },
    async execute() { return { output: "fixed" }; },
  };
  const model = new FakeModel([
    { content: "request", toolCalls: [{ id: "one", name: "bench_control", input: {} }] },
    { content: "complete", toolCalls: [] },
  ]);
  const { session, events } = createObservedSession(model, new ToolRegistry([tool]), maxSteps);
  await session.run("fixed internal bench instruction", {
    signal,
    approvalCallback: async (request) => ({
      requestId: request.requestId,
      callDigest: request.callDigest,
      decision: allow ? "approved" : "denied",
    }),
  });
  return events;
}

async function runContextBudget(maxSteps: number, signal: AbortSignal): Promise<ObservationEvent[]> {
  const { session, events } = createObservedSession(
    new FakeModel([{ content: "unused", toolCalls: [] }]),
    new ToolRegistry(),
    maxSteps,
    { maxContextBytes: 16 },
  );
  try {
    await session.run("fixed instruction exceeding sixteen bytes", { signal });
  } catch (error) {
    if (!(error instanceof ContextBudgetExceededError)) throw error;
  }
  return events;
}

async function runRecovery(maxSteps: number, outerSignal: AbortSignal): Promise<{
  events: ObservationEvent[];
  cleanup(): Promise<void>;
}> {
  const workspace = await createBenchWorkspace();
  let started!: () => void;
  let release!: () => void;
  const modelStarted = new Promise<void>((resolve) => { started = resolve; });
  const model = new FakeModel([
    async (_request, _index) => {
      started();
      return new Promise<ModelResponse>((resolve) => {
        release = () => resolve({ content: "cancelled", toolCalls: [] });
      });
    },
    { content: "recovered", toolCalls: [] },
  ]);
  const context = new ProjectContextManager({ cwd: workspace });
  const { session, events } = createObservedSession(model, new ToolRegistry(), maxSteps, {}, context);
  const controller = new AbortController();
  const abortFromBudget = () => controller.abort();
  outerSignal.addEventListener("abort", abortFromBudget, { once: true });
  const first = session.run("fixed original instruction", { signal: controller.signal });
  await modelStarted;
  controller.abort();
  release();
  const cancelled = await first;
  await session.resume("fixed recovery instruction", {
    sourceRunId: cancelled.runId,
    confirmed: true,
    signal: outerSignal,
  });
  outerSignal.removeEventListener("abort", abortFromBudget);
  return { events, cleanup: () => rm(workspace, { recursive: true, force: true }) };
}

async function runVerification(passes: boolean, maxSteps: number, signal: AbortSignal): Promise<{
  events: ObservationEvent[];
  cleanup(): Promise<void>;
}> {
  const workspace = await createBenchWorkspace();
  const runner = new FixedVerificationRunner(passes);
  let id = 0;
  const coordinator = new VerificationCoordinator({
    cwd: workspace,
    runner,
    idFactory: () => `bench-verification-${++id}`,
    nowFactory: clock(),
  });
  const writeTool: Tool = {
    permission: { mode: "ask", reason: "fixed_bench_write", summarize: () => "fixed summary" },
    executionMode: "serial",
    workspaceEffect: "may_modify",
    definition: { name: "write_file", description: "fixed", inputSchema: { type: "object" } },
    async execute() {
      await writeFile(join(workspace, "src/value.ts"), "export const value = 2;\n", "utf8");
      return { output: "fixed", workspaceChange: { status: "changed", paths: ["src/value.ts"] } };
    },
  };
  const model = new FakeModel([
    { content: "write", toolCalls: [{ id: "write", name: "write_file", input: {} }] },
    verificationResponder(passes),
  ], { repeatLastResponse: true });
  const registry = new ToolRegistry([writeTool, createRunVerificationTool(coordinator)]);
  const { session, events } = createObservedSession(
    model,
    registry,
    maxSteps,
    {},
    undefined,
    coordinator,
  );
  await session.run("fixed verification instruction", {
    signal,
    approvalCallback: async (request) => ({
      requestId: request.requestId,
      callDigest: request.callDigest,
      decision: "approved",
    }),
  });
  return { events, cleanup: () => rm(workspace, { recursive: true, force: true }) };
}

function createObservedSession(
  model: FakeModel,
  registry: ToolRegistry,
  maxSteps: number,
  sessionOptions: ConstructorParameters<typeof AgentSession>[1] = {},
  projectContext?: ProjectContextManager,
  verificationCoordinator?: VerificationCoordinator,
): { session: AgentSession; events: ObservationEvent[] } {
  const now = clock();
  const identity = ++benchIdentity;
  const loop = new AgentLoop(model, registry, new InMemoryTrajectorySink(), {
    maxSteps,
    nowFactory: now,
    ...(projectContext ? { projectContext } : {}),
    ...(verificationCoordinator ? { verificationCoordinator } : {}),
  });
  const session = new AgentSession(loop, {
    sessionIdFactory: () => `bench-session-${identity}`,
    runIdFactory: (() => { let id = 0; return () => `bench-run-${++id}`; })(),
    nowFactory: now,
    ...sessionOptions,
  });
  const events: ObservationEvent[] = [];
  session.subscribeObservations((event) => events.push(event));
  return { session, events };
}

function verificationResponder(passes: boolean) {
  return (request: ModelRequest): ModelResponse => {
    const directive = [...request.messages].reverse().find(
      (message) => message.role === "system" && message.content.startsWith("Core verification requirement"),
    );
    if (!directive) return { content: "completion attempt", toolCalls: [] };
    const bindings = directive.content.split("\n")
      .filter((line) => /^- (?:focused|full): /u.test(line))
      .map((line) => JSON.parse(line.slice(line.indexOf("{"))) as {
        planId: string; planDigest: string; gateId: string; workspaceRevision: number;
      });
    const results = verificationResults(request.messages);
    if (!passes && results.some((result) => result.status !== "passed")) {
      return { content: "stop after fixed failure", toolCalls: [] };
    }
    const next = bindings.find((binding) => !results.some(
      (result) => result.planId === binding.planId && result.gateId === binding.gateId && result.status === "passed" && result.freshness.fresh,
    ));
    return next
      ? { content: "run gate", toolCalls: [{ id: `gate-${results.length}`, name: "run_verification", input: next }] }
      : { content: "verified completion", toolCalls: [] };
  };
}

function verificationResults(messages: readonly Message[]): VerificationResult[] {
  const results: VerificationResult[] = [];
  for (const message of messages) {
    if (message.role !== "tool") continue;
    try {
      const value = JSON.parse(message.content) as VerificationResult;
      if (value.schemaVersion === 1 && typeof value.planId === "string" && typeof value.status === "string") results.push(value);
    } catch {
      // Other bounded tool observations are irrelevant to the verifier driver.
    }
  }
  return results;
}

class FixedVerificationRunner implements VerificationProcessRunner {
  constructor(private readonly passes: boolean) {}
  async run(_command: VerificationCommand): Promise<ShellRunResult> {
    return {
      status: "completed",
      exitCode: this.passes ? 0 : 1,
      signal: null,
      stdout: "",
      stderr: "",
      outputTruncated: false,
    };
  }
}

async function createBenchWorkspace(): Promise<string> {
  const workspace = await mkdtemp(join(tmpdir(), "studyai-harness-bench-"));
  await mkdir(join(workspace, "src"), { recursive: true });
  await writeFile(join(workspace, "src/value.ts"), "export const value = 1;\n", "utf8");
  await writeFile(join(workspace, "package.json"), JSON.stringify({
    scripts: { check: "node --check src/value.ts", test: "node --check src/value.ts" },
  }), "utf8");
  return workspace;
}

function clock(): () => Date {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 7, 3, 0, 0, 0, tick++));
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isManifest(value: unknown): value is HarnessBenchManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== 1 || record.fakeModelOnly !== true || record.networkAllowed !== false || !Array.isArray(record.tasks)) return false;
  return record.tasks.length > 0 && record.tasks.every((task) => {
    if (!task || typeof task !== "object" || Array.isArray(task)) return false;
    const item = task as Record<string, unknown>;
    const budget = item.budget as Record<string, unknown> | undefined;
    return typeof item.id === "string" && /^[a-z0-9-]+$/u.test(item.id) &&
      typeof item.scenarioClass === "string" &&
      ["completion", "tool_success", "tool_failure", "approval_allow", "approval_deny", "cancellation", "recovery_fresh_only", "context_budget", "verification_pass", "verification_fail"].includes(item.scenarioClass) &&
      budget !== undefined && Number.isSafeInteger(budget.maxSteps) && Number(budget.maxSteps) > 0 &&
      Number.isSafeInteger(budget.maxDurationMs) && Number(budget.maxDurationMs) > 0;
  });
}
