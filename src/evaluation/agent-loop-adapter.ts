import { AgentLoop } from "../agent/agent-loop.js";
import type { ApprovalCallback } from "../approval/approval.js";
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
  approvalCallback?: ApprovalCallback;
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
      approvalCallback: this.options.approvalCallback,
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
      executionMetrics: collectExecutionMetrics(trajectory.steps),
    };
  }
}

function collectExecutionMetrics(
  steps: InMemoryTrajectorySink["steps"],
): NonNullable<EvaluationAgentOutcome["executionMetrics"]> {
  const byTool = new Map<
    string,
    { name: string; attempts: number; failures: number; errorCodes: Set<string> }
  >();
  let total = 0;
  let failures = 0;
  for (const step of steps) {
    for (const observation of step.observations) {
      total += 1;
      if (!observation.ok) {
        failures += 1;
      }
      const metric = byTool.get(observation.toolName) ?? {
        name: observation.toolName,
        attempts: 0,
        failures: 0,
        errorCodes: new Set<string>(),
      };
      metric.attempts += 1;
      if (!observation.ok) {
        metric.failures += 1;
        if (observation.errorCode) {
          metric.errorCodes.add(observation.errorCode);
        }
      }
      byTool.set(observation.toolName, metric);
    }
  }
  return {
    // Every AgentLoop step begins with exactly one model.complete attempt.
    // Failed calls still produce a failed step without modelResponse.
    modelCalls: steps.length,
    toolCalls: {
      total,
      failures,
      byTool: [...byTool.values()]
        .sort((left, right) => left.name.localeCompare(right.name))
        .map((metric) => ({
          name: metric.name,
          attempts: metric.attempts,
          failures: metric.failures,
          errorCodes: [...metric.errorCodes].sort(),
        })),
    },
  };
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
