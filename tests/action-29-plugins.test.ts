import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ExtensionRegistry } from "../src/extensions/registry.js";
import { ControlledMcpClient } from "../src/mcp/client.js";
import type { McpTransportRequest } from "../src/mcp/transport.js";
import { FixtureMcpTransport } from "../src/mcp/transport.js";
import { McpServerRegistry } from "../src/mcp/registry.js";
import { registerMcpToolAdapters } from "../src/mcp/tool-adapter.js";
import { aggregateObservationMetrics } from "../src/observability/metrics.js";
import type { ObservationEvent } from "../src/observability/contracts.js";
import { PluginContributionBridge } from "../src/plugins/bridge.js";
import { computePluginBundleIntegrity, decodePluginBundle, PluginBundleDecodeError } from "../src/plugins/contracts.js";
import { localPluginBundleCandidate, memoryPluginBundleCandidate, memoryPluginTransportDigest } from "../src/plugins/loader.js";
import { PluginLifecycleManager, PluginManagerError } from "../src/plugins/manager.js";
import { PluginObservationAdapter } from "../src/plugins/observability.js";
import { decodePluginProjection, formatTuiPluginProjection, projectGuiPluginProjection } from "../src/plugins/projection.js";
import { SkillCatalog, SkillRuntime } from "../src/skills/runtime.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";

