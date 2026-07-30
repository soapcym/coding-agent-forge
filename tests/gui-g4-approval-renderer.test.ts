import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import {
  adaptCoreV1ApprovalEvents,
  applyApprovalCardProjection,
  createApprovalRendererState,
  renderApprovalCard,
  type ApprovalCardModel,
} from "../src/gui-approval/approval-card.js";
import { createFakeModelApprovalFixtures } from "../src/gui-approval/approval-fixtures.js";
import type { GuiEventEnvelope } from "../src/gui-prototype/core-contract.js";
import { serializeGuiViewForTest } from "../src/gui-prototype/view.js";

const requested: GuiEventEnvelope = {
  schemaVersion: 1,
  sessionId: "session-approval",
  runId: "run-approval",
  sequence: 0,
  timestamp: "2026-07-30T00:00:00.000Z",
  type: "approval_requested",
  step: 1,
  toolCallId: "tool-call-approval",
  toolName: "write_file",
  requestId: "approval-request",
  summary: "Host-only sensitive summary",
  reason: "approval_required",
};

const approved: GuiEventEnvelope = {
  schemaVersion: 1,
  sessionId: "session-approval",
  runId: "run-approval",
  sequence: 1,
  timestamp: "2026-07-30T00:00:01.000Z",
  type: "approval_resolved",
  step: 1,
  toolCallId: "tool-call-approval",
  toolName: "write_file",
  requestId: "approval-request",
  decision: "approved",
  reason: "approved",
};

