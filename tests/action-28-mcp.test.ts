import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { ExtensionRegistry } from "../src/extensions/registry.js";
import { SkillCatalog } from "../src/skills/runtime.js";
import { aggregateObservationMetrics } from "../src/observability/metrics.js";
import type { ObservationEvent } from "../src/observability/contracts.js";
import { ControlledMcpClient, McpClientError } from "../src/mcp/client.js";
import { MCP_PROTOCOL_VERSION, McpContractError, decodeMcpServerDeclaration } from "../src/mcp/contracts.js";
import { McpObservationAdapter } from "../src/mcp/observability.js";
import { decodeMcpProjection, formatTuiMcpProjection, projectGuiMcpProjection } from "../src/mcp/projection.js";
import { McpServerRegistry } from "../src/mcp/registry.js";
import { ControlledLocalStdioTransport, FixtureMcpTransport, McpTransportError, type McpTransportRequest } from "../src/mcp/transport.js";
import { registerMcpToolAdapters } from "../src/mcp/tool-adapter.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";

describe("Action 28 controlled MCP client and Tool adapter", () => {
  it("strictly decodes the selected protocol, declaration, schemas, risks, and budgets", () => {
    expect(decodeMcpServerDeclaration(declaration())).toMatchObject({
      serverId: "fixture.search", protocolVersions: [MCP_PROTOCOL_VERSION], transport: "fixture",
      tools: [{ name: "lookup", risk: "read", requiredCapability: "none" }],
    });
  });

  it("fails closed on unknown fields, incompatible versions, open schemas, unsafe capabilities, and transport/trust mismatch", () => {
    const accessorTools: unknown[] = [];
    Object.defineProperty(accessorTools, "0", { enumerable: true, get: () => tool() });
    accessorTools.length = 1;
    const attacks = [
      { ...declaration(), command: "node server.js" },
      { ...declaration(), protocolVersions: ["2024-11-05"] },
      declaration({ tools: [{ ...tool(), inputSchema: { ...objectSchema({ query: { type: "string", maxLength: 64 } }), additionalProperties: true } }] }),
      declaration({ tools: [{ ...tool(), requiredCapability: "network" }] }),
      declaration({ source: "trusted_host_config", trust: "trusted_local", transport: "fixture" }),
      declaration({ tools: accessorTools }),
    ];
    for (const attack of attacks) expect(() => decodeMcpServerDeclaration(attack)).toThrow(McpContractError);
  });

  it("handshakes, discovers exact declared tools, and calls a deterministic fixture", async () => {
    const fixture = setup();
    await fixture.client.connect("fixture.search", scope());
    await expect(fixture.client.callTool({
      serverId: "fixture.search", toolName: "lookup", arguments: { query: "safe" }, callId: "call-1",
      sessionRef: "session-1", runRef: "run-1",
    })).resolves.toBe('{"matches":1}');
    expect(fixture.servers.projection()).toMatchObject({ readyCount: 1, entries: [{ completedCallCount: 1, failedCallCount: 0 }] });
  });

  it("rejects invalid negotiation, response schemas, unknown fields, and undeclared discovery", async () => {
    for (const handler of [
      handlerWith({ initialize: { ...initializeResult(), protocolVersion: "2024-11-05" } }),
      handlerWith({ initialize: { ...initializeResult(), extra: true } }),
      handlerWith({ list: { tools: [{ name: "unexpected", inputSchema: objectSchema({}), outputSchema: objectSchema({ matches: { type: "integer" } }, ["matches"]) }] } }),
    ]) {
      const fixture = setup(handler);
      await expect(fixture.client.connect("fixture.search", scope())).rejects.toBeInstanceOf(McpClientError);
      expect(fixture.servers.projection()).toMatchObject({ failedCount: 1 });
    }
  });

  it("keeps local stdio disabled without a Host-injected trusted port", async () => {
    const transport = new ControlledLocalStdioTransport({ enabled: false });
    await expect(transport.open({ signal: new AbortController().signal })).rejects.toMatchObject({ category: "disabled" });
    expect(JSON.stringify(transport)).not.toMatch(/command|path|env|url|secret/iu);
    const port = { open: vi.fn(), request: vi.fn(), notify: vi.fn(), close: vi.fn() };
    const stale = new ControlledLocalStdioTransport({
      enabled: true, trustedPort: port, binding: { sessionRef: "session-1", runRef: "run-1", freshOnly: false },
      authorization: { approved: true, sessionRef: "session-1", runRef: "other-run", expiresAt: "2099-01-01T00:00:00.000Z" },
    });
    await expect(stale.open({ signal: new AbortController().signal })).rejects.toMatchObject({ category: "disabled" });
    expect(port.open).not.toHaveBeenCalled();
  });

  it("denies local stdio at the Action 26 capability boundary before transport creation", async () => {
    const extensions = extensionRegistry();
    const servers = new McpServerRegistry(extensions);
    servers.declare(declaration({
      serverId: "trusted.stdio", extension: { id: "trusted.stdio", version: "1.0.0" },
      source: "trusted_host_config", trust: "trusted_local", transport: "local_stdio",
    }));
    const factory = vi.fn(() => new ControlledLocalStdioTransport({ enabled: false }));
    await expect(new ControlledMcpClient(servers, factory).connect("trusted.stdio", scope())).rejects.toMatchObject({ category: "policy" });
    expect(factory).not.toHaveBeenCalled();
  });

  it("routes through ToolRegistry approval and preserves read/workspace/verification classification", async () => {
    const fixture = setup();
    const declared = fixture.servers.required("fixture.search");
    await fixture.client.connect("fixture.search", scope());
    const tools = new ToolRegistry();
    const adapters = registerMcpToolAdapters({ registry: tools, client: fixture.client, declaration: declared, sessionRef: "session-1", runRef: "run-1" });
    const name = adapters.toolNames[0]!;
    expect(tools.descriptions()[0]).toMatchObject({ safety: { readOnly: true, concurrentSafe: false, permission: "ask" } });
    await expect(tools.execute({ id: "denied", name, input: { query: "safe" } }, { cwd: "." })).resolves.toMatchObject({ ok: false, errorCode: "APPROVAL_REQUIRED" });
    const approved = await tools.execute({ id: "approved", name, input: { query: "safe" } }, {
      cwd: ".",
      approvalCallback: async (request) => ({ requestId: request.requestId, callDigest: request.callDigest, decision: "approved" }),
    });
    expect(approved).toMatchObject({ ok: true, output: '{"matches":1}' });
    expect(tools.workspaceEffect(name)).toBe("none");
    adapters.approvalAuditListener({ type: "approval_resolved", callIndex: 0, requestId: "denied-request", toolName: name, decision: "denied", reason: "user_denied" });
    expect(fixture.servers.projection().entries[0]).toMatchObject({ failedCallCount: 1 });
  });

  it("maps declared risk into existing read, mutation, execution, and Verification classifications", () => {
    const decoded = decodeMcpServerDeclaration(declaration({
      tools: [
        tool(),
        { ...tool(), name: "write", risk: "write", requiredCapability: "filesystem_write" },
        { ...tool(), name: "execute", risk: "execute", requiredCapability: "shell" },
        { ...tool(), name: "verify", risk: "verification", requiredCapability: "shell" },
      ],
    }));
    const registry = new ToolRegistry();
    const fixture = setup();
    const adapters = registerMcpToolAdapters({ registry, client: fixture.client, declaration: decoded, sessionRef: "session-1", runRef: "run-1" });
    expect(adapters.toolNames.map((name) => registry.workspaceEffect(name))).toEqual(["none", "may_modify", "may_modify", "verification"]);
    expect(registry.descriptions().every((entry) => entry.safety.permission === "ask" && entry.safety.concurrentSafe === false)).toBe(true);
  });

  it("bounds tool input/output, timeout, cancellation, and exact run binding", async () => {
    const invalidInput = setup();
    await invalidInput.client.connect("fixture.search", scope());
    await expect(invalidInput.client.callTool({ serverId: "fixture.search", toolName: "lookup", arguments: { query: "x".repeat(65) }, callId: "bad", sessionRef: "session-1", runRef: "run-1" })).rejects.toMatchObject({ category: "schema" });
    await expect(invalidInput.client.callTool({ serverId: "fixture.search", toolName: "lookup", arguments: { query: "safe" }, callId: "stale", sessionRef: "session-1", runRef: "other-run" })).rejects.toMatchObject({ category: "policy" });

    const timeout = setup(async (request) => request.method === "tools/call" ? new Promise(() => {}) : handler()(request, new AbortController().signal), declaration({ requestTimeoutMs: 5 }));
    await timeout.client.connect("fixture.search", scope());
    await expect(timeout.client.callTool({ serverId: "fixture.search", toolName: "lookup", arguments: { query: "safe" }, callId: "timeout", sessionRef: "session-1", runRef: "run-1" })).rejects.toMatchObject({ category: "timeout" });

    const cancelled = setup();
    await cancelled.client.connect("fixture.search", scope());
    const controller = new AbortController(); controller.abort();
    await expect(cancelled.client.callTool({ serverId: "fixture.search", toolName: "lookup", arguments: { query: "safe" }, callId: "cancel", sessionRef: "session-1", runRef: "run-1", signal: controller.signal })).rejects.toMatchObject({ category: "cancelled" });

    const output = setup(handlerWith({ call: { content: [{ type: "text", text: "x" }], structuredContent: { matches: 1, extra: true }, isError: false } }));
    await output.client.connect("fixture.search", scope());
    await expect(output.client.callTool({ serverId: "fixture.search", toolName: "lookup", arguments: { query: "safe" }, callId: "output", sessionRef: "session-1", runRef: "run-1" })).rejects.toMatchObject({ category: "schema" });

    const budgetDeclaration = declaration({
      maxResponseBytes: 1024,
      tools: [{ ...tool(), outputSchema: objectSchema({ data: { type: "string", maxLength: 5000 } }, ["data"]) }],
    });
    const budget = setup(handlerWith({
      list: { tools: [{ name: "lookup", inputSchema: tool().inputSchema, outputSchema: objectSchema({ data: { type: "string", maxLength: 5000 } }, ["data"]) }] },
      call: { content: [{ type: "text", text: "bounded" }], structuredContent: { data: "x".repeat(2000) }, isError: false },
    }), budgetDeclaration);
    await budget.client.connect("fixture.search", scope());
    await expect(budget.client.callTool({ serverId: "fixture.search", toolName: "lookup", arguments: { query: "safe" }, callId: "budget", sessionRef: "session-1", runRef: "run-1" })).rejects.toMatchObject({ category: "output_budget" });
  });

  it("tears down connections and never reuses them for fresh-only recovery", async () => {
    const transports: FixtureMcpTransport[] = [];
    const extensions = extensionRegistry();
    const servers = new McpServerRegistry(extensions);
    servers.declare(declaration());
    const client = new ControlledMcpClient(servers, () => {
      const transport = new FixtureMcpTransport(handler()); transports.push(transport); return transport;
    });
    await client.connect("fixture.search", scope());
    await client.connect("fixture.search", { ...scope(), runRef: "run-2", freshOnly: true });
    expect(transports).toHaveLength(2);
    await expect(transports[0]!.request({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} }, { signal: new AbortController().signal, maxResponseBytes: 1000 })).rejects.toBeInstanceOf(McpTransportError);
  });

  it("projects only safe status/count/failure data and rejects renderer authority fields", async () => {
    const fixture = setup();
    await fixture.client.connect("fixture.search", scope());
    const projection = fixture.servers.projection();
    expect(JSON.parse(formatTuiMcpProjection(projection))).toEqual(projectGuiMcpProjection(projection));
    expect(JSON.stringify(projection)).not.toMatch(/fixture\.search|lookup|inputSchema|outputSchema|command|path|config|secret|grant|approval|raw|output/iu);
    expect(() => decodeMcpProjection({ ...projection, command: "node server.js" })).toThrow();
    const source = await readFile(resolve("src/mcp/projection.ts"), "utf8");
    expect(source).not.toMatch(/node:|child_process|process\.|fs\/promises|electron/u);
  });

  it("emits de-identified MCP lifecycle/tool metrics without raw I/O or identities", async () => {
    const events: ObservationEvent[] = [];
    const observation = new McpObservationAdapter({ sessionId: "private-session", runId: "private-run", listener: (event) => events.push(event), now: () => new Date("2026-08-03T00:00:00.000Z") });
    const fixture = setup(undefined, undefined, observation.listener());
    await fixture.client.connect("fixture.search", scope());
    await fixture.client.callTool({ serverId: "fixture.search", toolName: "lookup", arguments: { query: "private-query" }, callId: "private-call", sessionRef: "session-1", runRef: "run-1" });
    await fixture.client.closeAll();
    expect(aggregateObservationMetrics(events)).toMatchObject({
      mcpServersDeclared: 1, mcpServersReady: 1, mcpHandshakes: 1, mcpToolsDiscovered: 1,
      mcpToolRequested: 1, mcpToolCompleted: 1,
    });
    expect(JSON.stringify(events)).not.toMatch(/fixture\.search|lookup|private-query|private-call|private-session|private-run|path|content|output|secret/iu);
  });

  it("coexists with Action 26 registry and Action 27 declarative Skill without widening either", async () => {
    const extensions = extensionRegistry();
    const servers = new McpServerRegistry(extensions);
    servers.declare(declaration());
    const skills = new SkillCatalog(extensions);
    await skills.discover({ builtin: [skillDocument()], userApproved: [], projectScoped: [] });
    expect(extensions.list().map((entry) => entry.manifest.kind).sort()).toEqual(["mcp", "skill"]);
    expect(extensions.list().find((entry) => entry.manifest.kind === "mcp")?.manifest.contributions).toEqual([{ kind: "mcp_server", id: "fixture.search" }]);
    expect(extensions.list().find((entry) => entry.manifest.kind === "skill")?.manifest.capabilityRequests).toEqual([]);
  });
});

