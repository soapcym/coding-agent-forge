export const MCP_SCHEMA_VERSION = 1 as const;
export const MCP_PROJECTION_SCHEMA_VERSION = 1 as const;
export const MCP_PROTOCOL_VERSION = "2025-06-18" as const;

export const MCP_LIMITS = {
  maxServers: 64,
  maxToolsPerServer: 64,
  maxToolNameBytes: 128,
  maxSchemaBytes: 32 * 1024,
  maxRequestBytes: 64 * 1024,
  maxResponseBytes: 128 * 1024,
  maxTimeoutMs: 30_000,
} as const;

export type McpTransportKind = "fixture" | "local_stdio";
export type McpTrust = "builtin" | "trusted_local";
export type McpRisk = "read" | "write" | "execute" | "verification";
export type McpServerStatus = "declared" | "connecting" | "ready" | "closed" | "failed";
export type McpHealth = "unknown" | "healthy" | "unavailable";
export type McpFailureCategory =
  | "none"
  | "disabled"
  | "policy"
  | "approval"
  | "protocol"
  | "version"
  | "schema"
  | "transport"
  | "timeout"
  | "cancelled"
  | "output_budget"
  | "server";

export type McpJsonSchema = {
  type: "object";
  properties: Record<string, McpJsonValueSchema>;
  required: string[];
  additionalProperties: false;
};

export type McpJsonValueSchema =
  | { type: "string"; maxLength: number }
  | { type: "number" }
  | { type: "integer" }
  | { type: "boolean" }
  | { type: "array"; items: McpJsonValueSchema; maxItems: number }
  | McpJsonSchema;

export interface McpToolDeclaration {
  name: string;
  inputSchema: McpJsonSchema;
  outputSchema: McpJsonSchema;
  risk: McpRisk;
  requiredCapability: import("../extensions/contracts.js").ExtensionCapability | "none";
}

export interface McpServerDeclarationV1 {
  schemaVersion: typeof MCP_SCHEMA_VERSION;
  serverId: string;
  extension: { id: string; version: string };
  source: "builtin_fixture" | "trusted_host_config";
  trust: McpTrust;
  transport: McpTransportKind;
  protocolVersions: [typeof MCP_PROTOCOL_VERSION];
  tools: McpToolDeclaration[];
  requestTimeoutMs: number;
  maxRequestBytes: number;
  maxResponseBytes: number;
}

export interface McpProjectionEntry {
  serverRef: string;
  trust: McpTrust;
  transport: McpTransportKind;
  status: McpServerStatus;
  health: McpHealth;
  failureCategory: McpFailureCategory;
  toolCount: number;
  activeCallCount: number;
  completedCallCount: number;
  failedCallCount: number;
}

export interface McpProjection {
  schemaVersion: typeof MCP_PROJECTION_SCHEMA_VERSION;
  readyCount: number;
  failedCount: number;
  entries: McpProjectionEntry[];
}

export class McpContractError extends Error {
  constructor(public readonly category: Extract<McpFailureCategory, "schema" | "version">) {
    super("MCP contract was rejected.");
    this.name = "McpContractError";
  }
}

export function decodeMcpServerDeclaration(input: unknown): McpServerDeclarationV1 {
  try {
    const value = exactRecord(input, [
      "schemaVersion", "serverId", "extension", "source", "trust", "transport",
      "protocolVersions", "tools", "requestTimeoutMs", "maxRequestBytes", "maxResponseBytes",
    ]);
    if (value.schemaVersion !== MCP_SCHEMA_VERSION) invalid("version");
    const serverId = identifier(value.serverId);
    const extension = exactRecord(value.extension, ["id", "version"]);
    const source = enumeration(value.source, ["builtin_fixture", "trusted_host_config"] as const);
    const trust = enumeration(value.trust, ["builtin", "trusted_local"] as const);
    const transport = enumeration(value.transport, ["fixture", "local_stdio"] as const);
    if ((source === "builtin_fixture") !== (trust === "builtin") || (transport === "fixture") !== (source === "builtin_fixture")) invalid();
    const versions = denseArray(value.protocolVersions, 1);
    if (versions.length !== 1 || versions[0] !== MCP_PROTOCOL_VERSION) invalid("version");
    const tools = denseArray(value.tools, MCP_LIMITS.maxToolsPerServer).map(decodeTool);
    if (tools.length === 0 || new Set(tools.map((tool) => tool.name)).size !== tools.length) invalid();
    const decoded: McpServerDeclarationV1 = {
      schemaVersion: MCP_SCHEMA_VERSION,
      serverId,
      extension: { id: identifier(extension.id), version: semanticVersion(extension.version) },
      source,
      trust,
      transport,
      protocolVersions: [MCP_PROTOCOL_VERSION],
      tools,
      requestTimeoutMs: boundedInteger(value.requestTimeoutMs, 1, MCP_LIMITS.maxTimeoutMs),
      maxRequestBytes: boundedInteger(value.maxRequestBytes, 1, MCP_LIMITS.maxRequestBytes),
      maxResponseBytes: boundedInteger(value.maxResponseBytes, 1, MCP_LIMITS.maxResponseBytes),
    };
    if (byteLength(decoded) > MCP_LIMITS.maxResponseBytes) invalid();
    return structuredClone(decoded);
  } catch (error) {
    if (error instanceof McpContractError) throw error;
    throw new McpContractError("schema");
  }
}

