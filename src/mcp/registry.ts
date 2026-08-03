import { createHash } from "node:crypto";

import type { ExtensionCapabilityGrant } from "../extensions/policy.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import {
  MCP_LIMITS,
  MCP_PROJECTION_SCHEMA_VERSION,
  decodeMcpServerDeclaration,
  type McpFailureCategory,
  type McpHealth,
  type McpProjection,
  type McpServerDeclarationV1,
  type McpServerStatus,
} from "./contracts.js";

export type McpAuditEvent =
  | { kind: "server_declared"; serverRef: string; transport: McpServerDeclarationV1["transport"] }
  | { kind: "server_connecting" | "server_ready" | "server_closed"; serverRef: string }
  | { kind: "server_failed"; serverRef: string; failureCategory: McpFailureCategory }
  | { kind: "handshake_completed" | "tools_discovered"; serverRef: string; count: number }
  | { kind: "tool_requested" | "tool_approved" | "tool_denied" | "tool_completed" | "tool_timed_out" | "tool_cancelled"; serverRef: string; operationRef: string };

export type McpAuditListener = (event: McpAuditEvent) => void;

interface McpServerEntry {
  declaration: McpServerDeclarationV1;
  status: McpServerStatus;
  health: McpHealth;
  failureCategory: McpFailureCategory;
  activeCallCount: number;
  completedCallCount: number;
  failedCallCount: number;
}

export class McpServerRegistry {
  private readonly entries = new Map<string, McpServerEntry>();
  private readonly revocationListeners = new Map<string, Set<() => void>>();

  constructor(
    private readonly extensions: ExtensionRegistry,
    private readonly audit?: McpAuditListener,
  ) {}

  declare(input: unknown): McpServerDeclarationV1 {
    if (this.entries.size >= MCP_LIMITS.maxServers) throw new Error("MCP_SERVER_LIMIT");
    const declaration = decodeMcpServerDeclaration(input);
    if (this.entries.has(declaration.serverId)) throw new Error("MCP_SERVER_DUPLICATE");
    const capabilities = [...new Set(declaration.tools.map((tool) => tool.requiredCapability).filter((value) => value !== "none"))];
    if (declaration.transport === "local_stdio" && !capabilities.includes("shell")) capabilities.push("shell");
    this.extensions.register({
      schemaVersion: 1,
      id: declaration.extension.id,
      version: declaration.extension.version,
      kind: "mcp",
      source: declaration.trust === "builtin"
        ? { type: "builtin", trust: "builtin" }
        : { type: "local", trust: "trusted_local", reference: declaration.serverId },
      contributions: [{ kind: "mcp_server", id: declaration.serverId }],
      capabilityRequests: capabilities,
      configSchema: { kind: "none" },
      dependencies: [],
      compatibility: { coreApi: { min: "1.0.0", max: "1.0.0" }, platforms: ["darwin", "linux", "win32"], architectures: ["arm64", "x64"] },
    });
    this.entries.set(declaration.serverId, {
      declaration, status: "declared", health: "unknown", failureCategory: "none",
      activeCallCount: 0, completedCallCount: 0, failedCallCount: 0,
    });
    this.emit({ kind: "server_declared", serverRef: serverReference(declaration.serverId), transport: declaration.transport });
    return structuredClone(declaration);
  }

  list(): McpServerDeclarationV1[] {
    return [...this.entries.values()].map((entry) => structuredClone(entry.declaration)).sort((a, b) => a.serverId.localeCompare(b.serverId));
  }

  required(serverId: string): McpServerDeclarationV1 {
    const entry = this.entries.get(serverId);
    if (!entry) throw new Error("MCP_SERVER_NOT_FOUND");
    return structuredClone(entry.declaration);
  }

  has(serverId: string): boolean { return this.entries.has(serverId); }

  onRevoked(serverId: string, listener: () => void): () => void {
    if (!this.entries.has(serverId)) throw new Error("MCP_SERVER_NOT_FOUND");
    const listeners = this.revocationListeners.get(serverId) ?? new Set<() => void>();
    listeners.add(listener);
    this.revocationListeners.set(serverId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.revocationListeners.delete(serverId);
    };
  }

