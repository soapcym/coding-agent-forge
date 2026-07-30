import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { AgentLoop } from "../src/agent/agent-loop.js";
import {
  APPROVAL_CORE_LIMITS,
  APPROVAL_CORE_SCHEMA_VERSION,
  ApprovalContractDecodeError,
  decodeApprovalCoreCommand,
  decodeApprovalCoreResponse,
  type ApprovalCoreCommand,
  type ApprovalCoreDecision,
  type ApprovalCorePendingRequest,
} from "../src/approval/approval-contract.js";
import {
  SessionApprovalError,
  SessionApprovalManager,
} from "../src/approval/session-grants.js";
import type {
  ModelAdapter,
  ModelCallOptions,
} from "../src/models/model.js";
import { FakeModel } from "../src/models/fake-model.js";
import type { ModelResponse } from "../src/core/types.js";
import {
  GUI_CORE_SCHEMA_VERSION,
  type GuiCoreCommand,
} from "../src/gui-prototype/core-contract.js";
import { FixedDirectoryPicker } from "../src/gui-host/directory-picker.js";
import { startLocalGuiHttpServer } from "../src/gui-host/http-server.js";
import {
  createGrantValidatedTools,
  LocalGuiCoreHost,
  type GuiSessionFactory,
} from "../src/gui-host/local-core-host.js";
import { ProjectGrantStore } from "../src/gui-host/project-grants.js";
import { AgentSession } from "../src/session/agent-session.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import type { Tool, ToolContext } from "../src/tools/tool.js";
import { ToolExecutionError } from "../src/tools/tool-error.js";
import { InMemoryTrajectorySink } from "../src/trajectory/trajectory.js";

const SESSION_ID = "session-approval";
const RUN_ID = "run-approval";
const TOOL_CALL_ID = "tool-1-1";
const FIVE_MINUTES =
  APPROVAL_CORE_LIMITS.allowedGrantDurationsMs[0];

function askTool(
  execute: Tool["execute"] = vi.fn(
    async (input: unknown, _context: ToolContext) => ({
      output: JSON.stringify(input),
    }),
  ),
  reason = "workspace_write",
): Tool {
  return {
    definition: {
      name: "write_fixture",
      description: "Test-only exact write.",
      inputSchema: { type: "object" },
    },
    executionMode: "serial",
    permission: {
      mode: "ask",
      reason,
      summarize(input) {
        return `write ${String((input as { path?: unknown }).path)}`;
      },
    },
    execute,
  };
}

function approvalContext(
  manager: SessionApprovalManager,
  runId = RUN_ID,
  sessionGrantMode: "eligible" | "fresh_only" = "eligible",
) {
  return {
    cwd: process.cwd(),
    approvalCallback: manager.callback,
    approvalAuthorizationValidator: manager.validateAuthorization,
    approvalTimeoutMs: 5_000,
    approvalBinding: {
      schemaVersion: 2 as const,
      sessionId: SESSION_ID,
      runId,
      sessionGrantMode,
      toolCallIds: [TOOL_CALL_ID],
    },
  };
}

function resolveCommand(
  pending: ApprovalCorePendingRequest,
  decision: ApprovalCoreDecision,
): Extract<ApprovalCoreCommand, { command: "resolve_approval" }> {
  return {
    schemaVersion: APPROVAL_CORE_SCHEMA_VERSION,
    requestId: `resolve-${pending.approvalId}`,
    projectId: "project-approval",
    grantId: "project-grant",
    sessionId: pending.sessionId,
    command: "resolve_approval",
    approvalId: pending.approvalId,
    runId: pending.runId,
    toolCallId: pending.toolCallId,
    callDigest: pending.callDigest,
    policyDigest: pending.policyDigest,
    requestExpiresAt: pending.expiresAt,
    decision,
    ...(decision === "allow_session"
      ? { grantDurationMs: FIVE_MINUTES }
      : {}),
  };
}

async function waitForPending(
  manager: SessionApprovalManager,
): Promise<ApprovalCorePendingRequest> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const pending = manager.snapshot().pending[0];
    if (pending) {
      return pending;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("Timed out waiting for Approval Core request.");
}

