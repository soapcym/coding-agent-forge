export const GUI_APPROVAL_PRESENTATION_VERSION = 1 as const;
export const GUI_APPROVAL_CARD_LIMIT = 100;

export type ApprovalCardState =
  | "pending"
  | "approved"
  | "denied"
  | "cancelled"
  | "withdrawn"
  | "expired"
  | "revoked";

export type ApprovalCardCategory = "write" | "command" | "other";

export type ApprovalCoreField<T> =
  | { availability: "available"; value: T }
  | { availability: "unavailable"; placeholder: string };

export interface ApprovalCardBinding {
  approvalId: string;
  toolCallId: string;
  sessionId: string;
  runId: string;
  parameterDigest: ApprovalCoreField<string>;
  policyDigest: ApprovalCoreField<string>;
  requestExpiresAt: ApprovalCoreField<string>;
}

export interface ApprovalActionBinding {
  approvalId: string;
  sessionId: string;
  runId: string;
  toolCallId: string;
  toolName: string;
  callDigest: string;
  policyDigest: string;
  requestExpiresAt: string;
}

export interface ApprovalCardModel {
  presentationVersion: typeof GUI_APPROVAL_PRESENTATION_VERSION;
  source:
    | "core_v1_adapter"
    | "core_v2_projection"
    | "fake_model_core_v2_fixture";
  state: ApprovalCardState;
  category: ApprovalCardCategory;
  toolLabel: string;
  summaryLabel: string;
  riskLabel: string;
  policyLabel: string;
  policyDisposition: "core_owned" | "non_overridable_denial";
  binding: ApprovalCardBinding;
  expiresAt: ApprovalCoreField<string>;
  grantScope: ApprovalCoreField<string>;
  coreV2Gate: "unavailable" | "active" | "fixture_only";
}

export interface ApprovalGrantModel {
  revocationId: string;
  sessionId: string;
  toolLabel: string;
  category: ApprovalCardCategory;
  callDigest: string;
  policyDigest: string;
  scopeLabel: string;
  createdAt: string;
  expiresAt: string;
  status: "active" | "revoked" | "expired";
  terminalReason?: "user_revoked" | "expired" | "session_closed" | "host_closed";
}

export interface ApprovalStateIssue {
  code:
    | "BINDING_MISMATCH"
    | "IDENTITY_CONFLICT"
    | "INVALID_TRANSITION"
    | "ORPHANED_RESOLUTION"
    | "PRESENTATION_MISMATCH"
    | "STALE_PROJECTION";
  approvalKey: string;
}

export interface ApprovalRendererState {
  cards: readonly ApprovalCardModel[];
  grants: readonly ApprovalGrantModel[];
  issues: readonly ApprovalStateIssue[];
  busy: boolean;
  lastObservedAt?: string;
  error?: string;
}