  undeclare(serverId: string): McpServerDeclarationV1 {
    const entry = this.entry(serverId);
    for (const listener of [...(this.revocationListeners.get(serverId) ?? [])]) {
      try { listener(); } catch { /* Revocation continues even if a consumer fails. */ }
    }
    this.revocationListeners.delete(serverId);
    let cleanupError: unknown;
    try {
      this.extensions.disable(entry.declaration.extension.id, entry.declaration.extension.version);
      this.extensions.unregister(entry.declaration.extension.id, entry.declaration.extension.version);
    } catch (error) { cleanupError = error; }
    this.entries.delete(serverId);
    this.emit({ kind: "server_closed", serverRef: serverReference(serverId) });
    if (cleanupError) throw cleanupError;
    return structuredClone(entry.declaration);
  }

  async authorize(serverId: string, context: { sessionRef: string; runRef: string; freshOnly: boolean; grants?: readonly ExtensionCapabilityGrant[] }): Promise<void> {
    const declaration = this.required(serverId);
    await this.extensions.enable(declaration.extension.id, declaration.extension.version, context);
  }

  transition(serverId: string, status: McpServerStatus, failureCategory: McpFailureCategory = "none"): void {
    const entry = this.entry(serverId);
    entry.status = status;
    entry.failureCategory = failureCategory;
    entry.health = status === "ready" ? "healthy" : status === "failed" ? "unavailable" : entry.health;
    const serverRef = serverReference(serverId);
    if (status === "connecting") this.emit({ kind: "server_connecting", serverRef });
    else if (status === "ready") this.emit({ kind: "server_ready", serverRef });
    else if (status === "closed") this.emit({ kind: "server_closed", serverRef });
    else if (status === "failed") this.emit({ kind: "server_failed", serverRef, failureCategory });
  }

  recordDiscovery(serverId: string, count: number): void { this.emit({ kind: "tools_discovered", serverRef: serverReference(serverId), count }); }
  recordHandshake(serverId: string): void { this.emit({ kind: "handshake_completed", serverRef: serverReference(serverId), count: 1 }); }

  beginCall(serverId: string, operationRef: string): void {
    this.entry(serverId).activeCallCount += 1;
    this.emit({ kind: "tool_requested", serverRef: serverReference(serverId), operationRef });
  }

  recordCallEvent(serverId: string, operationRef: string, kind: "tool_approved" | "tool_denied" | "tool_completed" | "tool_timed_out" | "tool_cancelled"): void {
    const entry = this.entry(serverId);
    if (kind === "tool_approved") { this.emit({ kind, serverRef: serverReference(serverId), operationRef }); return; }
    entry.activeCallCount = Math.max(0, entry.activeCallCount - 1);
    if (kind === "tool_completed") entry.completedCallCount += 1;
    else entry.failedCallCount += 1;
    this.emit({ kind, serverRef: serverReference(serverId), operationRef });
  }

  projection(): McpProjection {
    const entries = [...this.entries.values()].map((entry) => ({
      serverRef: serverReference(entry.declaration.serverId), trust: entry.declaration.trust,
      transport: entry.declaration.transport, status: entry.status, health: entry.health,
      failureCategory: entry.failureCategory, toolCount: entry.declaration.tools.length,
      activeCallCount: entry.activeCallCount, completedCallCount: entry.completedCallCount, failedCallCount: entry.failedCallCount,
    })).sort((a, b) => a.serverRef.localeCompare(b.serverRef));
    return {
      schemaVersion: MCP_PROJECTION_SCHEMA_VERSION,
      readyCount: entries.filter((entry) => entry.status === "ready").length,
      failedCount: entries.filter((entry) => entry.status === "failed").length,
      entries,
    };
  }

  private entry(serverId: string): McpServerEntry {
    const entry = this.entries.get(serverId);
    if (!entry) throw new Error("MCP_SERVER_NOT_FOUND");
    return entry;
  }

  private emit(event: McpAuditEvent): void { try { this.audit?.(structuredClone(event)); } catch { /* audit is non-authoritative */ } }
}

export function serverReference(serverId: string): string { return createHash("sha256").update(`mcp-server:${serverId}`).digest("hex"); }
export function mcpOperationReference(serverId: string, runRef: string, callId: string): string { return createHash("sha256").update(`mcp-call:${serverId}:${runRef}:${callId}`).digest("hex"); }
