import type { UiNode } from "../gui-prototype/view.js";
import type {
  ApprovalCardCategory,
  ApprovalCardModel,
  ApprovalCardState,
  ApprovalCoreField,
} from "./approval-types.js";

export {
  adaptCoreV1ApprovalEvents,
  applyApprovalCardProjection,
  approvalCardKey,
  createApprovalRendererState,
  sanitizeApprovalLabel,
} from "./approval-state.js";
export {
  GUI_APPROVAL_CARD_LIMIT,
  GUI_APPROVAL_PRESENTATION_VERSION,
} from "./approval-types.js";
export type {
  ApprovalCardBinding,
  ApprovalCardCategory,
  ApprovalCardModel,
  ApprovalCardState,
  ApprovalCoreField,
  ApprovalRendererState,
  ApprovalStateIssue,
} from "./approval-types.js";

const stateLabels: Record<ApprovalCardState, string> = {
  pending: "等待 Core 决策",
  approved: "Core 已批准",
  denied: "Core 已拒绝",
  expired: "审批已过期",
  revoked: "授权已撤销",
};

const stateExplanations: Record<ApprovalCardState, string> = {
  pending: "工具仍在等待；renderer 没有授权能力。",
  approved: "这只表示 Core 记录的审批事实，不表示工具已经执行。",
  denied: "Core 未授权本次工具调用。",
  expired: "有效期已结束；旧选择不能再次使用。",
  revoked: "Core 已撤销先前授权；renderer 不保留可复用 token。",
};

export function renderApprovalCard(card: ApprovalCardModel): UiNode {
  const terminal = card.state !== "pending";
  const bindingDetails = [
    coreFieldLabel(
      "参数绑定",
      card.binding.parameterDigest,
      (value) => `digest ${value.slice(0, 12)}…`,
    ),
    coreFieldLabel("有效期", card.expiresAt, (value) => value),
    coreFieldLabel("授权范围", card.grantScope, (value) => value),
  ];

  return node("article", {
    attrs: {
      class: `event-card event-approval approval-state-${card.state}`,
      "data-system-card": "approval",
      "data-approval-state": card.state,
      "data-approval-source": card.source,
      "aria-label": `System approval · ${stateLabels[card.state]}`,
    },
    children: [
      node("div", {
        attrs: { class: "approval-heading" },
        children: [
          node("h3", {
            text: `System approval · ${stateLabels[card.state]}`,
          }),
          node("span", {
            attrs: {
              class: `approval-state-badge state-${card.state}`,
              role: "status",
            },
            text: card.state,
          }),
        ],
      }),
      node("p", {
        attrs: { class: "approval-tool-label" },
        text: `${categoryLabel(card.category)} · ${card.toolLabel}`,
      }),
      node("p", { text: card.summaryLabel }),
      node("p", {
        attrs: { class: "approval-risk" },
        text: card.riskLabel,
      }),
      node("div", {
        attrs: {
          class: "approval-binding",
          "aria-label": "Core-owned approval binding",
        },
        children: bindingDetails.map((text) =>
          node("p", { attrs: { class: "event-meta" }, text }),
        ),
      }),
      node("p", {
        attrs: {
          class:
            card.policyDisposition === "non_overridable_denial"
              ? "approval-policy policy-denial"
              : "approval-policy",
        },
        text: card.policyLabel,
      }),
      ...(!terminal &&
      card.policyDisposition !== "non_overridable_denial"
        ? [
            node("div", {
              attrs: {
                class: "approval-actions",
                "aria-label": "Approval Core v2 controls unavailable",
              },
              children: [
                disabledDecisionButton("仅允许一次"),
                disabledDecisionButton("拒绝"),
              ],
            }),
          ]
        : []),
      node("p", {
        attrs: { class: "event-meta approval-boundary" },
        text:
          card.coreV2Gate === "unavailable"
            ? `${stateExplanations[card.state]} Approval Core v2 尚未接入，所有决策控件保持禁用。`
            : `${stateExplanations[card.state]} 此卡片来自确定性 FakeModel 视觉夹具，不会发送审批回答。`,
      }),
    ],
  });
}

function coreFieldLabel(
  label: string,
  field: ApprovalCoreField<string>,
  available: (value: string) => string,
): string {
  return field.availability === "available"
    ? `${label} · ${available(field.value)}`
    : `${label} · 不可用（${field.placeholder}）`;
}

function categoryLabel(category: ApprovalCardCategory): string {
  switch (category) {
    case "write":
      return "受控写入";
    case "command":
      return "受控命令";
    case "other":
      return "其他工具";
  }
}

function disabledDecisionButton(text: string): UiNode {
  return node("button", {
    attrs: {
      type: "button",
      class: "secondary-button approval-decision",
      disabled: "",
      "aria-disabled": "true",
    },
    text,
  });
}

function node(
  tag: UiNode["tag"],
  options: Omit<UiNode, "tag"> = {},
): UiNode {
  return { tag, ...options };
}