describe("Approval Core v2 contract", () => {
  it("strictly versions and binds inspection, decisions, duration, and close", () => {
    const inspect = {
      schemaVersion: APPROVAL_CORE_SCHEMA_VERSION,
      requestId: "inspect",
      projectId: "project",
      grantId: "grant",
      sessionId: "session",
      command: "inspect_approval_state",
    };
    expect(decodeApprovalCoreCommand(inspect)).toEqual(inspect);
    expect(() =>
      decodeApprovalCoreCommand({
        ...inspect,
        schemaVersion: 1,
      }),
    ).toThrowError(
      expect.objectContaining<Partial<ApprovalContractDecodeError>>({
        code: "UNKNOWN_SCHEMA",
      }),
    );
    expect(() =>
      decodeApprovalCoreCommand({
        ...inspect,
        path: "/renderer-must-not-send-paths",
      }),
    ).toThrowError(
      expect.objectContaining<Partial<ApprovalContractDecodeError>>({
        code: "INVALID_REQUEST",
      }),
    );

    const pending: ApprovalCorePendingRequest = {
      approvalId: "approval",
      sessionId: "session",
      runId: "run",
      toolCallId: "tool-1-1",
      toolName: "write_fixture",
      callDigest: "a".repeat(64),
      policyDigest: "b".repeat(64),
      summary: "write one.txt",
      reason: "workspace_write",
      requestedAt: "2026-07-30T00:00:00.000Z",
      expiresAt: "2026-07-30T00:05:00.000Z",
      choices: ["allow_once", "allow_session", "deny", "cancel"],
    };
    expect(() =>
      decodeApprovalCoreCommand({
        ...resolveCommand(pending, "allow_session"),
        grantDurationMs: 60_000,
      }),
    ).toThrowError(/invalid|extra/u);
    expect(() =>
      decodeApprovalCoreCommand({
        ...resolveCommand(pending, "allow_once"),
        grantDurationMs: FIVE_MINUTES,
      }),
    ).toThrowError(/invalid|extra/u);
    const guiAllow = {
      schemaVersion: APPROVAL_CORE_SCHEMA_VERSION,
      requestId: "gui-allow",
      projectId: "project",
      grantId: "grant",
      sessionId: "session",
      command: "gui_allow_approval",
      approvalId: pending.approvalId,
      runId: pending.runId,
      toolCallId: pending.toolCallId,
      callDigest: pending.callDigest,
      policyDigest: pending.policyDigest,
      requestExpiresAt: pending.expiresAt,
      allowMode: "once",
    };
    expect(decodeApprovalCoreCommand(guiAllow)).toEqual(guiAllow);
    expect(() =>
      decodeApprovalCoreCommand({
        ...guiAllow,
        allowMode: "session",
        grantDurationMs:
          APPROVAL_CORE_LIMITS.allowedGrantDurationsMs[2],
      }),
    ).toThrowError(/invalid|extra/u);
    expect(() =>
      decodeApprovalCoreCommand({
        ...guiAllow,
        path: "/renderer-path-forbidden",
      }),
    ).toThrowError(/invalid|extra/u);
    expect(() =>
      decodeApprovalCoreCommand({
        ...guiAllow,
        policyDigest: undefined,
      }),
    ).toThrowError(/invalid|extra/u);
    expect(
      decodeApprovalCoreCommand({
        schemaVersion: APPROVAL_CORE_SCHEMA_VERSION,
        requestId: "gui-cancel",
        projectId: "project",
        grantId: "grant",
        sessionId: "session",
        command: "gui_cancel_approval",
        approvalId: pending.approvalId,
        runId: pending.runId,
        toolCallId: pending.toolCallId,
        callDigest: pending.callDigest,
        policyDigest: pending.policyDigest,
        requestExpiresAt: pending.expiresAt,
      }),
    ).toMatchObject({ command: "gui_cancel_approval" });

    expect(
      decodeApprovalCoreResponse({
        schemaVersion: APPROVAL_CORE_SCHEMA_VERSION,
        requestId: "state",
        ok: true,
        data: {
          kind: "approval_state",
          state: {
            sessionId: "session",
            closed: false,
            pending: [pending],
            grants: [],
          },
        },
      }),
    ).toMatchObject({
      ok: true,
      data: { kind: "approval_state" },
    });
    expect(() =>
      decodeApprovalCoreResponse({
        schemaVersion: APPROVAL_CORE_SCHEMA_VERSION,
        requestId: "unbounded-pending",
        ok: true,
        data: {
          kind: "approval_state",
          state: {
            sessionId: "session",
            closed: false,
            pending: [
              {
                ...pending,
                expiresAt: "2026-07-30T01:00:00.000Z",
              },
            ],
            grants: [],
          },
        },
      }),
    ).toThrowError(/state/u);
    expect(() =>
      decodeApprovalCoreResponse({
        schemaVersion: APPROVAL_CORE_SCHEMA_VERSION,
        requestId: "unbounded-grant",
        ok: true,
        data: {
          kind: "approval_state",
          state: {
            sessionId: "session",
            closed: false,
            pending: [],
            grants: [
              {
                sessionGrantId: "grant",
                sessionId: "session",
                toolName: "write_fixture",
                callDigest: "a".repeat(64),
                policyDigest: "b".repeat(64),
                scope: "exact_input",
                createdAt: "2026-07-30T00:00:00.000Z",
                expiresAt: "2026-07-30T01:00:00.000Z",
                status: "active",
              },
            ],
          },
        },
      }),
    ).toThrowError(/state/u);
  });
});

