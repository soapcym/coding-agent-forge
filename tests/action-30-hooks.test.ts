import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { AgentLoop } from "../src/agent/agent-loop.js";
import { ExtensionRegistry } from "../src/extensions/registry.js";
import {
  HookManifestDecodeError,
  decodeHookManifest,
  type HookManifestV1,
} from "../src/hooks/contracts.js";
import { HookDispatcher } from "../src/hooks/dispatcher.js";
import { HookObservationAdapter } from "../src/hooks/observability.js";
import { decodeHookProjection, formatTuiHookProjection, projectGuiHookProjection } from "../src/hooks/projection.js";
import { HookRegistry, HookRegistryError } from "../src/hooks/registry.js";
import { McpServerRegistry } from "../src/mcp/registry.js";
import { FakeModel } from "../src/models/fake-model.js";
import type { ObservationEvent } from "../src/observability/contracts.js";
import { runHarnessBench } from "../src/observability/bench.js";
import { aggregateObservationMetrics } from "../src/observability/metrics.js";
import { PluginContributionBridge } from "../src/plugins/bridge.js";
import { computePluginBundleIntegrity } from "../src/plugins/contracts.js";
import { memoryPluginBundleCandidate, memoryPluginTransportDigest } from "../src/plugins/loader.js";
import { PluginLifecycleManager } from "../src/plugins/manager.js";
import { SkillCatalog, SkillRuntime } from "../src/skills/runtime.js";
import { AgentSession } from "../src/session/agent-session.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import { InMemoryTrajectorySink } from "../src/trajectory/trajectory.js";

