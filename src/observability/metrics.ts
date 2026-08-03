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
    safetyInvariantFailures,
    failureDistribution,
    stepBuckets,
    durationBuckets,
  };
}
