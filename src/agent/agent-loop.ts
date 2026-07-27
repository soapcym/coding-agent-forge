import { randomUUID } from "node:crypto";

import {
  TRAJECTORY_SCHEMA_VERSION,
  type AgentResult,
  type AgentStopReason,
  type Message,
  type ModelResponse,
  type TokenUsage,
  type TrajectoryMessage,
  type TrajectoryModelResponse,
  type TrajectoryRunFinishedRecord,
  type TrajectoryRunStartedRecord,
  type TrajectoryStep,
  type TrajectoryStepRecord,
  type ToolObservation,
  type WorkspaceDiffSummary,
} from "../core/types.js";
import type { ModelAdapter } from "../models/model.js";
import { ToolRegistry } from "../tools/tool-registry.js";
import {
  TRAJECTORY_SERIALIZATION_LIMITS,
  type TrajectorySink,
} from "../trajectory/trajectory.js";
import {
  normalizeWorkspaceDiffSummary,
  UnconfiguredWorkspaceDiffTracker,
  unavailableWorkspaceDiff,
  type WorkspaceDiffTracker,
} from "../trajectory/workspace-diff.js";

export interface AgentLoopOptions {
  maxSteps?: number;
  systemPrompt?: string;
  cwd?: string;
  runIdFactory?: () => string;
  nowFactory?: () => Date;
  workspaceDiffTracker?: WorkspaceDiffTracker;
}

export interface AgentRunOptions {
  signal?: AbortSignal;
  /**
   * Existing tools receive cancellation as an observable tool error. Set this
   * when the host wants AbortSignal to terminate the whole run instead.
   */
  stopOnAbort?: boolean;
}

export class AgentLoop {
  private readonly maxSteps: number;
  private readonly systemPrompt: string;
  private readonly cwd: string;
  private readonly runIdFactory: () => string;
  private readonly nowFactory: () => Date;
  private readonly workspaceDiffTracker: WorkspaceDiffTracker;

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
    this.nowFactory = options.nowFactory ?? (() => new Date());
    this.workspaceDiffTracker =
      options.workspaceDiffTracker ??
      new UnconfiguredWorkspaceDiffTracker();

