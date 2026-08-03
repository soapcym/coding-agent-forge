import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { ProjectContextSnapshot } from "../src/context/project-context.js";
import { ExtensionRegistry } from "../src/extensions/registry.js";
import { HookDispatcher, type HookEventProjection } from "../src/hooks/dispatcher.js";
import type { HookManifestV1 } from "../src/hooks/contracts.js";
import { HookRegistry } from "../src/hooks/registry.js";
import { McpServerRegistry } from "../src/mcp/registry.js";
import { FakeModel } from "../src/models/fake-model.js";
import { aggregateObservationMetrics } from "../src/observability/metrics.js";
import type { ObservationEvent } from "../src/observability/contracts.js";
import type { PlanProjection } from "../src/planning/contracts.js";
import { PluginContributionBridge } from "../src/plugins/bridge.js";
import { computePluginBundleIntegrity } from "../src/plugins/contracts.js";
import { memoryPluginBundleCandidate, memoryPluginTransportDigest } from "../src/plugins/loader.js";
import { PluginLifecycleManager } from "../src/plugins/manager.js";
import { SkillCatalog } from "../src/skills/runtime.js";
import type { SkillProjection } from "../src/skills/projection.js";
import {
  SubagentContractError,
  decodeSubagentResult,
  decodeSubagentTaskContract,
  subagentExtensionManifest,
  type SubagentResultV1,
  type SubagentTaskContractV1,
} from "../src/subagents/contracts.js";
import { buildSubagentDelegatedContext } from "../src/subagents/context.js";
import { DisabledProviderSubagentExecutor, FakeModelSubagentExecutor, FixtureSubagentExecutor } from "../src/subagents/executor.js";
import { SubagentObservationAdapter } from "../src/subagents/observability.js";
import {
  SubagentOrchestrator,
  SubagentOrchestratorError,
  type SubagentPermissionGate,
} from "../src/subagents/orchestrator.js";
import {
  decodeSubagentProjection,
  formatTuiSubagentProjection,
  projectGuiSubagentProjection,
} from "../src/subagents/projection.js";
import { SubagentRoleCatalog } from "../src/subagents/roles.js";
import type { VerificationCompletionEvidence } from "../src/verification/contracts.js";
import { runHarnessBench } from "../src/observability/bench.js";

