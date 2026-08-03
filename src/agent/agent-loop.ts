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
import {
  PLAN_PROPOSAL_TOOL_NAME,
  type PlanAuthority,
  type PlanProjection,
} from "../planning/contracts.js";
import type {
  ProjectContextProvider,
} from "../context/project-context.js";
import type { ProjectContextProjection } from "../context/project-context-projection.js";
import type {
  SkillContextProvider,
  SkillRoutingContext,
} from "../skills/runtime.js";
import type { SkillProjection } from "../skills/projection.js";
import type { VerificationAuthority } from "../verification/authority.js";
import {
  projectVerificationPlan,
  projectVerificationResult,
} from "../verification/projection.js";
import { parseRunVerificationRequest } from "../verification/request.js";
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
  /** Host/Core-owned verification authority; never constructed by renderer. */
  verificationCoordinator?: VerificationAuthority;
  /** Host/Core-owned project understanding; never accepts renderer state. */
  projectContext?: ProjectContextProvider;
  /** Core-owned plan state machine; renderer and model receive projections only. */
  planCoordinator?: PlanAuthority;
  /** Host/Core-owned declarative Skill selector; it cannot register or execute tools. */
  skillRuntime?: SkillContextProvider;
  /** Safe project classification supplied by the trusted Host, never renderer state. */
  skillProjectContext?: SkillRoutingContext;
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
  /** Recovery starts a new verification plan and never reuses old results. */
  verificationMode?: "normal" | "fresh_only_recovery";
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
      type: "project_context_ready";
      context: ProjectContextProjection;
    }
  | {
      type: "skill_context_ready";
      skills: SkillProjection;
    }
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
    }
  | {
      type: "verification_planned";
      verification: ReturnType<typeof projectVerificationPlan>;
    }
  | {
      type: "verification_result";
      verification: ReturnType<typeof projectVerificationResult>;
    }
  | {
      type: "plan_updated";
      plan: PlanProjection;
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
  private readonly verificationCoordinator: VerificationAuthority | undefined;
  private readonly projectContext: ProjectContextProvider | undefined;
  private readonly planCoordinator: PlanAuthority | undefined;
  private readonly skillRuntime: SkillContextProvider | undefined;
  private readonly skillProjectContext: SkillRoutingContext | undefined;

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
    this.verificationCoordinator = options.verificationCoordinator;
    this.projectContext = options.projectContext;
    this.planCoordinator = options.planCoordinator;
    this.skillRuntime = options.skillRuntime;
    this.skillProjectContext = options.skillProjectContext
      ? structuredClone(options.skillProjectContext)
      : undefined;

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
    const preparedProjectContext = this.projectContext
      ? await this.projectContext.prepare({
          task,
          reason:
            options.verificationMode === "fresh_only_recovery"
              ? "recovery"
              : "task_start",
          ...(options.signal ? { signal: options.signal } : {}),
        })
      : undefined;
    const preparedSkillContext = this.skillRuntime?.prepare({
      task,
      runRef: runId,
      recovery: options.verificationMode === "fresh_only_recovery",
      ...(this.skillProjectContext
        ? { projectContext: structuredClone(this.skillProjectContext) }
        : {}),
    });
    const messages: Message[] = [
      { role: "system", content: this.systemPrompt },
      ...structuredClone(preparedProjectContext?.messages ?? []),
      ...structuredClone(preparedSkillContext?.messages ?? []),
      ...structuredClone(options.contextMessages ?? []),
      { role: "user", content: task },
    ];
    const usage: TokenUsage = {};
    let workspaceBaseline: unknown;
    let workspaceBaselineError: unknown;

    this.verificationCoordinator?.beginRun(runId, {
      freshOnlyRecovery:
        options.verificationMode === "fresh_only_recovery",
    });
    if (this.planCoordinator) {
      observe(options.observer, {
        type: "plan_updated",
        plan: this.planCoordinator.beginRun(task, runId, {
          freshOnlyRecovery:
            options.verificationMode === "fresh_only_recovery",
          workspaceRevision: this.verificationCoordinator?.revision ?? 0,
        }),
      });
    }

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

      const verification = this.verificationCoordinator?.completionEvidence();
      if (input.stopReason !== "completed") {
        this.planCoordinator?.stop(
          input.stopReason === "cancelled"
            ? "cancelled"
            : input.stopReason === "max_steps"
              ? "max_steps"
              : "failed",
        );
      }
      const result: AgentResult = {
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
        ...(verification
          ? { verification: structuredClone(verification) }
          : {}),
        ...(this.planCoordinator
          ? { plan: this.planCoordinator.projection() }
          : {}),
        ...(input.error ? { error: input.error } : {}),
      };
      try {
        this.projectContext?.completeRun(result);
      } catch {
        // A bookkeeping failure cannot rewrite the completed run result.
      }
      return result;
    };

    if (preparedProjectContext) {
      observe(options.observer, {
        type: "project_context_ready",
        context: preparedProjectContext.projection,
      });
    }
    if (preparedSkillContext) {
      observe(options.observer, {
        type: "skill_context_ready",
        skills: preparedSkillContext.projection,
      });
    }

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
        const modelMessages = this.planCoordinator
          ? [
              ...messages,
              { role: "system" as const, content: this.planCoordinator.modelContext() },
            ]
          : messages;
        response = await this.model.complete(
          {
            messages: structuredClone(modelMessages),
            tools: [
              ...this.tools.definitions(),
              ...(this.planCoordinator
                ? [this.planCoordinator.proposalToolDefinition()]
                : []),
            ],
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

        if (
          response.toolCalls.length === 0 &&
          this.verificationCoordinator
        ) {
          const decision =
            await this.verificationCoordinator.assessCompletionAttempt();
          if (decision.action === "continue_verification") {
            this.planCoordinator?.recordVerification(decision.evidence);
            if (this.planCoordinator) {
              observe(options.observer, {
                type: "plan_updated",
                plan: this.planCoordinator.projection(),
              });
            }
            if (decision.announcePlan) {
              observe(options.observer, {
                type: "verification_planned",
                verification: projectVerificationPlan(
                  decision.plan,
                  this.verificationCoordinator.revision,
                ),
              });
            }
            messages.push({
              role: "system",
              content: decision.instruction,
            });
            const exhausted = step === this.maxSteps;
            await this.recordStep({
              runId,
              step,
              startedAt,
              requestMessages,
              response,
              observations,
              outcome: exhausted ? "max_steps" : "continued",
              ...(exhausted ? { stopReason: "max_steps" as const } : {}),
            });
            if (exhausted) {
              return finish({ stopReason: "max_steps", steps: step });
            }
            continue;
          }
          if (decision.action === "block_completion") {
            this.planCoordinator?.recordVerification(decision.evidence);
            const answer = `Verification blocked: ${decision.evidence.reasonCode}.`;
            await this.recordStep({
              runId,
              step,
              startedAt,
              requestMessages,
              response,
              observations,
              outcome: "failed",
              stopReason: "failed",
              error: "Verification blocked.",
            });
            return finish({
              stopReason: "failed",
              finalAnswer: answer,
              steps: step,
              error: "Verification blocked.",
            });
          }
        }

        if (response.toolCalls.length === 0 && this.planCoordinator) {
          const decision = this.planCoordinator.assessCompletion(
            this.verificationCoordinator?.completionEvidence(),
          );
          observe(options.observer, {
            type: "plan_updated",
            plan: decision.projection,
          });
          if (decision.action === "continue") {
            messages.push({ role: "system", content: decision.instruction });
            const exhausted = step === this.maxSteps;
            await this.recordStep({
              runId,
              step,
              startedAt,
              requestMessages,
              response,
              observations,
              outcome: exhausted ? "max_steps" : "continued",
              ...(exhausted ? { stopReason: "max_steps" as const } : {}),
            });
            if (exhausted) return finish({ stopReason: "max_steps", steps: step });
            continue;
          }
          if (decision.action === "block") {
            await this.recordStep({
              runId,
              step,
              startedAt,
              requestMessages,
              response,
              observations,
              outcome: "failed",
              stopReason: "failed",
              error: `Plan blocked: ${decision.reason}.`,
            });
            return finish({
              stopReason: "failed",
              finalAnswer: `Plan blocked: ${decision.reason}.`,
              steps: step,
              error: "Plan blocked.",
            });
          }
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
            toolName: this.tools.has(call.name) || call.name === PLAN_PROPOSAL_TOOL_NAME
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

        const toolContext = {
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
          approvalEventListener: (event: ApprovalEvent) => {
            observe(
              options.observer,
              projectApprovalObservation(step, event),
            );
          },
        };
        if (
          this.planCoordinator &&
          response.toolCalls.some((call) => call.name === PLAN_PROPOSAL_TOOL_NAME)
        ) {
          observations = [];
          for (const [index, call] of response.toolCalls.entries()) {
            if (call.name === PLAN_PROPOSAL_TOOL_NAME) {
              const result = this.planCoordinator.applyProposal(call.input);
              observations.push({
                ...result,
                toolCallId: call.id,
                toolName: PLAN_PROPOSAL_TOOL_NAME,
              });
            } else {
              observations.push(await this.tools.execute(call, toolContext, index));
            }
          }
        } else {
          observations = await this.tools.executeCalls(response.toolCalls, toolContext);
        }
        try {
          const executablePairs = response.toolCalls
            .map((call, index) => ({ call, observation: observations[index] }))
            .filter((pair) => pair.call.name !== PLAN_PROPOSAL_TOOL_NAME && pair.observation);
          this.projectContext?.recordToolBatch(
            executablePairs.map((pair) => pair.call),
            executablePairs.map((pair) => pair.observation!),
            (toolName) => this.tools.workspaceEffect(toolName),
          );
        } catch {
          // The next run rebuilds current rules and repository metadata.
        }
        for (const [index, observation] of observations.entries()) {
          observe(options.observer, {
            type: "tool_result",
            step,
            toolCallId: eventToolCallId(step, index),
            toolName: this.tools.has(observation.toolName) || observation.toolName === PLAN_PROPOSAL_TOOL_NAME
              ? observation.toolName
              : "unknown_tool",
            ok: observation.ok,
            ...(observation.errorCode
              ? { errorCode: observation.errorCode }
              : {}),
          });
        }
        await this.recordVerificationEffects(response.toolCalls, observations);
        for (const result of
          this.verificationCoordinator?.drainUnpublishedResults() ?? []) {
          observe(options.observer, {
            type: "verification_result",
            verification: projectVerificationResult(result),
          });
        }
        this.planCoordinator?.recordToolBatch(response.toolCalls, observations);
        if (this.planCoordinator) {
          if (this.verificationCoordinator) {
            this.planCoordinator.recordVerification(
              this.verificationCoordinator.completionEvidence(),
            );
          }
          observe(options.observer, {
            type: "plan_updated",
            plan: this.planCoordinator.projection(),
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

  private async recordVerificationEffects(
    calls: readonly import("../core/types.js").ToolCall[],
    observations: readonly ToolObservation[],
  ): Promise<void> {
    const coordinator = this.verificationCoordinator;
    if (!coordinator && !this.planCoordinator) return;
    for (const [index, call] of calls.entries()) {
      if (call.name === PLAN_PROPOSAL_TOOL_NAME) continue;
      const observation = observations[index];
      if (!observation) continue;
      const effect = this.tools.workspaceEffect(call.name);
      if (effect === "may_modify") {
        if (observation.ok) {
          this.planCoordinator?.recordWorkspaceMutation();
          if (observation.workspaceChange?.status === "changed") {
            coordinator?.recordMutation({
              paths: observation.workspaceChange.paths,
            });
          } else {
            coordinator?.recordMutation({ unknown: true });
          }
        } else if (!NO_MUTATION_ERROR_CODES.has(observation.errorCode ?? "")) {
          this.planCoordinator?.recordWorkspaceMutation();
          coordinator?.recordMutation({ unknown: true });
        }
      }
      if (
        effect === "verification" &&
        !observation.ok &&
        APPROVAL_BLOCK_ERROR_CODES.has(observation.errorCode ?? "")
      ) {
        if (!coordinator) continue;
        try {
          await coordinator.recordApprovalDenied(
            parseRunVerificationRequest(call.input),
          );
        } catch {
          // Invalid verification input has no executable evidence to record.
        }
      }
    }
  }
}

const APPROVAL_BLOCK_ERROR_CODES = new Set([
  "APPROVAL_REQUIRED",
  "APPROVAL_DENIED",
  "APPROVAL_CANCELLED",
  "APPROVAL_TIMEOUT",
  "APPROVAL_FAILED",
  "APPROVAL_STALE",
  "PERMISSION_DENIED",
]);

const NO_MUTATION_ERROR_CODES = new Set([
  ...APPROVAL_BLOCK_ERROR_CODES,
  "APPROVAL_INPUT_INVALID",
  "INVALID_INPUT",
  "PATH_NOT_FOUND",
  "PATH_OUTSIDE_WORKSPACE",
  "PATH_NOT_DIRECTORY",
  "PATH_IS_DIRECTORY",
  "FILE_TOO_LARGE",
  "BINARY_FILE",
  "INVALID_TEXT_ENCODING",
  "INVALID_PATCH",
  "PATCH_CONFLICT",
  "PATCH_LIMIT_EXCEEDED",
  "PROTECTED_PATH",
  "SYMLINK_NOT_ALLOWED",
  "UNSUPPORTED_FILE_MODE",
  "PATCH_WRITE_FAILED",
  "SEARCH_NOT_FOUND",
  "SEARCH_AMBIGUOUS",
  "SEARCH_MATCH_COUNT_MISMATCH",
  "EDIT_CONFLICT",
  "EDIT_LIMIT_EXCEEDED",
  "EDIT_WRITE_FAILED",
]);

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