    if (!Number.isInteger(this.maxSteps) || this.maxSteps < 1) {
      throw new Error("maxSteps must be a positive integer.");
    }
  }

  async run(
    task: string,
    options: AgentRunOptions = {},
  ): Promise<AgentResult> {
    const runId = this.runIdFactory();
    const runStartedAt = this.nowFactory();
    const messages: Message[] = [
      { role: "system", content: this.systemPrompt },
      { role: "user", content: task },
    ];
    const usage: TokenUsage = {};
    let workspaceBaseline: unknown;
    let workspaceBaselineError: unknown;

    try {
      workspaceBaseline = await this.workspaceDiffTracker.begin({
        runId,
        cwd: this.cwd,
      });
    } catch (error) {
      workspaceBaselineError = error;
    }

    const startedRecord: TrajectoryRunStartedRecord = {
      schemaVersion: TRAJECTORY_SCHEMA_VERSION,
      recordType: "run_started",
      runId,
      sequence: 0,
      timestamp: runStartedAt.toISOString(),
      metadata: {
        model: this.model.name,
        maxSteps: this.maxSteps,
        workspaceRoot: ".",
        workspaceDiffMode: this.workspaceDiffTracker.mode,
        privacy: {
          requestProviderStatePersisted: false,
          responseProviderStatePersisted: true,
          environmentCaptured: false,
          authorizationCaptured: false,
        },
        serializationLimits: { ...TRAJECTORY_SERIALIZATION_LIMITS },
      },
    };
    await this.trajectory.append(startedRecord);

    const finish = async (input: {
      stopReason: AgentStopReason;
      steps: number;
      finalAnswer?: string;
      error?: string;
    }): Promise<AgentResult> => {
      const workspaceDiff = await this.captureWorkspaceDiff(
        runId,
        workspaceBaseline,
        workspaceBaselineError,
      );
      const completedAt = this.nowFactory();
      const finishedRecord: TrajectoryRunFinishedRecord = {
        schemaVersion: TRAJECTORY_SCHEMA_VERSION,
        recordType: "run_finished",
        runId,
        sequence: input.steps + 1,
        timestamp: completedAt.toISOString(),
        stopReason: input.stopReason,
        steps: input.steps,
        durationMs: Math.max(
          0,
          completedAt.getTime() - runStartedAt.getTime(),
        ),
        usage: { ...usage },
        workspaceDiff,
        ...(input.finalAnswer !== undefined
          ? { finalAnswer: input.finalAnswer }
          : {}),
        ...(input.error ? { error: input.error } : {}),
      };
      await this.trajectory.append(finishedRecord);

      return {
        runId,
        status: input.stopReason,
        stopReason: input.stopReason,
        ...(input.finalAnswer !== undefined
          ? { finalAnswer: input.finalAnswer }
          : {}),
        messages,
        steps: input.steps,
        usage: { ...usage },
        workspaceDiff,
        ...(input.error ? { error: input.error } : {}),
      };
    };

    if (options.stopOnAbort && options.signal?.aborted) {
      return finish({
        stopReason: "cancelled",
        steps: 0,
        error: abortReason(options.signal),
      });
    }

    for (let step = 1; step <= this.maxSteps; step += 1) {
      const startedAt = this.nowFactory();
      const requestMessages = snapshotMessages(messages);
      let response: ModelResponse | undefined;
      let observations: ToolObservation[] = [];

      try {
        response = await this.model.complete({
          messages: structuredClone(messages),
          tools: this.tools.definitions(),
        });
        addUsage(usage, response.usage);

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
            stopReason: "completed",
          });

          return finish({
            stopReason: "completed",
            finalAnswer: response.content,
            steps: step,
          });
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

        const cancelled = options.stopOnAbort && options.signal?.aborted;
        const outcome = cancelled
          ? "cancelled"
          : step === this.maxSteps
            ? "max_steps"
            : "continued";
        await this.recordStep({
          runId,
          step,
          startedAt,
          requestMessages,
          response,
          observations,
          outcome,
          ...(outcome !== "continued" ? { stopReason: outcome } : {}),
          ...(cancelled ? { error: abortReason(options.signal) } : {}),
        });

        if (cancelled) {
          return finish({
            stopReason: "cancelled",
            steps: step,
            error: abortReason(options.signal),
          });
        }
        if (outcome === "max_steps") {
          return finish({ stopReason: "max_steps", steps: step });
        }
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
          stopReason: "failed",
          error: message,
        });

        return finish({
          stopReason: "failed",
          steps: step,
          error: message,
        });
      }
    }

    return finish({ stopReason: "max_steps", steps: this.maxSteps });
  }

  private async recordStep(input: {
    runId: string;
    step: number;
    startedAt: Date;
    requestMessages: TrajectoryMessage[];
    response?: ModelResponse;
    observations: ToolObservation[];
    outcome: TrajectoryStep["outcome"];
    stopReason?: AgentStopReason;
    error?: string;
  }): Promise<void> {
    const completedAt = this.nowFactory();
    const trace: TrajectoryStepRecord = {
      schemaVersion: TRAJECTORY_SCHEMA_VERSION,
      recordType: "step",
      sequence: input.step,
      timestamp: completedAt.toISOString(),
      runId: input.runId,
      step: input.step,
      startedAt: input.startedAt.toISOString(),
      completedAt: completedAt.toISOString(),
      durationMs: Math.max(
        0,
        completedAt.getTime() - input.startedAt.getTime(),
      ),
      requestMessageCount: input.requestMessages.length,
      requestMessages: structuredClone(input.requestMessages),
      observations: structuredClone(input.observations),
      outcome: input.outcome,
    };

    if (input.response) {
      trace.modelResponse = snapshotResponse(input.response);
    }
    if (input.stopReason) {
      trace.stopReason = input.stopReason;
    }
    if (input.error) {
      trace.error = input.error;
    }

    await this.trajectory.append(trace);
  }

  private async captureWorkspaceDiff(
    runId: string,
    baseline: unknown,
    baselineError: unknown,
  ): Promise<WorkspaceDiffSummary> {
    if (baselineError !== undefined) {
      return unavailableWorkspaceDiff(
        this.workspaceDiffTracker.mode,
        baselineError,
      );
    }

    try {
      return normalizeWorkspaceDiffSummary(
        await this.workspaceDiffTracker.finish(
          { runId, cwd: this.cwd },
          baseline,
        ),
      );
    } catch (error) {
      return unavailableWorkspaceDiff(this.workspaceDiffTracker.mode, error);
    }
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
  const usage = response.usage ? sanitizeUsage(response.usage) : undefined;
  return {
    content: response.content,
    toolCalls: structuredClone(response.toolCalls),
    ...(usage ? { usage } : {}),
    ...(response.providerState !== undefined
      ? { providerState: structuredClone(response.providerState) }
      : {}),
  };
}

function addUsage(total: TokenUsage, usage: TokenUsage | undefined): void {
  if (!usage) {
    return;
  }
  const normalized = normalizeUsage(usage);
  if (normalized.inputTokens !== undefined) {
    total.inputTokens = (total.inputTokens ?? 0) + normalized.inputTokens;
  }
  if (normalized.outputTokens !== undefined) {
    total.outputTokens =
      (total.outputTokens ?? 0) + normalized.outputTokens;
  }
}

function normalizeUsage(usage: TokenUsage): TokenUsage {
  for (const [name, value] of Object.entries(usage)) {
    if (
      value !== undefined &&
      (!Number.isSafeInteger(value) || value < 0)
    ) {
      throw new Error(`Model returned invalid token usage: ${name}`);
    }
  }
  return { ...usage };
}

function sanitizeUsage(usage: TokenUsage): TokenUsage {
  return {
    ...(Number.isSafeInteger(usage.inputTokens) &&
    (usage.inputTokens ?? -1) >= 0
      ? { inputTokens: usage.inputTokens }
      : {}),
    ...(Number.isSafeInteger(usage.outputTokens) &&
    (usage.outputTokens ?? -1) >= 0
      ? { outputTokens: usage.outputTokens }
      : {}),
  };
}

function abortReason(signal: AbortSignal | undefined): string {
  if (!signal) {
    return "Run cancelled.";
  }
  if (signal.reason instanceof Error) {
    return signal.reason.message;
  }
  return signal.reason === undefined
    ? "Run cancelled."
    : String(signal.reason);
}