export function decodeMcpJsonSchema(input: unknown): McpJsonSchema {
  return decodeSchema(input, 0, true) as McpJsonSchema;
}

export function assertMcpSchemaValue(schema: McpJsonValueSchema, value: unknown): void {
  validateSchemaValue(schema, value, 0);
}

export function byteLength(value: unknown): number {
  try {
    assertPlainJsonData(value);
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string") invalid();
    return new TextEncoder().encode(serialized).byteLength;
  } catch { invalid(); }
}

function decodeTool(input: unknown): McpToolDeclaration {
  const value = exactRecord(input, ["name", "inputSchema", "outputSchema", "risk", "requiredCapability"]);
  const tool = {
    name: toolName(value.name),
    inputSchema: decodeMcpJsonSchema(value.inputSchema),
    outputSchema: decodeMcpJsonSchema(value.outputSchema),
    risk: enumeration(value.risk, ["read", "write", "execute", "verification"] as const),
    requiredCapability: enumeration(value.requiredCapability, [
      "none", "filesystem_read", "filesystem_write", "shell", "network", "secret_read",
      "renderer_node", "approval_decision", "state_transition", "verification_decision", "recovery_decision",
    ] as const),
  };
  if (tool.requiredCapability === "network" || tool.requiredCapability === "secret_read" || tool.requiredCapability === "renderer_node" ||
      tool.requiredCapability === "approval_decision" || tool.requiredCapability === "state_transition" ||
      tool.requiredCapability === "verification_decision" || tool.requiredCapability === "recovery_decision") invalid();
  if (byteLength(tool.inputSchema) > MCP_LIMITS.maxSchemaBytes || byteLength(tool.outputSchema) > MCP_LIMITS.maxSchemaBytes) invalid();
  return tool;
}

function decodeSchema(input: unknown, depth: number, root = false): McpJsonValueSchema {
  if (depth > 6) invalid();
  const raw = plainRecord(input);
  if (raw.type === "object") {
    const value = exactRecord(input, ["type", "properties", "required", "additionalProperties"]);
    if (value.additionalProperties !== false) invalid();
    const propertiesRecord = plainRecord(value.properties);
    if (Object.keys(propertiesRecord).length > 64) invalid();
    const properties: Record<string, McpJsonValueSchema> = {};
    for (const [key, property] of Object.entries(propertiesRecord)) properties[propertyName(key)] = decodeSchema(property, depth + 1);
    const required = denseArray(value.required, 64).map(propertyName);
    if (new Set(required).size !== required.length || required.some((key) => !Object.hasOwn(properties, key))) invalid();
    return { type: "object", properties, required, additionalProperties: false };
  }
  if (root) invalid();
  if (raw.type === "string") {
    const value = exactRecord(input, ["type", "maxLength"]);
    return { type: "string", maxLength: boundedInteger(value.maxLength, 0, 16_384) };
  }
  if (["number", "integer", "boolean"].includes(String(raw.type))) {
    const value = exactRecord(input, ["type"]);
    return { type: enumeration(value.type, ["number", "integer", "boolean"] as const) };
  }
  if (raw.type === "array") {
    const value = exactRecord(input, ["type", "items", "maxItems"]);
    return { type: "array", items: decodeSchema(value.items, depth + 1), maxItems: boundedInteger(value.maxItems, 0, 256) };
  }
  invalid();
}

