import type {
  ToolCall,
  ToolDefinition,
  ToolObservation,
} from "../core/types.js";
import type { Tool, ToolContext } from "./tool.js";
import { ToolExecutionError } from "./tool-error.js";

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  constructor(tools: Tool[] = []) {
    for (const tool of tools) {
      this.register(tool);
    }
  }

  register(tool: Tool): void {
    const { name } = tool.definition;
    if (this.tools.has(name)) {
      throw new Error(`Tool "${name}" is already registered.`);
    }
    this.tools.set(name, tool);
  }

  definitions(): ToolDefinition[] {
    return [...this.tools.values()].map((tool) =>
      structuredClone(tool.definition),
    );
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  async execute(
    call: ToolCall,
    context: ToolContext,
  ): Promise<ToolObservation> {
    const tool = this.tools.get(call.name);
    if (!tool) {
      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: false,
        output: "",
        errorCode: "UNKNOWN_TOOL",
        error: `Unknown tool: ${call.name}`,
      };
    }

    try {
      const result = await tool.execute(call.input, context);
      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: true,
        output: result.output,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        toolCallId: call.id,
        toolName: call.name,
        ok: false,
        output: "",
        errorCode:
          error instanceof ToolExecutionError
            ? error.code
            : "TOOL_EXECUTION_ERROR",
        error: message,
        ...(error instanceof ToolExecutionError && error.details
          ? { errorDetails: structuredClone(error.details) }
          : {}),
      };
    }
  }

  async executeCalls(
    calls: ToolCall[],
    context: ToolContext,
  ): Promise<ToolObservation[]> {
    const requiresSerialExecution = calls.some(
      (call) => this.tools.get(call.name)?.executionMode !== "parallel",
    );
    if (!requiresSerialExecution) {
      return Promise.all(calls.map((call) => this.execute(call, context)));
    }

    const observations: ToolObservation[] = [];
    for (const call of calls) {
      observations.push(await this.execute(call, context));
    }
    return observations;
  }
}