describe("Action 31 controlled Sub-Agent orchestration", () => {
  it("strictly decodes the role and task contract and rejects unknown authority or recursive delegation", () => {
    expect(decodeSubagentTaskContract(contract())).toMatchObject({
      role: "research", delegationDepth: 1, workspaceMode: "isolated_child",
      allowedToolCategories: ["read"],
    });
    const attacks = [
      { ...contract(), spawnChild: true },
      { ...contract(), role: "administrator" },
      { ...contract(), delegationDepth: 2 },
      { ...contract(), workspaceMode: "main_workspace" },
      { ...contract(), allowedToolCategories: ["control"] },
      { ...contract(), objective: "read /Users/private/secret.txt" },
    ];
    for (const attack of attacks) expect(() => decodeSubagentTaskContract(attack)).toThrow(SubagentContractError);
    const sparse: unknown[] = []; sparse.length = 1;
    expect(() => decodeSubagentTaskContract({ ...contract(), allowedToolCategories: sparse })).toThrow(SubagentContractError);
  });

  it("uses fixed Core role templates and a zero-capability A26 declaration", () => {
    const manifest = subagentExtensionManifest();
    expect(manifest).toMatchObject({ kind: "subagent", capabilityRequests: [], configSchema: { kind: "none" } });
    const extensions = extensionRegistry();
    extensions.register(manifest);
    expect(extensions.resolve("core.subagents", "1.0.0")?.manifest.contributions).toHaveLength(4);
    expect(() => createFixture({ contract: contract({ role: "research", allowedToolCategories: ["write"] }) })).toThrowError(
      expect.objectContaining({ code: "SUBAGENT_LIMIT" }),
    );
  });

  it("delegates only budgeted A23/A24/A27/A30 safe summaries without raw chat, paths, content, tool I/O, provider state, secrets, or grants", () => {
    const built = contextFor(contract(), { observations: [hookEvent("tool_requested"), hookEvent("subagent_lifecycle")] });
    expect(built).toMatchObject({
      workingSet: { readFileCount: 1, modifiedFileCount: 1, verification: "pending" },
      plan: { step: { stepId: "step-1" } },
      skills: { selectedCount: 1 },
      authority: { rawChat: false, pathsOrContent: false, rawToolIo: false, providerState: false, secrets: false, priorGrants: false, childSpawn: false, mainWorkspaceMutation: false },
    });
    expect(built.budget.usedBytes).toBeLessThanOrEqual(built.budget.maxBytes);
    expect(JSON.stringify(built)).not.toMatch(/private task|src\/private|raw tool output|provider state|token-value|approval-grant/iu);
    const small = contextFor(contract({ contextBudgetBytes: 2048 }), { observations: Array.from({ length: 40 }, () => hookEvent("tool_requested")) });
    expect(small.budget).toMatchObject({ maxBytes: 2048, trimmed: true });
    const task = contract({ taskId: "forged", cancelRef: hash("forged-cancel") });
    const forged = structuredClone(contextFor(task)) as ReturnType<typeof contextFor> & { rawChat?: string };
    forged.rawChat = "private task";
    const orchestrator = new SubagentOrchestrator({ parentRunRef: "run-1", executor: new FixtureSubagentExecutor(() => result(task)) });
    expect(() => orchestrator.create(task, forged, plan())).toThrowError(expect.objectContaining({ code: "SUBAGENT_VALIDATION_FAILED" }));
  });

  it("runs a research fixture through created/queued/running/completed under Core-owned state", async () => {
    const audit = vi.fn();
    const fixture = createFixture({ audit });
    await fixture.orchestrator.run("task-1");
    expect(fixture.orchestrator.projection()).toMatchObject({ completedCount: 1, activeCount: 0, entries: [{ state: "completed", role: "research" }] });
    expect(audit.mock.calls.map(([event]) => event.kind === "state_changed" ? event.state : event.kind)).toEqual(["created", "queued", "running", "completed"]);
  });

  it("supports only a deterministic one-turn no-tool FakeModel execution surface", async () => {
    const task = contract();
    const model = new FakeModel([{ content: JSON.stringify(result(task)), toolCalls: [] }]);
    const fixture = createFixture({ contract: task, executor: new FakeModelSubagentExecutor(model) });
    await fixture.orchestrator.run("task-1");
    expect(fixture.orchestrator.projection().completedCount).toBe(1);
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]?.tools).toEqual([]);
    expect(JSON.stringify(model.requests[0])).not.toMatch(/src\/private|raw tool output|provider state|token-value|approval-grant/iu);
  });

  it("enforces single concurrency, task/aggregate budgets, duplicate cancel refs, and loop detection", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
    const executor = new FixtureSubagentExecutor(async ({ contract: task }) => { await gate; return result(task); });
    const first = createFixture({ executor });
    const secondContract = contract({ taskId: "task-2", cancelRef: hash("cancel-2"), objective: "Review bounded facts" });
    first.orchestrator.create(secondContract, contextFor(secondContract), plan());
    const running = first.orchestrator.run("task-1");
    await vi.waitFor(() => expect(first.orchestrator.projection().activeCount).toBe(1));
    await expect(first.orchestrator.run("task-2")).rejects.toMatchObject({ code: "SUBAGENT_CONCURRENCY_LIMIT" });
    release(); await running;

    const loop = contract({ taskId: "loop", cancelRef: hash("loop-cancel") });
    expect(() => first.orchestrator.create(loop, contextFor(loop), plan())).toThrowError(expect.objectContaining({ code: "SUBAGENT_LOOP_DETECTED" }));
    const duplicateCancel = contract({ taskId: "task-3", cancelRef: hash("cancel-2"), objective: "Different bounded review" });
    expect(() => first.orchestrator.create(duplicateCancel, contextFor(duplicateCancel), plan())).toThrowError(expect.objectContaining({ code: "SUBAGENT_DUPLICATE" }));
    expect(() => createFixture({ options: { maxTotalSteps: 1 }, contract: contract({ stepBudget: 2 }) })).toThrowError(expect.objectContaining({ code: "SUBAGENT_LIMIT" }));
    const terminal = contract({ taskId: "terminal", cancelRef: hash("terminal-cancel") });
    const terminalContext = buildSubagentDelegatedContext({ contract: terminal, project: projectSnapshot(), plan: plan({ stepStatus: "completed" }), skills: skillProjection() });
    expect(() => first.orchestrator.create(terminal, terminalContext, plan({ stepStatus: "completed" }))).toThrowError(expect.objectContaining({ code: "SUBAGENT_PARENT_STALE" }));
  });

  it("requires a fresh parent approval for every child tool request and blocks denial", async () => {
    const authorize = vi.fn(async () => ({ decision: "denied" as const, reason: "user" as const }));
    const executor = new FixtureSubagentExecutor(async ({ contract: task }, control) => {
      await control.requestPermission({ requestRef: hash("request-1"), purposeRef: hash("purpose-1"), category: "read", workspaceMode: "isolated_child" });
      return result(task);
    });
    const fixture = createFixture({ executor, permissionGate: { authorize } });
    await fixture.orchestrator.run("task-1");
    expect(fixture.orchestrator.projection().entries[0]).toMatchObject({ state: "blocked", failureCategory: "approval" });
    expect(authorize).toHaveBeenCalledOnce();

    let sequence = 0;
    const approved: SubagentPermissionGate = { authorize: vi.fn(async () => ({ decision: "approved" as const, approvalRef: hash(`approval-${++sequence}`), fresh: true as const })) };
    const twice = new FixtureSubagentExecutor(async ({ contract: task }, control) => {
      expect(await control.requestPermission({ requestRef: hash("request-a"), purposeRef: hash("purpose-a"), category: "read", workspaceMode: "isolated_child" })).toMatchObject({ approved: true, evidenceRef: expect.stringMatching(/^[a-f0-9]{64}$/u) });
      expect(await control.requestPermission({ requestRef: hash("request-b"), purposeRef: hash("purpose-b"), category: "read", workspaceMode: "isolated_child" })).toMatchObject({ approved: true, evidenceRef: expect.stringMatching(/^[a-f0-9]{64}$/u) });
      return result(task);
    });
    const allowed = createFixture({ executor: twice, permissionGate: approved });
    await allowed.orchestrator.run("task-1");
    expect(approved.authorize).toHaveBeenCalledTimes(2);
  });

  it("rejects malformed, leaking, mismatched, over-budget, and evidence-free child results", async () => {
    expect(() => decodeSubagentResult({ ...result(contract()), rawOutput: "private" })).toThrow(SubagentContractError);
    expect(() => decodeSubagentResult({ ...result(contract()), summary: { disposition: "ready", findings: [{ category: "fact", statement: "see src/private.ts" }] } })).toThrow(SubagentContractError);
    for (const invalid of [
      result(contract(), { taskId: "other" }),
      result(contract(), { stepsUsed: 17 }),
      result(contract(), { evidence: [] }),
      result(contract(), { evidence: [{ evidenceRef: hash("fabricated-parent-evidence"), kind: "context", fresh: true, parentOwned: true }] }),
    ]) {
      const fixture = createFixture({ executor: new FixtureSubagentExecutor(() => invalid) });
      await fixture.orchestrator.run("task-1");
      expect(fixture.orchestrator.projection().entries[0]).toMatchObject({ state: "failed", failureCategory: "validation" });
    }
  });

  it("holds implement/verify results in verifying until the parent Plan and fresh Verification evidence adjudicate completion", async () => {
    const task = contract({
      role: "implement", allowedToolCategories: ["read", "write", "verification"],
      expectedVerification: { required: true, gateKinds: ["focused"] }, stepBudget: 20,
    });
    const fixture = createFixture({ contract: task, executor: new FixtureSubagentExecutor(() => result(task, {
      summary: { disposition: "changes_proposed", findings: [{ category: "change", statement: "Bounded isolated change proposed" }] },
      evidence: [{ evidenceRef: hash("plan-step:plan-1:step-1"), kind: "plan", fresh: true, parentOwned: true }],
    })) });
    await fixture.orchestrator.run("task-1");
    expect(fixture.orchestrator.projection().entries[0]?.state).toBe("verifying");
    expect(() => fixture.orchestrator.adjudicate("task-1", { plan: plan({ stepStatus: "completed", revision: 2 }), verification: verification("incomplete") }))
      .toThrowError(expect.objectContaining({ code: "SUBAGENT_VALIDATION_FAILED" }));
    expect(fixture.orchestrator.projection().entries[0]).toMatchObject({ state: "blocked", failureCategory: "verification" });

    const success = createFixture({ contract: task, executor: new FixtureSubagentExecutor(() => result(task, {
      evidence: [{ evidenceRef: hash("plan-step:plan-1:step-1"), kind: "plan", fresh: true, parentOwned: true }],
    })) });
    await success.orchestrator.run("task-1");
    success.orchestrator.adjudicate("task-1", { plan: plan({ stepStatus: "completed", revision: 2 }), verification: verification("verified") });
    expect(success.orchestrator.projection().entries[0]?.state).toBe("completed");
  });

  it("isolates cancellation, timeout, executor errors, and keeps real provider execution disabled", async () => {
    const queued = createFixture();
    queued.orchestrator.cancel(hash("cancel-1"));
    expect(queued.orchestrator.projection().entries[0]?.state).toBe("cancelled");

    const preCancelled = createFixture({ contract: contract({ taskId: "pre-cancelled", cancelRef: hash("pre-cancelled") }) });
    const preCancelledSignal = new AbortController();
    preCancelledSignal.abort();
    await preCancelled.orchestrator.run("pre-cancelled", preCancelledSignal.signal);
    expect(preCancelled.orchestrator.projection().entries[0]).toMatchObject({ state: "cancelled", failureCategory: "cancelled" });

    const activeCancel = createFixture({ contract: contract({ taskId: "active-cancel", cancelRef: hash("active-cancel") }), executor: new FixtureSubagentExecutor(() => new Promise(() => {})) });
    const activeExecution = activeCancel.orchestrator.run("active-cancel");
    await vi.waitFor(() => expect(activeCancel.orchestrator.projection().entries[0]?.state).toBe("running"));
    activeCancel.orchestrator.cancel(hash("active-cancel"));
    await activeExecution;
    expect(activeCancel.orchestrator.projection().entries[0]).toMatchObject({ state: "cancelled", failureCategory: "cancelled" });

    const timeoutTask = contract({ timeBudgetMs: 5 });
    const timeout = createFixture({ contract: timeoutTask, executor: new FixtureSubagentExecutor(() => new Promise(() => {})) });
    await timeout.orchestrator.run("task-1");
    expect(timeout.orchestrator.projection().entries[0]).toMatchObject({ state: "failed", failureCategory: "timeout" });

    const failed = createFixture({ executor: new FixtureSubagentExecutor(() => { throw new Error("private executor failure"); }) });
    await failed.orchestrator.run("task-1");
    expect(failed.orchestrator.projection().entries[0]).toMatchObject({ state: "failed", failureCategory: "runtime" });

    const disabled = createFixture({ executor: new DisabledProviderSubagentExecutor() });
    await disabled.orchestrator.run("task-1");
    expect(disabled.orchestrator.projection().entries[0]).toMatchObject({ state: "failed", failureCategory: "runtime" });
  });

  it("uses fresh-only recovery without reviving old children, calls, approvals, or authority", async () => {
    let release!: () => void;
    const running = createFixture({ executor: new FixtureSubagentExecutor(async ({ contract: task }, control) => {
      await control.requestPermission({ requestRef: hash("old-request"), purposeRef: hash("old-purpose"), category: "read", workspaceMode: "isolated_child" });
      await new Promise<void>((resolveGate) => { release = resolveGate; });
      return result(task);
    }), permissionGate: { authorize: async () => ({ decision: "approved", approvalRef: hash("old-approval"), fresh: true }) } });
    const execution = running.orchestrator.run("task-1");
    await vi.waitFor(() => expect(running.orchestrator.projection().entries[0]?.state).toBe("running"));
    running.orchestrator.freshOnlyRecover("run-2");
    release(); await execution;
    expect(running.orchestrator.projection()).toMatchObject({ generation: 2, totalCount: 0, entries: [] });
    await expect(running.orchestrator.run("task-1")).rejects.toMatchObject({ code: "SUBAGENT_NOT_FOUND" });
    const stale = contract({ taskId: "new-task", cancelRef: hash("new-cancel") });
    expect(() => running.orchestrator.create(stale, contextFor(stale), plan())).toThrowError(expect.objectContaining({ code: "SUBAGENT_PARENT_STALE" }));
  });

  it("accepts Plugin role alias metadata only while enabled and revokes it on disable", async () => {
    const roles = new SubagentRoleCatalog();
    const extensions = extensionRegistry();
    const skills = new SkillCatalog(extensions);
    const bridge = new PluginContributionBridge({ skills, mcpServers: new McpServerRegistry(extensions), subagents: roles });
    const manager = new PluginLifecycleManager({ extensions, bridge, coreApiVersion: "1.0.0", platform: "darwin", architecture: "arm64" });
    const descriptor = pluginBundle();
    const stage = manager.stage(memoryPluginBundleCandidate({ descriptor, source: "builtin", expectedTransportDigest: memoryPluginTransportDigest(descriptor), provenanceRef: descriptor.source.provenanceRef }));
    manager.validate(stage); manager.install(stage); await manager.enable("subagent.plugin", binding());
    expect(manager.projection().entries[0]).toMatchObject({ subagentRoleCount: 1 });
    const pluginTask = contract({ roleBinding: { source: "plugin_metadata", roleRef: hash("plugin-role") } });
    const active = createFixture({ roles, contract: pluginTask });
    await active.orchestrator.run("task-1");
    expect(active.orchestrator.projection().completedCount).toBe(1);
    const queued = createFixture({ roles, contract: contract({ taskId: "queued-plugin", cancelRef: hash("queued-plugin-cancel"), roleBinding: { source: "plugin_metadata", roleRef: hash("plugin-role") } }) });
    await manager.disable("subagent.plugin");
    expect(roles.pluginMetadataCount()).toBe(0);
    await queued.orchestrator.run("queued-plugin");
    expect(queued.orchestrator.projection().entries[0]).toMatchObject({ state: "blocked", failureCategory: "plugin_disabled" });
    expect(() => createFixture({ roles, contract: pluginTask })).toThrowError(expect.objectContaining({ code: "SUBAGENT_PLUGIN_ROLE_DISABLED" }));
  });

  it("projects only refs/counts/status/failure, emits Hook-safe observations, and keeps TUI/GUI/Electron boundaries data-only", async () => {
    const events: ObservationEvent[] = [];
    const observation = new SubagentObservationAdapter({ sessionId: "private-session", runId: "private-run", listener: (event) => events.push(event), now: () => new Date("2026-08-03T00:00:00.000Z") });
    const fixture = createFixture({ audit: observation.listener() });
    await fixture.orchestrator.run("task-1");
    const projection = fixture.orchestrator.projection();
    expect(JSON.parse(formatTuiSubagentProjection(projection))).toEqual(projectGuiSubagentProjection(projection));
    expect(decodeSubagentProjection(projection)).toEqual(projection);
    expect(JSON.stringify(projection)).not.toMatch(/task-1|private objective|boundary|cancel-1|approval|path|content|input|output|secret/iu);
    expect(aggregateObservationMetrics(events)).toMatchObject({ subagentLifecycleEvents: 4, subagentsCompleted: 1, subagentFailures: 0 });
    expect(JSON.stringify(events)).not.toMatch(/private-session|private-run|task-1|objective|path|content|input|output|secret/iu);

    const extensions = extensionRegistry();
    const hooks = new HookRegistry({ extensions, sessionRef: "session-1", runRef: "run-1", workspaceTrusted: true });
    const received: HookEventProjection[] = [];
    await hooks.register(hookManifest(), { ...binding(), sourceTrusted: true, observer: (event) => { received.push(event); } });
    await new HookDispatcher(hooks).dispatchObservation(events.at(-1)!);
    expect(received[0]).toMatchObject({ event: "subagent_lifecycle", payload: { role: "research", state: "completed" } });
    expect(JSON.stringify(received)).not.toMatch(/objective|path|content|approval|secret/iu);

    const sources = await Promise.all([
      readFile(resolve("src/subagents/projection.ts"), "utf8"),
      readFile(resolve("src/gui-prototype/core-contract.ts"), "utf8"),
      readFile(resolve("src/electron/ipc-router.ts"), "utf8"),
    ]);
    expect(sources.join("\n")).not.toMatch(/subagents\/(?:orchestrator|executor|roles)|SubagentOrchestrator|SubagentExecutor|child_process|dynamic\s+import|import\(/u);
  });

  it("preserves A26-A30 compatibility and the fixed offline Harness Bench", async () => {
    const report = await runHarnessBench();
    expect(report.summary).toEqual({ taskCount: 10, passed: 10, failed: 0, safetyInvariantFailures: 0, admission: "review_only" });
    expect(report.protocol.fakeModelOnly).toBe(true);
  });
});