function validateSchemaValue(schema: McpJsonValueSchema, value: unknown, depth: number): void {
  if (depth > 6) invalid();
  if (schema.type === "object") {
    const object = plainRecord(value);
    const keys = Object.keys(object);
    if (keys.some((key) => !Object.hasOwn(schema.properties, key)) || schema.required.some((key) => !Object.hasOwn(object, key))) invalid();
    for (const key of keys) validateSchemaValue(schema.properties[key]!, object[key], depth + 1);
    return;
  }
  if (schema.type === "string") { if (typeof value !== "string" || value.length > schema.maxLength || /\u0000/u.test(value)) invalid(); return; }
  if (schema.type === "number") { if (typeof value !== "number" || !Number.isFinite(value)) invalid(); return; }
  if (schema.type === "integer") { if (!Number.isSafeInteger(value)) invalid(); return; }
  if (schema.type === "boolean") { if (typeof value !== "boolean") invalid(); return; }
  if (!Array.isArray(value) || value.length > schema.maxItems || Object.keys(value).length !== value.length) invalid();
  for (const item of value) validateSchemaValue(schema.items, item, depth + 1);
}

function exactRecord(input: unknown, keys: readonly string[]): Record<string, unknown> {
  const value = plainRecord(input);
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) invalid();
  return value;
}

function plainRecord(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) invalid();
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) invalid();
  if (Object.getOwnPropertySymbols(input).length > 0) invalid();
  const descriptors = Object.getOwnPropertyDescriptors(input);
  if (Object.values(descriptors).some((descriptor) => descriptor.get || descriptor.set || descriptor.enumerable !== true)) invalid();
  return input as Record<string, unknown>;
}

function denseArray(input: unknown, maximum: number): unknown[] {
  if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype || input.length > maximum ||
    Object.getOwnPropertySymbols(input).length > 0 || Object.keys(input).length !== input.length) invalid();
  for (let index = 0; index < input.length; index += 1) {
    if (!Object.hasOwn(input, index)) invalid();
    const descriptor = Object.getOwnPropertyDescriptor(input, String(index));
    if (!descriptor || descriptor.get || descriptor.set || descriptor.enumerable !== true) invalid();
  }
  return input;
}

function assertPlainJsonData(root: unknown): void {
  const active = new Set<object>();
  let nodes = 0;
  const visit = (value: unknown, depth: number): void => {
    nodes += 1;
    if (nodes > 10_000 || depth > 16) invalid();
    if (value === null || typeof value === "string" || typeof value === "boolean") return;
    if (typeof value === "number") { if (!Number.isFinite(value) || Object.is(value, -0)) invalid(); return; }
    if (typeof value !== "object" || active.has(value)) invalid();
    active.add(value);
    const prototype = Object.getPrototypeOf(value);
    if (Array.isArray(value)) {
      if (prototype !== Array.prototype || Object.keys(value).length !== value.length || Object.getOwnPropertySymbols(value).length > 0) invalid();
    } else if (prototype !== Object.prototype && prototype !== null) invalid();
    if (Object.getOwnPropertySymbols(value).length > 0) invalid();
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
      if (Array.isArray(value) && key === "length") continue;
      if (descriptor.get || descriptor.set || descriptor.enumerable !== true || !Object.hasOwn(descriptor, "value")) invalid();
      visit(descriptor.value, depth + 1);
    }
    active.delete(value);
  };
  visit(root, 0);
}

function identifier(value: unknown): string { if (typeof value !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(value)) invalid(); return value; }
function semanticVersion(value: unknown): string { if (typeof value !== "string" || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(value)) invalid(); return value; }
function toolName(value: unknown): string { if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value) || byteLength(value) > MCP_LIMITS.maxToolNameBytes) invalid(); return value; }
function propertyName(value: unknown): string { if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/u.test(value)) invalid(); return value; }
function boundedInteger(value: unknown, minimum: number, maximum: number): number { if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum) invalid(); return Number(value); }
function enumeration<const T extends readonly string[]>(value: unknown, values: T): T[number] { if (typeof value !== "string" || !values.includes(value as T[number])) invalid(); return value as T[number]; }
function invalid(category: Extract<McpFailureCategory, "schema" | "version"> = "schema"): never { throw new McpContractError(category); }
