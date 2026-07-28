export interface EvaluationBudget {
  maxSteps: number;
  maxDurationMs: number;
  /**
   * null means this harness cannot enforce a token limit for the selected
   * adapter. The report must keep that unavailability explicit.
   */
  maxTokens: number | null;
}

export interface PublicEvaluationTask {
  id: string;
  instruction: string;
  allowedTools: readonly string[];
  budget: EvaluationBudget;
}

export type WorkspaceChangeStatus = "added" | "modified" | "deleted";

export interface WorkspaceChange {
  path: string;
  status: WorkspaceChangeStatus;
  beforeSha256?: string;
  afterSha256?: string;
  beforeBytes?: number;
  afterBytes?: number;
}

export type GraderRule =
  | {
      id: string;
      kind: "file_content";
      path: string;
      equals?: string;
      contains?: string;
    }
  | {
      id: string;
      kind: "json_value";
      path: string;
      propertyPath: readonly string[];
      equals: unknown;
    }
  | {
      id: string;
      kind: "json_keys";
      path: string;
      keys: readonly string[];
    }
  | {
      id: string;
      kind: "file_absent";
      path: string;
    }
  | {
      id: string;
      kind: "workspace_change";
      path: string;
      status: WorkspaceChangeStatus;
    }
  | {
      id: string;
      kind: "allowed_changes";
      paths: readonly string[];
    };

export interface EvaluationTask extends PublicEvaluationTask {
  fixturePath: string;
  graderRules: readonly GraderRule[];
}

export interface EvaluationAgentInput {
  taskId: string;
  instruction: string;
  workspacePath: string;
  allowedTools: readonly string[];
  budget: EvaluationBudget;
  signal: AbortSignal;
}

export type EvaluationAgentStatus = "completed" | "failed" | "max_steps";

export interface EvaluationAgentOutcome {
  status: EvaluationAgentStatus;
  steps: number;
  finalAnswer?: string;
  error?: string;
  tokenUsage?: {
    inputTokens?: number;
    outputTokens?: number;
  };
  trajectory?: {
    reference?: string;
    summary?: string;
  };
  stopReason?: string;
  executionMetrics?: EvaluationExecutionMetrics;
}

export interface EvaluationToolMetric {
  name: string;
  attempts: number;
  failures: number;
  errorCodes: string[];
}

export interface EvaluationExecutionMetrics {
  modelCalls: number;
  toolCalls: {
    total: number;
    failures: number;
    byTool: EvaluationToolMetric[];
  };
}

export interface EvaluationAgent {
  readonly name: string;
  run(input: EvaluationAgentInput): Promise<EvaluationAgentOutcome>;
}

export interface GraderCheckResult {
  id: string;
  kind: GraderRule["kind"];
  passed: boolean;
  reason: string;
  evidence: Record<string, unknown>;
}

export interface GraderResult {
  passed: boolean;
  checks: GraderCheckResult[];
}

export type EvaluationStopReason =
  | "agent_completed"
  | "agent_failed"
  | "step_budget_exhausted"
  | "time_budget_exhausted"
  | "token_budget_exhausted"
  | "token_budget_unavailable"
  | "harness_failed";

export interface EvaluationReport {
  schemaVersion: "1.0";
  evaluationId: string;
  taskId: string;
  agent: {
    name: string;
    status: EvaluationAgentStatus;
    finalAnswer?: string;
    error?: string;
    executionMetrics?: EvaluationExecutionMetrics;
  };
  budget: {
    limits: EvaluationBudget;
    observed: {
      steps: number;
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
    };
  };
  trajectory: {
    reference?: string;
    summary: string;
  };
  workspace: {
    fixtureId: string;
    retentionPolicy: "cleanup_on_pass_keep_on_failure";
    retained: boolean;
    retainedPath?: string;
    evidenceState: "complete" | "incomplete_agent_active";
    agentMayStillBeRunning?: boolean;
    diff: WorkspaceChange[];
  };
  grader: GraderResult;
  stopReason: EvaluationStopReason;
  passed: boolean;
  startedAt: string;
  completedAt: string;
}
