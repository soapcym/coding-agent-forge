import { randomUUID } from "node:crypto";

import type {
  ApprovalAuthorizationValidator,
  ApprovalCallback,
  ApprovalEvent,
} from "../approval/approval.js";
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
  approvalCallback?: ApprovalCallback;
  approvalAuthorizationValidator?: ApprovalAuthorizationValidator;
  /**
   * Core-owned session binding for Approval Core v2. UI adapters must not
   * synthesize this identifier.
   */
  approvalSessionId?: string;
  /**
   * Defaults fail closed. Retry/recovery hosts keep this false so an existing
   * session grant cannot replace their required fresh approval.
   */
  allowSessionGrants?: boolean;
  runId?: string;
  /**
   * Prior conversation messages, excluding the loop-owned system prompt and
   * the new task. This is a core execution input, not UI state.
   */
  contextMessages?: Message[];
  observer?: AgentLoopObserver;
  /**
   * Existing tools receive cancellation as an observable tool error. Set this
   * when the host wants AbortSignal to terminate the whole run instead.
   */
  stopOnAbort?: boolean;
}

export type AgentLoopObservation =
  | {
      type: "model_requested";
      step: number;
      messageCount: number;
      toolCount: number;
    }
  | {
      type: "model_responded";
      step: number;
      toolCallCount: number;
      usage: TokenUsage;
    }
  | {
      type: "assistant_text";
      step: number;
      text: string;
    }
  | {
      type: "tool_requested";
      step: number;
      toolCallId: string;
      toolName: string;
    }
  | {
      type: "tool_result";
      step: number;
      toolCallId: string;
      toolName: string;
      ok: boolean;
      errorCode?: string;
    }
  | {
      type: "approval_requested";
      step: number;
      toolCallId: string;
      toolName: string;
      requestId: string;
      summary: string;
      reason: string;
    }
  | {
      type: "approval_resolved";
      step: number;
      toolCallId: string;
      toolName: string;
      requestId: string;
      decision: "approved" | "denied";
      reason: string;
    };

export interface AgentLoopObserver {
  observe(observation: AgentLoopObservation): void;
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
    const runId = options.runId ?? this.runIdFactory();
    const runStartedAt = this.nowFactory();
    const messages: Message[] = [
      { role: "system", content: this.systemPrompt },
      ...structuredClone(options.contextMessages ?? []),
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
        observe(options.observer, {
          type: "model_requested",
          step,
          messageCount: messages.length,
          toolCount: this.tools.definitions().length,
        });
        response = await this.model.complete(
          {
            messages: structuredClone(messages),
            tools: this.tools.definitions(),
          },
          {
            signal: options.stopOnAbort ? options.signal : undefined,
          },
        );
        addUsage(usage, response.usage);
        observe(options.observer, {
          type: "model_responded",
          step,
          toolCallCount: response.toolCalls.length,
          usage: sanitizeUsage(response.usage ?? {}),
        });
        if (options.stopOnAbort && options.signal?.aborted) {
          await this.recordStep({
            runId,
            step,
            startedAt,
            requestMessages,
            response,
            observations,
            outcome: "cancelled",
            stopReason: "cancelled",
            error: abortReason(options.signal),
          });
          return finish({
            stopReason: "cancelled",
            steps: step,
            error: abortReason(options.signal),
          });
        }

        messages.push({
          role: "assistant",
          content: response.content,
          toolCalls: structuredClone(response.toolCalls),
          ...(response.providerState
            ? { providerState: structuredClone(response.providerState) }
            : {}),
        });
        if (response.content.length > 0) {
          observe(options.observer, {
            type: "assistant_text",
            step,
            text: response.content,
          });
        }
        for (const [index, call] of response.toolCalls.entries()) {
          observe(options.observer, {
            type: "tool_requested",
            step,
            toolCallId: eventToolCallId(step, index),
            toolName: this.tools.has(call.name)
              ? call.name
              : "unknown_tool",
          });
        }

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
          approvalCallback: options.approvalCallback,
          approvalAuthorizationValidator:
            options.approvalAuthorizationValidator,
          ...(options.approvalSessionId
            ? {
                approvalBinding: {
                  schemaVersion: 2 as const,
                  sessionId: options.approvalSessionId,
                  runId,
                  sessionGrantMode:
                    options.allowSessionGrants === true
                      ? "eligible" as const
                      : "fresh_only" as const,
                  toolCallIds: response.toolCalls.map((_call, index) =>
                    eventToolCallId(step, index),
                  ),
                },
              }
            : {}),
          approvalEventListener: (event) => {
            observe(
              options.observer,
              projectApprovalObservation(step, event),
            );
          },
        });
        for (const [index, observation] of observations.entries()) {
          observe(options.observer, {
            type: "tool_result",
            step,
            toolCallId: eventToolCallId(step, index),
            toolName: this.tools.has(observation.toolName)
              ? observation.toolName
              : "unknown_tool",
            ok: observation.ok,
            ...(observation.errorCode
              ? { errorCode: observation.errorCode }
              : {}),
          });
        }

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
        const cancelled = options.stopOnAbort && options.signal?.aborted;
        await this.recordStep({
          runId,
          step,
          startedAt,
          requestMessages,
          response,
          observations,
          outcome: cancelled ? "cancelled" : "failed",
          stopReason: cancelled ? "cancelled" : "failed",
          error: message,
        });

        return finish({
          stopReason: cancelled ? "cancelled" : "failed",
          steps: step,
          error: cancelled ? abortReason(options.signal) : message,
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

function observe(
  observer: AgentLoopObserver | undefined,
  observation: AgentLoopObservation,
): void {
  if (!observer) {
    return;
  }
  try {
    observer.observe(structuredClone(observation));
  } catch {
    // Observability consumers must not change AgentLoop execution semantics.
  }
}

function eventToolCallId(step: number, index: number): string {
  return `tool-${step}-${index + 1}`;
}

function projectApprovalObservation(
  step: number,
  event: ApprovalEvent,
): Extract<
  AgentLoopObservation,
  { type: "approval_requested" | "approval_resolved" }
> {
  const toolCallId = eventToolCallId(step, event.callIndex);
  if (event.type === "approval_requested") {
    return {
      type: "approval_requested",
      step,
      toolCallId,
      toolName: event.request.toolName,
      requestId: event.request.requestId,
      summary: event.request.summary,
      reason: event.request.reason,
    };
  }
  return {
    type: "approval_resolved",
    step,
    toolCallId,
    toolName: event.toolName,
    requestId: event.requestId,
    decision: event.decision,
    reason: event.reason,
  };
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
