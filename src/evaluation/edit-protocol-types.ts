import type {
  EvaluationBudget,
  EvaluationReport,
  EvaluationStopReason,
} from "./types.js";

export const EDIT_PROTOCOL_EXPERIMENT_SCHEMA_VERSION = "1.0" as const;
export const EDIT_PROTOCOL_AGGREGATE_SCHEMA_VERSION = "1.0" as const;

export type EditProtocolProfileId =
  | "patch-only"
  | "search-replace-only"
  | "write-file-only";

export interface EditProtocolProfile {
  id: EditProtocolProfileId;
  editTool: "apply_patch" | "search_replace" | "write_file";
}

export interface EditProtocolApplicability {
  applicable: boolean;
  reason: string;
  comparisonScope: "common" | "profile_only" | "not_applicable";
}

export interface EditProtocolMatrixCell {
  taskId: string;
  profile: EditProtocolProfileId;
  repetition: number;
  applicability: EditProtocolApplicability;
}

export interface EditProtocolExperimentManifest {
  schemaVersion: typeof EDIT_PROTOCOL_EXPERIMENT_SCHEMA_VERSION;
  experimentId: string;
  mode: "offline_fake_model";
  seed: string;
  repetitions: number;
  systemPrompt: string;
  readOnlyTools: string[];
  profiles: EditProtocolProfile[];
  taskIds: string[];
  commonComparisonTaskIds: string[];
  budgetsByTask: Record<string, EvaluationBudget>;
  tasks: Array<{
    id: string;
    instruction: string;
    budget: EvaluationBudget;
  }>;
  cells: EditProtocolMatrixCell[];
  fairness: {
    heldConstant: string[];
    changedVariable: "edit_tool_profile";
    primaryComparison: "common_tasks_only";
    notApplicablePolicy: "record_and_exclude_from_denominators";
  };
  liveModel: {
    executed: false;
    authorizationRequired: true;
  };
  provenance: {
    implementationVersion: "action-8-edit-protocol-v1";
    source: {
      revision: string;
      state: "clean" | "dirty" | "unavailable";
    };
    fingerprints: {
      systemPromptSha256: string;
      taskDefinitionsSha256: string;
      toolDefinitionsSha256: string;
      responseScriptsSha256: string;
      fixtureSha256ByTask: Record<string, string>;
      protocolSha256: string;
    };
    reproducibility: {
      deterministicFields: string[];
      measuredFields: string[];
    };
  };
}

export interface EditProtocolRunMetrics {
  taskSuccess: boolean;
  agentSteps: number;
  modelCalls: number;
  editAttempts: number;
  editFailures: number;
  recoveredAfterEditFailure: boolean;
  durationMs: number;
  tokens:
    | {
        available: true;
        inputTokens: number;
        outputTokens: number;
        totalTokens: number;
      }
    | {
        available: false;
        reason: string;
      };
  unexpectedDiff: boolean;
  stopReason: EvaluationStopReason;
}

export interface EditProtocolRunReport {
  schemaVersion: typeof EDIT_PROTOCOL_EXPERIMENT_SCHEMA_VERSION;
  experimentId: string;
  runId: string;
  mode: "offline_fake_model";
  seed: string;
  taskId: string;
  profile: EditProtocolProfileId;
  editTool: EditProtocolProfile["editTool"];
  repetition: number;
  applicability: EditProtocolApplicability;
  evaluation?: EvaluationReport;
  metrics?: EditProtocolRunMetrics;
}

export interface AggregateTokenMetrics {
  availability: "available" | "unavailable";
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  reason?: string;
}

export interface EditProtocolProfileAggregate {
  profile: EditProtocolProfileId;
  comparisonScope: "common_tasks";
  applicableRuns: number;
  successes: number;
  taskSuccessRate: number;
  editAttempts: number;
  editFailures: number;
  editFailureRate: number;
  recoveryOpportunityRuns: number;
  recoveredRuns: number;
  recoveryRate: number | null;
  averageAgentSteps: number;
  averageModelCalls: number;
  averageDurationMs: number;
  averageEdits: number;
  unexpectedDiffRuns: number;
  unexpectedDiffRate: number;
  tokens: AggregateTokenMetrics;
  stopReasons: Partial<Record<EvaluationStopReason, number>>;
}

export interface EditProtocolAggregateReport {
  schemaVersion: typeof EDIT_PROTOCOL_AGGREGATE_SCHEMA_VERSION;
  experimentId: string;
  mode: "offline_fake_model";
  seed: string;
  repetitions: number;
  primaryComparison: {
    scope: "common_tasks_only";
    taskIds: string[];
    profiles: EditProtocolProfileAggregate[];
  };
  applicability: {
    applicableRuns: number;
    notApplicableRuns: number;
    notApplicableByProfile: Record<EditProtocolProfileId, number>;
  };
  interpretation: string[];
  liveModel: {
    executed: false;
    authorizationRequired: true;
  };
}
