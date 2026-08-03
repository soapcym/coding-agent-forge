import type {
  AgentStopReason,
  TokenUsage,
} from "../core/types.js";
import type {
  VerificationPlanProjection,
  VerificationResultProjection,
} from "../verification/contracts.js";
import type { ProjectContextProjection } from "../context/project-context-projection.js";
import type { PlanProjection } from "../planning/contracts.js";
import type { SkillProjection } from "../skills/projection.js";

interface AgentEventBase {
  sessionId: string;
  runId: string;
  sequence: number;
  timestamp: string;
}

export type AgentEvent =
  | (AgentEventBase & {
      type: "run_started";
      contextMessageCount: number;
      recoveryFromRunId?: string;
    })
  | (AgentEventBase & {
      type: "task_state_changed";
      state: AgentTaskState;
      previousState?: AgentTaskState;
      reason: AgentTaskStateReason;
    })
  | (AgentEventBase & {
      type: "recovery_available";
      sourceRunId: string;
      stopReason: "cancelled";
      requiresConfirmation: true;
      requiresFreshApproval: true;
      requiresRevalidation: true;
      stateMayHaveChanged: true;
      replaysToolCalls: false;
    })
  | (AgentEventBase & {
      type: "context_boundary";
      reason: "max_messages" | "max_bytes" | "max_messages_and_bytes";
      droppedMessages: number;
      droppedTurns: number;
      retainedMessages: number;
      estimatedBytes: number;
    })
  | (AgentEventBase & {
      type: "project_context_ready";
      context: ProjectContextProjection;
    })
  | (AgentEventBase & {
      type: "skill_context_ready";
      skills: SkillProjection;
    })
  | (AgentEventBase & {
      type: "model_requested";
      step: number;
      messageCount: number;
      toolCount: number;
    })
  | (AgentEventBase & {
      type: "model_responded";
      step: number;
      toolCallCount: number;
      usage: TokenUsage;
    })
  | (AgentEventBase & {
      type: "assistant_text";
      step: number;
      text: string;
      truncated: boolean;
      redacted: boolean;
    })
  | (AgentEventBase & {
      type: "tool_requested";
      step: number;
      toolCallId: string;
      toolName: string;
    })
  | (AgentEventBase & {
      type: "tool_result";
      step: number;
      toolCallId: string;
      toolName: string;
      ok: boolean;
      errorCode?: string;
    })
  | (AgentEventBase & {
      type: "approval_requested";
      step: number;
      toolCallId: string;
      toolName: string;
      requestId: string;
      summary: string;
      reason: string;
    })
  | (AgentEventBase & {
      type: "approval_resolved";
      step: number;
      toolCallId: string;
      toolName: string;
      requestId: string;
      decision: "approved" | "denied";
      reason: string;
    })
  | (AgentEventBase & {
      type: "verification_planned";
      verification: VerificationPlanProjection;
    })
  | (AgentEventBase & {
      type: "verification_result";
      verification: VerificationResultProjection;
    })
  | (AgentEventBase & {
      type: "plan_updated";
      plan: PlanProjection;
    })
  | (AgentEventBase & {
      type: "run_completed";
      stopReason: Extract<AgentStopReason, "completed">;
      steps: number;
      usage: TokenUsage;
    })
  | (AgentEventBase & {
      type: "run_stopped";
      stopReason: Extract<AgentStopReason, "max_steps">;
      steps: number;
      usage: TokenUsage;
    })
  | (AgentEventBase & {
      type: "run_failed";
      errorCode:
        | "AGENT_RUN_FAILED"
        | "CONTEXT_BUDGET_EXCEEDED"
        | "VERIFICATION_BLOCKED";
    })
  | (AgentEventBase & {
      type: "run_cancelled";
      steps: number;
    });

export type AgentTaskState =
  | "running"
  | "waiting_approval"
  | "verifying"
  | "cancelling"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "blocked";

export type AgentTaskStateReason =
  | "run_started"
  | "approval_requested"
  | "approval_resolved"
  | "verification_required"
  | "verification_passed"
  | "verification_failed"
  | "verification_blocked"
  | "cancel_requested"
  | "run_completed"
  | "max_steps"
  | "run_failed"
  | "run_cancelled";

export type AgentEventListener = (event: AgentEvent) => void;

export type AgentEventPayload<T = AgentEvent> = T extends AgentEvent
  ? Omit<T, "sessionId" | "runId" | "sequence" | "timestamp">
  : never;

const MAX_EVENT_TEXT_BYTES = 32 * 1024;
const REDACTED = "[REDACTED]";

export interface SanitizedEventText {
  text: string;
  truncated: boolean;
  redacted: boolean;
}

/**
 * Events are a UI-safe boundary, not a local debug trace. Provider state,
 * headers, tool inputs, tool outputs, task text, and raw errors never enter an
 * AgentEvent. Assistant text is required for rendering, so common credential
 * forms are conservatively redacted and the result is byte-bounded.
 */
export function sanitizeAgentEventText(
  input: string,
): SanitizedEventText {
  let text = input;
  const patterns = [
    /\bAuthorization\s*[:=]\s*[^\r\n]+/giu,
    /\bProxy-Authorization\s*[:=]\s*[^\r\n]+/giu,
    /\bSet-Cookie\s*[:=]\s*[^\r\n]+/giu,
    /\bCookie\s*[:=]\s*[^\r\n]+/giu,
    /\bBearer\s+[A-Za-z0-9._~+/=-]+/giu,
    /\b(api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|password|secret)\s*[:=]\s*["']?[^"'\s,;]+["']?/giu,
  ];
  let redacted = false;
  for (const pattern of patterns) {
    text = text.replace(pattern, (match) => {
      redacted = true;
      const separator = match.search(/[:=]/u);
      return separator >= 0
        ? `${match.slice(0, separator + 1)} ${REDACTED}`
        : REDACTED;
    });
  }

  const bounded = truncateUtf8(text, MAX_EVENT_TEXT_BYTES);
  return {
    text: bounded.text,
    truncated: bounded.truncated,
    redacted,
  };
}

function truncateUtf8(
  value: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return { text: value, truncated: false };
  }

  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, middle), "utf8") <= maxBytes) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  while (
    low > 0 &&
    low < value.length &&
    isLowSurrogate(value.charCodeAt(low))
  ) {
    low -= 1;
  }
  return { text: value.slice(0, low), truncated: true };
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}
