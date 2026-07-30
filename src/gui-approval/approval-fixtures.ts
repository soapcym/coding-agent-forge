import {
  GUI_APPROVAL_PRESENTATION_VERSION,
  type ApprovalCardModel,
  type ApprovalCardState,
} from "./approval-types.js";

const FIXTURE_DIGEST = "a".repeat(64);

export interface FakeModelApprovalFixture {
  fixtureId: string;
  source: "FakeModel";
  card: ApprovalCardModel;
}

export function createFakeModelApprovalFixtures(): FakeModelApprovalFixture[] {
  return [
    fixture(
      "write-pending",
      "pending",
      "write",
      "write_file",
      "受控写入请求正在等待 Core 决策。",
    ),
    fixture(
      "command-approved",
      "approved",
      "command",
      "run_command",
      "受控命令请求已由 Core 标记为批准；执行结果仍需等待事件流。",
    ),
    policyDeniedFixture(),
    fixture(
      "write-cancelled",
      "cancelled",
      "write",
      "apply_patch",
      "Core 已拒绝本次工具调用并提交精确匹配的 run 取消请求。",
    ),
    fixture(
      "write-expired",
      "expired",
      "write",
      "search_replace",
      "Core 报告审批已过期，旧选择不可复用。",
    ),
    fixture(
      "command-grant-revoked",
      "revoked",
      "command",
      "run_command",
      "Core 报告有限授权已撤销。",
    ),
  ];
}

function policyDeniedFixture(): FakeModelApprovalFixture {
  const denied = fixture(
    "command-policy-denied",
    "denied",
    "command",
    "run_command",
    "Core policy 已拒绝受控命令请求。",
  );
  return {
    ...denied,
    card: {
      ...denied.card,
      policyLabel: "Core policy denial · 不可由 renderer 绕过",
      policyDisposition: "non_overridable_denial",
    },
  };
}

function fixture(
  fixtureId: string,
  state: ApprovalCardState,
  category: ApprovalCardModel["category"],
  toolLabel: string,
  summaryLabel: string,
): FakeModelApprovalFixture {
  return {
    fixtureId,
    source: "FakeModel",
    card: {
      presentationVersion: GUI_APPROVAL_PRESENTATION_VERSION,
      source: "fake_model_core_v2_fixture",
      state,
      category,
      toolLabel,
      summaryLabel,
      riskLabel:
        "仅展示 Core 提供的安全摘要；renderer 不读取或解释敏感详情。",
      policyLabel: "Core policy projection · fixture",
      policyDisposition: "core_owned",
      binding: {
        approvalId: `approval-${fixtureId}`,
        toolCallId: `tool-call-${fixtureId}`,
        sessionId: "session-fake-model",
        runId: `run-${fixtureId}`,
        parameterDigest: {
          availability: "available",
          value: FIXTURE_DIGEST,
        },
        policyDigest: {
          availability: "available",
          value: "b".repeat(64),
        },
        requestExpiresAt: {
          availability: "available",
          value: "2030-01-01T00:00:00.000Z",
        },
      },
      expiresAt: {
        availability: "available",
        value: "2030-01-01T00:00:00.000Z",
      },
      grantScope: {
        availability: "available",
        value: "仅当前 session 的有界 Core 授权",
      },
      coreV2Gate: "fixture_only",
    },
  };
}