describe("GUI G4 renderer-only approval presentation", () => {
  it("provides deterministic FakeModel fixtures for every explicit lifecycle state", () => {
    const first = createFakeModelApprovalFixtures();
    const second = createFakeModelApprovalFixtures();

    expect(second).toEqual(first);
    expect(first.every((fixture) => fixture.source === "FakeModel")).toBe(
      true,
    );
    expect(first.map((fixture) => fixture.card.state)).toEqual([
      "pending",
      "approved",
      "denied",
      "expired",
      "revoked",
    ]);
    expect(
      first.map((fixture) => fixture.card.category),
    ).toEqual(["write", "command", "command", "write", "command"]);
    expect(
      first.every(
        (fixture) =>
          fixture.card.source === "fake_model_core_v2_fixture" &&
          fixture.card.coreV2Gate === "fixture_only",
      ),
    ).toBe(true);
  });

  it("adapts current Core v1 requests display-only and withholds unavailable binding fields", () => {
    const state = adaptCoreV1ApprovalEvents([requested]);

    expect(state.issues).toEqual([]);
    expect(state.cards).toHaveLength(1);
    expect(state.cards[0]).toMatchObject({
      source: "core_v1_adapter",
      state: "pending",
      category: "write",
      toolLabel: "write_file",
      coreV2Gate: "unavailable",
      binding: {
        approvalId: "approval-request",
        toolCallId: "tool-call-approval",
        sessionId: "session-approval",
        runId: "run-approval",
        parameterDigest: { availability: "unavailable" },
      },
      expiresAt: { availability: "unavailable" },
      grantScope: { availability: "unavailable" },
    });

    const html = serializeGuiViewForTest(
      renderApprovalCard(state.cards[0]!),
    );
    expect(html).toContain("Approval Core v2 尚未接入");
    expect(html).not.toContain("Host-only sensitive summary");
    expect(html).not.toContain('data-action="');
    expect(html.match(/ disabled/g)).toHaveLength(2);
  });

  it("shows Core-approved and Core-denied facts without claiming execution", () => {
    const approvedState = adaptCoreV1ApprovalEvents([requested, approved]);
    const approvedHtml = serializeGuiViewForTest(
      renderApprovalCard(approvedState.cards[0]!),
    );
    expect(approvedState.cards[0]?.state).toBe("approved");
    expect(approvedHtml).toContain("Core 已批准");
    expect(approvedHtml).toContain("不表示工具已经执行");
    expect(approvedHtml).not.toContain("approval-actions");

    const deniedState = adaptCoreV1ApprovalEvents([
      requested,
      { ...approved, decision: "denied", reason: "user_denied" },
    ]);
    const deniedHtml = serializeGuiViewForTest(
      renderApprovalCard(deniedState.cards[0]!),
    );
    expect(deniedState.cards[0]?.state).toBe("denied");
    expect(deniedHtml).toContain("Core 已拒绝");
    expect(deniedHtml).not.toContain("approval-actions");
  });

  it("binds updates to the same approval identity and digest", () => {
    const pending = fixtureCard("pending");
    let state = applyApprovalCardProjection(
      createApprovalRendererState(),
      pending,
    );
    state = applyApprovalCardProjection(state, {
      ...pending,
      state: "approved",
    });
    expect(state.cards[0]?.state).toBe("approved");

    state = applyApprovalCardProjection(state, {
      ...pending,
      state: "revoked",
    });
    expect(state.cards[0]?.state).toBe("revoked");

    state = applyApprovalCardProjection(state, {
      ...pending,
      state: "pending",
    });
    expect(state.cards[0]?.state).toBe("revoked");
    expect(state.issues.at(-1)?.code).toBe("INVALID_TRANSITION");

    const digestConflict = applyApprovalCardProjection(
      applyApprovalCardProjection(
        createApprovalRendererState(),
        pending,
      ),
      {
        ...pending,
        state: "approved",
        binding: {
          ...pending.binding,
          parameterDigest: {
            availability: "available",
            value: "b".repeat(64),
          },
        },
      },
    );
    expect(digestConflict.cards[0]?.state).toBe("pending");
    expect(digestConflict.issues.at(-1)?.code).toBe(
      "BINDING_MISMATCH",
    );

    const v1Pending = adaptCoreV1ApprovalEvents([requested]).cards[0]!;
    let hydrated = applyApprovalCardProjection(
      createApprovalRendererState(),
      v1Pending,
    );
    hydrated = applyApprovalCardProjection(hydrated, {
      ...v1Pending,
      source: "fake_model_core_v2_fixture",
      state: "approved",
      binding: {
        ...v1Pending.binding,
        parameterDigest: {
          availability: "available",
          value: "c".repeat(64),
        },
      },
      expiresAt: {
        availability: "available",
        value: "2030-01-01T00:00:00.000Z",
      },
      grantScope: {
        availability: "available",
        value: "bounded fixture scope",
      },
      coreV2Gate: "fixture_only",
    });
    expect(
      hydrated.cards[0]?.binding.parameterDigest.availability,
    ).toBe("available");

    const downgrade = applyApprovalCardProjection(hydrated, {
      ...v1Pending,
      state: "revoked",
    });
    expect(downgrade.cards[0]?.state).toBe("approved");
    expect(downgrade.issues.at(-1)?.code).toBe("BINDING_MISMATCH");

    const presentationConflict = applyApprovalCardProjection(hydrated, {
      ...hydrated.cards[0]!,
      state: "revoked",
      expiresAt: {
        availability: "unavailable",
        placeholder: "removed",
      },
      grantScope: {
        availability: "unavailable",
        placeholder: "removed",
      },
      policyDisposition: "non_overridable_denial",
      policyLabel: "changed policy",
    });
    expect(presentationConflict.cards[0]?.state).toBe("approved");
    expect(presentationConflict.issues.at(-1)?.code).toBe(
      "PRESENTATION_MISMATCH",
    );
  });

  it("keeps policy denial non-overridable and every fixture control inert", () => {
    const fixtures = createFakeModelApprovalFixtures();
    const denied = fixtures.find(
      (fixture) => fixture.fixtureId === "command-policy-denied",
    )!;
    const deniedHtml = serializeGuiViewForTest(
      renderApprovalCard(denied.card),
    );

    expect(denied.card.policyDisposition).toBe(
      "non_overridable_denial",
    );
    expect(deniedHtml).toContain("不可由 renderer 绕过");
    expect(deniedHtml).not.toContain("approval-actions");

    for (const fixture of fixtures) {
      const html = serializeGuiViewForTest(
        renderApprovalCard(fixture.card),
      );
      expect(html).not.toContain('data-action="');
      expect(html).not.toContain('contenteditable="');
      expect(html).not.toContain("<form");
    }
  });

  it("makes hostile labels inert and never renders the Core v1 summary", () => {
    const hostileRequest: GuiEventEnvelope = {
      ...requested,
      toolName:
        'write_file\u061c\u200e\u200f\u202e</h3><img src=x onerror="boom">',
      summary:
        '<script>boom()</script> /Users/example/private Bearer secret-token',
      reason: "approval_required\u2028next-line",
    };
    const state = adaptCoreV1ApprovalEvents([hostileRequest]);
    const html = serializeGuiViewForTest(
      renderApprovalCard(state.cards[0]!),
    );

    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("/Users/example/private");
    expect(html).not.toContain("secret-token");
    expect(html).toContain("\\u202e");
    expect(html).toContain("\\u2028");
    expect(html).toContain("\\u061c");
    expect(html).toContain("\\u200e");
    expect(html).toContain("\\u200f");
    expect(html).toContain("&lt;/h3&gt;");
  });

  it("records orphaned and conflicting Core v1 resolution events", () => {
    const orphaned = adaptCoreV1ApprovalEvents([approved]);
    expect(orphaned.cards).toEqual([]);
    expect(orphaned.issues).toEqual([
      {
        code: "ORPHANED_RESOLUTION",
        approvalKey:
          "session-approval:run-approval:approval-request:tool-call-approval",
      },
    ]);

    const conflicting = adaptCoreV1ApprovalEvents([
      requested,
      { ...approved, toolName: "run_command" },
    ]);
    expect(conflicting.cards[0]?.state).toBe("pending");
    expect(conflicting.issues.at(-1)?.code).toBe("IDENTITY_CONFLICT");
  });

  it("renders terminal expired and revoked states as non-actionable Core facts", () => {
    const fixtures = createFakeModelApprovalFixtures();
    for (const state of ["expired", "revoked"] as const) {
      const fixture = fixtures.find(
        (candidate) => candidate.card.state === state,
      )!;
      const html = serializeGuiViewForTest(
        renderApprovalCard(fixture.card),
      );
      expect(html).toContain(`data-approval-state="${state}"`);
      expect(html).not.toContain("approval-actions");
      expect(html).toContain("不会发送审批回答");
    }
  });

  it("has no renderer authority, persistence, network, or Node capability", async () => {
    const sources = await Promise.all([
      readFile(
        new URL(
          "../src/gui-approval/approval-card.ts",
          import.meta.url,
        ),
        "utf8",
      ),
      readFile(
        new URL(
          "../src/gui-approval/approval-fixtures.ts",
          import.meta.url,
        ),
        "utf8",
      ),
      readFile(
        new URL(
          "../src/gui-approval/approval-state.ts",
          import.meta.url,
        ),
        "utf8",
      ),
      readFile(
        new URL(
          "../src/gui-approval/approval-types.ts",
          import.meta.url,
        ),
        "utf8",
      ),
    ]);
    const source = sources.join("\n");

    expect(source).not.toMatch(
      /\b(?:fetch|XMLHttpRequest|WebSocket|localStorage|sessionStorage|indexedDB)\b/u,
    );
    expect(source).not.toMatch(
      /(?:from|import)\s*["']node:|require\s*\(/u,
    );
    expect(source).not.toMatch(
      /\b(?:AgentLoop|ToolRegistry|ModelAdapter|ApprovalProvider)\b/u,
    );

    const serialized = JSON.stringify(createFakeModelApprovalFixtures());
    expect(serialized).not.toMatch(
      /"(?:path|cwd|toolInput|toolOutput|providerState|grantToken)"\s*:/u,
    );
  });
});

function fixtureCard(state: ApprovalCardModel["state"]): ApprovalCardModel {
  const fixture = createFakeModelApprovalFixtures()[0]!.card;
  return {
    ...fixture,
    state,
    binding: {
      ...fixture.binding,
      parameterDigest: {
        availability: "available",
        value: "a".repeat(64),
      },
    },
  };
}