describe("bounded exact-input session grants", () => {
  it("reuses only an exact session/tool/workspace digest and preserves one-shot behavior", async () => {
    let grantSequence = 0;
    const manager = new SessionApprovalManager({
      sessionId: SESSION_ID,
      idFactory: () => `id-${++grantSequence}`,
    });
    const execute = vi.fn(async (input: unknown) => ({
      output: JSON.stringify(input),
    }));
    const registry = new ToolRegistry([askTool(execute)]);
    const call = {
      id: "provider-call",
      name: "write_fixture",
      input: { path: "one.txt", content: "same" },
    };

    const firstRun = registry.execute(
      call,
      approvalContext(manager),
    );
    const firstPending = await waitForPending(manager);
    const resolution = manager.resolveApproval(
      resolveCommand(firstPending, "allow_session"),
    );
    expect(resolution.sessionGrant).toMatchObject({
      sessionId: SESSION_ID,
      toolName: "write_fixture",
      callDigest: firstPending.callDigest,
      policyDigest: firstPending.policyDigest,
      scope: "exact_input",
      status: "active",
    });
    await expect(firstRun).resolves.toMatchObject({ ok: true });

    await expect(
      registry.execute(call, approvalContext(manager, "run-second")),
    ).resolves.toMatchObject({ ok: true });
    expect(manager.snapshot().pending).toHaveLength(0);

    const freshOnly = approvalContext(
      manager,
      "run-recovery",
      "fresh_only",
    );
    const recoveryRun = registry.execute(call, freshOnly);
    const recoveryPending = await waitForPending(manager);
    manager.resolveApproval(resolveCommand(recoveryPending, "deny"));
    await expect(recoveryRun).resolves.toMatchObject({
      ok: false,
      errorCode: "APPROVAL_DENIED",
    });

    const changedRun = registry.execute(
      {
        ...call,
        input: { path: "one.txt", content: "changed" },
      },
      approvalContext(manager, "run-changed"),
    );
    const changedPending = await waitForPending(manager);
    expect(changedPending.callDigest).not.toBe(firstPending.callDigest);
    expect(() =>
      manager.resolveApproval({
        ...resolveCommand(changedPending, "allow_once"),
        runId: "run-forged",
      }),
    ).toThrowError(
      expect.objectContaining<Partial<SessionApprovalError>>({
        code: "APPROVAL_STALE",
      }),
    );
    expect(manager.snapshot().pending).toHaveLength(1);
    manager.resolveApproval(resolveCommand(changedPending, "allow_once"));
    await expect(changedRun).resolves.toMatchObject({ ok: true });

    expect(execute).toHaveBeenCalledTimes(3);
    expect(() =>
      manager.resolveApproval(resolveCommand(changedPending, "allow_once")),
    ).toThrowError(
      expect.objectContaining<Partial<SessionApprovalError>>({
        code: "APPROVAL_NOT_FOUND",
      }),
    );
  });

  it("invalidates an exact-input grant when the tool approval policy changes", async () => {
    let grantSequence = 0;
    const manager = new SessionApprovalManager({
      sessionId: SESSION_ID,
      idFactory: () => `policy-${++grantSequence}`,
    });
    const execute = vi.fn(async () => ({ output: "done" }));
    const call = {
      id: "provider-call",
      name: "write_fixture",
      input: { path: "one.txt", content: "same" },
    };
    const original = new ToolRegistry([
      askTool(execute, "workspace_write"),
    ]);
    const first = original.execute(call, approvalContext(manager));
    const firstPending = await waitForPending(manager);
    manager.resolveApproval(resolveCommand(firstPending, "allow_session"));
    await expect(first).resolves.toMatchObject({ ok: true });

    const changedPolicy = new ToolRegistry([
      askTool(execute, "workspace_write_with_new_guard"),
    ]);
    const second = changedPolicy.execute(
      call,
      approvalContext(manager, "run-policy-changed"),
    );
    const secondPending = await waitForPending(manager);
    expect(secondPending.callDigest).toBe(firstPending.callDigest);
    expect(secondPending.policyDigest).not.toBe(
      firstPending.policyDigest,
    );
    manager.resolveApproval(resolveCommand(secondPending, "deny"));
    await expect(second).resolves.toMatchObject({
      ok: false,
      errorCode: "APPROVAL_DENIED",
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("revalidates grant liveness after callback authorization and before handler entry", async () => {
    let grantSequence = 0;
    const manager = new SessionApprovalManager({
      sessionId: SESSION_ID,
      idFactory: () => `revoke-race-${++grantSequence}`,
    });
    const execute = vi.fn(async () => ({ output: "done" }));
    const registry = new ToolRegistry([askTool(execute)]);
    const call = {
      id: "revoke-race",
      name: "write_fixture",
      input: { path: "one.txt", content: "same" },
    };
    const first = registry.execute(call, approvalContext(manager));
    const pending = await waitForPending(manager);
    manager.resolveApproval(resolveCommand(pending, "allow_session"));
    await expect(first).resolves.toMatchObject({ ok: true });

    const context = approvalContext(manager, "run-revoke-race");
    context.approvalCallback = async (request, options) => {
      const response = await manager.callback(request, options);
      if (response.authorization?.mode === "session_grant") {
        manager.revokeGrant(response.authorization.sessionGrantId);
      }
      return response;
    };
    await expect(registry.execute(call, context)).resolves.toMatchObject({
      ok: false,
      errorCode: "APPROVAL_STALE",
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("revalidates grant liveness after asynchronous Host preflight", async () => {
    let grantSequence = 0;
    let preflightCall = 0;
    const manager = new SessionApprovalManager({
      sessionId: SESSION_ID,
      idFactory: () => `preflight-race-${++grantSequence}`,
    });
    const execute = vi.fn(async () => ({ output: "done" }));
    const entered = deferred<void>();
    const release = deferred<void>();
    const registry = new ToolRegistry(
      createGrantValidatedTools([askTool(execute)], async () => {
        preflightCall += 1;
        if (preflightCall === 2) {
          entered.resolve();
          await release.promise;
        }
      }),
    );
    const call = {
      id: "preflight-revoke-race",
      name: "write_fixture",
      input: { path: "one.txt", content: "same" },
    };
    const first = registry.execute(call, approvalContext(manager));
    const pending = await waitForPending(manager);
    const grant = manager.resolveApproval(
      resolveCommand(pending, "allow_session"),
    ).sessionGrant!;
    await expect(first).resolves.toMatchObject({ ok: true });

    const second = registry.execute(
      call,
      approvalContext(manager, "run-preflight-race"),
    );
    await entered.promise;
    manager.revokeGrant(grant.sessionGrantId);
    release.resolve();
    await expect(second).resolves.toMatchObject({
      ok: false,
      errorCode: "APPROVAL_STALE",
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("fails stale if an ask policy changes while its approval is pending", async () => {
    const manager = new SessionApprovalManager({
      sessionId: SESSION_ID,
    });
    const execute = vi.fn(async () => ({ output: "unsafe" }));
    const tool = askTool(execute);
    const registry = new ToolRegistry([tool]);
    const execution = registry.execute(
      {
        id: "pending-policy-change",
        name: "write_fixture",
        input: { path: "one.txt" },
      },
      approvalContext(manager),
    );
    const pending = await waitForPending(manager);
    const mutableTool = tool as unknown as {
      permission: Tool["permission"];
    };
    mutableTool.permission = {
      mode: "deny",
      reason: "new_static_deny",
    };
    manager.resolveApproval(resolveCommand(pending, "allow_once"));

    await expect(execution).resolves.toMatchObject({
      ok: false,
      errorCode: "APPROVAL_STALE",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("makes revocation and expiration observable before any later exact call", async () => {
    let nowMs = Date.parse("2026-07-30T00:00:00.000Z");
    let grantSequence = 0;
    const manager = new SessionApprovalManager({
      sessionId: SESSION_ID,
      nowFactory: () => new Date(nowMs),
      idFactory: () => `id-${++grantSequence}`,
    });
    const registry = new ToolRegistry([askTool()]);
    const call = {
      id: "provider-call",
      name: "write_fixture",
      input: { path: "one.txt" },
    };

    const first = registry.execute(call, approvalContext(manager));
    const pending = await waitForPending(manager);
    const firstGrant = manager.resolveApproval(
      resolveCommand(pending, "allow_session"),
    ).sessionGrant!;
    await first;
    expect(manager.revokeGrant(firstGrant.sessionGrantId)).toMatchObject({
      status: "revoked",
      terminalReason: "user_revoked",
    });

    const afterRevoke = registry.execute(
      call,
      approvalContext(manager, "run-after-revoke"),
    );
    const revokePending = await waitForPending(manager);
    const secondGrant = manager.resolveApproval(
      resolveCommand(revokePending, "allow_session"),
    ).sessionGrant!;
    await afterRevoke;

    nowMs += FIVE_MINUTES + 1;
    expect(
      manager.snapshot().grants.find(
        (grant) => grant.sessionGrantId === secondGrant.sessionGrantId,
      ),
    ).toMatchObject({
      status: "expired",
      terminalReason: "expired",
    });
    const afterExpiry = registry.execute(
      call,
      approvalContext(manager, "run-after-expiry"),
    );
    const expiryPending = await waitForPending(manager);
    manager.resolveApproval(resolveCommand(expiryPending, "deny"));
    await expect(afterExpiry).resolves.toMatchObject({
      ok: false,
      errorCode: "APPROVAL_DENIED",
    });
  });

  it("denies pending and future work and revokes active grants on session close", async () => {
    let grantSequence = 0;
    const manager = new SessionApprovalManager({
      sessionId: SESSION_ID,
      idFactory: () => `id-${++grantSequence}`,
    });
    const execute = vi.fn(async () => ({ output: "unsafe" }));
    const registry = new ToolRegistry([askTool(execute)]);
    const first = registry.execute(
      {
        id: "first",
        name: "write_fixture",
        input: { path: "first.txt" },
      },
      approvalContext(manager),
    );
    const firstPending = await waitForPending(manager);
    manager.resolveApproval(resolveCommand(firstPending, "allow_session"));
    await first;

    const waiting = registry.execute(
      {
        id: "waiting",
        name: "write_fixture",
        input: { path: "waiting.txt" },
      },
      approvalContext(manager, "run-waiting"),
    );
    await waitForPending(manager);
    expect(manager.close()).toEqual({
      pendingDenied: 1,
      grantsRevoked: 1,
    });
    await expect(waiting).resolves.toMatchObject({
      ok: false,
      errorCode: "APPROVAL_DENIED",
    });
    const state = manager.snapshot();
    expect(state.closed).toBe(true);
    expect(state.pending).toHaveLength(0);
    expect(state.grants).toEqual([
      expect.objectContaining({
        status: "revoked",
        terminalReason: "session_closed",
      }),
    ]);

    await expect(
      registry.execute(
        {
          id: "future",
          name: "write_fixture",
          input: { path: "first.txt" },
        },
        approvalContext(manager, "run-future"),
      ),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: "APPROVAL_DENIED",
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("forces recovery to fresh approval even if a caller supplies the removed grant option", async () => {
    let modelCall = 0;
    const model: ModelAdapter = {
      name: "recovery-grant-model",
      async complete(_request, options = {}) {
        modelCall += 1;
        if (modelCall === 1 || modelCall === 3) {
          return {
            content: "request exact write",
            toolCalls: [
              {
                id: `provider-${modelCall}`,
                name: "write_fixture",
                input: { path: "one.txt", content: "same" },
              },
            ],
          };
        }
        if (modelCall === 2) {
          return new Promise((_resolve, reject) => {
            const rejectCancelled = () =>
              reject(options.signal?.reason);
            if (options.signal?.aborted) {
              rejectCancelled();
            } else {
              options.signal?.addEventListener(
                "abort",
                rejectCancelled,
                { once: true },
              );
            }
          });
        }
        return { content: "recovery stopped safely", toolCalls: [] };
      },
    };
    const execute = vi.fn(async () => ({ output: "wrote once" }));
    const manager = new SessionApprovalManager({
      sessionId: SESSION_ID,
      idFactory: () => "recovery",
    });
    const session = new AgentSession(
      new AgentLoop(
        model,
        new ToolRegistry([askTool(execute)]),
        new InMemoryTrajectorySink(),
        { cwd: process.cwd() },
      ),
      {
        sessionIdFactory: () => SESSION_ID,
        runIdFactory: (() => {
          let value = 0;
          return () => `recovery-run-${++value}`;
        })(),
      },
    );
    const controller = new AbortController();
    const first = session.run("establish one bounded grant", {
      signal: controller.signal,
      approvalCallback: manager.callback,
      approvalAuthorizationValidator: manager.validateAuthorization,
      allowSessionGrants: true,
    });
    const firstPending = await waitForPending(manager);
    manager.resolveApproval(resolveCommand(firstPending, "allow_session"));
    await vi.waitFor(() => expect(modelCall).toBe(2));
    controller.abort("cancel for recovery");
    const cancelled = await first;
    expect(cancelled.stopReason).toBe("cancelled");
    expect(manager.snapshot().grants[0]).toMatchObject({
      status: "active",
    });

    const forgedOptions = {
      sourceRunId: cancelled.runId,
      confirmed: true,
      approvalCallback: manager.callback,
      approvalAuthorizationValidator: manager.validateAuthorization,
      allowSessionGrants: true,
    } as Parameters<AgentSession["resume"]>[1] & {
      allowSessionGrants: true;
    };
    const recovered = session.resume(
      "revalidate and write exact input",
      forgedOptions,
    );
    const recoveryPending = await waitForPending(manager);
    expect(recoveryPending.runId).not.toBe(firstPending.runId);
    manager.resolveApproval(resolveCommand(recoveryPending, "deny"));
    await expect(recovered).resolves.toMatchObject({
      stopReason: "completed",
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("does not enter a handler when close aborts during Host grant revalidation", async () => {
    let grantSequence = 0;
    let validationCall = 0;
    const manager = new SessionApprovalManager({
      sessionId: SESSION_ID,
      idFactory: () => `close-race-${++grantSequence}`,
    });
    const entered = deferred<void>();
    const validation = deferred<void>();
    const validateGrant = vi.fn(async () => {
      validationCall += 1;
      if (validationCall === 2) {
        entered.resolve();
        await validation.promise;
      }
    });
    const execute = vi.fn(async () => ({ output: "unsafe" }));
    const registry = new ToolRegistry(
      createGrantValidatedTools([askTool(execute)], validateGrant),
    );
    const call = {
      id: "close-preflight",
      name: "write_fixture",
      input: { path: "one.txt", content: "same" },
    };
    const first = registry.execute(call, approvalContext(manager));
    const pending = await waitForPending(manager);
    manager.resolveApproval(resolveCommand(pending, "allow_session"));
    await expect(first).resolves.toMatchObject({ ok: true });

    const controller = new AbortController();
    const context = {
      ...approvalContext(manager, "run-close-preflight"),
      signal: controller.signal,
    };
    const running = registry.execute(
      call,
      context,
    );
    await entered.promise;
    controller.abort("Host closed");
    validation.resolve();

    await expect(running).resolves.toMatchObject({
      ok: false,
      errorCode: "TOOL_EXECUTION_ERROR",
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("rechecks a static allow policy after asynchronous preflight", async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    const execute = vi.fn(async () => ({ output: "unsafe" }));
    const tool: Tool = {
      definition: {
        name: "allow_preflight",
        description: "Allow policy race fixture.",
        inputSchema: { type: "object" },
      },
      permission: {
        mode: "allow",
        reason: "read_only_fixture",
      },
      async preExecute() {
        entered.resolve();
        await release.promise;
      },
      execute,
    };
    const registry = new ToolRegistry([tool]);
    const running = registry.execute(
      { id: "allow-race", name: "allow_preflight", input: {} },
      { cwd: process.cwd() },
    );
    await entered.promise;
    const mutableTool = tool as unknown as {
      permission: Tool["permission"];
    };
    mutableTool.permission = {
      mode: "deny",
      reason: "new_static_deny",
    };
    release.resolve();

    await expect(running).resolves.toMatchObject({
      ok: false,
      errorCode: "PERMISSION_DENIED",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not let a session grant bypass a statically denied tool", async () => {
    const denied = vi.fn(async () => ({ output: "unsafe" }));
    const manager = new SessionApprovalManager({
      sessionId: SESSION_ID,
    });
    const registry = new ToolRegistry([
      {
        definition: {
          name: "protected_write",
          description: "Never approved.",
          inputSchema: {},
        },
        permission: { mode: "deny", reason: "protected_operation" },
        execute: denied,
      },
    ]);

    await expect(
      registry.execute(
        { id: "protected", name: "protected_write", input: {} },
        approvalContext(manager),
      ),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: "PERMISSION_DENIED",
    });
    expect(manager.snapshot().pending).toHaveLength(0);
    expect(denied).not.toHaveBeenCalled();
  });

  it("keeps tool-internal protected-path checks authoritative after approval", async () => {
    const manager = new SessionApprovalManager({
      sessionId: SESSION_ID,
      idFactory: () => "protected",
    });
    const internalPolicy = vi.fn(async () => {
      throw new ToolExecutionError(
        "PROTECTED_PATH",
        "Protected path remains blocked.",
      );
    });
    const registry = new ToolRegistry([askTool(internalPolicy)]);
    const execution = registry.execute(
      {
        id: "protected-path",
        name: "write_fixture",
        input: { path: ".git/config" },
      },
      approvalContext(manager),
    );
    const pending = await waitForPending(manager);
    manager.resolveApproval(resolveCommand(pending, "allow_session"));

    await expect(execution).resolves.toMatchObject({
      ok: false,
      errorCode: "PROTECTED_PATH",
    });
    expect(internalPolicy).toHaveBeenCalledTimes(1);
  });

  it("fails closed when all bounded grant slots remain active", async () => {
    let grantSequence = 0;
    const manager = new SessionApprovalManager({
      sessionId: SESSION_ID,
      idFactory: () => `bounded-${++grantSequence}`,
    });
    const registry = new ToolRegistry([askTool()]);

    for (
      let index = 0;
      index < APPROVAL_CORE_LIMITS.maxSessionGrants;
      index += 1
    ) {
      const execution = registry.execute(
        {
          id: `call-${index}`,
          name: "write_fixture",
          input: { path: `file-${index}.txt` },
        },
        approvalContext(manager, `run-${index}`),
      );
      const pending = await waitForPending(manager);
      manager.resolveApproval(
        resolveCommand(pending, "allow_session"),
      );
      await execution;
    }
    expect(manager.snapshot().grants).toHaveLength(
      APPROVAL_CORE_LIMITS.maxSessionGrants,
    );

    const overflow = registry.execute(
      {
        id: "overflow",
        name: "write_fixture",
        input: { path: "overflow.txt" },
      },
      approvalContext(manager, "run-overflow"),
    );
    const pending = await waitForPending(manager);
    expect(() =>
      manager.resolveApproval(
        resolveCommand(pending, "allow_session"),
      ),
    ).toThrowError(
      expect.objectContaining<Partial<SessionApprovalError>>({
        code: "SESSION_GRANT_LIMIT_REACHED",
      }),
    );
    expect(manager.snapshot().pending).toHaveLength(1);
    manager.resolveApproval(resolveCommand(pending, "deny"));
    await expect(overflow).resolves.toMatchObject({
      ok: false,
      errorCode: "APPROVAL_DENIED",
    });
  });
});

describe("Local GUI Host Approval Core v2", () => {
  it("does not persist a project grant when Host close wins the picker race", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-g4-picker-"));
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const store = await ProjectGrantStore.create();
    const entered = deferred<void>();
    const release = deferred<string | undefined>();
    const host = new LocalGuiCoreHost({
      grantStore: store,
      directoryPicker: {
        async pickDirectory() {
          entered.resolve();
          return release.promise;
        },
      },
    });
    const granting = host.execute(
      coreCommand("grant-close-race", {
        command: "request_project_grant",
      }),
    );
    await entered.promise;
    host.close();
    release.resolve(workspace);

    await expect(granting).resolves.toMatchObject({
      ok: false,
      error: { code: "HOST_UNAVAILABLE" },
    });
    expect(store.list()).toEqual([]);
    await store.close();
  });

  it("rolls back a newly persisted grant when Host close wins the commit-phase race", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-g4-commit-"));
    const workspace = join(root, "workspace");
    const storage = join(root, "store");
    await mkdir(workspace);
    const store = await ProjectGrantStore.create(storage);
    const entered = deferred<void>();
    const release = deferred<void>();
    const originalGrant =
      store.grantDirectoryWithReceipt.bind(store);
    store.grantDirectoryWithReceipt = async (...args) => {
      const receipt = await originalGrant(...args);
      entered.resolve();
      await release.promise;
      return receipt;
    };
    const host = new LocalGuiCoreHost({
      grantStore: store,
      directoryPicker: new FixedDirectoryPicker(workspace),
    });
    const granting = host.execute(
      coreCommand("grant-commit-close-race", {
        command: "request_project_grant",
      }),
    );
    await entered.promise;
    host.close();
    release.resolve();

    await expect(granting).resolves.toMatchObject({
      ok: false,
      error: { code: "HOST_UNAVAILABLE" },
    });
    expect(store.list()).toEqual([]);
    await store.close();
    const restored = await ProjectGrantStore.create(storage);
    expect(restored.list()).toEqual([]);
    await restored.close();
  });

  it("binds Host decisions to project/session/run/tool/digest and closes fail-closed", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-g4-host-"));
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const store = await ProjectGrantStore.create();
    const execute = vi.fn(async (input: unknown) => ({
      output: JSON.stringify(input),
    }));
    const host = new LocalGuiCoreHost({
      grantStore: store,
      directoryPicker: new FixedDirectoryPicker(workspace),
      sessionFactory: approvalSessionFactory(execute),
      approvalGrantIdFactory: (() => {
        let value = 0;
        return () => `host-${++value}`;
      })(),
    });
    const granted = await successfulCore(
      host,
      coreCommand("grant", { command: "request_project_grant" }),
    );
    if (granted.kind !== "project_granted") {
      throw new Error("Expected a project grant.");
    }
    const created = await successfulCore(
      host,
      coreCommand("session", {
        command: "create_session",
        projectId: granted.project.projectId,
        grantId: granted.project.grantId,
      }),
    );
    if (created.kind !== "session_created") {
      throw new Error("Expected a session.");
    }
    const binding = {
      projectId: granted.project.projectId,
      grantId: granted.project.grantId,
      sessionId: created.session.sessionId,
    };

    await successfulCore(
      host,
      coreCommand("task", {
        command: "submit_task",
        ...binding,
        task: "write exact fixture",
      }),
    );
    const pending = await waitForHostPending(host, binding);
    const stale = await host.executeApproval({
      ...approvalCommand("stale", binding, {
        command: "resolve_approval",
        approvalId: pending.approvalId,
        runId: "run-forged",
        toolCallId: pending.toolCallId,
        callDigest: pending.callDigest,
        policyDigest: pending.policyDigest,
        requestExpiresAt: pending.expiresAt,
        decision: "allow_once",
      }),
    });
    expect(stale).toMatchObject({
      ok: false,
      error: { code: "APPROVAL_STALE" },
    });
    expect((await approvalState(host, binding)).pending).toHaveLength(1);

    const allowed = await successfulApproval(
      host,
      approvalCommand("allow", binding, {
        command: "resolve_approval",
        approvalId: pending.approvalId,
        runId: pending.runId,
        toolCallId: pending.toolCallId,
        callDigest: pending.callDigest,
        policyDigest: pending.policyDigest,
        requestExpiresAt: pending.expiresAt,
        decision: "allow_session",
        grantDurationMs: FIVE_MINUTES,
      }),
    );
    if (
      allowed.kind !== "approval_resolved" ||
      !allowed.sessionGrant
    ) {
      throw new Error("Expected a session grant.");
    }
    await waitForTerminal(host, binding);
    expect(execute).toHaveBeenCalledTimes(1);

    await successfulCore(
      host,
      coreCommand("task-again", {
        command: "submit_task",
        ...binding,
        task: "write exact fixture again",
      }),
    );
    await waitForTerminal(host, binding, 2);
    expect(execute).toHaveBeenCalledTimes(2);
    expect((await approvalState(host, binding)).pending).toHaveLength(0);

    await successfulApproval(
      host,
      approvalCommand("revoke", binding, {
        command: "revoke_session_grant",
        sessionGrantId: allowed.sessionGrant.sessionGrantId,
      }),
    );
    await successfulCore(
      host,
      coreCommand("task-after-revoke", {
        command: "submit_task",
        ...binding,
        task: "write after revoke",
      }),
    );
    await waitForHostPending(host, binding);
    const closed = await successfulApproval(
      host,
      approvalCommand("close", binding, {
        command: "close_session",
        confirmed: true,
      }),
    );
    expect(closed).toMatchObject({
      kind: "session_closed",
      sessionId: binding.sessionId,
      pendingDenied: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(execute).toHaveBeenCalledTimes(2);
    await expect(
      host.executeApproval(
        approvalCommand("inspect-closed", binding, {
          command: "inspect_approval_state",
        }),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "SESSION_NOT_FOUND" },
    });
    host.close();
    await store.close();
  });

  it("projects no renderer paths and executes only exact GUI allow/deny/cancel commands", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-g4-gui-wire-"));
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const store = await ProjectGrantStore.create();
    const execute = vi.fn(async () => ({ output: "executed" }));
    const fakeModel = new FakeModel([
      fakeWriteResponse(),
      { content: "deny observed", toolCalls: [] },
      fakeWriteResponse(),
      { content: "allow observed", toolCalls: [] },
      fakeWriteResponse(),
      { content: "cancel must stop before this", toolCalls: [] },
    ]);
    const host = new LocalGuiCoreHost({
      grantStore: store,
      directoryPicker: new FixedDirectoryPicker(workspace),
      sessionFactory: approvalSessionFactory(execute, fakeModel),
    });
    const granted = await successfulCore(
      host,
      coreCommand("gui-grant", { command: "request_project_grant" }),
    );
    if (granted.kind !== "project_granted") {
      throw new Error("Expected a project grant.");
    }
    const created = await successfulCore(
      host,
      coreCommand("gui-session", {
        command: "create_session",
        projectId: granted.project.projectId,
        grantId: granted.project.grantId,
      }),
    );
    if (created.kind !== "session_created") {
      throw new Error("Expected a session.");
    }
    const binding = {
      projectId: granted.project.projectId,
      grantId: granted.project.grantId,
      sessionId: created.session.sessionId,
    };

    await successfulCore(
      host,
      coreCommand("gui-deny-task", {
        command: "submit_task",
        ...binding,
        task: "deny exact fixture",
      }),
    );
    const corePending = await waitForHostPending(host, binding);
    const safeState = await successfulApproval(
      host,
      approvalCommand("gui-safe-state", binding, {
        command: "inspect_gui_approval_state",
      }),
    );
    if (safeState.kind !== "gui_approval_state") {
      throw new Error("Expected a renderer-safe approval state.");
    }
    const pending = safeState.state.pending[0]!;
    expect(pending).toMatchObject({
      approvalId: corePending.approvalId,
      sessionId: binding.sessionId,
      runId: corePending.runId,
      toolCallId: corePending.toolCallId,
      category: "other",
      choices: ["allow_once", "allow_session", "deny", "cancel"],
    });
    expect(JSON.stringify(safeState)).not.toMatch(
      /(?:one\.txt|workspace|summary|reason|callDigest.*path)/u,
    );

    const stale = await host.executeApproval(
      approvalCommand("gui-stale", binding, {
        command: "gui_allow_approval",
        approvalId: pending.approvalId,
        runId: pending.runId,
        toolCallId: pending.toolCallId,
        callDigest: "f".repeat(64),
        policyDigest: pending.policyDigest,
        requestExpiresAt: pending.expiresAt,
        allowMode: "once",
      }),
    );
    expect(stale).toMatchObject({
      ok: false,
      error: { code: "APPROVAL_STALE" },
    });
    expect((await approvalState(host, binding)).pending).toHaveLength(1);

    await successfulApproval(
      host,
      approvalCommand("gui-deny", binding, {
        command: "gui_deny_approval",
        approvalId: pending.approvalId,
        runId: pending.runId,
        toolCallId: pending.toolCallId,
        callDigest: pending.callDigest,
        policyDigest: pending.policyDigest,
        requestExpiresAt: pending.expiresAt,
      }),
    );
    await waitForTerminal(host, binding, 1);
    expect(execute).not.toHaveBeenCalled();

    await successfulCore(
      host,
      coreCommand("gui-allow-task", {
        command: "submit_task",
        ...binding,
        task: "allow exact fixture",
      }),
    );
    const allowPending = await waitForHostPending(host, binding);
    const allowed = await successfulApproval(
      host,
      approvalCommand("gui-allow", binding, {
        command: "gui_allow_approval",
        approvalId: allowPending.approvalId,
        runId: allowPending.runId,
        toolCallId: allowPending.toolCallId,
        callDigest: allowPending.callDigest,
        policyDigest: allowPending.policyDigest,
        requestExpiresAt: allowPending.expiresAt,
        allowMode: "session",
        grantDurationMs: FIVE_MINUTES,
      }),
    );
    expect(allowed).toMatchObject({
      kind: "gui_approval_resolved",
      decision: "allow_session",
      grant: { status: "active" },
    });
    await waitForTerminal(host, binding, 2);
    expect(execute).toHaveBeenCalledTimes(1);
    if (
      allowed.kind !== "gui_approval_resolved" ||
      !allowed.grant
    ) {
      throw new Error("Expected a safe session grant projection.");
    }
    const trustedState = await approvalState(host, binding);
    expect(trustedState.grants).toHaveLength(1);
    expect(allowed.grant.revocationId).not.toBe(
      trustedState.grants[0]!.sessionGrantId,
    );
    await successfulApproval(
      host,
      approvalCommand("gui-revoke", binding, {
        command: "gui_revoke_session_grant",
        revocationId: allowed.grant.revocationId,
      }),
    );

    await successfulCore(
      host,
      coreCommand("gui-cancel-task", {
        command: "submit_task",
        ...binding,
        task: "cancel exact fixture",
      }),
    );
    const cancelPending = await waitForHostPending(host, binding);
    const cancelled = await successfulApproval(
      host,
      approvalCommand("gui-cancel", binding, {
        command: "gui_cancel_approval",
        approvalId: cancelPending.approvalId,
        runId: cancelPending.runId,
        toolCallId: cancelPending.toolCallId,
        callDigest: cancelPending.callDigest,
        policyDigest: cancelPending.policyDigest,
        requestExpiresAt: cancelPending.expiresAt,
      }),
    );
    expect(cancelled).toMatchObject({
      kind: "gui_approval_resolved",
      decision: "cancel",
    });
    await waitForTerminal(host, binding, 3);
    expect(execute).toHaveBeenCalledTimes(1);
    const events = await successfulCore(
      host,
      coreCommand("gui-cancel-events", {
        command: "poll_events",
        ...binding,
        afterSequence: -1,
      }),
    );
    expect(
      events.kind === "events" &&
        events.events.some((event) => event.type === "run_cancelled"),
    ).toBe(true);

    host.close();
    await store.close();
  });

  it("rejects expired GUI responses and a project grant revoked during approval wait", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-g4-gui-expiry-"));
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const store = await ProjectGrantStore.create();
    const execute = vi.fn(async () => ({ output: "must-not-run" }));
    let now = new Date("2026-07-30T00:00:00.000Z");
    const host = new LocalGuiCoreHost({
      grantStore: store,
      directoryPicker: new FixedDirectoryPicker(workspace),
      sessionFactory: approvalSessionFactory(execute),
      approvalNowFactory: () => new Date(now),
    });
    const granted = await successfulCore(
      host,
      coreCommand("expiry-grant", {
        command: "request_project_grant",
      }),
    );
    if (granted.kind !== "project_granted") {
      throw new Error("Expected a project grant.");
    }
    const created = await successfulCore(
      host,
      coreCommand("expiry-session", {
        command: "create_session",
        projectId: granted.project.projectId,
        grantId: granted.project.grantId,
      }),
    );
    if (created.kind !== "session_created") {
      throw new Error("Expected a session.");
    }
    const binding = {
      projectId: granted.project.projectId,
      grantId: granted.project.grantId,
      sessionId: created.session.sessionId,
    };

    await successfulCore(
      host,
      coreCommand("expiry-task", {
        command: "submit_task",
        ...binding,
        task: "expire approval",
      }),
    );
    const expired = await waitForHostPending(host, binding);
    now = new Date("2026-07-30T00:06:00.000Z");
    await expect(
      host.executeApproval(
        approvalCommand("expired-answer", binding, {
          command: "gui_allow_approval",
          approvalId: expired.approvalId,
          runId: expired.runId,
          toolCallId: expired.toolCallId,
          callDigest: expired.callDigest,
          policyDigest: expired.policyDigest,
          requestExpiresAt: expired.expiresAt,
          allowMode: "once",
        }),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "APPROVAL_EXPIRED" },
    });
    await waitForTerminal(host, binding, 1);
    expect(execute).not.toHaveBeenCalled();

    now = new Date("2026-07-30T00:07:00.000Z");
    await successfulCore(
      host,
      coreCommand("revoked-project-task", {
        command: "submit_task",
        ...binding,
        task: "revoke project grant",
      }),
    );
    const revoked = await waitForHostPending(host, binding);
    await store.revoke(binding.grantId);
    await expect(
      host.executeApproval(
        approvalCommand("revoked-project-answer", binding, {
          command: "gui_deny_approval",
          approvalId: revoked.approvalId,
          runId: revoked.runId,
          toolCallId: revoked.toolCallId,
          callDigest: revoked.callDigest,
          policyDigest: revoked.policyDigest,
          requestExpiresAt: revoked.expiresAt,
        }),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "GRANT_REVOKED" },
    });
    expect(execute).not.toHaveBeenCalled();
    host.close();
    await store.close();
  });

  it("does not start a run when Host close wins a delayed grant-resolution race", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-g4-race-"));
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const store = await ProjectGrantStore.create();
    const execute = vi.fn(async () => ({ output: "unsafe" }));
    const model = new ExactApprovalModel();
    const complete = vi.spyOn(model, "complete");
    const host = new LocalGuiCoreHost({
      grantStore: store,
      directoryPicker: new FixedDirectoryPicker(workspace),
      sessionFactory: approvalSessionFactory(execute, model),
    });
    const granted = await successfulCore(
      host,
      coreCommand("grant-race", {
        command: "request_project_grant",
      }),
    );
    if (granted.kind !== "project_granted") {
      throw new Error("Expected a project grant.");
    }
    const created = await successfulCore(
      host,
      coreCommand("session-race", {
        command: "create_session",
        projectId: granted.project.projectId,
        grantId: granted.project.grantId,
      }),
    );
    if (created.kind !== "session_created") {
      throw new Error("Expected a session.");
    }

    const entered = deferred<void>();
    const release = deferred<void>();
    const originalResolve = store.resolve.bind(store);
    store.resolve = async (...args) => {
      entered.resolve();
      await release.promise;
      return originalResolve(...args);
    };
    const submitting = host.execute(
      coreCommand("submit-race", {
        command: "submit_task",
        projectId: granted.project.projectId,
        grantId: granted.project.grantId,
        sessionId: created.session.sessionId,
        task: "must not start",
      }),
    );
    await entered.promise;
    host.close();
    release.resolve();

    await expect(submitting).resolves.toMatchObject({
      ok: false,
      error: { code: "HOST_UNAVAILABLE" },
    });
    expect(complete).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    await store.close();
  });

  it("exposes the separate schema-v2 endpoint and closes Host authority with the server", async () => {
    const store = await ProjectGrantStore.create();
    const host = new LocalGuiCoreHost({
      grantStore: store,
      directoryPicker: new FixedDirectoryPicker(undefined),
    });
    const server = await startLocalGuiHttpServer({
      host,
      staticDirectory: join(process.cwd(), "gui-prototype"),
    });
    const page = await fetch(server.origin);
    const cookie = page.headers.get("set-cookie")?.split(";")[0] ?? "";
    const response = await fetch(`${server.origin}/api/approval`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: server.origin,
        Cookie: cookie,
      },
      body: JSON.stringify(
        approvalCommand(
          "approval-http",
          {
            projectId: "project-forged",
            grantId: "grant-forged",
            sessionId: "session-forged",
          },
          { command: "inspect_gui_approval_state" },
        ),
      ),
    });
    expect(
      decodeApprovalCoreResponse(await response.json()),
    ).toMatchObject({
      ok: false,
      error: { code: "PROJECT_NOT_FOUND" },
    });
    const trustedCommand = await fetch(`${server.origin}/api/approval`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: server.origin,
        Cookie: cookie,
      },
      body: JSON.stringify(
        approvalCommand(
          "trusted-command-blocked",
          {
            projectId: "project-forged",
            grantId: "grant-forged",
            sessionId: "session-forged",
          },
          { command: "inspect_approval_state" },
        ),
      ),
    });
    expect(
      decodeApprovalCoreResponse(await trustedCommand.json()),
    ).toMatchObject({
      ok: false,
      error: { code: "UNKNOWN_COMMAND" },
    });
    const closing = server.close();
    await expect(
      host.executeApproval(
        approvalCommand(
          "after-close",
          {
            projectId: "project-forged",
            grantId: "grant-forged",
            sessionId: "session-forged",
          },
          { command: "inspect_approval_state" },
        ),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "HOST_UNAVAILABLE" },
    });
    await closing;
    await store.close();
  });
});

function approvalSessionFactory(
  execute: Tool["execute"],
  model: ModelAdapter = new ExactApprovalModel(),
): GuiSessionFactory {
  return (canonicalWorkspace, options) => {
    const tool = askTool(execute);
    const registry = new ToolRegistry(
      createGrantValidatedTools([tool], options.validateGrant),
    );
    return new AgentSession(
      new AgentLoop(
        model,
        registry,
        new InMemoryTrajectorySink(),
        { cwd: canonicalWorkspace },
      ),
      options,
    );
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function fakeWriteResponse(): ModelResponse {
  return {
    content: "request exact write",
    toolCalls: [
      {
        id: "provider-private-id",
        name: "write_fixture",
        input: { path: "one.txt", content: "same" },
      },
    ],
  };
}

class ExactApprovalModel implements ModelAdapter {
  readonly name = "exact-approval-fake";

  async complete(
    request: Parameters<ModelAdapter["complete"]>[0],
    _options: ModelCallOptions = {},
  ): Promise<ModelResponse> {
    if (request.messages.at(-1)?.role === "tool") {
      return { content: "done", toolCalls: [] };
    }
    return {
      content: "request exact write",
      toolCalls: [
        {
          id: "provider-private-id",
          name: "write_fixture",
          input: { path: "one.txt", content: "same" },
        },
      ],
    };
  }
}

function coreCommand(
  requestId: string,
  input: CoreCommandInput,
): GuiCoreCommand {
  return {
    schemaVersion: GUI_CORE_SCHEMA_VERSION,
    requestId,
    ...input,
  } as GuiCoreCommand;
}

type CoreCommandInput<T = GuiCoreCommand> = T extends GuiCoreCommand
  ? Omit<T, "schemaVersion" | "requestId">
  : never;

function approvalCommand(
  requestId: string,
  binding: {
    projectId: string;
    grantId: string;
    sessionId: string;
  },
  input: ApprovalCommandInput,
): ApprovalCoreCommand {
  return {
    schemaVersion: APPROVAL_CORE_SCHEMA_VERSION,
    requestId,
    ...binding,
    ...input,
  } as ApprovalCoreCommand;
}

type ApprovalCommandInput<T = ApprovalCoreCommand> =
  T extends ApprovalCoreCommand
    ? Omit<
        T,
        | "schemaVersion"
        | "requestId"
        | "projectId"
        | "grantId"
        | "sessionId"
      >
    : never;

async function successfulCore(
  host: LocalGuiCoreHost,
  command: GuiCoreCommand,
) {
  const response = await host.execute(command);
  expect(response.ok).toBe(true);
  if (!response.ok) {
    throw new Error(response.error.message);
  }
  return response.data;
}

async function successfulApproval(
  host: LocalGuiCoreHost,
  command: ApprovalCoreCommand,
) {
  const response = decodeApprovalCoreResponse(
    await host.executeApproval(command),
  );
  expect(response.ok).toBe(true);
  if (!response.ok) {
    throw new Error(response.error.message);
  }
  return response.data;
}

async function approvalState(
  host: LocalGuiCoreHost,
  binding: {
    projectId: string;
    grantId: string;
    sessionId: string;
  },
) {
  const data = await successfulApproval(
    host,
    approvalCommand(`inspect-${Date.now()}`, binding, {
      command: "inspect_approval_state",
    }),
  );
  if (data.kind !== "approval_state") {
    throw new Error("Expected Approval Core state.");
  }
  return data.state;
}

async function waitForHostPending(
  host: LocalGuiCoreHost,
  binding: {
    projectId: string;
    grantId: string;
    sessionId: string;
  },
): Promise<ApprovalCorePendingRequest> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const pending = (await approvalState(host, binding)).pending[0];
    if (pending) {
      return pending;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("Timed out waiting for Host approval.");
}

async function waitForTerminal(
  host: LocalGuiCoreHost,
  binding: {
    projectId: string;
    grantId: string;
    sessionId: string;
  },
  expectedTerminalCount = 1,
): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const data = await successfulCore(
      host,
      coreCommand(`poll-${expectedTerminalCount}-${attempt}`, {
        command: "poll_events",
        ...binding,
        afterSequence: -1,
      }),
    );
    if (
      data.kind === "events" &&
      data.events.filter((event) =>
        [
          "run_completed",
          "run_stopped",
          "run_failed",
          "run_cancelled",
        ].includes(event.type),
      ).length >= expectedTerminalCount
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("Timed out waiting for terminal Host event.");
}
