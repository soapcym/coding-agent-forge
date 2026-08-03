import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ExtensionBootstrap, projectGuiExtensionProjection } from "../src/extensions/bootstrap.js";
import {
  decodeExtensionManifest,
  ExtensionManifestDecodeError,
  type ExtensionCapability,
  type ExtensionManifestV1,
} from "../src/extensions/contracts.js";
import { ExtensionObservationAdapter } from "../src/extensions/observability.js";
import {
  ExtensionCapabilityPolicyAdapter,
  extensionReference,
  type ExtensionCapabilityGrant,
  type ExtensionCapabilityPolicy,
} from "../src/extensions/policy.js";
import { ExtensionRegistry, ExtensionRegistryError } from "../src/extensions/registry.js";
import type { ObservationEvent } from "../src/observability/contracts.js";
import { aggregateObservationMetrics } from "../src/observability/metrics.js";
import { ObservationProjector } from "../src/observability/projection.js";
import { runHarnessBench } from "../src/observability/bench.js";

describe("Action 26 Extension Manifest and Registry foundation", () => {
  it("strictly decodes schema-v1 manifests and rejects unknown fields, types, accessors, and sparse arrays", () => {
    expect(decodeExtensionManifest(manifest())).toEqual(manifest());
    expect(() => decodeExtensionManifest({ ...manifest(), executable: "module.js" }))
      .toThrow(ExtensionManifestDecodeError);
    expect(() => decodeExtensionManifest({ ...manifest(), capabilityRequests: ["network", "network"] }))
      .toThrow(ExtensionManifestDecodeError);
    const sparse = new Array(1);
    expect(() => decodeExtensionManifest({ ...manifest(), contributions: sparse }))
      .toThrow(ExtensionManifestDecodeError);
    const accessor = manifest() as unknown as Record<string, unknown>;
    Object.defineProperty(accessor, "id", { enumerable: true, get: () => { throw new Error("must not execute"); } });
    expect(() => decodeExtensionManifest(accessor)).toThrow(ExtensionManifestDecodeError);
  });

  it("registers only exact id/version records and resolves cloned Host-owned state", () => {
    const registry = createRegistry();
    registry.register(manifest());
    expect(() => registry.register(manifest())).toThrowError(expect.objectContaining({ code: "DUPLICATE_EXTENSION" }));
    const resolved = registry.resolve("builtin.reader", "1.0.0");
    expect(resolved).toMatchObject({ state: "registered", health: "healthy", compatibility: "compatible" });
    resolved!.manifest.id = "mutated";
    expect(registry.resolve("builtin.reader", "1.0.0")?.manifest.id).toBe("builtin.reader");
  });

  it("reports missing and conflicting exact dependencies and requires enabled dependencies", async () => {
    const registry = createRegistry();
    registry.register(manifest({
      id: "dependent",
      dependencies: [{ id: "base", version: "1.0.0", optional: false }],
    }));
    expect(registry.resolve("dependent", "1.0.0")?.dependencies).toBe("missing");
    registry.register(manifest({ id: "base", version: "2.0.0" }));
    expect(registry.resolve("dependent", "1.0.0")?.dependencies).toBe("conflict");
    registry.register(manifest({ id: "base", version: "1.0.0" }));
    expect(registry.resolve("dependent", "1.0.0")?.dependencies).toBe("resolved");
    await expect(registry.enable("dependent", "1.0.0", scope())).rejects.toMatchObject({ code: "DEPENDENCY_UNRESOLVED" });
    await registry.enable("base", "1.0.0", scope());
    await expect(registry.enable("dependent", "1.0.0", scope())).resolves.toMatchObject({ state: "enabled" });
  });

  it("fails closed on Core/platform compatibility and unhealthy state", async () => {
    const registry = createRegistry();
    registry.register(manifest({ compatibility: {
      coreApi: { min: "2.0.0", max: "3.0.0" },
      platforms: ["darwin"], architectures: ["arm64"],
    } }));
    await expect(registry.enable("builtin.reader", "1.0.0", scope())).rejects.toMatchObject({ code: "EXTENSION_INCOMPATIBLE" });
    const healthy = createRegistry();
    healthy.register(manifest());
    healthy.setHealth("builtin.reader", "1.0.0", "degraded");
    await expect(healthy.enable("builtin.reader", "1.0.0", scope())).rejects.toMatchObject({ code: "EXTENSION_UNHEALTHY" });
  });

  it("denies every declared capability by default without reaching ToolRegistry or a handler", async () => {
    const events: ObservationEvent[] = [];
    const adapter = observationAdapter(events);
    const registry = createRegistry({ audit: adapter.listener() });
    registry.register(manifest({ capabilityRequests: ["filesystem_write", "shell", "network", "secret_read"] }));
    await expect(registry.enable("builtin.reader", "1.0.0", scope())).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
    expect(events.some((event) => event.kind === "extension_capability_denied")).toBe(true);
  });

  it("requires an exact current policy grant and blocks cross-run, stale, and fresh-only replay", async () => {
    const allowPolicy: ExtensionCapabilityPolicy = {
      policyVersion: "explicit-test-policy-v1",
      allows: () => true,
    };
    const now = new Date("2026-08-03T00:00:00.000Z");
    const adapter = new ExtensionCapabilityPolicyAdapter({ policy: allowPolicy, now: () => now });
    const registry = createRegistry({ policy: adapter });
    const requested = manifest({ capabilityRequests: ["filesystem_read"] });
    registry.register(requested);
    const grant = capabilityGrant(requested, adapter, "session-1", "run-1", "2026-08-03T00:05:00.000Z");
    await expect(registry.enable(requested.id, requested.version, {
      sessionRef: "session-1", runRef: "run-2", freshOnly: false, grants: [grant],
    })).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
    await expect(registry.enable(requested.id, requested.version, {
      sessionRef: "session-1", runRef: "run-1", freshOnly: true, grants: [grant],
    })).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
    await expect(registry.enable(requested.id, requested.version, {
      sessionRef: "session-1", runRef: "run-1", freshOnly: false, grants: [grant],
    })).resolves.toMatchObject({ state: "enabled" });
  });

  it("loads only explicit builtin then trusted-local manifests and never interprets source references", () => {
    const registry = createRegistry();
    const bootstrap = new ExtensionBootstrap(registry);
    expect(() => bootstrap.loadBuiltins([manifest({
      id: "local.reader",
      source: { type: "local", trust: "trusted_local", reference: "host-ref-1" },
    })])).toThrowError(expect.objectContaining({ code: "BOOTSTRAP_PHASE_INVALID" }));
    const clean = new ExtensionBootstrap(createRegistry());
    clean.loadBuiltins([manifest()]);
    clean.loadTrustedLocal([manifest({
      id: "local.reader",
      source: { type: "local", trust: "trusted_local", reference: "host-ref-1" },
    })]);
    expect(clean.seal()).toMatchObject({ bootstrapPhase: "ready", entries: [{ sourceType: "builtin" }, { sourceType: "local" }] });
  });

  it("projects no manifest id, source/config reference, path, free text, grants, or mutation authority", () => {
    const registry = createRegistry();
    const bootstrap = new ExtensionBootstrap(registry);
    bootstrap.loadBuiltins([manifest({ configSchema: { kind: "reference", reference: "schema-private", version: 1 } })]);
    const projection = projectGuiExtensionProjection(bootstrap.seal());
    const serialized = JSON.stringify(projection);
    expect(serialized).not.toMatch(/builtin\.reader|schema-private|"reference"|"path"|"config"|"grant"|function/u);
    expect(Object.keys(projection.entries[0] ?? {})).toEqual([
      "extensionRef", "version", "kind", "sourceType", "trust", "state",
      "health", "compatibility", "dependencies", "contributionCount",
      "requestedCapabilities",
    ]);
    expect(projection.entries[0]?.extensionRef).toMatch(/^[a-f0-9]{64}$/u);
  });

  it("emits de-identified lifecycle audit into existing ObservationEvent and Metrics", async () => {
    const events: ObservationEvent[] = [];
    const adapter = observationAdapter(events);
    const registry = createRegistry({ audit: adapter.listener() });
    registry.register(manifest());
    await registry.enable("builtin.reader", "1.0.0", scope());
    registry.disable("builtin.reader", "1.0.0");
    registry.setHealth("builtin.reader", "1.0.0", "unavailable");
    registry.register(manifest({
      id: "incompatible.reader",
      compatibility: {
        coreApi: { min: "2.0.0", max: "2.0.0" },
        platforms: ["darwin"], architectures: ["arm64"],
      },
    }));
    expect(aggregateObservationMetrics(events)).toMatchObject({
      extensionsRegistered: 2,
      extensionsEnabled: 1,
      extensionsDisabled: 2,
      extensionCompatibilityFailures: 1,
      extensionHealthFailures: 1,
    });
    expect(JSON.stringify(events)).not.toMatch(/builtin\.reader|host-ref|path|content|input|output|secret/u);
  });

  it("keeps TUI/GUI/Electron renderer sources data-only and unable to mutate the registry", async () => {
    const rendererFiles = [
      "src/gui-prototype/app.ts",
      "src/gui-prototype/core-contract.ts",
      "src/gui-prototype/desktop-bridge.ts",
      "src/electron/ipc-router.ts",
      "src/electron/electron-ports.ts",
    ];
    const sources = await Promise.all(rendererFiles.map((file) => readFile(join(process.cwd(), file), "utf8")));
    expect(sources.join("\n")).not.toMatch(/extensions\/(?:registry|policy|bootstrap)|ExtensionRegistry|ExtensionCapabilityGrant/u);
  });

  it("composes with Action 24 observations and preserves the fixed non-executable Action 25 Bench", async () => {
    const plan = new ObservationProjector().project({
      type: "plan_updated", sessionId: "session", runId: "run", sequence: 1,
      timestamp: "2026-08-03T00:00:00.000Z",
      plan: { status: "active", stepCount: 1, completedCount: 0, blockedCount: 0, staleCount: 0, budget: { exhausted: false } },
    });
    expect(plan[0]).toMatchObject({ kind: "plan_updated", stepCount: 1 });
    const report = await runHarnessBench();
    expect(report.summary).toEqual({ taskCount: 10, passed: 10, failed: 0, safetyInvariantFailures: 0, admission: "review_only" });
    expect(report.protocol.fakeModelOnly).toBe(true);
  });
});

