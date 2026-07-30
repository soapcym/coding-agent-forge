import { afterEach, describe, expect, it, vi } from "vitest";

import {
  APPROVAL_CORE_SCHEMA_VERSION,
  type ApprovalCoreResponse,
} from "../src/approval/approval-contract.js";
import {
  ApprovalTransportError,
  HttpGuiApprovalTransport,
} from "../src/gui-approval/approval-transport.js";
import type { ApprovalActionBinding } from "../src/gui-approval/approval-types.js";

const project = {
  projectId: "project-safe",
  grantId: "grant-safe",
  sessionId: "session-safe",
};
const approval: ApprovalActionBinding = {
  approvalId: "approval-safe",
  sessionId: "session-safe",
  runId: "run-safe",
  toolCallId: "tool-safe",
  toolName: "write_file",
  callDigest: "a".repeat(64),
  policyDigest: "b".repeat(64),
  requestExpiresAt: "2026-07-30T00:05:00.000Z",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GUI G4 constrained Approval Core transport", () => {
  it("uses only the fixed same-origin endpoint and sends an exact-bound allow command", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("/api/approval");
      expect(init).toMatchObject({
        method: "POST",
        credentials: "same-origin",
      });
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).toEqual({
        schemaVersion: APPROVAL_CORE_SCHEMA_VERSION,
        requestId: expect.stringMatching(/^approval-request-/u),
        ...project,
        command: "gui_allow_approval",
        approvalId: approval.approvalId,
        runId: approval.runId,
        toolCallId: approval.toolCallId,
        callDigest: approval.callDigest,
        policyDigest: approval.policyDigest,
        requestExpiresAt: approval.requestExpiresAt,
        allowMode: "once",
      });
      expect(JSON.stringify(body)).not.toMatch(
        /(?:path|cwd|toolInput|toolOutput|providerState|grantToken)/u,
      );
      return jsonResponse({
        schemaVersion: APPROVAL_CORE_SCHEMA_VERSION,
        requestId: String(body.requestId),
        ok: true,
        data: {
          kind: "gui_approval_resolved",
          projectId: project.projectId,
          grantId: project.grantId,
          sessionId: project.sessionId,
          approvalId: approval.approvalId,
          runId: approval.runId,
          toolCallId: approval.toolCallId,
          callDigest: approval.callDigest,
          policyDigest: approval.policyDigest,
          requestExpiresAt: approval.requestExpiresAt,
          decision: "allow_once",
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      new HttpGuiApprovalTransport().allow(
        project,
        approval,
        "once",
      ),
    ).resolves.toEqual({
      approvalId: approval.approvalId,
      decision: "allow_once",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects mismatched and extra-field responses before updating renderer state", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({
        schemaVersion: APPROVAL_CORE_SCHEMA_VERSION,
        requestId: String(body.requestId),
        ok: true,
        data: {
          kind: "gui_approval_resolved",
          projectId: project.projectId,
          grantId: project.grantId,
          sessionId: project.sessionId,
          approvalId: "approval-forged",
          runId: approval.runId,
          toolCallId: approval.toolCallId,
          callDigest: approval.callDigest,
          policyDigest: approval.policyDigest,
          requestExpiresAt: approval.requestExpiresAt,
          decision: "deny",
        },
      });
    }));
    await expect(
      new HttpGuiApprovalTransport().deny(project, approval),
    ).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });

    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({
        schemaVersion: APPROVAL_CORE_SCHEMA_VERSION,
        requestId: String(body.requestId),
        ok: true,
        data: {
          kind: "gui_approval_state",
          state: {
            sessionId: project.sessionId,
            closed: false,
            observedAt: "2026-07-30T00:00:00.000Z",
            pending: [],
            grants: [],
            path: "/must-not-cross",
          },
        },
      });
    }));
    await expect(
      new HttpGuiApprovalTransport().inspect(project),
    ).rejects.toMatchObject({
      code: "UNKNOWN_SCHEMA",
    });
  });

  it("rejects semantically stale, mislabeled, and expired-active projections", async () => {
    const pending = {
      approvalId: approval.approvalId,
      sessionId: project.sessionId,
      runId: approval.runId,
      toolCallId: approval.toolCallId,
      toolName: approval.toolName,
      category: "write",
      callDigest: approval.callDigest,
      policyDigest: approval.policyDigest,
      requestedAt: "2026-07-30T00:00:00.000Z",
      expiresAt: approval.requestExpiresAt,
      choices: ["allow_once", "allow_session", "deny", "cancel"],
    };
    const responses = [
      {
        observedAt: approval.requestExpiresAt,
        pending: [pending],
        grants: [],
      },
      {
        observedAt: "2026-07-30T00:01:00.000Z",
        pending: [{ ...pending, category: "command" }],
        grants: [],
      },
      {
        observedAt: "2026-07-30T00:06:00.000Z",
        pending: [],
        grants: [
          {
            revocationId: "revoke-only",
            sessionId: project.sessionId,
            toolName: "write_file",
            category: "write",
            callDigest: approval.callDigest,
            policyDigest: approval.policyDigest,
            scope: "exact_input",
            createdAt: "2026-07-30T00:00:00.000Z",
            expiresAt: "2026-07-30T00:05:00.000Z",
            status: "active",
          },
        ],
      },
    ];

    for (const state of responses) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          const body = JSON.parse(
            String(init?.body),
          ) as Record<string, unknown>;
          return jsonResponse({
            schemaVersion: APPROVAL_CORE_SCHEMA_VERSION,
            requestId: String(body.requestId),
            ok: true,
            data: {
              kind: "gui_approval_state",
              state: {
                sessionId: project.sessionId,
                closed: false,
                ...state,
              },
            },
          });
        }),
      );
      await expect(
        new HttpGuiApprovalTransport().inspect(project),
      ).rejects.toMatchObject({ code: "UNKNOWN_SCHEMA" });
    }
  });
});

function jsonResponse(body: ApprovalCoreResponse | unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}