const temporaryRoots: string[] = [];
afterEach(async () => {
  for (const root of temporaryRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("Action 29 declarative local Plugin lifecycle", () => {
  it("strictly validates integrity, source/trust, dependencies, compatibility, config refs, and contributions", () => {
    const value = bundle();
    expect(decodePluginBundle(value)).toMatchObject({
      id: "review.plugin", version: "1.0.0", source: { type: "builtin", trust: "builtin" },
      contributions: { skills: [expect.stringContaining("review.typescript")], mcpServers: [], hooks: [], uiMetadata: [{ surface: "inspector" }] },
    });
    expect(decodePluginBundle(value).integrity.digest).toBe(value.integrity.digest);
    const legacy = withoutIntegrity(bundle());
    const { hooks: _hooks, ...legacyContributions } = legacy.contributions as ReturnType<typeof emptyContributions>;
    const legacyBundle = seal({ ...legacy, contributions: legacyContributions });
    expect(decodePluginBundle(legacyBundle).contributions.hooks).toEqual([]);
    expect(decodePluginBundle(bundle({
      source: { type: "user_approved", trust: "explicit_user", provenanceRef: hash("user:review.plugin") },
      contributions: emptyContributions(),
    })).source).toMatchObject({ type: "user_approved", trust: "explicit_user" });
  });

  it("fails closed for malformed, unknown, oversized, unsafe, mismatched-integrity, and authority fields", () => {
    const valid = bundle();
    const attacks = [
      { ...valid, hook: "scripts/install.js" },
      seal({ ...withoutIntegrity(valid), source: { ...valid.source, trust: "explicit_user" } }),
      seal({ ...withoutIntegrity(valid), configSchemaRefs: ["schemas/../secret.json"] }),
      seal({ ...withoutIntegrity(valid), capabilityRequests: ["network"] }),
      seal({ ...withoutIntegrity(valid), policyOverrides: { verification: "allow" } }),
      { ...valid, integrity: { ...valid.integrity, digest: "0".repeat(64) } },
      seal({ ...withoutIntegrity(valid), contributions: { ...valid.contributions, skills: [skillDocument("builtin", "x".repeat(260_000))] } }),
    ];
    for (const attack of attacks) expect(() => decodePluginBundle(attack)).toThrow(PluginBundleDecodeError);
  });

  it("rejects contribution capability escalation and source/transport mismatch", () => {
    const localMcp = mcpDeclaration("trusted.stdio", "local_stdio");
    expect(() => decodePluginBundle(seal({
      ...withoutIntegrity(bundle({ source: localSource(), contributions: emptyContributions() })),
      source: localSource(), capabilityRequests: [],
      contributions: { skills: [], mcpServers: [localMcp], hooks: [], uiMetadata: [] },
    }))).toThrow(PluginBundleDecodeError);
    expect(() => decodePluginBundle(seal({
      ...withoutIntegrity(bundle()),
      contributions: { skills: [], mcpServers: [localMcp], hooks: [], uiMetadata: [] },
    }))).toThrow(PluginBundleDecodeError);
  });

  it("accepts only explicit verified memory candidates and rejects transport digest/source/provenance mismatches", () => {
    const descriptor = bundle();
    const candidate = memoryCandidate(descriptor);
    expect(candidate.source).toBe("builtin");
    expect(() => { (candidate.descriptor as { id: string }).id = "mutated"; }).toThrow();
    expect(() => memoryPluginBundleCandidate({
      descriptor, source: "builtin", expectedTransportDigest: "0".repeat(64), provenanceRef: descriptor.source.provenanceRef,
    })).toThrow("PLUGIN_TRANSPORT_DIGEST_MISMATCH");
    const fixture = setup();
    const stage = fixture.manager.stage(memoryPluginBundleCandidate({
      descriptor, source: "local", expectedTransportDigest: memoryPluginTransportDigest(descriptor), provenanceRef: descriptor.source.provenanceRef,
    }));
    expect(() => fixture.manager.validate(stage)).toThrow(PluginManagerError);
  });

  it("loads one explicit bounded local descriptor and rejects escapes, symlinks, digest mismatch, and oversize", async () => {
    const root = await mkdtemp(join(resolve("."), ".studyai-plugin-root-")); temporaryRoots.push(root);
    const outside = await mkdtemp(join(resolve("."), ".studyai-plugin-outside-")); temporaryRoots.push(outside);
    const descriptor = bundle({ source: localSource(), contributions: emptyContributions() });
    const bytes = JSON.stringify(descriptor);
    const file = join(root, "plugin.json");
    await writeFile(file, bytes, "utf8");
    await expect(localPluginBundleCandidate({
      allowedRoot: root, descriptorPath: file, source: "local", expectedTransportDigest: hash(bytes), provenanceRef: descriptor.source.provenanceRef,
    })).resolves.toMatchObject({ source: "local" });
    await expect(localPluginBundleCandidate({
      allowedRoot: root, descriptorPath: file, source: "local", expectedTransportDigest: "0".repeat(64), provenanceRef: descriptor.source.provenanceRef,
    })).rejects.toThrow("PLUGIN_TRANSPORT_DIGEST_MISMATCH");
    const outsideFile = join(outside, "plugin.json"); await writeFile(outsideFile, bytes, "utf8");
    await expect(localPluginBundleCandidate({
      allowedRoot: root, descriptorPath: outsideFile, source: "local", expectedTransportDigest: hash(bytes), provenanceRef: descriptor.source.provenanceRef,
    })).rejects.toThrow("PLUGIN_PATH_UNSAFE");
    const link = join(root, "linked.json"); await symlink(outsideFile, link);
    await expect(localPluginBundleCandidate({
      allowedRoot: root, descriptorPath: link, source: "local", expectedTransportDigest: hash(bytes), provenanceRef: descriptor.source.provenanceRef,
    })).rejects.toThrow("PLUGIN_PATH_UNSAFE");
    const oversized = join(root, "oversized.json"); const large = "x".repeat(256 * 1024 + 1); await writeFile(oversized, large, "utf8");
    await expect(localPluginBundleCandidate({
      allowedRoot: root, descriptorPath: oversized, source: "local", expectedTransportDigest: hash(large), provenanceRef: descriptor.source.provenanceRef,
    })).rejects.toThrow("PLUGIN_BUNDLE_OVERSIZE");
  });

  it("runs stage, validate, install, enable, disable, and uninstall without automatic execution", async () => {
    const fixture = setup();
    const stage = fixture.manager.stage(memoryCandidate(bundle()));
    fixture.manager.validate(stage);
    expect(fixture.manager.install(stage)).toMatchObject({ installedCount: 1, enabledCount: 0 });
    expect(fixture.skills.list()).toEqual([]);
    await fixture.manager.enable("review.plugin", scope());
    expect(fixture.skills.list().map((skill) => skill.id)).toEqual(["review.typescript"]);
    expect(fixture.servers.list()).toEqual([]);
    await fixture.manager.disable("review.plugin");
    expect(fixture.skills.list()).toEqual([]);
    expect(fixture.manager.projection()).toMatchObject({ installedCount: 1, enabledCount: 0 });
    await fixture.manager.uninstall("review.plugin");
    expect(fixture.manager.projection()).toMatchObject({ installedCount: 0 });
    expect(fixture.extensions.list()).toEqual([]);
  });

  it("keeps Plugin capabilities declarative and grants no permission on install", async () => {
    const fixture = setup();
    const descriptor = bundle({
      source: localSource(), capabilityRequests: ["shell"], contributions: emptyContributions(),
    });
    install(fixture.manager, descriptor);
    await expect(fixture.manager.enable("review.plugin", scope())).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
    expect(fixture.manager.projection()).toMatchObject({ installedCount: 1, enabledCount: 0 });
  });

  it("revokes A27 selections, A28 connections, declarations, and ToolRegistry adapters", async () => {
    const fixture = setup();
    const descriptor = bundle({ contributions: { skills: [skillDocument()], mcpServers: [mcpDeclaration()], hooks: [], uiMetadata: [] } });
    install(fixture.manager, descriptor);
    await fixture.manager.enable("review.plugin", scope());
    expect(fixture.runtime.prepare({ task: "review typescript", runRef: "run-a", recovery: false }).selections).toHaveLength(1);
    await fixture.client.connect("fixture.search", scope());
    const tools = new ToolRegistry();
    const registration = registerMcpToolAdapters({
      registry: tools, client: fixture.client, declaration: fixture.servers.required("fixture.search"), sessionRef: "session-1", runRef: "run-1",
    });
    expect(tools.has(registration.toolNames[0]!)).toBe(true);
    await fixture.manager.disable("review.plugin");
    expect(tools.has(registration.toolNames[0]!)).toBe(false);
    expect(fixture.servers.list()).toEqual([]);
    expect(fixture.runtime.prepare({ task: "review typescript", runRef: "run-b", recovery: false }).selections).toEqual([]);
    await expect(fixture.client.callTool({
      serverId: "fixture.search", toolName: "lookup", arguments: { query: "x" }, callId: "stale", sessionRef: "session-1", runRef: "run-1",
    })).rejects.toMatchObject({ category: "policy" });
  });

  it("upgrades atomically, rolls back explicitly, and never retains the old contribution version", async () => {
    const fixture = setup();
    install(fixture.manager, bundle());
    await fixture.manager.enable("review.plugin", scope());
    const next = bundle({ version: "2.0.0", contributions: { skills: [skillDocument("builtin", undefined, "2.0.0")], mcpServers: [], hooks: [], uiMetadata: [] } });
    const nextStage = fixture.manager.stage(memoryCandidate(next)); fixture.manager.validate(nextStage);
    await fixture.manager.upgrade("review.plugin", nextStage, scope());
    expect(fixture.manager.projection().entries[0]).toMatchObject({ version: "2.0.0", state: "enabled", rollbackAvailable: true });
    expect(fixture.skills.list().map((skill) => skill.version)).toEqual(["2.0.0"]);
    await fixture.manager.rollback("review.plugin", scope());
    expect(fixture.manager.projection().entries[0]).toMatchObject({ version: "1.0.0", state: "enabled", rollbackAvailable: true });
    expect(fixture.skills.list().map((skill) => skill.version)).toEqual(["1.0.0"]);
  });

  it("restores the prior enabled bundle when an upgrade fails current capability policy", async () => {
    const fixture = setup(); install(fixture.manager, bundle()); await fixture.manager.enable("review.plugin", scope());
    const denied = bundle({
      version: "2.0.0", capabilityRequests: ["shell"],
      contributions: { skills: [skillDocument("builtin", undefined, "2.0.0")], mcpServers: [], hooks: [], uiMetadata: [] },
    });
    const stage = fixture.manager.stage(memoryCandidate(denied)); fixture.manager.validate(stage);
    await expect(fixture.manager.upgrade("review.plugin", stage, scope())).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
    expect(fixture.manager.projection().entries[0]).toMatchObject({ version: "1.0.0", state: "enabled" });
    expect(fixture.skills.list().map((skill) => skill.version)).toEqual(["1.0.0"]);
  });

  it("rejects missing dependencies and version-conflicting upgrades without changing installed state", async () => {
    const fixture = setup();
    const dependent = bundle({ id: "dependent.plugin", dependencies: [{ id: "base.plugin", minVersion: "1.0.0", maxVersion: "1.9.9", optional: false }], contributions: emptyContributions() });
    const missingStage = fixture.manager.stage(memoryCandidate(dependent)); fixture.manager.validate(missingStage);
    expect(() => fixture.manager.install(missingStage)).toThrow(new PluginManagerError("PLUGIN_DEPENDENCY_UNRESOLVED"));
    install(fixture.manager, bundle({ id: "base.plugin", contributions: emptyContributions() }));
    install(fixture.manager, dependent);
    const incompatible = bundle({ id: "base.plugin", version: "2.0.0", contributions: emptyContributions() });
    const stage = fixture.manager.stage(memoryCandidate(incompatible)); fixture.manager.validate(stage);
    await expect(fixture.manager.upgrade("base.plugin", stage, scope())).rejects.toMatchObject({ code: "PLUGIN_DEPENDENCY_UNRESOLVED" });
    expect(fixture.manager.projection().entries.map((entry) => entry.version).sort()).toEqual(["1.0.0", "1.0.0"]);
  });

  it("cancels without partial activation and fresh-only recovery reuses no prior grant", async () => {
    const fixture = setup();
    install(fixture.manager, bundle());
    const controller = new AbortController(); controller.abort();
    await expect(fixture.manager.enable("review.plugin", { ...scope(), signal: controller.signal })).rejects.toMatchObject({ code: "PLUGIN_OPERATION_CANCELLED" });
    expect(fixture.manager.projection()).toMatchObject({ enabledCount: 0 });
    await fixture.manager.enable("review.plugin", scope());
    await fixture.manager.recoverEnable("review.plugin", { sessionRef: "session-2", runRef: "run-2" });
    expect(fixture.manager.projection()).toMatchObject({ enabledCount: 1 });
  });

  it("projects only opaque renderer-safe lifecycle and static metadata", async () => {
    const fixture = setup(); install(fixture.manager, bundle()); await fixture.manager.enable("review.plugin", scope());
    const projection = fixture.manager.projection();
    expect(JSON.parse(formatTuiPluginProjection(projection))).toEqual(projectGuiPluginProjection(projection));
    expect(decodePluginProjection(projection)).toEqual(projection);
    expect(JSON.stringify(projection)).not.toMatch(/review\.plugin|review\.typescript|provenance|instruction|path|config|secret|grant|approval|tool|command|script/iu);
    expect(() => decodePluginProjection({ ...projection, mutation: "enable" })).toThrow();
    const rendererSource = await readFile(resolve("src/plugins/projection.ts"), "utf8");
    expect(rendererSource).not.toMatch(/node:|child_process|process\.|fs\/promises|electron|manager|registry/iu);
  });

  it("marks unhealthy Plugins disabled and blocks activation until Host health recovers", async () => {
    const fixture = setup(); install(fixture.manager, bundle()); await fixture.manager.enable("review.plugin", scope());
    await fixture.manager.setHealth("review.plugin", "degraded");
    expect(fixture.manager.projection()).toMatchObject({ enabledCount: 0, degradedCount: 1 });
    await expect(fixture.manager.enable("review.plugin", scope())).rejects.toMatchObject({ code: "PLUGIN_UNHEALTHY" });
    await fixture.manager.setHealth("review.plugin", "healthy");
    await fixture.manager.enable("review.plugin", scope());
    expect(fixture.manager.projection()).toMatchObject({ enabledCount: 1, degradedCount: 0 });
  });

  it("emits de-identified lifecycle observations and metrics while coexisting with A26-A28", async () => {
    const events: ObservationEvent[] = [];
    const observation = new PluginObservationAdapter({
      sessionId: "private-session", runId: "private-run", listener: (event) => events.push(event), now: () => new Date("2026-08-03T00:00:00.000Z"),
    });
    const fixture = setup(observation.listener());
    install(fixture.manager, bundle());
    await fixture.manager.enable("review.plugin", scope());
    await fixture.manager.disable("review.plugin");
    await fixture.manager.uninstall("review.plugin");
    const malformed = { ...bundle(), unexpected: true };
    const rejectedStage = fixture.manager.stage(memoryPluginBundleCandidate({
      descriptor: malformed, source: "builtin", expectedTransportDigest: memoryPluginTransportDigest(malformed), provenanceRef: malformed.source.provenanceRef,
    }));
    expect(() => fixture.manager.validate(rejectedStage)).toThrow(PluginBundleDecodeError);
    expect(aggregateObservationMetrics(events)).toMatchObject({ pluginLifecycleEvents: 8, pluginLifecycleFailures: 1 });
    expect(JSON.stringify(events)).not.toMatch(/review\.plugin|typescript|private-session|private-run|path|content|output|secret|grant/iu);
  });
});

function setup(audit?: ConstructorParameters<typeof PluginLifecycleManager>[0]["audit"]) {
  const extensions = new ExtensionRegistry({ coreApiVersion: "1.0.0", platform: "darwin", architecture: "arm64" });
  const skills = new SkillCatalog(extensions);
  const runtime = new SkillRuntime(skills);
  const servers = new McpServerRegistry(extensions);
  const client = new ControlledMcpClient(servers, () => new FixtureMcpTransport(handler));
  const bridge = new PluginContributionBridge({ skills, skillRuntime: runtime, mcpServers: servers, mcpClient: client });
  const manager = new PluginLifecycleManager({ extensions, bridge, coreApiVersion: "1.0.0", platform: "darwin", architecture: "arm64", ...(audit ? { audit } : {}) });
  return { extensions, skills, runtime, servers, client, manager };
}

function install(manager: PluginLifecycleManager, descriptor: ReturnType<typeof bundle>): void {
  const stage = manager.stage(memoryCandidate(descriptor)); manager.validate(stage); manager.install(stage);
}

function memoryCandidate(descriptor: ReturnType<typeof bundle>) {
  return memoryPluginBundleCandidate({
    descriptor, source: descriptor.source.type as "builtin" | "local" | "user_approved", expectedTransportDigest: memoryPluginTransportDigest(descriptor), provenanceRef: descriptor.source.provenanceRef,
  });
}

function bundle(overrides: Record<string, unknown> = {}) {
  const base = {
    schemaVersion: 1,
    id: "review.plugin",
    version: "1.0.0",
    source: { type: "builtin", trust: "builtin", provenanceRef: hash("builtin:review.plugin") },
    capabilityRequests: [],
    dependencies: [],
    compatibility: { coreApi: { min: "1.0.0", max: "1.0.0" }, platforms: ["darwin", "linux", "win32"], architectures: ["arm64", "x64"] },
    configSchemaRefs: ["schemas/review.json"],
    contributions: { skills: [skillDocument()], mcpServers: [], hooks: [], uiMetadata: [{ id: "review.status", surface: "inspector", placement: "secondary", visibility: "when_enabled" }] },
    ...overrides,
  };
  return seal(base);
}

function withoutIntegrity(value: ReturnType<typeof bundle>): Record<string, unknown> {
  const { integrity: _integrity, ...rest } = value; return rest;
}

function seal<T extends Record<string, unknown>>(base: T): T & { integrity: { algorithm: "sha256"; digest: string } } {
  return { ...base, integrity: { algorithm: "sha256", digest: computePluginBundleIntegrity(base) } };
}

function localSource() { return { type: "local", trust: "trusted_local", provenanceRef: hash("local:review.plugin") }; }
function emptyContributions() { return { skills: [], mcpServers: [], hooks: [], uiMetadata: [] }; }
function scope() { return { sessionRef: "session-1", runRef: "run-1", freshOnly: false as const }; }
function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }

function skillDocument(source: "builtin" | "user_approved" | "project_scoped" = "builtin", body = "Use bounded review instructions.", version = "1.0.0"): string {
  const trust = source === "builtin" ? "builtin" : source === "user_approved" ? "explicit_user" : "project";
  const sourceRef = source === "builtin" ? "" : `\nsourceRef: ${source}.review`;
  return `---\nschemaVersion: 1\nid: review.typescript\nversion: ${version}\nsource: ${source}\ntrust: ${trust}${sourceRef}\ntriggers: ["review typescript"]\nprojectKinds: ["typescript"]\nexcludedTerms: []\nreferences: []\ntemplates: []\nscripts: []\ncontextBudgetBytes: 1024\ncoreApiMin: 1.0.0\ncoreApiMax: 1.0.0\n---\n${body}\n`;
}

function mcpDeclaration(serverId = "fixture.search", transport: "fixture" | "local_stdio" = "fixture") {
  const local = transport === "local_stdio";
  return {
    schemaVersion: 1, serverId, extension: { id: serverId, version: "1.0.0" },
    source: local ? "trusted_host_config" : "builtin_fixture", trust: local ? "trusted_local" : "builtin", transport,
    protocolVersions: ["2025-06-18"], tools: [{
      name: "lookup", inputSchema: objectSchema({ query: { type: "string", maxLength: 64 } }, ["query"]),
      outputSchema: objectSchema({ matches: { type: "integer" } }, ["matches"]), risk: "read", requiredCapability: "none",
    }], requestTimeoutMs: 100, maxRequestBytes: 4096, maxResponseBytes: 8192,
  };
}

function objectSchema(properties: Record<string, unknown>, required: string[] = []) { return { type: "object", properties, required, additionalProperties: false }; }
function handler(request: McpTransportRequest): unknown {
  const result = request.method === "initialize"
    ? { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "fixture", version: "1.0.0" } }
    : request.method === "tools/list"
      ? { tools: [{ name: "lookup", inputSchema: objectSchema({ query: { type: "string", maxLength: 64 } }, ["query"]), outputSchema: objectSchema({ matches: { type: "integer" } }, ["matches"]) }] }
      : { content: [{ type: "text", text: "bounded" }], structuredContent: { matches: 1 }, isError: false };
  return { jsonrpc: "2.0", id: request.id, result };
}
