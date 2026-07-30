import type { GuiEventEnvelope } from "../gui-prototype/core-contract.js";
import type {
  ApprovalCoreDecision,
  ApprovalGuiPendingRequest,
  ApprovalGuiSessionGrant,
  ApprovalGuiState,
} from "../approval/approval-contract.js";
import {
  GUI_APPROVAL_CARD_LIMIT,
  GUI_APPROVAL_PRESENTATION_VERSION,
  type ApprovalActionBinding,
  type ApprovalCardBinding,
  type ApprovalCardCategory,
  type ApprovalCardModel,
  type ApprovalCardState,
  type ApprovalCoreField,
  type ApprovalGrantModel,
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
  return { cards: [], grants: [], issues: [], busy: false };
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
      ...state,
      cards: [...state.cards, next].slice(
        -GUI_APPROVAL_CARD_LIMIT,
      ),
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
  return {
    ...state,
    cards,
  };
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

export function applyApprovalGuiStateProjection(
  state: ApprovalRendererState,
  projection: ApprovalGuiState,
): ApprovalRendererState {
  if (
    state.lastObservedAt !== undefined &&
    Date.parse(projection.observedAt) <
      Date.parse(state.lastObservedAt)
  ) {
    return appendIssue(state, {
      code: "STALE_PROJECTION",
      approvalKey: projection.sessionId,
    });
  }
  let next: ApprovalRendererState = {
    ...state,
    grants: projection.grants.map(guiGrantModel),
    busy: state.busy,
    lastObservedAt: projection.observedAt,
    error: undefined,
  };
  const pendingKeys = new Set<string>();
  for (const pending of projection.pending) {
    const card = guiPendingCard(pending);
    next = applyApprovalCardProjection(next, card);
    const key = approvalCardKey(card.binding);
    const accepted = next.cards.find(
      (candidate) => approvalCardKey(candidate.binding) === key,
    );
    const binding = accepted
      ? approvalActionBinding(accepted)
      : undefined;
    if (
      binding?.toolName === pending.toolName &&
      binding.callDigest === pending.callDigest &&
      binding.policyDigest === pending.policyDigest &&
      binding.requestExpiresAt === pending.expiresAt
    ) {
      pendingKeys.add(key);
    }
  }
  for (const card of next.cards) {
    if (
      card.source !== "core_v2_projection" ||
      card.state !== "pending" ||
      card.binding.sessionId !== projection.sessionId ||
      pendingKeys.has(approvalCardKey(card.binding))
    ) {
      continue;
    }
    next = applyApprovalCardProjection(next, {
      ...card,
      state:
        card.expiresAt.availability === "available" &&
        Date.parse(card.expiresAt.value) <=
          Date.parse(projection.observedAt)
          ? "expired"
          : "withdrawn",
    });
  }
  return next;
}

export function approvalActionBinding(
  card: ApprovalCardModel,
): ApprovalActionBinding | undefined {
  const callDigest = card.binding.parameterDigest;
  const policyDigest = card.binding.policyDigest;
  const requestExpiresAt = card.binding.requestExpiresAt;
  if (
    card.source !== "core_v2_projection" ||
    card.coreV2Gate !== "active" ||
    card.state !== "pending" ||
    card.policyDisposition !== "core_owned" ||
    callDigest.availability !== "available" ||
    policyDigest.availability !== "available" ||
    requestExpiresAt.availability !== "available"
  ) {
    return undefined;
  }
  return {
    approvalId: card.binding.approvalId,
    sessionId: card.binding.sessionId,
    runId: card.binding.runId,
    toolCallId: card.binding.toolCallId,
    toolName: card.toolLabel,
    callDigest: callDigest.value,
    policyDigest: policyDigest.value,
    requestExpiresAt: requestExpiresAt.value,
  };
}

export function applyApprovalGuiResolution(
  state: ApprovalRendererState,
  binding: ApprovalActionBinding,
  decision: ApprovalCoreDecision,
  grant?: ApprovalGuiSessionGrant,
): ApprovalRendererState {
  const key = [
    binding.sessionId,
    binding.runId,
    binding.approvalId,
    binding.toolCallId,
  ].join(":");
  const index = state.cards.findIndex(
    (card) => approvalCardKey(card.binding) === key,
  );
  if (index < 0) {
    return appendIssue(state, {
      code: "ORPHANED_RESOLUTION",
      approvalKey: key,
    });
  }
  const current = state.cards[index]!;
  const currentBinding = approvalActionBinding(current);
  if (
    !currentBinding ||
    currentBinding.toolName !== binding.toolName ||
    currentBinding.callDigest !== binding.callDigest ||
    currentBinding.policyDigest !== binding.policyDigest ||
    currentBinding.requestExpiresAt !== binding.requestExpiresAt
  ) {
    return appendIssue(state, {
      code: "BINDING_MISMATCH",
      approvalKey: key,
    });
  }
  const cards = [...state.cards];
  cards[index] = {
    ...current,
    state:
      decision === "allow_once" || decision === "allow_session"
        ? "approved"
        : decision === "cancel"
          ? "cancelled"
          : "denied",
  };
  return {
    ...state,
    cards,
    grants: grant
      ? upsertGrant(state.grants, guiGrantModel(grant))
      : state.grants,
    busy: false,
    error: undefined,
  };
}

export function applyApprovalGuiGrantRevoked(
  state: ApprovalRendererState,
  grant: ApprovalGuiSessionGrant,
): ApprovalRendererState {
  return {
    ...state,
    grants: upsertGrant(state.grants, guiGrantModel(grant)),
    busy: false,
    error: undefined,
  };
}

export function setApprovalBusy(
  state: ApprovalRendererState,
  busy: boolean,
): ApprovalRendererState {
  return { ...state, busy };
}

export function setApprovalError(
  state: ApprovalRendererState,
  error: string,
): ApprovalRendererState {
  return {
    ...state,
    busy: false,
    error: sanitizeApprovalLabel(error),
  };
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

function guiPendingCard(
  pending: ApprovalGuiPendingRequest,
): ApprovalCardModel {
  const summaryLabel =
    pending.category === "write"
      ? "Core 请求一次受控写入审批；路径和原始参数未进入 renderer。"
      : pending.category === "command"
        ? "Core 请求一次结构化受控命令审批；argv、cwd 和原始参数未进入 renderer。"
        : "Core 请求一次受控工具审批；原始参数未进入 renderer。";
  return sanitizeCard({
    presentationVersion: GUI_APPROVAL_PRESENTATION_VERSION,
    source: "core_v2_projection",
    state: "pending",
    category: pending.category,
    toolLabel: pending.toolName,
    summaryLabel,
    riskLabel:
      "允许只授权当前精确输入；工具内部 policy、protected-path 与 schema 检查仍会再次执行。",
    policyLabel:
      "Core policy digest 已绑定；static deny 不会生成可绕过控件。",
    policyDisposition: "core_owned",
    binding: {
      approvalId: pending.approvalId,
      toolCallId: pending.toolCallId,
      sessionId: pending.sessionId,
      runId: pending.runId,
      parameterDigest: {
        availability: "available",
        value: pending.callDigest,
      },
      policyDigest: {
        availability: "available",
        value: pending.policyDigest,
      },
      requestExpiresAt: {
        availability: "available",
        value: pending.expiresAt,
      },
    },
    expiresAt: {
      availability: "available",
      value: pending.expiresAt,
    },
    grantScope: {
      availability: "available",
      value: "仅本次，或同 session/同工具/同精确输入的 5 分钟授权",
    },
    coreV2Gate: "active",
  });
}

function guiGrantModel(
  grant: ApprovalGuiSessionGrant,
): ApprovalGrantModel {
  return {
    revocationId: grant.revocationId,
    sessionId: grant.sessionId,
    toolLabel: sanitizeApprovalLabel(grant.toolName),
    category: grant.category,
    callDigest: grant.callDigest,
    policyDigest: grant.policyDigest,
    scopeLabel: "同 session / 同工具 / 同精确输入与 policy",
    createdAt: grant.createdAt,
    expiresAt: grant.expiresAt,
    status: grant.status,
    ...(grant.terminalReason
      ? { terminalReason: grant.terminalReason }
      : {}),
  };
}

function upsertGrant(
  grants: readonly ApprovalGrantModel[],
  incoming: ApprovalGrantModel,
): ApprovalGrantModel[] {
  const index = grants.findIndex(
    (grant) => grant.revocationId === incoming.revocationId,
  );
  if (index < 0) {
    return [...grants, incoming].slice(-GUI_APPROVAL_CARD_LIMIT);
  }
  const next = [...grants];
  next[index] = incoming;
  return next;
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
      policyDigest: unavailableField("等待 Approval Core v2"),
      requestExpiresAt: unavailableField("等待 Approval Core v2"),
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
      policyDigest: unavailableField("等待 Approval Core v2"),
      requestExpiresAt: unavailableField("等待 Approval Core v2"),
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
      policyDigest: sanitizeCoreField(card.binding.policyDigest),
      requestExpiresAt: sanitizeCoreField(
        card.binding.requestExpiresAt,
      ),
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
  return (
    coreFieldCompatible(
      current.binding.parameterDigest,
      incoming.binding.parameterDigest,
    ) &&
    coreFieldCompatible(
      current.binding.policyDigest,
      incoming.binding.policyDigest,
    ) &&
    coreFieldCompatible(
      current.binding.requestExpiresAt,
      incoming.binding.requestExpiresAt,
    )
  );
}

function presentationCompatible(
  current: ApprovalCardModel,
  incoming: ApprovalCardModel,
): boolean {
  const isV2FixtureUpgrade =
    current.source === "core_v1_adapter" &&
    current.coreV2Gate === "unavailable" &&
    ((incoming.source === "fake_model_core_v2_fixture" &&
      incoming.coreV2Gate === "fixture_only") ||
      (incoming.source === "core_v2_projection" &&
        incoming.coreV2Gate === "active"));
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
    ...state,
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