function createFixture(overrides: {
  contract?: SubagentTaskContractV1;
  executor?: FixtureSubagentExecutor | FakeModelSubagentExecutor | DisabledProviderSubagentExecutor;
  permissionGate?: SubagentPermissionGate;
  roles?: SubagentRoleCatalog;
  audit?: ConstructorParameters<typeof SubagentOrchestrator>[0]["audit"];
  options?: Partial<ConstructorParameters<typeof SubagentOrchestrator>[0]>;
} = {}) {
  const task = overrides.contract ?? contract();
  const executor = overrides.executor ?? new FixtureSubagentExecutor(({ contract: current }) => result(current));
  const orchestrator = new SubagentOrchestrator({ parentRunRef: "run-1", executor, roles: overrides.roles, permissionGate: overrides.permissionGate, audit: overrides.audit, ...overrides.options });
  orchestrator.create(task, contextFor(task), plan());
  return { orchestrator, task };
}

function contract(overrides: Partial<SubagentTaskContractV1> = {}): SubagentTaskContractV1 {
  return {
    schemaVersion: 1,
    taskId: "task-1",
    role: "research",
    roleBinding: { source: "core" },
    objective: "Research a bounded parent plan question",
    scope: { kind: "parent_plan_step", boundaries: ["Use only the current safe projection"] },
    allowedToolCategories: ["read"],
    contextBudgetBytes: 4096,
    stepBudget: 16,
    timeBudgetMs: 1_000,
    cancelRef: hash("cancel-1"),
    deadline: "2099-01-01T00:00:00.000Z",
    expectedVerification: { required: false, gateKinds: [] },
    resultSchema: { kind: "structured_summary_v1", maxSummaryBytes: 2048, evidenceRequired: true },
    parent: { runRef: "run-1", planId: "plan-1", planRevision: 1, stepId: "step-1", workspaceRevision: 1 },
    delegationDepth: 1,
    workspaceMode: "isolated_child",
    ...overrides,
  };
}