function setup(customHandler: ((request: McpTransportRequest, signal: AbortSignal) => unknown | Promise<unknown>) = handler(), customDeclaration = declaration(), audit?: ConstructorParameters<typeof McpServerRegistry>[1]) {
  const extensions = extensionRegistry();
  const servers = new McpServerRegistry(extensions, audit);
  servers.declare(customDeclaration);
  const client = new ControlledMcpClient(servers, () => new FixtureMcpTransport(customHandler));
  return { extensions, servers, client };
}

function extensionRegistry(): ExtensionRegistry { return new ExtensionRegistry({ coreApiVersion: "1.0.0", platform: "darwin", architecture: "arm64" }); }
function scope() { return { sessionRef: "session-1", runRef: "run-1", freshOnly: false as const }; }

function declaration(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1, serverId: "fixture.search", extension: { id: "fixture.search", version: "1.0.0" },
    source: "builtin_fixture", trust: "builtin", transport: "fixture", protocolVersions: [MCP_PROTOCOL_VERSION],
    tools: [tool()], requestTimeoutMs: 100, maxRequestBytes: 4096, maxResponseBytes: 8192, ...overrides,
  };
}

function tool() {
  return {
    name: "lookup", inputSchema: objectSchema({ query: { type: "string", maxLength: 64 } }, ["query"]),
    outputSchema: objectSchema({ matches: { type: "integer" } }, ["matches"]), risk: "read", requiredCapability: "none",
  };
}

