export type MessageRole = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface Message {
  role: MessageRole;
  content: string;
  toolCallId?: string;
  toolCalls?: ToolCall[];
  isError?: boolean;
  /**
   * Provider-specific continuation state, such as Anthropic thinking and
   * tool_use content blocks. The generic loop stores it without interpreting it.
   */
  providerState?: unknown;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
}

export interface ModelRequest {
  messages: Message[];
  tools: ToolDefinition[];
}

export interface ModelResponse {
  content: string;
  toolCalls: ToolCall[];
  usage?: TokenUsage;
  providerState?: unknown;
}

/**
 * Provider-neutral message data that is safe to persist in a trajectory.
 *
 * Deliberately excludes providerState, which may contain opaque thinking
 * blocks or signatures that are required for continuation but not for logs.
 */
export interface TrajectoryMessage {
  role: MessageRole;
  content: string;
  toolCallId?: string;
  toolCalls?: ToolCall[];
  isError?: boolean;
}

/**
 * Response data persisted in a local trajectory.
 *
 * Unlike requestMessages, this intentionally retains providerState so local
 * traces can show and replay the exact provider response. It may therefore
 * contain model reasoning blocks and signatures.
 */
export interface TrajectoryModelResponse {
  content: string;
  toolCalls: ToolCall[];
  usage?: TokenUsage;
  providerState?: unknown;
}

export interface ToolObservation {
  toolCallId: string;
  toolName: string;
  ok: boolean;
  output: string;
  workspaceChange?: ToolWorkspaceChange;
  errorCode?: string;
  error?: string;
  errorDetails?: Record<string, unknown>;
}

export interface ToolWorkspaceChange {
  status: "changed";
  /** Trusted workspace-relative paths; never projected to renderer events. */
  paths: string[];
}

export type AgentStopReason =
  | "completed"
  | "max_steps"
  | "failed"
  | "cancelled";

export type AgentStatus = AgentStopReason;

export interface AgentResult {
  runId: string;
  status: AgentStatus;
  stopReason: AgentStopReason;
  finalAnswer?: string;
  messages: Message[];
  steps: number;
  usage: TokenUsage;
  workspaceDiff: WorkspaceDiffSummary;
  verification?: import("../verification/contracts.js").VerificationCompletionEvidence;
  plan?: import("../planning/contracts.js").PlanProjection;
  error?: string;
}

export interface TrajectoryStep {
  runId: string;
  step: number;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  requestMessageCount: number;
  requestMessages: TrajectoryMessage[];
  modelResponse?: TrajectoryModelResponse;
  observations: ToolObservation[];
  outcome: "continued" | AgentStopReason;
  stopReason?: AgentStopReason;
  error?: string;
}

export const TRAJECTORY_SCHEMA_VERSION = 1 as const;

export interface TrajectoryPrivacyBoundary {
  requestProviderStatePersisted: false;
  responseProviderStatePersisted: true;
  environmentCaptured: false;
  authorizationCaptured: false;
}

export interface TrajectorySerializationLimits {
  maxRecordBytes: number;
  maxStringBytes: number;
  maxArrayItems: number;
  maxObjectKeys: number;
  maxDepth: number;
  maxNodes: number;
}

export interface TrajectoryRunMetadata {
  model: string;
  maxSteps: number;
  workspaceRoot: ".";
  workspaceDiffMode:
    | "unconfigured"
    | "declared_read_only"
    | "snapshot_hook";
  privacy: TrajectoryPrivacyBoundary;
  serializationLimits: TrajectorySerializationLimits;
}

export interface WorkspaceDiffFile {
  path: string;
  kind: "added" | "modified" | "deleted";
  beforeDigest?: string;
  afterDigest?: string;
  beforeBytes?: number;
  afterBytes?: number;
}

export interface WorkspaceDiffTruncation {
  truncated: boolean;
  omittedFiles: number;
}

export interface WorkspaceDiffSummary {
  status: "unchanged" | "changed" | "unavailable";
  source: "unconfigured" | "declared_read_only" | "snapshot_hook";
  filesChanged: number;
  files: WorkspaceDiffFile[];
  truncation: WorkspaceDiffTruncation;
  error?: string;
}

export interface TrajectorySerializationMetadata {
  truncated: boolean;
  redacted: boolean;
  truncatedStrings: number;
  omittedArrayItems: number;
  omittedObjectKeys: number;
  omittedNodes: number;
  truncatedPaths: string[];
  redactedPaths: string[];
  originalBytes: number;
  retainedBytes: number;
}

interface TrajectoryRecordBase {
  schemaVersion: typeof TRAJECTORY_SCHEMA_VERSION;
  runId: string;
  sequence: number;
  timestamp: string;
  serialization?: TrajectorySerializationMetadata;
}

export interface TrajectoryRunStartedRecord extends TrajectoryRecordBase {
  recordType: "run_started";
  sequence: 0;
  metadata: TrajectoryRunMetadata;
}

export interface TrajectoryStepRecord
  extends TrajectoryRecordBase,
    TrajectoryStep {
  recordType: "step";
}

export interface TrajectoryRunFinishedRecord extends TrajectoryRecordBase {
  recordType: "run_finished";
  stopReason: AgentStopReason;
  steps: number;
  durationMs: number;
  usage: TokenUsage;
  finalAnswer?: string;
  error?: string;
  workspaceDiff: WorkspaceDiffSummary;
}

export type TrajectoryRecord =
  | TrajectoryRunStartedRecord
  | TrajectoryStepRecord
  | TrajectoryRunFinishedRecord;
