import type { ExtensionCapabilityGrant } from "../extensions/policy.js";
import { ExtensionRegistryError } from "../extensions/registry.js";
import {
  MCP_PROTOCOL_VERSION,
  assertMcpSchemaValue,
  byteLength,
  decodeMcpJsonSchema,
  type McpFailureCategory,
  type McpServerDeclarationV1,
  type McpToolDeclaration,
  McpContractError,
} from "./contracts.js";
import { McpServerRegistry, mcpOperationReference } from "./registry.js";
import { McpTransportError, type McpTransport } from "./transport.js";

export type McpTransportFactory = (
  declaration: McpServerDeclarationV1,
  binding: { sessionRef: string; runRef: string; freshOnly: boolean },
) => McpTransport;

interface Connection {
  declaration: McpServerDeclarationV1;
  transport: McpTransport;
  sessionRef: string;
  runRef: string;
  sequence: number;
}

export class McpClientError extends Error {
  constructor(public readonly category: McpFailureCategory) {
    super("MCP client operation failed.");
    this.name = "McpClientError";
  }
}

export class ControlledMcpClient {
  private readonly connections = new Map<string, Connection>();

  constructor(
    private readonly servers: McpServerRegistry,
    private readonly transportFactory: McpTransportFactory,
  ) {}

  onServerRevoked(serverId: string, listener: () => void): () => void {
    return this.servers.onRevoked(serverId, listener);
  }

  async connect(serverId: string, context: {
    sessionRef: string;
    runRef: string;
    freshOnly: boolean;
    signal?: AbortSignal;
    grants?: readonly ExtensionCapabilityGrant[];
  }): Promise<McpToolDeclaration[]> {
    if (context.freshOnly) await this.closeAll();
    if (this.connections.has(serverId)) await this.close(serverId);
    const declaration = this.servers.required(serverId);
    this.servers.transition(serverId, "connecting");
    let transport: McpTransport | undefined;
    try {
      await this.servers.authorize(serverId, context);
      transport = this.transportFactory(declaration, {
        sessionRef: context.sessionRef,
        runRef: context.runRef,
        freshOnly: context.freshOnly,
      });
      if (transport.kind !== declaration.transport) throw new McpClientError("transport");
      await withinBudget(declaration.requestTimeoutMs, context.signal, (signal) => transport!.open({ signal }));
      const initialize = await this.request(transport, declaration, 1, "initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "studyai-controlled-mcp", version: "1.0.0" },
      }, context.signal);
      decodeInitializeResult(initialize);
      this.servers.recordHandshake(serverId);
      await withinBudget(declaration.requestTimeoutMs, context.signal, (signal) => transport!.notify({ jsonrpc: "2.0", method: "notifications/initialized" }, { signal }));
      const discovered = decodeToolsListResult(await this.request(transport, declaration, 2, "tools/list", {}, context.signal));
      assertExactDiscovery(declaration.tools, discovered);
      this.servers.recordDiscovery(serverId, discovered.length);
      this.connections.set(serverId, { declaration, transport, sessionRef: context.sessionRef, runRef: context.runRef, sequence: 3 });
      this.servers.transition(serverId, "ready");
      return structuredClone(discovered);
    } catch (error) {
      try { await transport?.close(); } catch { /* no authority in teardown */ }
      const category = classify(error);
      this.servers.transition(serverId, "failed", category);
      throw new McpClientError(category);
    }
  }

  async callTool(input: {
    serverId: string;
    toolName: string;
    arguments: unknown;
    callId: string;
    sessionRef: string;
    runRef: string;
    signal?: AbortSignal;
    auditAlreadyStarted?: boolean;
  }): Promise<string> {
    const connection = this.connections.get(input.serverId);
    if (!connection || connection.sessionRef !== input.sessionRef || connection.runRef !== input.runRef) throw new McpClientError("policy");
    const tool = connection.declaration.tools.find((candidate) => candidate.name === input.toolName);
    if (!tool) throw new McpClientError("schema");
    try { assertMcpSchemaValue(tool.inputSchema, input.arguments); } catch { throw new McpClientError("schema"); }
    const payload = { name: tool.name, arguments: input.arguments };
    if (byteLength(payload) > connection.declaration.maxRequestBytes) throw new McpClientError("schema");
    const operationRef = mcpOperationReference(input.serverId, input.runRef, input.callId);
    if (!input.auditAlreadyStarted) this.servers.beginCall(input.serverId, operationRef);
    try {
      const response = await this.request(connection.transport, connection.declaration, connection.sequence++, "tools/call", payload, input.signal);
      if (this.connections.get(input.serverId) !== connection) throw new McpClientError("policy");
      const result = decodeToolCallResult(response, tool);
      if (result.isError) throw new McpClientError("server");
      const output = JSON.stringify(result.structuredContent);
      if (byteLength(output) > connection.declaration.maxResponseBytes) throw new McpClientError("output_budget");
      this.servers.recordCallEvent(input.serverId, operationRef, "tool_completed");
      return output;
    } catch (error) {
      const category = classify(error);
      this.servers.recordCallEvent(input.serverId, operationRef, category === "timeout" ? "tool_timed_out" : category === "cancelled" ? "tool_cancelled" : "tool_denied");
      throw new McpClientError(category);
    }
  }

  recordApproved(serverId: string, runRef: string, callId: string): void {
    this.servers.recordCallEvent(serverId, mcpOperationReference(serverId, runRef, callId), "tool_approved");
  }

  recordRequested(serverId: string, runRef: string, callId: string): void {
    this.servers.beginCall(serverId, mcpOperationReference(serverId, runRef, callId));
  }

  recordDenied(serverId: string, runRef: string, callId: string): void {
    this.servers.recordCallEvent(serverId, mcpOperationReference(serverId, runRef, callId), "tool_denied");
  }

  async close(serverId: string): Promise<void> {
    const connection = this.connections.get(serverId);
    this.connections.delete(serverId);
    try { if (connection) await connection.transport.close(); }
    finally { if (this.servers.has(serverId)) this.servers.transition(serverId, "closed"); }
  }

  async closeAll(): Promise<void> {
    for (const serverId of [...this.connections.keys()]) await this.close(serverId);
  }

  private async request(transport: McpTransport, declaration: McpServerDeclarationV1, id: number, method: "initialize" | "tools/list" | "tools/call", params: unknown, signal?: AbortSignal): Promise<unknown> {
    const request = { jsonrpc: "2.0" as const, id, method, params };
    if (byteLength(request) > declaration.maxRequestBytes) throw new McpClientError("schema");
    const response = await withinBudget(declaration.requestTimeoutMs, signal, (boundedSignal) => transport.request(request, { signal: boundedSignal, maxResponseBytes: declaration.maxResponseBytes }));
    const envelope = exactRecord(response, ["jsonrpc", "id", "result"]);
    if (envelope.jsonrpc !== "2.0" || envelope.id !== id) throw new McpClientError("protocol");
    return envelope.result;
  }
}

