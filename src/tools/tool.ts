import type { ToolDefinition } from "../core/types.js";

export interface ToolContext {
  cwd: string;
  signal?: AbortSignal;
}

export interface ToolExecutionResult {
  output: string;
}

export interface Tool {
  readonly definition: ToolDefinition;
  readonly executionMode?: "parallel" | "serial";
  execute(input: unknown, context: ToolContext): Promise<ToolExecutionResult>;
}
