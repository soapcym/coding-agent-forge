import type { ToolDefinition } from "../core/types.js";

export interface ToolContext {
  cwd: string;
}

export interface ToolExecutionResult {
  output: string;
}

export interface Tool {
  readonly definition: ToolDefinition;
  execute(input: unknown, context: ToolContext): Promise<ToolExecutionResult>;
}
