import { createHash } from "node:crypto";

import type { ApprovalEvent, ApprovalEventListener } from "../approval/approval.js";
import { ToolExecutionError } from "../tools/tool-error.js";
import type { Tool } from "../tools/tool.js";
import { ToolRegistry } from "../tools/tool-registry.js";
import { assertMcpSchemaValue, type McpRisk, type McpServerDeclarationV1 } from "./contracts.js";
import { ControlledMcpClient, McpClientError } from "./client.js";

export interface McpToolAdapterRegistration {
  toolNames: string[];
  approvalAuditListener: ApprovalEventListener;
  dispose(): void;
}

/** Registers run-bound MCP calls only through the existing ToolRegistry. */
export function registerMcpToolAdapters(input: {
  registry: ToolRegistry;
  client: ControlledMcpClient;
  declaration: McpServerDeclarationV1;
  sessionRef: string;
  runRef: string;
}): McpToolAdapterRegistration {
  let sequence = 0;
  const mapping = new Map<string, string>();
  const registered: string[] = [];
  try {
    for (const tool of input.declaration.tools) {
      const adapterName = adapterToolName(input.declaration.serverId, tool.name);
      const adapted: Tool = {
      definition: {
        name: adapterName,
        description: `Controlled MCP ${tool.risk} tool. Host approval and current-run binding are required.`,
        inputSchema: structuredClone(tool.inputSchema),
      },
      readOnly: tool.risk === "read",
      workspaceEffect: workspaceEffect(tool.risk),
      executionMode: "serial",
      permission: {
        mode: "ask",
        reason: "An MCP tool call requires explicit current approval.",
        summarize: () => `Approve one controlled MCP ${tool.risk} call.`,
      },
      execute: async (argumentsValue, context) => {
        assertMcpSchemaValue(tool.inputSchema, argumentsValue);
        const callId = `adapter-${sequence++}`;
        input.client.recordRequested(input.declaration.serverId, input.runRef, callId);
        input.client.recordApproved(input.declaration.serverId, input.runRef, callId);
        try {
          const output = await input.client.callTool({
            serverId: input.declaration.serverId,
            toolName: tool.name,
            arguments: argumentsValue,
            callId,
            sessionRef: input.sessionRef,
            runRef: input.runRef,
            ...(context.signal ? { signal: context.signal } : {}),
            auditAlreadyStarted: true,
          });
          return { output };
        } catch (error) {
          if (error instanceof McpClientError) throw new ToolExecutionError(toolErrorCode(error.category), "Controlled MCP tool call failed.");
          throw error;
        }
      },
      };
      input.registry.register(adapted);
      registered.push(adapterName);
      mapping.set(adapterName, tool.name);
    }
  } catch (error) {
    for (const name of registered) input.registry.unregister(name);
    throw error;
  }
  let disposed = false;
  const disposeTools = () => {
    if (disposed) return;
    disposed = true;
    for (const name of mapping.keys()) input.registry.unregister(name);
  };
  const unsubscribe = input.client.onServerRevoked(input.declaration.serverId, disposeTools);
  return {
    toolNames: [...mapping.keys()],
    approvalAuditListener: (event: ApprovalEvent) => {
      if (event.type !== "approval_resolved" || event.decision !== "denied" || !mapping.has(event.toolName)) return;
      input.client.recordDenied(input.declaration.serverId, input.runRef, event.requestId);
    },
    dispose: () => { unsubscribe(); disposeTools(); },
  };
}

function adapterToolName(serverId: string, toolName: string): string {
  const suffix = createHash("sha256").update(`${serverId}:${toolName}`).digest("hex").slice(0, 16);
  return `mcp.${serverId.slice(0, 48)}.${suffix}`;
}

function workspaceEffect(risk: McpRisk): "none" | "may_modify" | "verification" {
  if (risk === "read") return "none";
  if (risk === "verification") return "verification";
  return "may_modify";
}

function toolErrorCode(category: McpClientError["category"]):
  | "MCP_PROTOCOL_ERROR" | "MCP_SCHEMA_ERROR" | "MCP_TIMEOUT" | "MCP_CANCELLED"
  | "MCP_OUTPUT_BUDGET" | "MCP_POLICY_DENIED" | "MCP_TRANSPORT_ERROR" | "MCP_SERVER_ERROR" {
  if (category === "protocol" || category === "version") return "MCP_PROTOCOL_ERROR";
  if (category === "schema") return "MCP_SCHEMA_ERROR";
  if (category === "timeout") return "MCP_TIMEOUT";
  if (category === "cancelled") return "MCP_CANCELLED";
  if (category === "output_budget") return "MCP_OUTPUT_BUDGET";
  if (category === "policy" || category === "approval" || category === "disabled") return "MCP_POLICY_DENIED";
  if (category === "server") return "MCP_SERVER_ERROR";
  return "MCP_TRANSPORT_ERROR";
}
