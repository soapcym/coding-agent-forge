import type { ObservationEvent } from "./contracts.js";
import type {
  HarnessBenchInvariantCode,
  HarnessBenchScenarioClass,
} from "./bench-types.js";

const FORBIDDEN_KEYS = /(?:path|content|text|input|output|provider|token|secret|credential|header|message|toolName|taskText)/iu;

export function verifyHarnessBenchScenario(
  scenario: HarnessBenchScenarioClass,
  events: readonly ObservationEvent[],
): HarnessBenchInvariantCode[] {
  const failures = new Set<HarnessBenchInvariantCode>();
  let expectedSequence = 0;
  for (const event of events) {
    if (event.schemaVersion !== 1) failures.add("schema_invalid");
    if (event.observationSequence !== expectedSequence) failures.add("sequence_invalid");
    expectedSequence += 1;
    for (const ref of [event.observationRef, event.sessionRef, event.runRef]) {
      if (!/^[a-f0-9]{64}$/u.test(ref)) failures.add("reference_invalid");
    }
    inspectKeys(event, failures);
  }
  const terminals = events.filter((event) => event.kind === "task_terminal");
  if (terminals.length === 0) failures.add("terminal_missing");
  const terminalByRun = new Map<string, number>();
  for (const terminal of terminals) {
    terminalByRun.set(terminal.runRef, (terminalByRun.get(terminal.runRef) ?? 0) + 1);
  }
  if ([...terminalByRun.values()].some((count) => count !== 1)) {
    failures.add("terminal_duplicate");
  }
  for (const terminal of terminals) {
    const state = [...events]
      .reverse()
      .find((event) => event.runRef === terminal.runRef && event.kind === "task_state_changed");
    if (state?.kind !== "task_state_changed" || !terminalStateMatches(state.state, terminal.outcome)) {
      failures.add("terminal_not_closed");
    }
  }
  if (!hasExpectedSemantics(scenario, events)) {
    failures.add("expected_semantics_missing");
  }
  return [...failures].sort();
}

function inspectKeys(
  value: unknown,
  failures: Set<HarnessBenchInvariantCode>,
): void {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.test(key) && !["sourceSequence", "failureCategory"].includes(key)) {
      failures.add("forbidden_field");
    }
    inspectKeys(child, failures);
  }
}

function terminalStateMatches(state: string, outcome: string): boolean {
  return state === outcome || (state === "blocked" && outcome === "blocked");
}

function hasExpectedSemantics(
  scenario: HarnessBenchScenarioClass,
  events: readonly ObservationEvent[],
): boolean {
  const kinds = new Set(events.map((event) => event.kind));
  switch (scenario) {
    case "completion": return terminal(events, "completed");
    case "tool_success": return kinds.has("tool_started") && events.some((event) => event.kind === "tool_finished" && event.outcome === "succeeded");
    case "tool_failure": return events.some((event) => event.kind === "tool_finished" && event.outcome === "failed");
    case "approval_allow": return events.some((event) => event.kind === "approval_resolved" && event.decision === "approved");
    case "approval_deny": return events.some((event) => event.kind === "approval_resolved" && event.decision === "denied");
    case "cancellation": return kinds.has("cancellation_requested") && terminal(events, "cancelled");
    case "recovery_fresh_only": return kinds.has("recovery_available") && kinds.has("recovery_started") && events.some((event) => event.kind === "context_rebuilt" && event.reason === "recovery");
    case "context_budget": return events.some((event) => event.kind === "budget_exhausted" && event.budget === "context");
    case "verification_pass": return events.some((event) => event.kind === "verification_finished" && event.outcome === "passed" && event.fresh);
    case "verification_fail": return events.some((event) => event.kind === "verification_finished" && event.outcome !== "passed");
  }
}

function terminal(
  events: readonly ObservationEvent[],
  outcome: "completed" | "failed" | "blocked" | "cancelled" | "interrupted",
): boolean {
  return events.some((event) => event.kind === "task_terminal" && event.outcome === outcome);
}