function result(task: SubagentTaskContractV1, overrides: Partial<SubagentResultV1> = {}): SubagentResultV1 {
  return {
    schemaVersion: 1,
    taskId: task.taskId,
    role: task.role,
    outcome: "succeeded",
    stepsUsed: 1,
    summary: { disposition: "ready", findings: [{ category: "fact", statement: "Bounded structured finding" }] },
    evidence: [{ evidenceRef: hash(`plan-step:${task.parent.planId}:${task.parent.stepId}`), kind: "plan", fresh: true, parentOwned: true }],
    ...overrides,
  };
}

function plan(overrides: { stepStatus?: PlanProjection["steps"][number]["status"]; revision?: number } = {}): PlanProjection {
  const status = overrides.stepStatus ?? "in_progress";
  return {
    schemaVersion: 1, planId: "plan-1", revision: overrides.revision ?? 1, status: status === "completed" ? "completed" : "active",
    stepCount: 1, completedCount: status === "completed" ? 1 : 0, pendingCount: status === "completed" ? 0 : 1,
    awaitingApprovalCount: 0, verifyingCount: 0, blockedCount: 0, staleCount: 0,
    budget: { proposalsRemaining: 1, replansRemaining: 1, noProgressRemaining: 1, exhausted: false },
    steps: [{ stepId: "step-1", ordinal: 0, status, risk: "low", toolCategories: ["read", "write", "verification"], dependencyCount: 0, evidenceCount: status === "completed" ? 1 : 0, verification: status === "completed" ? "passed" : "pending", freshness: "current" }],
  };
}

