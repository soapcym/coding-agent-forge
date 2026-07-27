import { AgentLoop } from "../agent/agent-loop.js";
import type { ModelAdapter } from "../models/model.js";
import type { Tool } from "../tools/tool.js";
import { ToolRegistry } from "../tools/tool-registry.js";
import { InMemoryTrajectorySink } from "../trajectory/trajectory.js";
import type {
  EvaluationAgent,
  EvaluationAgentInput,
  EvaluationAgentOutcome,
} from "./types.js";

export interface AgentLoopEvaluationAdapterOptions {
  modelFactory: (input: EvaluationAgentInput) => ModelAdapter;
  tools: readonly Tool[];
  systemPrompt?: string;
  runIdFactory?: () => string;
}

/**
 * Official in-process bridge from the Evaluation Harness to the Agent Harness.
 *
 * It constructs a fresh AgentLoop for each run, registers only the task's
 * allowed tools, and sets AgentLoop.maxSteps from the evaluation budget.
 */
export class AgentLoopEvaluationAdapter implements EvaluationAgent {
  readonly name: string;
  private readonly toolsByName: ReadonlyMap<string, Tool>;

  constructor(
    name: string,
    private readonly options: AgentLoopEvaluationAdapterOptions,
  ) {
    this.name = name;
    this.toolsByName = new Map(
      options.tools.map((tool) => [tool.definition.name, tool]),
    );
  }

  async run(input: EvaluationAgentInput): Promise<EvaluationAgentOutcome> {
    const tools = input.allowedTools.map((name) => {
      const tool = this.toolsByName.get(name);
      if (!tool) {
        throw new Error(
          `Evaluation task requested unavailable tool "${name}".`,
        );
      }
      return tool;
    });
    const trajectory = new InMemoryTrajectorySink();
    const loop = new AgentLoop(
      this.options.modelFactory(input),
      new ToolRegistry(tools),
      trajectory,
      {
        cwd: input.workspacePath,
        maxSteps: input.budget.maxSteps,
        ...(this.options.systemPrompt === undefined
          ? {}
          : { systemPrompt: this.options.systemPrompt }),
        ...(this.options.runIdFactory === undefined
          ? {}
          : { runIdFactory: this.options.runIdFactory }),
      },
    );

    const result = await loop.run(input.instruction, {
      signal: input.signal,
      stopOnAbort: true,
    });
    const tokenUsage = aggregateTokenUsage(trajectory.steps);
    const status =
      result.status === "cancelled" ? "failed" : result.status;
    return {
      status,
      steps: result.steps,
      ...(result.finalAnswer === undefined
        ? {}
        : { finalAnswer: result.finalAnswer }),
      ...(result.error === undefined
        ? result.status === "cancelled"
          ? { error: "Agent run was cancelled." }
          : {}
        : { error: result.error }),
      ...(tokenUsage === undefined ? {} : { tokenUsage }),
      trajectory: {
        summary: trajectory.steps
          .map((step) => `${step.step}:${step.outcome}`)
          .join(","),
      },
      stopReason: result.stopReason,
    };
  }
}

function aggregateTokenUsage(
  steps: InMemoryTrajectorySink["steps"],
):
  | {
      inputTokens: number;
      outputTokens: number;
    }
  | undefined {
  let inputTokens = 0;
  let outputTokens = 0;
  for (const step of steps) {
    const usage = step.modelResponse?.usage;
    if (
      usage?.inputTokens === undefined ||
      usage.outputTokens === undefined
    ) {
      return undefined;
    }
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;
  }
  return { inputTokens, outputTokens };
}
