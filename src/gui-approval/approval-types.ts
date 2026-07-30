export const GUI_APPROVAL_PRESENTATION_VERSION = 1 as const;
export const GUI_APPROVAL_CARD_LIMIT = 100;

export type ApprovalCardState =
  | "pending"
  | "approved"
  | "denied"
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
}

export interface ApprovalCardModel {
  presentationVersion: typeof GUI_APPROVAL_PRESENTATION_VERSION;
  source: "core_v1_adapter" | "fake_model_core_v2_fixture";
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
  coreV2Gate: "unavailable" | "fixture_only";
}

export interface ApprovalStateIssue {
  code:
    | "BINDING_MISMATCH"
    | "IDENTITY_CONFLICT"
    | "INVALID_TRANSITION"
    | "ORPHANED_RESOLUTION"
    | "PRESENTATION_MISMATCH";
  approvalKey: string;
}

export interface ApprovalRendererState {
  cards: readonly ApprovalCardModel[];
  issues: readonly ApprovalStateIssue[];
}
