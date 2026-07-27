import { randomUUID } from "node:crypto";

import type {
  AgentResult,
  Message,
  ModelResponse,
  TrajectoryMessage,
  TrajectoryModelResponse,
  ToolObservation,
  TrajectoryStep,
} from "../core/types.js";
import type { ModelAdapter } from "../models/model.js";
import { ToolRegistry } from "../tools/tool-registry.js";
import type { TrajectorySink } from "../trajectory/trajectory.js";

export interface AgentLoopOptions {
  maxSteps?: number;
  systemPrompt?: string;
  cwd?: string;
  runIdFactory?: () => string;
}

export interface AgentRunOptions {
  signal?: AbortSignal;
}

export class AgentLoop {
  private readonly maxSteps: number;
  private readonly systemPrompt: string;
  private readonly cwd: string;
  private readonly runIdFactory: () => string;

  constructor(
    private readonly model: ModelAdapter,
    private readonly tools: ToolRegistry,
    private readonly trajectory: TrajectorySink,
    options: AgentLoopOptions = {},
  ) {
    this.maxSteps = options.maxSteps ?? 8;
    this.systemPrompt =
      options.systemPrompt ??
      "You are a coding agent. Use available tools when needed, then return a concise final answer.";
    this.cwd = options.cwd ?? process.cwd();
    this.runIdFactory = options.runIdFactory ?? randomUUID;

    if (!Number.isInteger(this.maxSteps) || this.maxSteps < 1) {
      throw new Error("maxSteps must be a positive integer.");
    }
  }

  async run(
    task: string,
    options: AgentRunOptions = {},
  ): Promise<AgentResult> {
    const runId = this.runIdFactory();
    const messages: Message[] = [
      { role: "system", content: this.systemPrompt },
      { role: "user", content: task },
    ];

    for (let step = 1; step <= this.maxSteps; step += 1) {
      const startedAt = new Date();
      const requestMessages = snapshotMessages(messages);
      let response: ModelResponse | undefined;
      let observations: ToolObservation[] = [];

      try {
        response = await this.model.complete({
          messages: structuredClone(messages),
          tools: this.tools.definitions(),
        });

        messages.push({
          role: "assistant",
          content: response.content,
          toolCalls: structuredClone(response.toolCalls),
          ...(response.providerState
            ? { providerState: structuredClone(response.providerState) }
            : {}),
        });

        if (response.toolCalls.length === 0) {
          await this.recordStep({
            runId,
            step,
            startedAt,
            requestMessages,
            response,
            observations,
            outcome: "completed",
          });

          return {
            runId,
            status: "completed",
            finalAnswer: response.content,
            messages,
            steps: step,
          };
        }

        observations = await this.tools.executeCalls(response.toolCalls, {
          cwd: this.cwd,
          signal: options.signal,
        });

        for (const observation of observations) {
          messages.push({
            role: "tool",
            toolCallId: observation.toolCallId,
            ...(!observation.ok ? { isError: true } : {}),
            content: observation.ok
              ? observation.output
              : JSON.stringify({
                  errorCode: observation.errorCode,
                  error: observation.error,
                  ...(observation.errorDetails
                    ? { details: observation.errorDetails }
                    : {}),
                }),
          });
        }

        const outcome = step === this.maxSteps ? "max_steps" : "continued";
        await this.recordStep({
          runId,
          step,
          startedAt,
          requestMessages,
          response,
          observations,
          outcome,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await this.recordStep({
          runId,
          step,
          startedAt,
          requestMessages,
          response,
          observations,
          outcome: "failed",
          error: message,
        });

        return {
          runId,
          status: "failed",
          messages,
          steps: step,
          error: message,
        };
      }
    }

    return {
      runId,
      status: "max_steps",
      messages,
      steps: this.maxSteps,
    };
  }

  private async recordStep(input: {
    runId: string;
    step: number;
    startedAt: Date;
    requestMessages: TrajectoryMessage[];
    response?: ModelResponse;
    observations: ToolObservation[];
    outcome: TrajectoryStep["outcome"];
    error?: string;
  }): Promise<void> {
    const completedAt = new Date();
    const trace: TrajectoryStep = {
      runId: input.runId,
      step: input.step,
      startedAt: input.startedAt.toISOString(),
      completedAt: completedAt.toISOString(),
      durationMs: completedAt.getTime() - input.startedAt.getTime(),
      requestMessageCount: input.requestMessages.length,
      requestMessages: structuredClone(input.requestMessages),
      observations: structuredClone(input.observations),
      outcome: input.outcome,
    };

    if (input.response) {
      trace.modelResponse = snapshotResponse(input.response);
    }
    if (input.error) {
      trace.error = input.error;
    }

    await this.trajectory.append(trace);
  }
}

function snapshotMessages(messages: Message[]): TrajectoryMessage[] {
  return messages.map((message) => ({
    role: message.role,
    content: message.content,
    ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
    ...(message.toolCalls
      ? { toolCalls: structuredClone(message.toolCalls) }
      : {}),
    ...(message.isError ? { isError: true } : {}),
  }));
}

function snapshotResponse(
  response: ModelResponse,
): TrajectoryModelResponse {
  return {
    content: response.content,
    toolCalls: structuredClone(response.toolCalls),
    ...(response.usage ? { usage: structuredClone(response.usage) } : {}),
    ...(response.providerState !== undefined
      ? { providerState: structuredClone(response.providerState) }
      : {}),
  };
}
