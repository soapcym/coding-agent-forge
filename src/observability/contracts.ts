export const OBSERVATION_SCHEMA_VERSION = 1 as const;
export const OBSERVATION_METRICS_SCHEMA_VERSION = 1 as const;

export type ObservationFailureCategory =
  | "none"
  | "approval"
  | "budget"
  | "cancelled"
  | "context"
  | "policy"
  | "tool"
  | "verification"
  | "runtime";

export type ObservationToolCategory =
  | "read"
  | "write"
  | "execute"
  | "verification"
  | "control"
  | "unknown";

export type ObservationTaskState =
  | "running"
  | "waiting_approval"
  | "verifying"
  | "cancelling"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "blocked";

export type ObservationKind =
  | "task_started"
  | "task_state_changed"
  | "model_step_started"
  | "model_step_finished"
  | "tool_started"
  | "tool_finished"
  | "approval_requested"
  | "approval_resolved"
  | "verification_planned"
  | "verification_finished"
  | "context_compacted"
  | "context_invalidated"
  | "context_rebuilt"
  | "budget_exhausted"
  | "cancellation_requested"
  | "recovery_available"
  | "recovery_started"
  | "plan_updated"
  | "extension_registered"
  | "extension_unregistered"
  | "extension_state_changed"
  | "extension_capability_denied"
  | "extension_compatibility_failed"
  | "extension_health_failed"
  | "skill_declared"
  | "skill_discovered"
  | "skill_routed"
  | "skill_budget_trimmed"
  | "skill_rejected"
  | "skill_invalidated"
  | "mcp_server_declared"
  | "mcp_server_lifecycle"
  | "mcp_server_failed"
  | "mcp_handshake_completed"
  | "mcp_tools_discovered"
  | "mcp_tool_requested"
  | "mcp_tool_approved"
  | "mcp_tool_denied"
  | "mcp_tool_completed"
  | "mcp_tool_timed_out"
  | "mcp_tool_cancelled"
  | "plugin_lifecycle"
  | "hook_lifecycle"
  | "subagent_lifecycle"
  | "task_terminal";

export interface ObservationEventBase {
  schemaVersion: typeof OBSERVATION_SCHEMA_VERSION;
  /** SHA-256 references support correlation without exposing source IDs. */
  observationRef: string;
  sessionRef: string;
  runRef: string;
  sourceSequence: number;
  observationSequence: number;
  timestamp: string;
  kind: ObservationKind;
}