function objectSchema(properties: Record<string, unknown>, required: string[] = []) { return { type: "object", properties, required, additionalProperties: false }; }
function initializeResult() { return { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "fixture", version: "1.0.0" } }; }
function listResult() { return { tools: [{ name: "lookup", inputSchema: tool().inputSchema, outputSchema: tool().outputSchema }] }; }
function callResult() { return { content: [{ type: "text", text: "bounded" }], structuredContent: { matches: 1 }, isError: false }; }

function handler(): (request: McpTransportRequest, signal: AbortSignal) => unknown {
  return (request) => envelope(request, request.method === "initialize" ? initializeResult() : request.method === "tools/list" ? listResult() : callResult());
}

function handlerWith(overrides: { initialize?: unknown; list?: unknown; call?: unknown }) {
  return (request: McpTransportRequest) => envelope(request, request.method === "initialize" ? (overrides.initialize ?? initializeResult()) : request.method === "tools/list" ? (overrides.list ?? listResult()) : (overrides.call ?? callResult()));
}

function envelope(request: McpTransportRequest, result: unknown) { return { jsonrpc: "2.0", id: request.id, result }; }

function skillDocument(): string {
  return `---\nschemaVersion: 1\nid: mcp.guide\nversion: 1.0.0\nsource: builtin\ntrust: builtin\ntriggers: ["mcp"]\nprojectKinds: ["typescript"]\nexcludedTerms: []\nreferences: []\ntemplates: []\nscripts: []\ncontextBudgetBytes: 1024\ncoreApiMin: 1.0.0\ncoreApiMax: 1.0.0\n---\nUse only bounded instructions.\n`;
}
