import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  ApprovalCoreDecision,
  ApprovalCoreResponse,
  ApprovalCoreResponseData,
  ApprovalGuiSessionGrant,
  ApprovalGuiState,
} from "../src/approval/approval-contract.js";
import { APPROVAL_CORE_SCHEMA_VERSION } from "../src/approval/approval-contract.js";
import {
  applyApprovalCardProjection,
  applyApprovalGuiResolution,
  applyApprovalGuiStateProjection,
  approvalActionBinding,
  createApprovalRendererState,
  setApprovalBusy,
  setApprovalError,
  type ApprovalActionBinding,
  type ApprovalRendererState,
} from "../src/gui-approval/approval-card.js";
import {
  ApprovalTransportError,
  HttpGuiApprovalTransport,
  type ApprovalProjectBinding,
} from "../src/gui-approval/approval-transport.js";
import { approvalPanel } from "../src/gui-prototype/core-view.js";
import { serializeGuiViewForTest } from "../src/gui-prototype/view.js";

const project: ApprovalProjectBinding = {
  projectId: "project-browser",
  grantId: "grant-browser",
  sessionId: "session-browser",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GUI G4 deterministic browser approval concurrency", () => {
  it("keeps the newest concurrent inspect result when responses arrive out of order", async () => {
    const first = deferred<ApprovalGuiState>();
    const second = deferred<ApprovalGuiState>();
    const responses = [first, second];
    const fetchMock = vi.fn(
      async (_url: string, init?: RequestInit): Promise<Response> => {
        const body = requestBody(init);
        expect(body.command).toBe("inspect_gui_approval_state");
        const next = responses.shift();
        if (!next) {
          throw new Error("Unexpected inspect request.");
        }
        return successResponse(body.requestId, {
          kind: "gui_approval_state",
          state: await next.promise,
        });
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    const browser = new ApprovalBrowserHarness();
    browser.applyProjection(guiState("2026-07-30T00:01:00.000Z"));
    expect(browser.html()).toContain('data-action="approval-allow-once"');
    expect(browser.html()).toContain('data-action="approval-revoke-grant"');

    const olderRefresh = browser.refresh();
    const latestRefresh = browser.refresh();
    second.resolve(
      guiState("2026-07-30T00:06:00.000Z", {
        pending: [],
        grants: [guiGrant("revoked")],
      }),
    );
    await expect(latestRefresh).resolves.toBe("applied");

    first.resolve(guiState("2026-07-30T00:04:00.000Z"));
    await expect(olderRefresh).resolves.toBe("superseded");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(browser.state.cards[0]?.state).toBe("expired");
    expect(browser.state.grants[0]?.status).toBe("revoked");
    expect(browser.state.lastObservedAt).toBe(
      "2026-07-30T00:06:00.000Z",
    );
    expect(browser.html()).not.toContain('data-action="approval-allow-once"');
    expect(browser.html()).not.toContain('data-action="approval-revoke-grant"');
  });

  it.each([
    ["approval-deny", "deny", "denied", "Core 已拒绝"],
    ["approval-cancel", "cancel", "cancelled", "审批已取消"],
  ] as const)(
    "preserves the explicit %s terminal transition",
    async (action, decision, state, visibleLabel) => {
      const response = deferred<void>();
      const fetchMock = vi.fn(
        async (_url: string, init?: RequestInit): Promise<Response> => {
          const body = requestBody(init);
          expect(body.command).toBe(
            decision === "deny"
              ? "gui_deny_approval"
              : "gui_cancel_approval",
          );
          await response.promise;
          return resolutionResponse(body, decision);
        },
      );
      vi.stubGlobal("fetch", fetchMock);

      const browser = new ApprovalBrowserHarness();
      browser.applyProjection(guiState("2026-07-30T00:01:00.000Z"));

      const firstAction = browser.click(action);
      expect(browser.state.busy).toBe(true);
      expect(browser.html()).not.toContain(`data-action="${action}"`);

      response.resolve();
      await expect(firstAction).resolves.toBe(true);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(browser.state.cards[0]?.state).toBe(state);
      expect(browser.html()).toContain(visibleLabel);
      expect(browser.html()).not.toContain("approval-actions");
      expectNoExecutionCompletionClaim(browser.html());
    },
  );

  it("suppresses a duplicate action when a concurrent pending inspect preserves busy", async () => {
    const firstResponse = deferred<void>();
    const fetchMock = vi.fn(
      async (_url: string, init?: RequestInit): Promise<Response> => {
        const body = requestBody(init);
        expect(body.command).toBe("gui_allow_approval");
        await firstResponse.promise;
        return resolutionResponse(body, "allow_once");
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    const browser = new ApprovalBrowserHarness();
    browser.applyProjection(guiState("2026-07-30T00:01:00.000Z"));

    const firstAction = browser.click("approval-allow-once");
    expect(browser.state.busy).toBe(true);
    browser.applyProjection(guiState("2026-07-30T00:01:30.000Z"));
    expect(browser.state.busy).toBe(true);
    expect(browser.html()).not.toContain('data-action="approval-allow-once"');

    await expect(
      browser.click("approval-allow-once"),
    ).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    firstResponse.resolve();
    await expect(firstAction).resolves.toBe(true);

    expect(browser.state.cards[0]?.state).toBe("approved");
    expect(browser.state.error).toBeUndefined();
    expect(browser.html()).not.toContain("approval-actions");
    expectNoExecutionCompletionClaim(browser.html());
  });

  it("invalidates an older inspect when a decision begins and suppresses new refreshes", async () => {
    const inspectResponse = deferred<ApprovalGuiState>();
    const allowResponse = deferred<void>();
    const commands: string[] = [];
    const fetchMock = vi.fn(
      async (_url: string, init?: RequestInit): Promise<Response> => {
        const body = requestBody(init);
        commands.push(String(body.command));
        if (body.command === "inspect_gui_approval_state") {
          return successResponse(body.requestId, {
            kind: "gui_approval_state",
            state: await inspectResponse.promise,
          });
        }
        expect(body.command).toBe("gui_allow_approval");
        await allowResponse.promise;
        return resolutionResponse(body, "allow_once");
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    const browser = new ApprovalBrowserHarness();
    browser.applyProjection(guiState("2026-07-30T00:01:00.000Z"));
    const olderRefresh = browser.refresh();
    const action = browser.click("approval-allow-once");

    await expect(browser.refresh()).resolves.toBe("suppressed");
    inspectResponse.resolve(guiState("2026-07-30T00:01:30.000Z"));
    await expect(olderRefresh).resolves.toBe("superseded");
    expect(browser.state.busy).toBe(true);
    expect(browser.html()).not.toContain(
      'data-action="approval-allow-once"',
    );
    await expect(
      browser.click("approval-allow-once"),
    ).resolves.toBe(false);

    allowResponse.resolve();
    await expect(action).resolves.toBe(true);
    expect(commands).toEqual([
      "inspect_gui_approval_state",
      "gui_allow_approval",
    ]);
    expect(browser.state.cards[0]?.state).toBe("approved");
    expect(browser.state.busy).toBe(false);
    expectNoExecutionCompletionClaim(browser.html());
  });

  it("rejects an allow response whose binding became stale while the request was in flight", async () => {
    const response = deferred<void>();
    const fetchMock = vi.fn(
      async (_url: string, init?: RequestInit): Promise<Response> => {
        const body = requestBody(init);
        expect(body.command).toBe("gui_allow_approval");
        await response.promise;
        return resolutionResponse(body, "allow_once");
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    const browser = new ApprovalBrowserHarness();
    browser.applyProjection(guiState("2026-07-30T00:01:00.000Z"));
    const staleBinding = approvalActionBinding(browser.state.cards[0]!);
    expect(staleBinding).toBeDefined();

    const action = browser.click("approval-allow-once");
    browser.applyProjection(
      guiState("2026-07-30T00:02:00.000Z", {
        closed: true,
        pending: [],
        grants: [guiGrant("revoked")],
      }),
    );
    expect(browser.state.cards[0]?.state).toBe("withdrawn");
    expect(approvalActionBinding(browser.state.cards[0]!)).toBeUndefined();
    expect(browser.state.grants[0]?.status).toBe("revoked");

    response.resolve();
    await expect(action).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(browser.state.cards[0]?.state).toBe("withdrawn");
    expect(browser.state.issues.at(-1)?.code).toBe("BINDING_MISMATCH");
    expect(browser.html()).not.toContain("approval-actions");
    expectNoExecutionCompletionClaim(browser.html());
  });

  it("keeps every approval terminal presentation distinct from tool execution completion", () => {
    const pendingState = applyApprovalGuiStateProjection(
      createApprovalRendererState(),
      guiState("2026-07-30T00:01:00.000Z"),
    );
    const binding = approvalActionBinding(pendingState.cards[0]!)!;
    const approved = applyApprovalGuiResolution(
      pendingState,
      binding,
      "allow_once",
    );
    const denied = applyApprovalGuiResolution(
      pendingState,
      binding,
      "deny",
    );
    const cancelled = applyApprovalGuiResolution(
      pendingState,
      binding,
      "cancel",
    );
    const expired = applyApprovalGuiStateProjection(
      pendingState,
      guiState("2026-07-30T00:06:00.000Z", {
        pending: [],
        grants: [guiGrant("expired")],
      }),
    );
    const revoked = applyApprovalCardProjection(approved, {
      ...approved.cards[0]!,
      state: "revoked",
    });

    for (const state of [
      approved,
      denied,
      cancelled,
      expired,
      revoked,
    ]) {
      const html = serializeGuiViewForTest(approvalPanel(state));
      expect(html).not.toContain("approval-actions");
      expectNoExecutionCompletionClaim(html);
    }
    expect(
      serializeGuiViewForTest(approvalPanel(approved)),
    ).toContain("不表示工具已经执行");
  });
});

type BrowserAction =
  | "approval-allow-once"
  | "approval-allow-session"
  | "approval-deny"
  | "approval-cancel";

class ApprovalBrowserHarness {
  readonly transport = new HttpGuiApprovalTransport();
  state: ApprovalRendererState = createApprovalRendererState();
  private refreshGeneration = 0;

  applyProjection(projection: ApprovalGuiState): void {
    this.state = applyApprovalGuiStateProjection(this.state, projection);
  }

  async refresh(): Promise<"applied" | "superseded" | "suppressed"> {
    if (this.state.busy) {
      return "suppressed";
    }
    const generation = ++this.refreshGeneration;
    const current = this.state;
    const projection = await this.transport.inspect(project);
    if (generation !== this.refreshGeneration) {
      return "superseded";
    }
    this.state = applyApprovalGuiStateProjection(current, projection);
    return "applied";
  }

  async click(action: BrowserAction): Promise<boolean> {
    if (!this.html().includes(`data-action="${action}"`)) {
      return false;
    }
    const card = this.state.cards.find(
      (candidate) => approvalActionBinding(candidate) !== undefined,
    );
    const binding = card ? approvalActionBinding(card) : undefined;
    if (!binding) {
      return false;
    }
    this.refreshGeneration += 1;
    this.state = setApprovalBusy(this.state, true);
    try {
      const result = await resolveAction(
        this.transport,
        action,
        binding,
      );
      this.state = applyApprovalGuiResolution(
        this.state,
        binding,
        result.decision,
        result.grant,
      );
      return true;
    } catch (error) {
      this.state = setApprovalError(
        this.state,
        error instanceof ApprovalTransportError
          ? `${error.code}: ${error.message}`
          : "Approval Core action failed.",
      );
      return false;
    } finally {
      if (this.state.busy) {
        this.state = setApprovalBusy(this.state, false);
      }
    }
  }

  html(): string {
    return serializeGuiViewForTest(approvalPanel(this.state));
  }
}

async function resolveAction(
  transport: HttpGuiApprovalTransport,
  action: BrowserAction,
  binding: ApprovalActionBinding,
) {
  switch (action) {
    case "approval-allow-once":
      return transport.allow(project, binding, "once");
    case "approval-allow-session":
      return transport.allow(project, binding, "session");
    case "approval-deny":
      return transport.deny(project, binding);
    case "approval-cancel":
      return transport.cancel(project, binding);
  }
}

function guiState(
  observedAt: string,
  overrides: Partial<ApprovalGuiState> = {},
): ApprovalGuiState {
  return {
    sessionId: project.sessionId,
    closed: false,
    observedAt,
    pending: [guiPending()],
    grants: [guiGrant("active")],
    ...overrides,
  };
}

function guiPending() {
  return {
    approvalId: "approval-browser",
    sessionId: project.sessionId,
    runId: "run-browser",
    toolCallId: "tool-call-browser",
    toolName: "write_file",
    category: "write" as const,
    callDigest: "a".repeat(64),
    policyDigest: "b".repeat(64),
    requestedAt: "2026-07-30T00:00:00.000Z",
    expiresAt: "2026-07-30T00:05:00.000Z",
    choices: [
      "allow_once",
      "allow_session",
      "deny",
      "cancel",
    ] as const,
  };
}

function guiGrant(
  status: ApprovalGuiSessionGrant["status"],
): ApprovalGuiSessionGrant {
  return {
    revocationId: "revoke-browser",
    sessionId: project.sessionId,
    toolName: "write_file",
    category: "write",
    callDigest: "a".repeat(64),
    policyDigest: "b".repeat(64),
    scope: "exact_input",
    createdAt: "2026-07-30T00:00:00.000Z",
    expiresAt: "2026-07-30T00:05:00.000Z",
    status,
    ...(status === "revoked"
      ? { terminalReason: "user_revoked" as const }
      : status === "expired"
        ? { terminalReason: "expired" as const }
        : {}),
  };
}

function resolutionResponse(
  body: Record<string, unknown>,
  decision: ApprovalCoreDecision,
): Response {
  return successResponse(body.requestId, {
    kind: "gui_approval_resolved",
    projectId: project.projectId,
    grantId: project.grantId,
    sessionId: project.sessionId,
    approvalId: String(body.approvalId),
    runId: String(body.runId),
    toolCallId: String(body.toolCallId),
    callDigest: String(body.callDigest),
    policyDigest: String(body.policyDigest),
    requestExpiresAt: String(body.requestExpiresAt),
    decision,
  });
}

function successResponse(
  requestId: unknown,
  data: ApprovalCoreResponseData,
): Response {
  const body: ApprovalCoreResponse = {
    schemaVersion: APPROVAL_CORE_SCHEMA_VERSION,
    requestId: String(requestId),
    ok: true,
    data,
  };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function requestBody(init?: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

function expectNoExecutionCompletionClaim(html: string): void {
  expect(html).not.toMatch(
    /(?:执行完成|工具已执行|已成功执行|execution complete)/iu,
  );
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolver) => {
    resolve = resolver;
  });
  return { promise, resolve };
}
