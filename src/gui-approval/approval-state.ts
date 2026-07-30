import type { GuiEventEnvelope } from "../gui-prototype/core-contract.js";
import {
  GUI_APPROVAL_CARD_LIMIT,
  GUI_APPROVAL_PRESENTATION_VERSION,
  type ApprovalCardBinding,
  type ApprovalCardCategory,
  type ApprovalCardModel,
  type ApprovalCardState,
  type ApprovalCoreField,
  type ApprovalRendererState,
  type ApprovalStateIssue,
} from "./approval-types.js";

const GUI_APPROVAL_ISSUE_LIMIT = 20;
const GUI_APPROVAL_LABEL_BYTES = 1_024;

type ApprovalRequestedEvent = Extract<
  GuiEventEnvelope,
  { type: "approval_requested" }
>;
type ApprovalResolvedEvent = Extract<
  GuiEventEnvelope,
  { type: "approval_resolved" }
>;

export function createApprovalRendererState(): ApprovalRendererState {
  return { cards: [], issues: [] };
}

export function approvalCardKey(binding: ApprovalCardBinding): string {
  return [
    binding.sessionId,
    binding.runId,
    binding.approvalId,
    binding.toolCallId,
  ].join(":");
}

export function applyApprovalCardProjection(
  state: ApprovalRendererState,
  incoming: ApprovalCardModel,
): ApprovalRendererState {
  const next = sanitizeCard(incoming);
  const key = approvalCardKey(next.binding);
  const index = state.cards.findIndex(
    (card) => approvalCardKey(card.binding) === key,
  );
  if (index < 0) {
    return {
      cards: [...state.cards, next].slice(
        -GUI_APPROVAL_CARD_LIMIT,
      ),
      issues: state.issues,
    };
  }

  const current = state.cards[index]!;
  if (
    current.category !== next.category ||
    current.toolLabel !== next.toolLabel
  ) {
    return appendIssue(state, {
      code: "IDENTITY_CONFLICT",
      approvalKey: key,
    });
  }
  if (!digestCompatible(current, next)) {
    return appendIssue(state, {
      code: "BINDING_MISMATCH",
      approvalKey: key,
    });
  }
  if (!presentationCompatible(current, next)) {
    return appendIssue(state, {
      code: "PRESENTATION_MISMATCH",
      approvalKey: key,
    });
  }
  if (!transitionAllowed(current.state, next.state)) {
    return appendIssue(state, {
      code: "INVALID_TRANSITION",
      approvalKey: key,
    });
  }

  const cards = [...state.cards];
  cards[index] = next;
  return { cards, issues: state.issues };
}

export function adaptCoreV1ApprovalEvents(
  events: readonly GuiEventEnvelope[],
): ApprovalRendererState {
  let state = createApprovalRendererState();
  for (const event of events) {
    if (event.type === "approval_requested") {
      state = applyApprovalCardProjection(
        state,
        coreV1RequestCard(event),
      );
    } else if (event.type === "approval_resolved") {
      state = applyCoreV1Resolution(state, event);
    }
  }
  return state;
}

export function sanitizeApprovalLabel(value: string): string {
  const controlsVisible = value.replace(
    /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu,
    (character) =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  const redacted = controlsVisible
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "[REDACTED]")
    .replace(
      /\b(api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|password|secret)\s*[:=]\s*["']?[^"'\s,;]+["']?/giu,
      "$1: [REDACTED]",
    );
  return truncateUtf8(redacted, GUI_APPROVAL_LABEL_BYTES);
}

function coreV1RequestCard(event: ApprovalRequestedEvent): ApprovalCardModel {
  return sanitizeCard({
    presentationVersion: GUI_APPROVAL_PRESENTATION_VERSION,
    source: "core_v1_adapter",
    state: "pending",
    category: categoryForTool(event.toolName),
    toolLabel: event.toolName,
    summaryLabel:
      "Core v1 已报告一次审批请求；敏感详情未进入此 renderer 卡片。",
    riskLabel:
      "风险等级与结构化参数尚无 Approval Core v2 安全投影，renderer 不自行推断。",
    policyLabel: `Core reason · ${event.reason}`,
    policyDisposition: "core_owned",
    binding: {
      approvalId: event.requestId,
      toolCallId: event.toolCallId,
      sessionId: event.sessionId,
      runId: event.runId,
      parameterDigest: unavailableField("等待 Approval Core v2"),
    },
    expiresAt: unavailableField("等待 Approval Core v2"),
    grantScope: unavailableField("等待 Approval Core v2"),
    coreV2Gate: "unavailable",
  });
}