function contextFor(task: SubagentTaskContractV1, overrides: { observations?: HookEventProjection[] } = {}) {
  return buildSubagentDelegatedContext({ contract: task, project: projectSnapshot(), plan: plan(), skills: skillProjection(), observations: overrides.observations ?? [hookEvent("plan_updated")] });
}

function projectSnapshot(): ProjectContextSnapshot {
  const source = { kind: "tool_observation" as const, reference: "src/private.ts", digest: hash("source"), observedAt: "2026-08-03T00:00:00.000Z", freshness: "current" as const };
  return {
    schemaVersion: 1, workspaceId: hash("private-workspace"), capturedAt: "2026-08-03T00:00:00.000Z", rebuildReason: "task_start",
    rules: [], repoMap: { summary: { schemaVersion: 1, status: "ready", root: ".", nodes: 1, files: 1, directories: 0, dependencies: 0, bytes: 10, truncated: false, ignoredEntries: 0, skippedEntries: 0, errors: [], snapshotDigest: hash("map") } as never },
    workingSet: {
      schemaVersion: 1, goal: { text: "private task", source: "fresh_user_instruction", updatedAt: "2026-08-03T00:00:00.000Z" },
      constraints: [{ text: "private constraint", source }], confirmedFacts: [{ text: "private fact", source }],
      files: { read: [{ path: "src/private.ts", source }], modified: [{ path: "src/changed.ts", source }] },
      openItems: ["private item"], risks: ["private risk"], verification: { status: "pending", updatedAt: "2026-08-03T00:00:00.000Z" }, invalidations: [],
    },
    budget: { ruleBytes: 0, mapBytes: 100, workingSetBytes: 200, promptBytes: 300, maxPromptBytes: 65536, truncated: false },
  };
}