describe("Action 30 restricted Hook system", () => {
  it("decodes only declarative read-only manifests and rejects authority or executable fields", () => {
    expect(decodeHookManifest(manifest())).toEqual(manifest());
    const attacks = [
      { ...manifest(), script: "hooks/run.js" },
      { ...manifest(), subscriptions: ["pre_tool"] },
      { ...manifest(), scope: "workspace" },
      { ...manifest(), capabilityRequests: ["state_transition"] },
      { ...manifest(), delivery: { ...manifest().delivery, result: "state_patch" } },
      { ...manifest(), budget: { ...manifest().budget, timeoutMs: 2_001 } },
      { ...manifest(), source: { type: "trusted_host", trust: "builtin", sourceRef: hash("source") } },
    ];
    for (const attack of attacks) expect(() => decodeHookManifest(attack)).toThrow(HookManifestDecodeError);
    const subscriptions: unknown[] = [];
    Object.defineProperty(subscriptions, "0", { enumerable: true, get: () => "task_terminal" });
    subscriptions.length = 1;
    expect(() => decodeHookManifest({ ...manifest(), subscriptions })).toThrow(HookManifestDecodeError);
  });

  it("fails closed for an untrusted workspace or source before A26 registration", async () => {
    for (const [workspaceTrusted, sourceTrusted] of [[false, true], [true, false]] as const) {
      const extensions = extensionRegistry();
      const registry = hookRegistry(extensions, { workspaceTrusted });
      await expect(registry.register(manifest(), { ...binding(), sourceTrusted, observer: () => undefined }))
        .rejects.toEqual(expect.objectContaining({ code: "HOOK_TRUST_DENIED" }));
      expect(extensions.list()).toEqual([]);
      expect(registry.projection()).toMatchObject({ registeredCount: 0 });
    }
  });

  it("filters events and exposes only immutable safe projections with ordered correlation", async () => {
    const received: Array<{ sequence: number; event: string; serialized: string }> = [];
    const registry = hookRegistry(extensionRegistry());
    await registry.register(manifest({ subscriptions: ["tool_requested", "tool_finished"] }), {
      ...binding(), sourceTrusted: true,
      observer: (event) => {
        received.push({ sequence: event.sourceSequence, event: event.event, serialized: JSON.stringify(event) });
        expect(() => { (event.payload as Record<string, unknown>).state = "mutated"; }).toThrow();
        return { statePatch: "ignored", approval: "allow" };
      },
    });
    const dispatcher = new HookDispatcher(registry);
    const privateEvent = { ...observation("tool_started", 2), path: "/private/project", input: "secret-input", config: { token: "secret" } } as unknown as ObservationEvent;
    const first = dispatcher.dispatchObservation(privateEvent);
    const second = dispatcher.dispatchObservation({
      ...observation("tool_finished", 3), outcome: "succeeded", failureCategory: "none",
    } as ObservationEvent);
    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ delivered: 1 }), expect.objectContaining({ delivered: 1 }),
    ]);
    expect(received.map(({ sequence, event }) => [sequence, event])).toEqual([[2, "tool_requested"], [3, "tool_finished"]]);
    expect(received.map(({ serialized }) => serialized).join(" ")).not.toMatch(/private|secret|path|input|config|token|statePatch|approval/iu);
    await expect(dispatcher.dispatchObservation({ ...observation("task_started", 4), recovery: false } as ObservationEvent)).resolves.toBeUndefined();
  });

  it("supports the closed lifecycle/task/plan/tool/verification/MCP/terminal event set", async () => {
    const delivered: string[] = [];
    const registry = hookRegistry(extensionRegistry());
    await registry.register(manifest(), { ...binding(), sourceTrusted: true, observer: (event) => { delivered.push(event.event); } });
    const dispatcher = new HookDispatcher(registry);
    await dispatcher.startSession(hash("session"), hash("run"));
    await dispatcher.dispatchObservation({ ...observation("task_state_changed", 1), state: "running" } as ObservationEvent);
    await dispatcher.dispatchObservation({ ...observation("plan_updated", 2), status: "active", stepCount: 1, completedCount: 0, blockedCount: 0, staleCount: 0, budgetExhausted: false } as ObservationEvent);
    await dispatcher.dispatchObservation(observation("tool_started", 3));
    await dispatcher.dispatchObservation({ ...observation("tool_finished", 4), outcome: "failed", failureCategory: "tool" } as ObservationEvent);
    await dispatcher.dispatchObservation({ ...observation("verification_finished", 5), outcome: "passed", fresh: true } as ObservationEvent);
    await dispatcher.dispatchObservation({ ...observation("mcp_server_lifecycle", 6), serverRef: hash("server"), state: "ready" } as ObservationEvent);
    await dispatcher.dispatchObservation({ ...observation("task_terminal", 7), outcome: "completed", failureCategory: "none", steps: 1 } as ObservationEvent);
    await dispatcher.endSession(hash("session"), hash("run"), "completed");
    expect(delivered).toEqual([
      "session_started", "task_updated", "plan_updated", "tool_requested", "tool_finished",
      "verification_finished", "mcp_lifecycle", "task_terminal", "session_ended",
    ]);
    expect(registry.projection().registeredCount).toBe(0);
  });

  it("isolates timeout, exception, and cancellation without rejecting dispatch", async () => {
    const registry = hookRegistry(extensionRegistry());
    await registry.register(manifest({ id: "timeout.hook", budget: { maxDeliveriesPerRun: 8, timeoutMs: 5 }, subscriptions: ["task_updated"] }), {
      ...binding(), sourceTrusted: true, observer: () => new Promise(() => {}),
    });
    await registry.register(manifest({ id: "error.hook", subscriptions: ["task_updated"] }), {
      ...binding(), sourceTrusted: true, observer: () => { throw new Error("private observer failure"); },
    });
    const cancelled = new AbortController(); cancelled.abort();
    const dispatcher = new HookDispatcher(registry);
    await expect(dispatcher.dispatchObservation({ ...observation("task_state_changed", 1), state: "running" } as ObservationEvent))
      .resolves.toMatchObject({ matched: 2, timedOut: 1, errors: 1 });
    await expect(dispatcher.dispatchObservation({ ...observation("task_state_changed", 2), state: "running" } as ObservationEvent, cancelled.signal))
      .resolves.toMatchObject({ matched: 2, cancelled: 2 });
  });

  it("observes the real AgentSession safe stream without changing the main task result", async () => {
    const registry = hookRegistry(extensionRegistry());
    await registry.register(manifest({ subscriptions: ["task_updated", "task_terminal"] }), {
      ...binding(), sourceTrusted: true, observer: () => { throw new Error("observer cannot fail the task"); },
    });
    const dispatcher = new HookDispatcher(registry);
    const session = new AgentSession(
      new AgentLoop(new FakeModel([{ content: "done", toolCalls: [] }]), new ToolRegistry(), new InMemoryTrajectorySink()),
      { sessionIdFactory: () => "session-1", runIdFactory: () => "run-1" },
    );
    session.subscribeObservations(dispatcher.observationListener());
    await expect(session.run("private task")).resolves.toMatchObject({ stopReason: "completed", finalAnswer: "done" });
    await dispatcher.drain();
    expect(registry.projection().entries[0]).toMatchObject({ deliveryCount: 3 });
  });

  it("enforces per-Hook, per-dispatch, and queue backpressure budgets", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const registry = hookRegistry(extensionRegistry());
    await registry.register(manifest({ id: "budget.one", subscriptions: ["task_updated"], budget: { maxDeliveriesPerRun: 1, timeoutMs: 100 } }), {
      ...binding(), sourceTrusted: true, observer: () => gate,
    });
    await registry.register(manifest({ id: "budget.two", subscriptions: ["task_updated"] }), {
      ...binding(), sourceTrusted: true, observer: vi.fn(),
    });
    const dispatcher = new HookDispatcher(registry, { maxHooksPerDispatch: 1, maxQueuedDispatches: 1 });
    const first = dispatcher.dispatchObservation({ ...observation("task_state_changed", 1), state: "running" } as ObservationEvent)!;
    const pressured = await dispatcher.dispatchObservation({ ...observation("task_state_changed", 2), state: "running" } as ObservationEvent);
    expect(pressured).toMatchObject({ backpressure: true, matched: 2, skipped: 2 });
    release();
    await expect(first).resolves.toMatchObject({ delivered: 1, skipped: 1 });
    await expect(dispatcher.dispatchObservation({ ...observation("task_state_changed", 3), state: "running" } as ObservationEvent))
      .resolves.toMatchObject({ delivered: 0, skipped: 2 });
  });

  it("registers Plugin Hook metadata without executing bundle content and revokes it on disable/uninstall", async () => {
    const extensions = extensionRegistry();
    const hooks = hookRegistry(extensions);
    const skills = new SkillCatalog(extensions);
    const bridge = new PluginContributionBridge({ skills, skillRuntime: new SkillRuntime(skills), mcpServers: new McpServerRegistry(extensions), hooks });
    const manager = new PluginLifecycleManager({ extensions, bridge, coreApiVersion: "1.0.0", platform: "darwin", architecture: "arm64" });
    const descriptor = pluginBundle();
    const stage = manager.stage(memoryPluginBundleCandidate({
      descriptor, source: "builtin", expectedTransportDigest: memoryPluginTransportDigest(descriptor), provenanceRef: descriptor.source.provenanceRef,
    }));
    manager.validate(stage); manager.install(stage);
    await manager.enable("hooks.plugin", binding());
    expect(hooks.projection()).toMatchObject({ registeredCount: 1, observerCount: 0 });
    const report = await new HookDispatcher(hooks).dispatchObservation({ ...observation("task_terminal", 1), outcome: "completed", failureCategory: "none", steps: 1 } as ObservationEvent);
    expect(report).toMatchObject({ matched: 1, delivered: 0, skipped: 1 });
    await manager.disable("hooks.plugin");
    expect(hooks.projection().registeredCount).toBe(0);
    await manager.uninstall("hooks.plugin");
    expect(extensions.list()).toEqual([]);
  });

  it("uses fresh-only recovery and never replays old registrations, events, or budgets", async () => {
    const calls: string[] = [];
    const extensions = extensionRegistry();
    const registry = hookRegistry(extensions);
    await registry.register(manifest({ subscriptions: ["task_updated"] }), { ...binding(), sourceTrusted: true, observer: (event) => { calls.push(event.runRef); } });
    await new HookDispatcher(registry).dispatchObservation({ ...observation("task_state_changed", 1), state: "running" } as ObservationEvent);
    await registry.beginFreshRun("session-2", "run-2", true);
    expect(registry.projection().registeredCount).toBe(0);
    await expect(registry.register(manifest(), { ...binding(), sourceTrusted: true, observer: () => undefined }))
      .rejects.toEqual(expect.objectContaining({ code: "HOOK_BINDING_STALE" }));
    await registry.register(manifest({ subscriptions: ["task_updated"] }), {
      sessionRef: "session-2", runRef: "run-2", freshOnly: true, sourceTrusted: true,
      observer: (event) => { calls.push(event.runRef); },
    });
    await new HookDispatcher(registry).dispatchObservation({
      ...observation("task_state_changed", 2), sessionRef: hash("session-2"), runRef: hash("run-2"), state: "running",
    } as ObservationEvent);
    expect(calls).toEqual([hash("run"), hash("run-2")]);
  });

  it("emits de-identified registration/dispatch/skip/timeout/error/cleanup metrics", async () => {
    const events: ObservationEvent[] = [];
    const adapter = new HookObservationAdapter({ sessionId: "private-session", runId: "private-run", listener: (event) => events.push(event), now: () => new Date("2026-08-03T00:00:00.000Z") });
    const registry = hookRegistry(extensionRegistry(), { audit: adapter.listener() });
    await registry.register(manifest({ subscriptions: ["task_updated"] }), { ...binding(), sourceTrusted: true, observer: () => undefined });
    await new HookDispatcher(registry).dispatchObservation({ ...observation("task_state_changed", 1), state: "running" } as ObservationEvent);
    await registry.cleanup("session_ended");
    expect(aggregateObservationMetrics(events)).toMatchObject({ hookRegistrations: 1, hookDispatches: 1, hookCleanups: 1 });
    expect(JSON.stringify(events)).not.toMatch(/private-session|private-run|safe\.observer|path|input|output|secret|grant|approval/iu);
  });

  it("shares a strict renderer-safe projection with no dispatch or Node authority", async () => {
    const registry = hookRegistry(extensionRegistry());
    await registry.register(manifest(), { ...binding(), sourceTrusted: true, observer: () => undefined });
    const projection = registry.projection();
    expect(JSON.parse(formatTuiHookProjection(projection))).toEqual(projectGuiHookProjection(projection));
    expect(decodeHookProjection(projection)).toEqual(projection);
    expect(JSON.stringify(projection)).not.toMatch(/safe\.observer|sourceRef|pluginRef|sessionRef|runRef|path|input|output|config|secret|grant|approval|dispatchAuthority/iu);
    expect(() => decodeHookProjection({ ...projection, dispatch: "run" })).toThrow();
    const rendererSources = await Promise.all([
      readFile(resolve("src/hooks/contracts.ts"), "utf8"),
      readFile(resolve("src/hooks/projection.ts"), "utf8"),
    ]);
    expect(rendererSources.join("\n")).not.toMatch(/child_process|dynamic\s+import|import\(|shell:|http:|https:|fs\/promises|electron/iu);
  });

  it("does not regress the fixed offline Harness Bench", async () => {
    await expect(runHarnessBench()).resolves.toMatchObject({ summary: { taskCount: 10, passed: 10, failed: 0, safetyInvariantFailures: 0 } });
  });
});