function applyCoreV1Resolution(
  state: ApprovalRendererState,
  event: ApprovalResolvedEvent,
): ApprovalRendererState {
  const key = approvalCardKey({
    approvalId: event.requestId,
    toolCallId: event.toolCallId,
    sessionId: event.sessionId,
    runId: event.runId,
    parameterDigest: unavailableField("等待 Approval Core v2"),
  });
  const current = state.cards.find(
    (card) => approvalCardKey(card.binding) === key,
  );
  if (!current) {
    return appendIssue(state, {
      code: "ORPHANED_RESOLUTION",
      approvalKey: key,
    });
  }
  if (current.toolLabel !== sanitizeApprovalLabel(event.toolName)) {
    return appendIssue(state, {
      code: "IDENTITY_CONFLICT",
      approvalKey: key,
    });
  }
  return applyApprovalCardProjection(state, {
    ...current,
    state: event.decision === "approved" ? "approved" : "denied",
  });
}

function sanitizeCard(card: ApprovalCardModel): ApprovalCardModel {
  return {
    ...card,
    toolLabel: sanitizeApprovalLabel(card.toolLabel),
    summaryLabel: sanitizeApprovalLabel(card.summaryLabel),
    riskLabel: sanitizeApprovalLabel(card.riskLabel),
    policyLabel: sanitizeApprovalLabel(card.policyLabel),
    binding: {
      ...card.binding,
      approvalId: sanitizeApprovalLabel(card.binding.approvalId),
      toolCallId: sanitizeApprovalLabel(card.binding.toolCallId),
      sessionId: sanitizeApprovalLabel(card.binding.sessionId),
      runId: sanitizeApprovalLabel(card.binding.runId),
      parameterDigest: sanitizeCoreField(card.binding.parameterDigest),
    },
    expiresAt: sanitizeCoreField(card.expiresAt),
    grantScope: sanitizeCoreField(card.grantScope),
  };
}

function sanitizeCoreField(
  field: ApprovalCoreField<string>,
): ApprovalCoreField<string> {
  return field.availability === "available"
    ? { availability: "available", value: sanitizeApprovalLabel(field.value) }
    : {
        availability: "unavailable",
        placeholder: sanitizeApprovalLabel(field.placeholder),
      };
}

function unavailableField(
  placeholder: string,
): ApprovalCoreField<string> {
  return { availability: "unavailable", placeholder };
}

function digestCompatible(
  current: ApprovalCardModel,
  incoming: ApprovalCardModel,
): boolean {
  const left = current.binding.parameterDigest;
  const right = incoming.binding.parameterDigest;
  if (left.availability === "unavailable") {
    return true;
  }
  return (
    right.availability === "available" &&
    left.value === right.value
  );
}

function presentationCompatible(
  current: ApprovalCardModel,
  incoming: ApprovalCardModel,
): boolean {
  const isV2FixtureUpgrade =
    current.source === "core_v1_adapter" &&
    current.coreV2Gate === "unavailable" &&
    incoming.source === "fake_model_core_v2_fixture" &&
    incoming.coreV2Gate === "fixture_only";
  const samePresentation =
    current.source === incoming.source &&
    current.coreV2Gate === incoming.coreV2Gate &&
    current.summaryLabel === incoming.summaryLabel &&
    current.riskLabel === incoming.riskLabel &&
    current.policyLabel === incoming.policyLabel &&
    current.policyDisposition === incoming.policyDisposition;
  return (
    (isV2FixtureUpgrade || samePresentation) &&
    coreFieldCompatible(current.expiresAt, incoming.expiresAt) &&
    coreFieldCompatible(current.grantScope, incoming.grantScope)
  );
}

function coreFieldCompatible(
  current: ApprovalCoreField<string>,
  incoming: ApprovalCoreField<string>,
): boolean {
  if (current.availability === "available") {
    return (
      incoming.availability === "available" &&
      current.value === incoming.value
    );
  }
  return (
    incoming.availability === "available" ||
    current.placeholder === incoming.placeholder
  );
}

function transitionAllowed(
  current: ApprovalCardState,
  incoming: ApprovalCardState,
): boolean {
  if (current === incoming) {
    return true;
  }
  if (current === "pending") {
    return true;
  }
  return (
    current === "approved" &&
    (incoming === "expired" || incoming === "revoked")
  );
}

function appendIssue(
  state: ApprovalRendererState,
  issue: ApprovalStateIssue,
): ApprovalRendererState {
  return {
    cards: state.cards,
    issues: [...state.issues, issue].slice(-GUI_APPROVAL_ISSUE_LIMIT),
  };
}

function categoryForTool(toolName: string): ApprovalCardCategory {
  if (
    toolName === "apply_patch" ||
    toolName === "search_replace" ||
    toolName === "write_file"
  ) {
    return "write";
  }
  return toolName === "run_command" ? "command" : "other";
}

function truncateUtf8(value: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(value).byteLength <= maxBytes) {
    return value;
  }
  let output = "";
  for (const character of value) {
    if (encoder.encode(output + character).byteLength > maxBytes) {
      break;
    }
    output += character;
  }
  return output;
}
