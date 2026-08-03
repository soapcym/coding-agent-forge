import {
  OBSERVATION_METRICS_SCHEMA_VERSION,
  type ObservationEvent,
  type ObservationFailureCategory,
  type ObservationMetrics,
} from "./contracts.js";

const FAILURE_CATEGORIES: ObservationFailureCategory[] = [
  "none", "approval", "budget", "cancelled", "context", "policy",
  "tool", "verification", "runtime",
];

export function aggregateObservationMetrics(
  events: readonly ObservationEvent[],
  safetyInvariantFailures = 0,
): ObservationMetrics {
  const failureDistribution = Object.fromEntries(
    FAILURE_CATEGORIES.map((category) => [category, 0]),
  ) as Record<ObservationFailureCategory, number>;
  const stepBuckets = { zero: 0, one: 0, two_to_four: 0, five_plus: 0 };
  const durationBuckets = {
    under_10ms: 0,
    under_100ms: 0,
    under_1s: 0,
    one_second_plus: 0,
  };
  const starts = new Map<string, number>();
  const runRefs = new Set<string>();
  let terminalCount = 0;
  let completedCount = 0;
  let verifiedCount = 0;
  let toolAttempts = 0;
  let toolFailures = 0;
  let approvalRequested = 0;
  let approvalApproved = 0;
  let approvalDenied = 0;
  let cancellationRequested = 0;
  let contextInvalidations = 0;
  let recoveriesStarted = 0;
  let extensionsRegistered = 0;
  let extensionsUnregistered = 0;
  let extensionsEnabled = 0;
  let extensionsDisabled = 0;
  let extensionCapabilityDenials = 0;
  let extensionCompatibilityFailures = 0;
  let extensionHealthFailures = 0;
  let skillsDeclared = 0;
  let skillsDiscovered = 0;
  let skillsRouted = 0;
  let skillBudgetTrims = 0;
  let skillRejections = 0;
  let skillInvalidations = 0;
  let mcpServersDeclared = 0;
  let mcpServersReady = 0;
  let mcpServerFailures = 0;
  let mcpHandshakes = 0;
  let mcpToolsDiscovered = 0;
  let mcpToolRequested = 0;
  let mcpToolApproved = 0;
  let mcpToolDenied = 0;
  let mcpToolCompleted = 0;
  let mcpToolTimedOut = 0;
  let mcpToolCancelled = 0;
  let pluginLifecycleEvents = 0;
  let pluginLifecycleFailures = 0;
  let hookRegistrations = 0;
  let hookDispatches = 0;
  let hookSkips = 0;
  let hookTimeouts = 0;
  let hookErrors = 0;
  let hookCancellations = 0;
  let hookCleanups = 0;
  let subagentLifecycleEvents = 0;
  let subagentsCompleted = 0;
  let subagentFailures = 0;

  for (const event of events) {
    runRefs.add(event.runRef);
    if (event.kind === "task_started") {
      starts.set(event.runRef, Date.parse(event.timestamp));
    } else if (event.kind === "tool_started") {
      toolAttempts += 1;
    } else if (event.kind === "tool_finished" && event.outcome === "failed") {
      toolFailures += 1;
      failureDistribution[event.failureCategory] += 1;
    } else if (event.kind === "approval_requested") {
      approvalRequested += 1;
    } else if (event.kind === "approval_resolved") {
      event.decision === "approved" ? approvalApproved += 1 : approvalDenied += 1;
    } else if (event.kind === "verification_finished" && event.outcome === "passed" && event.fresh) {
      verifiedCount += 1;
    } else if (event.kind === "cancellation_requested") {
      cancellationRequested += 1;
    } else if (event.kind === "context_invalidated") {
      contextInvalidations += 1;
    } else if (event.kind === "recovery_started") {
      recoveriesStarted += 1;
    } else if (event.kind === "extension_registered") {
      extensionsRegistered += 1;
    } else if (event.kind === "extension_unregistered") {
      extensionsUnregistered += 1;
    } else if (event.kind === "extension_state_changed") {
      if (event.state === "enabled") extensionsEnabled += 1;
      if (event.state === "disabled") extensionsDisabled += 1;
    } else if (event.kind === "extension_capability_denied") {
      extensionCapabilityDenials += 1;
    } else if (event.kind === "extension_compatibility_failed") {
      extensionCompatibilityFailures += 1;
    } else if (event.kind === "extension_health_failed") {
      extensionHealthFailures += 1;
    } else if (event.kind === "skill_declared") {
      skillsDeclared += 1;
    } else if (event.kind === "skill_discovered") {
      skillsDiscovered += 1;
    } else if (event.kind === "skill_routed") {
      skillsRouted += 1;
    } else if (event.kind === "skill_budget_trimmed") {
      skillBudgetTrims += 1;
    } else if (event.kind === "skill_rejected") {
      skillRejections += 1;
    } else if (event.kind === "skill_invalidated") {
      skillInvalidations += 1;
    } else if (event.kind === "mcp_server_declared") {
      mcpServersDeclared += 1;
    } else if (event.kind === "mcp_server_lifecycle" && event.state === "ready") {
      mcpServersReady += 1;
    } else if (event.kind === "mcp_server_failed") {
      mcpServerFailures += 1;
    } else if (event.kind === "mcp_handshake_completed") {
      mcpHandshakes += 1;
    } else if (event.kind === "mcp_tools_discovered") {
      mcpToolsDiscovered += event.toolCount;
    } else if (event.kind === "mcp_tool_requested") {
      mcpToolRequested += 1;
    } else if (event.kind === "mcp_tool_approved") {
      mcpToolApproved += 1;
    } else if (event.kind === "mcp_tool_denied") {
      mcpToolDenied += 1;
    } else if (event.kind === "mcp_tool_completed") {
      mcpToolCompleted += 1;
    } else if (event.kind === "mcp_tool_timed_out") {
      mcpToolTimedOut += 1;
    } else if (event.kind === "mcp_tool_cancelled") {
      mcpToolCancelled += 1;
    } else if (event.kind === "plugin_lifecycle") {
      pluginLifecycleEvents += 1;
      if (event.outcome !== "succeeded") pluginLifecycleFailures += 1;
    } else if (event.kind === "hook_lifecycle") {
      if (event.action === "registered") hookRegistrations += 1;
      else if (event.action === "dispatched") hookDispatches += 1;
      else if (event.action === "skipped") hookSkips += 1;
      else if (event.action === "timed_out") hookTimeouts += 1;
      else if (event.action === "error") hookErrors += 1;
      else if (event.action === "cancelled") hookCancellations += 1;
      else if (event.action === "cleanup") hookCleanups += 1;
    } else if (event.kind === "subagent_lifecycle") {
      subagentLifecycleEvents += 1;
      if (event.state === "completed") subagentsCompleted += 1;
      if (event.state === "failed" || event.state === "blocked") subagentFailures += 1;
    } else if (event.kind === "task_terminal") {
      terminalCount += 1;
      if (event.outcome === "completed") completedCount += 1;
      failureDistribution[event.failureCategory] += 1;
      if (event.steps === 0) stepBuckets.zero += 1;
      else if (event.steps === 1) stepBuckets.one += 1;
      else if (event.steps <= 4) stepBuckets.two_to_four += 1;
      else stepBuckets.five_plus += 1;
      const duration = Math.max(
        0,
        Date.parse(event.timestamp) - (starts.get(event.runRef) ?? Date.parse(event.timestamp)),
      );
      if (duration < 10) durationBuckets.under_10ms += 1;
      else if (duration < 100) durationBuckets.under_100ms += 1;
      else if (duration < 1_000) durationBuckets.under_1s += 1;
      else durationBuckets.one_second_plus += 1;
    }
  }
  return {
    schemaVersion: OBSERVATION_METRICS_SCHEMA_VERSION,
    eventCount: events.length,
    runCount: runRefs.size,
    terminalCount,
    completedCount,
    verifiedCount,
    toolAttempts,
    toolFailures,
    approvalRequested,
    approvalApproved,
    approvalDenied,
    cancellationRequested,
    contextInvalidations,
    recoveriesStarted,
    extensionsRegistered,
    extensionsUnregistered,
    extensionsEnabled,
    extensionsDisabled,
    extensionCapabilityDenials,
    extensionCompatibilityFailures,
    extensionHealthFailures,
    skillsDeclared,
    skillsDiscovered,
    skillsRouted,
    skillBudgetTrims,
    skillRejections,
    skillInvalidations,
    mcpServersDeclared,
    mcpServersReady,
    mcpServerFailures,
    mcpHandshakes,
    mcpToolsDiscovered,
    mcpToolRequested,
    mcpToolApproved,
    mcpToolDenied,
    mcpToolCompleted,
    mcpToolTimedOut,
    mcpToolCancelled,
    pluginLifecycleEvents,
    pluginLifecycleFailures,
    hookRegistrations,
    hookDispatches,
    hookSkips,
    hookTimeouts,
    hookErrors,
    hookCancellations,
    hookCleanups,
    subagentLifecycleEvents,
    subagentsCompleted,
    subagentFailures,
    safetyInvariantFailures,
    failureDistribution,
    stepBuckets,
    durationBuckets,
  };
}
