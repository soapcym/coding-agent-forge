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

export interface ToolObservation {
  toolCallId: string;
  toolName: string;
  ok: boolean;
  output: string;
  error?: string;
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
  modelResponse?: ModelResponse;
  observations: ToolObservation[];
  outcome: "continued" | AgentStatus;
  error?: string;
}