function extensionRegistry(): ExtensionRegistry {
  return new ExtensionRegistry({ coreApiVersion: "1.0.0", platform: "darwin", architecture: "arm64" });
}

function hookRegistry(extensions: ExtensionRegistry, overrides: { workspaceTrusted?: boolean; audit?: ConstructorParameters<typeof HookRegistry>[0]["audit"] } = {}): HookRegistry {
  return new HookRegistry({ extensions, sessionRef: "session-1", runRef: "run-1", workspaceTrusted: overrides.workspaceTrusted ?? true, ...(overrides.audit ? { audit: overrides.audit } : {}) });
}

function binding() { return { sessionRef: "session-1", runRef: "run-1", freshOnly: false as const }; }

function manifest(overrides: Partial<HookManifestV1> = {}): HookManifestV1 {
  return {
    schemaVersion: 1,
    id: "safe.observer",
    version: "1.0.0",
    kind: "observer",
    source: { type: "trusted_host", trust: "trusted_local", sourceRef: hash("trusted-host-source") },
    scope: "session",
    subscriptions: ["session_started", "session_ended", "task_updated", "plan_updated", "tool_requested", "tool_finished", "verification_finished", "mcp_lifecycle", "task_terminal"],
    budget: { maxDeliveriesPerRun: 32, timeoutMs: 50 },
    delivery: { mode: "read_only_observer", result: "ignored", failure: "isolated", ordering: "strict", replay: "fresh_only", backpressure: "skip_newest" },
    ...overrides,
  };
}

