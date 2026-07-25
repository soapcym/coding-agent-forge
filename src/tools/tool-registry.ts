import type {
  ToolCall,
  ToolDefinition,
  ToolObservation,
} from "../core/types.js";
import type { Tool, ToolContext } from "./tool.js";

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
        error: message,
      };
    }
  }
}