function skillProjection(): SkillProjection {
  return { schemaVersion: 1, runRef: "run-1", freshness: "fresh", selectedCount: 1, rejectedCount: 0, trimmedCount: 0, instructionBytes: 100, maxInstructionBytes: 1000, selections: [{ skillRef: hash("skill"), version: "1.0.0", source: "builtin", trust: "builtin", trigger: "goal", referenceCount: 1, templateCount: 0, scriptDeclarationCount: 0 }] };
}

function hookEvent(event: HookEventProjection["event"]): HookEventProjection {
  return { schemaVersion: 1, eventRef: hash(`event-${event}`), correlationRef: hash(`correlation-${event}`), sessionRef: hash("session"), runRef: hash("run"), sourceSequence: 1, dispatchSequence: 1, event, payload: Object.freeze({ status: "safe" }) };
}

function verification(status: VerificationCompletionEvidence["status"]): VerificationCompletionEvidence {
  return { schemaVersion: 1, required: true, status, planId: "verification-plan", planDigest: hash("verification-plan"), workspaceRevision: 1, requiredGateIds: ["focused"], passedGateIds: status === "verified" ? ["focused"] : [], reasonCode: status === "verified" ? "fresh_required_gates_passed" : "missing_fresh_evidence" };
}

function pluginBundle() {
  const base = {
    schemaVersion: 1, id: "subagent.plugin", version: "1.0.0",
    source: { type: "builtin", trust: "builtin", provenanceRef: hash("plugin-provenance") }, capabilityRequests: [], dependencies: [],
    compatibility: { coreApi: { min: "1.0.0", max: "1.0.0" }, platforms: ["darwin", "linux", "win32"], architectures: ["arm64", "x64"] },
    configSchemaRefs: [], contributions: { skills: [], mcpServers: [], hooks: [], subagentRoles: [{ role: "research", roleRef: hash("plugin-role") }], uiMetadata: [] },
  };
  return { ...base, integrity: { algorithm: "sha256", digest: computePluginBundleIntegrity(base) } };
}

function hookManifest(): HookManifestV1 {
  return { schemaVersion: 1, id: "subagent.observer", version: "1.0.0", kind: "observer", source: { type: "trusted_host", trust: "trusted_local", sourceRef: hash("hook-source") }, scope: "session", subscriptions: ["subagent_lifecycle"], budget: { maxDeliveriesPerRun: 8, timeoutMs: 50 }, delivery: { mode: "read_only_observer", result: "ignored", failure: "isolated", ordering: "strict", replay: "fresh_only", backpressure: "skip_newest" } };
}

function extensionRegistry(): ExtensionRegistry { return new ExtensionRegistry({ coreApiVersion: "1.0.0", platform: "darwin", architecture: "arm64" }); }
function binding() { return { sessionRef: "session-1", runRef: "run-1", freshOnly: false as const }; }
function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