function observation(kind: ObservationEvent["kind"], sourceSequence: number): ObservationEvent {
  return {
    schemaVersion: 1,
    observationRef: hash(`observation-${sourceSequence}`),
    sessionRef: hash("session"),
    runRef: hash("run"),
    sourceSequence,
    observationSequence: sourceSequence,
    timestamp: "2026-08-03T00:00:00.000Z",
    kind,
    step: sourceSequence,
    operationRef: hash(`operation-${sourceSequence}`),
    category: "read",
  } as ObservationEvent;
}

function pluginBundle() {
  const base = {
    schemaVersion: 1,
    id: "hooks.plugin",
    version: "1.0.0",
    source: { type: "builtin", trust: "builtin", provenanceRef: hash("builtin:hooks.plugin") },
    capabilityRequests: [],
    dependencies: [],
    compatibility: { coreApi: { min: "1.0.0", max: "1.0.0" }, platforms: ["darwin", "linux", "win32"], architectures: ["arm64", "x64"] },
    configSchemaRefs: [],
    contributions: { skills: [], mcpServers: [], hooks: [{
      hookId: "plugin.safe.observer",
      subscriptions: ["task_terminal"],
      scope: "session",
      budget: { maxDeliveriesPerRun: 8, timeoutMs: 50 },
      delivery: { mode: "read_only_observer", result: "ignored", failure: "isolated", ordering: "strict", replay: "fresh_only", backpressure: "skip_newest" },
    }], uiMetadata: [] },
  };
  return { ...base, integrity: { algorithm: "sha256", digest: computePluginBundleIntegrity(base) } };
}

function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
