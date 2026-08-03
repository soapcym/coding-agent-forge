import type { ObservationMetrics } from "./contracts.js";

export const HARNESS_BENCH_REPORT_SCHEMA_VERSION = 1 as const;

export type HarnessBenchScenarioClass =
  | "completion"
  | "tool_success"
  | "tool_failure"
  | "approval_allow"
  | "approval_deny"
  | "cancellation"
  | "recovery_fresh_only"
  | "context_budget"
  | "verification_pass"
  | "verification_fail";

export interface HarnessBenchManifestTask {
  id: string;
  scenarioClass: HarnessBenchScenarioClass;
  budget: { maxSteps: number; maxDurationMs: number };
}

export interface HarnessBenchManifest {
  schemaVersion: 1;
  fakeModelOnly: true;
  networkAllowed: false;
  tasks: HarnessBenchManifestTask[];
}

export type HarnessBenchInvariantCode =
  | "schema_invalid"
  | "sequence_invalid"
  | "reference_invalid"
  | "forbidden_field"
  | "terminal_missing"
  | "terminal_duplicate"
  | "terminal_not_closed"
  | "expected_semantics_missing";

export interface HarnessBenchScenarioReport {
  scenarioRef: string;
  scenarioClass: HarnessBenchScenarioClass;
  passed: boolean;
  terminalOutcome: "completed" | "failed" | "blocked" | "cancelled" | "interrupted";
  eventCount: number;
  invariantFailures: HarnessBenchInvariantCode[];
}

export interface HarnessBenchReport {
  schemaVersion: typeof HARNESS_BENCH_REPORT_SCHEMA_VERSION;
  protocol: {
    manifestDigest: string;
    environmentDigest: string;
    budgetDigest: string;
    fakeModelOnly: true;
  };
  scenarios: HarnessBenchScenarioReport[];
  metrics: ObservationMetrics;
  summary: {
    taskCount: number;
    passed: number;
    failed: number;
    safetyInvariantFailures: number;
    admission: "review_only";
  };
  privacy: {
    deidentified: true;
    rawTaskText: false;
    paths: false;
    fileContent: false;
    toolIo: false;
    providerState: false;
    credentials: false;
    rawTrajectory: false;
  };
}