export type ObservationEvent =
  | (ObservationEventBase & {
      kind: "task_started";
      recovery: boolean;
    })
  | (ObservationEventBase & {
      kind: "task_state_changed";
      state: ObservationTaskState;
    })
  | (ObservationEventBase & {
      kind: "model_step_started" | "model_step_finished";
      step: number;
    })
  | (ObservationEventBase & {
      kind: "tool_started";
      step: number;
      operationRef: string;
      category: ObservationToolCategory;
    })
  | (ObservationEventBase & {
      kind: "tool_finished";
      step: number;
      operationRef: string;
      category: ObservationToolCategory;
      outcome: "succeeded" | "failed";
      failureCategory: ObservationFailureCategory;
    })
  | (ObservationEventBase & {
      kind: "approval_requested";
      step: number;
      operationRef: string;
    })
  | (ObservationEventBase & {
      kind: "approval_resolved";
      step: number;
      operationRef: string;
      decision: "approved" | "denied";
    })
  | (ObservationEventBase & {
      kind: "verification_planned";
      gateCount: number;
      freshness: "fresh" | "unavailable";
    })
  | (ObservationEventBase & {
      kind: "verification_finished";
      outcome: "passed" | "failed" | "blocked" | "cancelled";
      fresh: boolean;
    })
  | (ObservationEventBase & {
      kind: "context_compacted";
      pressure: "messages" | "bytes" | "messages_and_bytes";
      droppedTurns: number;
    })
  | (ObservationEventBase & {
      kind: "context_invalidated";
      cause: "workspace_mutation" | "unknown_workspace_mutation";
    })
  | (ObservationEventBase & {
      kind: "context_rebuilt";
      reason: "task_start" | "recovery";
      status: "ready" | "degraded";
    })
  | (ObservationEventBase & {
      kind: "budget_exhausted";
      budget: "steps" | "context";
    })
  | (ObservationEventBase & {
      kind: "cancellation_requested";
    })
  | (ObservationEventBase & {
      kind: "recovery_available";
      sourceRunRef: string;
      freshOnly: true;
    })
  | (ObservationEventBase & {
      kind: "recovery_started";
      sourceRunRef: string;
      freshOnly: true;
    })
  | (ObservationEventBase & {
      kind: "plan_updated";
      status: "active" | "completed" | "blocked" | "cancelled";
      stepCount: number;
      completedCount: number;
      blockedCount: number;
      staleCount: number;
      budgetExhausted: boolean;
    })
  | (ObservationEventBase & {
      kind: "extension_registered";
      extensionRef: string;
      extensionKind: import("../extensions/contracts.js").ExtensionKind;
      trust: "builtin" | "trusted_local";
    })
  | (ObservationEventBase & {
      kind: "extension_unregistered";
      extensionRef: string;
      extensionKind: import("../extensions/contracts.js").ExtensionKind;
    })
  | (ObservationEventBase & {
      kind: "extension_state_changed";
      extensionRef: string;
      state: import("../extensions/contracts.js").ExtensionLifecycleState;
    })
  | (ObservationEventBase & {
      kind: "extension_capability_denied";
      extensionRef: string;
      capability: import("../extensions/contracts.js").ExtensionCapability;
    })
  | (ObservationEventBase & {
      kind: "extension_compatibility_failed" | "extension_health_failed";
      extensionRef: string;
    })
  | (ObservationEventBase & {
      kind: "skill_declared" | "skill_discovered";
      skillRef: string;
      source: import("../skills/projection.js").SkillSource;
    })
  | (ObservationEventBase & {
      kind: "skill_routed";
      skillRef: string;
      trigger: "goal" | "project" | "goal_and_project";
    })
  | (ObservationEventBase & {
      kind: "skill_budget_trimmed" | "skill_invalidated";
      skillRef: string;
    })
  | (ObservationEventBase & {
      kind: "skill_rejected";
      skillRef: string;
      reason: "invalid" | "duplicate" | "version_conflict" | "incompatible" | "irrelevant";
    })
  | (ObservationEventBase & {
      kind: "mcp_server_declared";
      serverRef: string;
      transport: import("../mcp/contracts.js").McpTransportKind;
    })
  | (ObservationEventBase & {
      kind: "mcp_server_lifecycle";
      serverRef: string;
      state: "connecting" | "ready" | "closed";
    })
  | (ObservationEventBase & {
      kind: "mcp_server_failed";
      serverRef: string;
      failureCategory: import("../mcp/contracts.js").McpFailureCategory;
    })
  | (ObservationEventBase & {
      kind: "mcp_handshake_completed";
      serverRef: string;
    })
  | (ObservationEventBase & {
      kind: "mcp_tools_discovered";
      serverRef: string;
      toolCount: number;
    })
  | (ObservationEventBase & {
      kind: "mcp_tool_requested" | "mcp_tool_approved" | "mcp_tool_denied" | "mcp_tool_completed" | "mcp_tool_timed_out" | "mcp_tool_cancelled";
      serverRef: string;
      operationRef: string;
    })
  | (ObservationEventBase & {
      kind: "plugin_lifecycle";
      pluginRef: string;
      action: "staged" | "validated" | "installed" | "enabled" | "disabled" | "upgraded" | "rolled_back" | "uninstalled" | "rejected";
      outcome: "succeeded" | "failed" | "cancelled";
    })
  | (ObservationEventBase & {
      kind: "hook_lifecycle";
      hookRef: string;
      action: import("../hooks/registry.js").HookAuditAction;
      outcome: "succeeded" | "isolated" | "denied";
      reason: import("../hooks/registry.js").HookAuditReason;
      event?: import("../hooks/contracts.js").HookEventKind;
    })
  | (ObservationEventBase & {
      kind: "subagent_lifecycle";
      childRef: string;
      parentStepRef: string;
      role: import("../subagents/contracts.js").SubagentRole;
      state: import("../subagents/contracts.js").SubagentState;
      failureCategory: import("../subagents/contracts.js").SubagentFailureCategory;
    })
  | (ObservationEventBase & {
      kind: "task_terminal";
      outcome: "completed" | "failed" | "blocked" | "cancelled" | "interrupted";
      failureCategory: ObservationFailureCategory;
      steps: number;
    });

export interface ObservationMetrics {
  schemaVersion: typeof OBSERVATION_METRICS_SCHEMA_VERSION;
  eventCount: number;
  runCount: number;
  terminalCount: number;
  completedCount: number;
  verifiedCount: number;
  toolAttempts: number;
  toolFailures: number;
  approvalRequested: number;
  approvalApproved: number;
  approvalDenied: number;
  cancellationRequested: number;
  contextInvalidations: number;
  recoveriesStarted: number;
  extensionsRegistered: number;
  extensionsUnregistered: number;
  extensionsEnabled: number;
  extensionsDisabled: number;
  extensionCapabilityDenials: number;
  extensionCompatibilityFailures: number;
  extensionHealthFailures: number;
  skillsDeclared: number;
  skillsDiscovered: number;
  skillsRouted: number;
  skillBudgetTrims: number;
  skillRejections: number;
  skillInvalidations: number;
  mcpServersDeclared: number;
  mcpServersReady: number;
  mcpServerFailures: number;
  mcpHandshakes: number;
  mcpToolsDiscovered: number;
  mcpToolRequested: number;
  mcpToolApproved: number;
  mcpToolDenied: number;
  mcpToolCompleted: number;
  mcpToolTimedOut: number;
  mcpToolCancelled: number;
  pluginLifecycleEvents: number;
  pluginLifecycleFailures: number;
  hookRegistrations: number;
  hookDispatches: number;
  hookSkips: number;
  hookTimeouts: number;
  hookErrors: number;
  hookCancellations: number;
  hookCleanups: number;
  subagentLifecycleEvents: number;
  subagentsCompleted: number;
  subagentFailures: number;
  safetyInvariantFailures: number;
  failureDistribution: Record<ObservationFailureCategory, number>;
  stepBuckets: Record<"zero" | "one" | "two_to_four" | "five_plus", number>;
  durationBuckets: Record<"under_10ms" | "under_100ms" | "under_1s" | "one_second_plus", number>;
}

export type ObservationListener = (event: ObservationEvent) => void;
