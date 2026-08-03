import { createHash } from "node:crypto";

import type { AgentEvent } from "../session/events.js";
import {
  OBSERVATION_SCHEMA_VERSION,
  type ObservationEvent,
  type ObservationFailureCategory,
  type ObservationToolCategory,
} from "./contracts.js";

export interface PlanUpdatedObservationInput {
  type: "plan_updated";
  sessionId: string;
  runId: string;
  sequence: number;
  timestamp: string;
  plan: {
    status: "active" | "completed" | "blocked" | "cancelled";
    stepCount: number;
    completedCount: number;
    blockedCount: number;
    staleCount: number;
    budget: { exhausted: boolean };
  };
}

/**
 * Core-owned fail-closed projector. The output has no free-text field and no
 * source identifier, path, digest, tool I/O, provider state, or secret-bearing
 * value. Unknown future event types produce no observation until reviewed.
 */
export class ObservationProjector {
  private sequence = 0;

  project(
    event: AgentEvent | PlanUpdatedObservationInput,
  ): ObservationEvent[] {
    const base = () => ({
      schemaVersion: OBSERVATION_SCHEMA_VERSION,
      observationRef: reference(
        `observation:${event.sessionId}:${event.runId}:${event.sequence}:${this.sequence}`,
      ),
      sessionRef: reference(`session:${event.sessionId}`),
      runRef: reference(`run:${event.sessionId}:${event.runId}`),
      sourceSequence: event.sequence,
      observationSequence: this.sequence++,
      timestamp: event.timestamp,
    });

    switch (event.type) {
      case "run_started":
        return [{
          ...base(),
          kind: "task_started",
          recovery: event.recoveryFromRunId !== undefined,
        }, ...(event.recoveryFromRunId
          ? [{
              ...base(),
              kind: "recovery_started" as const,
              sourceRunRef: reference(`run:${event.sessionId}:${event.recoveryFromRunId}`),
              freshOnly: true as const,
            }]
          : [])];
      case "task_state_changed":
        if (event.state === "cancelling") {
          return [
            { ...base(), kind: "cancellation_requested" },
            { ...base(), kind: "task_state_changed", state: event.state },
          ];
        }
        return [{ ...base(), kind: "task_state_changed", state: event.state }];
      case "model_requested":
        return [{ ...base(), kind: "model_step_started", step: event.step }];
      case "model_responded":
        return [{ ...base(), kind: "model_step_finished", step: event.step }];
      case "tool_requested":
        return [{
          ...base(),
          kind: "tool_started",
          step: event.step,
          operationRef: reference(`operation:${event.sessionId}:${event.runId}:${event.toolCallId}`),
          category: toolCategory(event.toolName),
        }];
      case "tool_result": {
        const category = toolCategory(event.toolName);
        const observations: ObservationEvent[] = [{
          ...base(),
          kind: "tool_finished",
          step: event.step,
          operationRef: reference(`operation:${event.sessionId}:${event.runId}:${event.toolCallId}`),
          category,
          outcome: event.ok ? "succeeded" : "failed",
          failureCategory: event.ok ? "none" : classifyToolFailure(event.errorCode),
        }];
        if (event.ok && (category === "write" || category === "unknown")) {
          observations.push({
            ...base(),
            kind: "context_invalidated",
            cause: category === "unknown"
              ? "unknown_workspace_mutation"
              : "workspace_mutation",
          });
        }
        return observations;
      }
      case "approval_requested":
        return [{
          ...base(),
          kind: "approval_requested",
          step: event.step,
          operationRef: reference(`operation:${event.sessionId}:${event.runId}:${event.toolCallId}`),
        }];
      case "approval_resolved":
        return [{
          ...base(),
          kind: "approval_resolved",
          step: event.step,
          operationRef: reference(`operation:${event.sessionId}:${event.runId}:${event.toolCallId}`),
          decision: event.decision,
        }];
      case "verification_planned":
        return [{
          ...base(),
          kind: "verification_planned",
          gateCount: event.verification.requiredGates.length,
          freshness: event.verification.fresh ? "fresh" : "unavailable",
        }];
      case "verification_result":
        return [{
          ...base(),
          kind: "verification_finished",
          outcome: verificationOutcome(event.verification.status),
          fresh: event.verification.fresh,
        }];
      case "context_boundary":
        return [{
          ...base(),
          kind: "context_compacted",
          pressure: event.reason === "max_messages_and_bytes"
            ? "messages_and_bytes"
            : event.reason === "max_messages" ? "messages" : "bytes",
          droppedTurns: event.droppedTurns,
        }];
      case "project_context_ready":
        return [{
          ...base(),
          kind: "context_rebuilt",
          reason: event.context.rebuildReason,
          status: event.context.repoMap.status,
        }];
      case "recovery_available":
        return [{
          ...base(),
          kind: "recovery_available",
          sourceRunRef: reference(`run:${event.sessionId}:${event.sourceRunId}`),
          freshOnly: true,
        }];
      case "run_stopped":
        return [
          { ...base(), kind: "budget_exhausted", budget: "steps" },
          terminal(base(), "interrupted", "budget", event.steps),
        ];
      case "run_completed":
        return [terminal(base(), "completed", "none", event.steps)];
      case "run_cancelled":
        return [terminal(base(), "cancelled", "cancelled", event.steps)];
      case "run_failed": {
        const category = classifyRunFailure(event.errorCode);
        const budget = event.errorCode === "CONTEXT_BUDGET_EXCEEDED"
          ? [{ ...base(), kind: "budget_exhausted" as const, budget: "context" as const }]
          : [];
        return [
          ...budget,
          terminal(
            base(),
            event.errorCode === "VERIFICATION_BLOCKED" ? "blocked" : "failed",
            category,
            0,
          ),
        ];
      }
      case "plan_updated":
        if (
          !safeCount(event.plan.stepCount) ||
          !safeCount(event.plan.completedCount) ||
          !safeCount(event.plan.blockedCount) ||
          !safeCount(event.plan.staleCount) ||
          event.plan.completedCount > event.plan.stepCount ||
          event.plan.blockedCount > event.plan.stepCount ||
          event.plan.staleCount > event.plan.stepCount
        ) {
          return [];
        }
        return [{
          ...base(),
          kind: "plan_updated",
          status: event.plan.status,
          stepCount: event.plan.stepCount,
          completedCount: event.plan.completedCount,
          blockedCount: event.plan.blockedCount,
          staleCount: event.plan.staleCount,
          budgetExhausted: event.plan.budget.exhausted,
        }];
      case "assistant_text":
        return [];
      default:
        return [];
    }
  }
}

