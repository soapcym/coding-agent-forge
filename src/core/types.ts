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
  errorCode?: string;
  error?: string;
  errorDetails?: Record<string, unknown>;
}

export type AgentStatus = "completed" | "max_steps" | "failed";

export interface AgentResult {
  runId: string;
  status: AgentStatus;
  finalAnswer?: string;
  messages: Message[];
  steps: number;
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
  outcome: "continued" | AgentStatus;
  error?: string;
}
