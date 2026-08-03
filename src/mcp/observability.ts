import { createHash } from "node:crypto";

import { OBSERVATION_SCHEMA_VERSION, type ObservationEvent, type ObservationListener } from "../observability/contracts.js";
import type { McpAuditEvent, McpAuditListener } from "./registry.js";

export class McpObservationAdapter {
  private sourceSequence = 0;
  private observationSequence = 0;

  constructor(private readonly options: { sessionId: string; runId: string; listener: ObservationListener; now?: () => Date }) {}

  listener(): McpAuditListener {
    return (audit) => { try { this.options.listener(this.project(audit)); } catch { /* metrics are non-authoritative */ } };
  }

  project(audit: McpAuditEvent): ObservationEvent {
    if (!digestValue(audit.serverRef) || ("operationRef" in audit && !digestValue(audit.operationRef))) throw new Error("MCP audit event is invalid.");
    const base = {
      schemaVersion: OBSERVATION_SCHEMA_VERSION,
      observationRef: digest(`mcp-observation:${this.options.sessionId}:${this.options.runId}:${this.sourceSequence}`),
      sessionRef: digest(`session:${this.options.sessionId}`), runRef: digest(`run:${this.options.sessionId}:${this.options.runId}`),
      sourceSequence: this.sourceSequence++, observationSequence: this.observationSequence++,
      timestamp: (this.options.now ?? (() => new Date()))().toISOString(),
    } as const;
    switch (audit.kind) {
      case "server_declared": return { ...base, kind: "mcp_server_declared", serverRef: audit.serverRef, transport: audit.transport };
      case "server_connecting": return { ...base, kind: "mcp_server_lifecycle", serverRef: audit.serverRef, state: "connecting" };
      case "server_ready": return { ...base, kind: "mcp_server_lifecycle", serverRef: audit.serverRef, state: "ready" };
      case "server_closed": return { ...base, kind: "mcp_server_lifecycle", serverRef: audit.serverRef, state: "closed" };
      case "server_failed": return { ...base, kind: "mcp_server_failed", serverRef: audit.serverRef, failureCategory: audit.failureCategory };
      case "handshake_completed": return { ...base, kind: "mcp_handshake_completed", serverRef: audit.serverRef };
      case "tools_discovered": return { ...base, kind: "mcp_tools_discovered", serverRef: audit.serverRef, toolCount: audit.count };
      case "tool_requested": return { ...base, kind: "mcp_tool_requested", serverRef: audit.serverRef, operationRef: audit.operationRef };
      case "tool_approved": return { ...base, kind: "mcp_tool_approved", serverRef: audit.serverRef, operationRef: audit.operationRef };
      case "tool_denied": return { ...base, kind: "mcp_tool_denied", serverRef: audit.serverRef, operationRef: audit.operationRef };
      case "tool_completed": return { ...base, kind: "mcp_tool_completed", serverRef: audit.serverRef, operationRef: audit.operationRef };
      case "tool_timed_out": return { ...base, kind: "mcp_tool_timed_out", serverRef: audit.serverRef, operationRef: audit.operationRef };
      case "tool_cancelled": return { ...base, kind: "mcp_tool_cancelled", serverRef: audit.serverRef, operationRef: audit.operationRef };
    }
  }
}

function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function digestValue(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