function terminal(
  base: Omit<ObservationEvent, "kind"> & { kind?: never },
  outcome: Extract<ObservationEvent, { kind: "task_terminal" }>["outcome"],
  failureCategory: ObservationFailureCategory,
  steps: number,
): ObservationEvent {
  return { ...base, kind: "task_terminal", outcome, failureCategory, steps };
}

function reference(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function toolCategory(name: string): ObservationToolCategory {
  if (["list_files", "read_file", "search_code", "echo", "inspect_workspace_changes"].includes(name)) return "read";
  if (["apply_patch", "search_replace", "write_file"].includes(name)) return "write";
  if (name === "run_command") return "execute";
  if (name === "run_verification") return "verification";
  if (name === "propose_plan") return "control";
  return "unknown";
}

function classifyToolFailure(code?: string): ObservationFailureCategory {
  if (code?.startsWith("APPROVAL_") || code === "PERMISSION_DENIED") return "approval";
  if (code === "COMMAND_DENIED" || code === "PROTECTED_PATH" || code === "PATH_OUTSIDE_WORKSPACE") return "policy";
  if (code === "COMMAND_CANCELLED") return "cancelled";
  return "tool";
}

function classifyRunFailure(
  code: "AGENT_RUN_FAILED" | "CONTEXT_BUDGET_EXCEEDED" | "VERIFICATION_BLOCKED",
): ObservationFailureCategory {
  if (code === "CONTEXT_BUDGET_EXCEEDED") return "context";
  if (code === "VERIFICATION_BLOCKED") return "verification";
  return "runtime";
}

function verificationOutcome(
  status: string,
): "passed" | "failed" | "blocked" | "cancelled" {
  if (status === "passed") return "passed";
  if (status === "cancelled") return "cancelled";
  if (status === "blocked" || status === "skipped") return "blocked";
  return "failed";
}

function safeCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000;
}