async function withinBudget<T>(timeoutMs: number, outerSignal: AbortSignal | undefined, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (outerSignal?.aborted) throw new McpClientError("cancelled");
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort(outerSignal?.reason);
  outerSignal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  timeout.unref?.();
  try {
    return await Promise.race([
      operation(controller.signal),
      new Promise<T>((_resolve, reject) => controller.signal.addEventListener("abort", () => reject(new McpClientError(timedOut ? "timeout" : "cancelled")), { once: true })),
    ]);
  } finally {
    clearTimeout(timeout);
    outerSignal?.removeEventListener("abort", abort);
  }
}

function decodeInitializeResult(input: unknown): void {
  const value = exactRecord(input, ["protocolVersion", "capabilities", "serverInfo"]);
  if (value.protocolVersion !== MCP_PROTOCOL_VERSION) throw new McpClientError("version");
  const capabilities = exactRecord(value.capabilities, ["tools"]);
  const tools = exactRecord(capabilities.tools, ["listChanged"]);
  if (typeof tools.listChanged !== "boolean") throw new McpClientError("schema");
  const serverInfo = exactRecord(value.serverInfo, ["name", "version"]);
  if (typeof serverInfo.name !== "string" || typeof serverInfo.version !== "string" || serverInfo.name.length > 128 || serverInfo.version.length > 32) throw new McpClientError("schema");
}

function decodeToolsListResult(input: unknown): McpToolDeclaration[] {
  const value = exactRecord(input, ["tools"]);
  if (!Array.isArray(value.tools) || value.tools.length > 64 || Object.keys(value.tools).length !== value.tools.length) throw new McpClientError("schema");
  return value.tools.map((inputTool) => {
    const tool = exactRecord(inputTool, ["name", "inputSchema", "outputSchema"]);
    if (typeof tool.name !== "string") throw new McpClientError("schema");
    return { name: tool.name, inputSchema: decodeMcpJsonSchema(tool.inputSchema), outputSchema: decodeMcpJsonSchema(tool.outputSchema), risk: "read", requiredCapability: "none" };
  });
}

function assertExactDiscovery(expected: readonly McpToolDeclaration[], actual: readonly McpToolDeclaration[]): void {
  if (expected.length !== actual.length) throw new McpClientError("schema");
  for (const tool of expected) {
    const discovered = actual.find((candidate) => candidate.name === tool.name);
    if (!discovered || JSON.stringify(discovered.inputSchema) !== JSON.stringify(tool.inputSchema) || JSON.stringify(discovered.outputSchema) !== JSON.stringify(tool.outputSchema)) throw new McpClientError("schema");
  }
}

function decodeToolCallResult(input: unknown, tool: McpToolDeclaration): { structuredContent: Record<string, unknown>; isError: boolean } {
  const value = exactRecord(input, ["content", "structuredContent", "isError"]);
  if (!Array.isArray(value.content) || value.content.length > 16 || typeof value.isError !== "boolean") throw new McpClientError("schema");
  for (const item of value.content) {
    const text = exactRecord(item, ["type", "text"]);
    if (text.type !== "text" || typeof text.text !== "string" || text.text.length > 16_384) throw new McpClientError("schema");
  }
  assertMcpSchemaValue(tool.outputSchema, value.structuredContent);
  return { structuredContent: structuredClone(value.structuredContent as Record<string, unknown>), isError: value.isError };
}

function exactRecord(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new McpClientError("schema");
  const value = input as Record<string, unknown>;
  if (Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) throw new McpClientError("schema");
  return value;
}

function classify(error: unknown): McpFailureCategory {
  if (error instanceof McpClientError || error instanceof McpTransportError) return error.category;
  if (error instanceof McpContractError) return error.category;
  if (error instanceof ExtensionRegistryError) return "policy";
  return "transport";
}