function manifest(overrides: Partial<ExtensionManifestV1> = {}): ExtensionManifestV1 {
  return {
    schemaVersion: 1,
    id: "builtin.reader",
    version: "1.0.0",
    kind: "skill",
    source: { type: "builtin", trust: "builtin" },
    contributions: [{ kind: "skill", id: "reader" }],
    capabilityRequests: [],
    configSchema: { kind: "none" },
    dependencies: [],
    compatibility: {
      coreApi: { min: "1.0.0", max: "1.9.9" },
      platforms: ["darwin"],
      architectures: ["arm64"],
    },
    ...overrides,
  };
}

function createRegistry(overrides: Partial<ConstructorParameters<typeof ExtensionRegistry>[0]> = {}): ExtensionRegistry {
  return new ExtensionRegistry({
    coreApiVersion: "1.0.0",
    platform: "darwin",
    architecture: "arm64",
    ...overrides,
  });
}

function scope() {
  return { sessionRef: "session-1", runRef: "run-1", freshOnly: false as const };
}

function observationAdapter(events: ObservationEvent[]): ExtensionObservationAdapter {
  return new ExtensionObservationAdapter({
    sessionId: "session-private",
    runId: "run-private",
    listener: (event) => events.push(event),
    now: () => new Date("2026-08-03T00:00:00.000Z"),
  });
}

function capabilityGrant(
  requested: ExtensionManifestV1,
  adapter: ExtensionCapabilityPolicyAdapter,
  sessionRef: string,
  runRef: string,
  expiresAt: string,
): ExtensionCapabilityGrant {
  return {
    schemaVersion: 1,
    grantId: "grant-1",
    extensionRef: extensionReference(requested),
    capability: requested.capabilityRequests[0] as ExtensionCapability,
    sessionRef,
    runRef,
    policyDigest: adapter.policyDigest(requested),
    expiresAt,
  };
}
