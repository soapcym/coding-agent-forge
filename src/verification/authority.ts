import type {
  RunVerificationRequest,
  VerificationCompletionEvidence,
  VerificationPlan,
  VerificationResult,
} from "./contracts.js";

export interface VerificationMutationRecord {
  paths?: readonly string[];
  unknown?: boolean;
}

export type VerificationCompletionDecision =
  | {
      action: "allow_completion";
      evidence: VerificationCompletionEvidence;
    }
  | {
      action: "continue_verification";
      plan: VerificationPlan;
      instruction: string;
      announcePlan: boolean;
      evidence: VerificationCompletionEvidence;
    }
  | {
      action: "block_completion";
      plan: VerificationPlan;
      evidence: VerificationCompletionEvidence;
    };

/**
 * Process-free Core interface consumed by AgentLoop. Concrete Host runners are
 * injected elsewhere so renderer/Electron builds do not gain process authority.
 */
export interface VerificationAuthority {
  readonly revision: number;
  beginRun(
    runId: string,
    options?: { freshOnlyRecovery?: boolean },
  ): void;
  recordMutation(record?: VerificationMutationRecord): void;
  drainUnpublishedResults(): VerificationResult[];
  assessCompletionAttempt(): Promise<VerificationCompletionDecision>;
  completionEvidence(): VerificationCompletionEvidence;
  recordApprovalDenied(
    request: RunVerificationRequest,
  ): Promise<VerificationResult>;
}
