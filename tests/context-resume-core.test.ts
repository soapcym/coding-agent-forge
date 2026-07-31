import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { AgentRunOptions } from "../src/agent/agent-loop.js";
import {
  CONTEXT_RESUME_CORE_SCHEMA_VERSION,
  ContextResumeCore,
  decodeContextResumeCoreCommand,
  type ContextResumeCheckpointStore,
} from "../src/context-resume/context-resume-core.js";
import {
  FileSharedSettingsStore,
} from "../src/context-resume/shared-settings.js";
import type {
  AgentResult,
  Message,
} from "../src/core/types.js";
import {
  FileSessionCheckpointStore,
} from "../src/persistence/file-session-checkpoint-store.js";
import {
  validateSessionCheckpoint,
} from "../src/persistence/session-checkpoint.js";
import {
  AgentSession,
} from "../src/session/agent-session.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) =>
      rm(root, { recursive: true, force: true }),
    ),
  );
});

describe("ContextResumeCore", () => {
  it("captures an interrupted checkpoint only from trusted Session state", async () => {
    const resources = await createResources();
    const pending = deferred<AgentResult>();
    const session = new AgentSession(
      {
        run: () => pending.promise,
      },
      {
        sessionIdFactory: () => "session-trusted",
        runIdFactory: () => "run-active",
        nowFactory: timestampFactory([
          "2026-07-31T00:00:00.000Z",
          "2026-07-31T00:00:01.000Z",
          "2026-07-31T00:00:02.000Z",
        ]),
        restoredContext: {
          sessionId: "session-trusted",
          messages: [
            { role: "user", content: "Inspect the current workspace." },
            { role: "assistant", content: "Prior bounded answer." },
          ],
          contextBoundaries: [],
        },
      },
    );
    const phases: string[] = [];
    const core = createCore(resources, {
      phases,
      checkpointIds: ["checkpoint-crash"],
      candidateIds: ["candidate-crash"],
    });
    await core.attachSession("project-a", "grant-a", session);

    const running = session.run("continue carefully");
    const checkpoint = await core.captureCheckpoint(
      "project-a",
      session.id,
      "crash_boundary",
    );

    expect(validateSessionCheckpoint(checkpoint).ok).toBe(true);
    expect(checkpoint).toMatchObject({
      checkpointId: "checkpoint-crash",
      projectId: "project-a",
      sessionId: "session-trusted",
      reason: "crash_boundary",
      session: {
        lifecycle: "interrupted",
        messages: [
          {
            role: "user",
            content: "Inspect the current workspace.",
            contentSafety: "sensitive_possible",
          },
          {
            role: "assistant",
            content: "Prior bounded answer.",
            contentSafety: "sensitive_possible",
          },
        ],
      },
      replay: {
        capability: "read_only_replay",
        executesModel: false,
        executesTools: false,
        mutatesWorkspace: false,
        historyStatus: "partial",
        issues: ["evidence_unavailable", "unclean_shutdown"],
      },
      recoveryCandidates: [
        {
          candidateId: "candidate-crash",
          sourceRunId: "run-active",
          executionState: "blocked",
          restoresProviderState: false,
          restoresApprovals: false,
          restoresWorkspaceGrant: false,
          replaysToolCalls: false,
        },
      ],
      privacy: {
        providerStatePersisted: false,
        toolCallInputsPersisted: false,
        approvalStatePersisted: false,
        workspaceGrantPersisted: false,
        environmentPersisted: false,
      },
    });
    expect(phases).toEqual(["checkpoint_capture"]);

    pending.resolve(result("run-active", "cancelled", []));
    await running;
    await resources.checkpoints.close();
    await resources.settings.close();
  });

  it("executes recovery as a fresh run with fresh approvals and repeated grant checks", async () => {
    const resources = await createResources();
    const sourcePending = deferred<AgentResult>();
    let sourceCalls = 0;
    const source = new AgentSession(
      {
        run: (_task, options) => {
          sourceCalls += 1;
          if (sourceCalls > 1) return sourcePending.promise;
          return Promise.resolve(
            result(options?.runId ?? "missing", "completed", [
              { role: "user", content: "Old user context" },
              {
                role: "assistant",
                content: "I inspected prior evidence.",
                toolCalls: [
                  {
                    id: "old-tool-call",
                    name: "read_file",
                    input: { path: "secret-old-path" },
                  },
                ],
                providerState: { continuation: "must-not-persist" },
              },
              {
                role: "tool",
                content: "Old tool output evidence",
                toolCallId: "old-tool-call",
              },
              {
                role: "assistant",
                content: "Old assistant context",
              },
            ]),
          );
        },
      },
      {
        sessionIdFactory: () => "session-resume",
        runIdFactory: (() => {
          const ids = ["run-complete", "run-crashed"];
          return () => ids.shift() ?? "run-source-fallback";
        })(),
        nowFactory: () => new Date("2026-07-31T01:00:00.000Z"),
      },
    );
    const writer = createCore(resources, {
      phases: [],
      checkpointIds: ["checkpoint-resume"],
      candidateIds: ["candidate-resume"],
    });
    await writer.attachSession("project-a", "grant-a", source);
    await source.run("seed trusted context");
    const sourceRun = source.run("old interrupted instruction");
    const checkpoint = await writer.captureCheckpoint(
      "project-a",
      source.id,
      "crash_boundary",
    );

    const phases: string[] = [];
    const observed: {
      task?: string;
      context?: Message[];
      freshApprovalCreated: number;
      freshApprovalClosed: number;
    } = {
      freshApprovalCreated: 0,
      freshApprovalClosed: 0,
    };
    const resumeCore = new ContextResumeCore({
      checkpointStore: resources.checkpoints,
      settingsStore: resources.settings,
      nowFactory: () => new Date("2026-07-31T01:05:00.000Z"),
      runIdFactory: () => "run-fresh",
      checkpointIdFactory: () => "checkpoint-after-resume",
      revalidateCurrentWorkspaceGrant: async ({ phase }) => {
        phases.push(phase);
      },
      createAgent: ({ validateCurrentWorkspaceGrant }) => ({
        run: async (task, options) => {
          observed.task = task;
          observed.context = structuredClone(options?.contextMessages ?? []);
          await validateCurrentWorkspaceGrant();
          return result(options?.runId ?? "missing", "completed", [
            ...(options?.contextMessages ?? []),
            { role: "user", content: task },
            { role: "assistant", content: "Fresh completion." },
          ]);
        },
      }),
      createFreshApprovalSession: () => {
        observed.freshApprovalCreated += 1;
        return {
          approvalCallback: async (request) => ({
            requestId: request.requestId,
            callDigest: request.callDigest,
            decision: "denied",
          }),
          approvalAuthorizationValidator: () => false,
          close: () => {
            observed.freshApprovalClosed += 1;
          },
        };
      },
    });

    const response = await resumeCore.execute({
      schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
      requestId: "request-resume",
      command: "resume_checkpoint",
      projectId: "project-a",
      grantId: "grant-a",
      sessionId: "session-resume",
      checkpointId: checkpoint.checkpointId,
      payloadDigest: checkpoint.integrity.payloadDigest,
      candidateId: "candidate-resume",
      sourceRunId: "run-crashed",
      instruction: "Re-read files and finish the task.",
      confirmed: true,
    });

    expect(response).toMatchObject({
      ok: true,
      data: {
        kind: "resume_completed",
        sourceRunId: "run-crashed",
        runId: "run-fresh",
        stopReason: "completed",
        replaysToolCalls: false,
        restoredProviderState: false,
        restoredApprovals: false,
        restoredWorkspaceGrant: false,
      },
    });
    expect(observed.task).toContain(
      "Fresh user recovery instruction:\nRe-read files and finish the task.",
    );
    expect(observed.context).toEqual([
      { role: "user", content: "Old user context" },
      { role: "assistant", content: "I inspected prior evidence." },
      { role: "assistant", content: "Old assistant context" },
    ]);
    expect(JSON.stringify(checkpoint)).not.toContain("secret-old-path");
    expect(JSON.stringify(checkpoint)).not.toContain(
      "must-not-persist",
    );
    expect(observed.freshApprovalCreated).toBe(1);
    expect(observed.freshApprovalClosed).toBe(1);
    expect(phases).toEqual([
      "resume_before_read",
      "resume_after_read",
      "resume_before_execute",
      "resume_before_execute",
      "resume_before_execute",
      "resume_after_execute",
      "checkpoint_capture",
    ]);
    expect(
      (await resources.checkpoints.list({
        projectId: "project-a",
        sessionId: "session-resume",
      })).map((item) => item.checkpointId),
    ).toEqual(["checkpoint-after-resume", "checkpoint-resume"]);
    expect(
      await resumeCore.listRecoveryCandidates("project-a", "grant-a"),
    ).toEqual([]);
    expect(
      await resumeCore.execute({
        schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
        requestId: "request-resume-again",
        command: "resume_checkpoint",
        projectId: "project-a",
        grantId: "grant-a",
        sessionId: "session-resume",
        checkpointId: checkpoint.checkpointId,
        payloadDigest: checkpoint.integrity.payloadDigest,
        candidateId: "candidate-resume",
        sourceRunId: "run-crashed",
        instruction: "Try the old recovery candidate again.",
        confirmed: true,
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "RECOVERY_STALE" },
    });

    sourcePending.resolve(result("run-crashed", "cancelled", []));
    await sourceRun;
    await resources.checkpoints.close();
    await resources.settings.close();
  });

  it("fails closed for stale bindings, missing confirmation, and extra authority fields", async () => {
    expect(() =>
      decodeContextResumeCoreCommand({
        schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
        requestId: "request-a",
        command: "resume_checkpoint",
        projectId: "project-a",
        grantId: "grant-a",
        sessionId: "session-a",
        checkpointId: "checkpoint-a",
        payloadDigest: "a".repeat(64),
        candidateId: "candidate-a",
        sourceRunId: "run-a",
        instruction: "continue",
        confirmed: false,
      }),
    ).toThrow();
    expect(() =>
      decodeContextResumeCoreCommand({
        schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
        requestId: "request-a",
        command: "list_recovery_candidates",
        projectId: "project-a",
        grantId: "grant-a",
        path: "/tmp/forged",
      }),
    ).toThrow();
  });

  it("deletes an idle session and all checkpoints only through Core confirmation", async () => {
    const resources = await createResources();
    const session = new AgentSession(
      { run: async (_task, options) => result(options?.runId ?? "run", "completed", []) },
      {
        sessionIdFactory: () => "session-delete",
        runIdFactory: () => "run-delete",
        nowFactory: () => new Date("2026-07-31T02:00:00.000Z"),
      },
    );
    const phases: string[] = [];
    const core = createCore(resources, {
      phases,
      checkpointIds: ["checkpoint-delete"],
      candidateIds: [],
    });
    await core.attachSession("project-a", "grant-a", session);
    await session.run("complete");
    await core.captureCheckpoint("project-a", session.id, "terminal");

    const response = await core.execute({
      schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
      requestId: "request-delete",
      command: "delete_session",
      projectId: "project-a",
      grantId: "grant-a",
      sessionId: "session-delete",
      confirmed: true,
    });

    expect(response).toMatchObject({
      ok: true,
      data: {
        kind: "session_deleted",
        deletedCheckpoints: 1,
      },
    });
    expect(await resources.checkpoints.list()).toEqual([]);
    expect(phases).toEqual([
      "checkpoint_capture",
      "delete_before_list",
      "delete_before_commit",
    ]);
    await resources.checkpoints.close();
    await resources.settings.close();
  });

  it("holds an idle execution lease across every awaited delete phase", async () => {
    const resources = await createResources();
    const session = new AgentSession(
      {
        run: async (_task, options) =>
          result(options?.runId ?? "run", "completed", []),
      },
      {
        sessionIdFactory: () => "session-delete-lease",
        runIdFactory: () => "run-delete-lease",
      },
    );
    const enteredDelete = deferred<void>();
    const continueDelete = deferred<void>();
    const core = new ContextResumeCore({
      checkpointStore: resources.checkpoints,
      settingsStore: resources.settings,
      checkpointIdFactory: () => "checkpoint-delete-lease",
      revalidateCurrentWorkspaceGrant: async ({ phase }) => {
        if (phase === "delete_before_list") {
          enteredDelete.resolve();
          await continueDelete.promise;
        }
      },
      createAgent: () => ({
        run: async (_task, options) =>
          result(options?.runId ?? "run", "completed", []),
      }),
      createFreshApprovalSession: () => ({
        approvalCallback: async (request) => ({
          requestId: request.requestId,
          callDigest: request.callDigest,
          decision: "denied",
        }),
        approvalAuthorizationValidator: () => false,
        close: () => {},
      }),
    });
    await core.attachSession("project-a", "grant-a", session);
    await core.captureCheckpoint("project-a", session.id, "terminal");

    const deleting = core.execute({
      schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
      requestId: "request-delete-lease",
      command: "delete_session",
      projectId: "project-a",
      grantId: "grant-a",
      sessionId: session.id,
      confirmed: true,
    });
    await enteredDelete.promise;
    await expect(session.run("race the deletion")).rejects.toThrow(
      "reserved by a Core-owned lifecycle operation",
    );
    continueDelete.resolve();
    await expect(deleting).resolves.toMatchObject({
      ok: true,
      data: { deletedCheckpoints: 1 },
    });
    await resources.checkpoints.close();
    await resources.settings.close();
  });

  it("reports an exact committed count when session deletion is partial", async () => {
    const resources = await createResources();
    const session = new AgentSession(
      { run: async (_task, options) => result(options?.runId ?? "run", "completed", []) },
      {
        sessionIdFactory: () => "session-partial-delete",
        runIdFactory: (() => {
          const ids = ["run-delete-a", "run-delete-b"];
          return () => ids.shift() ?? "run-delete-fallback";
        })(),
        nowFactory: () => new Date("2026-07-31T02:10:00.000Z"),
      },
    );
    let deletes = 0;
    const partialStore: ContextResumeCheckpointStore = {
      list: (filter) => resources.checkpoints.list(filter),
      read: (checkpointId) => resources.checkpoints.read(checkpointId),
      write: (checkpoint) => resources.checkpoints.write(checkpoint),
      delete: async (checkpointId) => {
        deletes += 1;
        if (deletes === 2) {
          throw new Error("deterministic second delete fault");
        }
        return resources.checkpoints.delete(checkpointId);
      },
    };
    const core = createCore(
      { checkpoints: partialStore, settings: resources.settings },
      {
        phases: [],
        checkpointIds: [
          "checkpoint-delete-a",
          "checkpoint-delete-b",
        ],
        candidateIds: [],
      },
    );
    await core.attachSession("project-a", "grant-a", session);
    await session.run("first");
    await core.captureCheckpoint("project-a", session.id, "terminal");
    await session.run("second");
    await core.captureCheckpoint("project-a", session.id, "terminal");

    const response = await core.execute({
      schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
      requestId: "request-partial-delete",
      command: "delete_session",
      projectId: "project-a",
      grantId: "grant-a",
      sessionId: session.id,
      confirmed: true,
    });

    expect(response).toEqual({
      schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
      requestId: "request-partial-delete",
      ok: false,
      error: {
        code: "DELETE_PARTIAL",
        message:
          "The Context/Resume Core request could not be completed.",
        details: {
          committed: true,
          deletedCheckpoints: 1,
        },
      },
    });
    expect(await resources.checkpoints.list()).toHaveLength(1);
    await resources.checkpoints.close();
    await resources.settings.close();
  });

  it("advances checkpoint sequence after a real committed write fault", async () => {
    const root = await mkdtemp(join(tmpdir(), "context-resume-commit-"));
    roots.push(root);
    let injected = false;
    const checkpoints = await FileSessionCheckpointStore.open(
      join(root, "checkpoints"),
      {
        faultInjector: {
          inject(point) {
            if (point === "after_checkpoint_commit" && !injected) {
              injected = true;
              throw new Error("deterministic committed write fault");
            }
          },
        },
      },
    );
    const settings = await FileSharedSettingsStore.open(
      join(root, "settings"),
    );
    const session = new AgentSession(
      {
        run: async (_task, options) =>
          result(options?.runId ?? "run", "completed", []),
      },
      { sessionIdFactory: () => "session-commit-sequence" },
    );
    const core = createCore(
      { checkpoints, settings },
      {
        phases: [],
        checkpointIds: ["checkpoint-commit-a", "checkpoint-commit-b"],
        candidateIds: [],
      },
    );
    await core.attachSession("project-a", "grant-a", session);

    await expect(
      core.captureCheckpoint("project-a", session.id, "terminal"),
    ).rejects.toMatchObject({ committed: true });
    await core.captureCheckpoint("project-a", session.id, "terminal");
    expect(
      (await checkpoints.list({
        projectId: "project-a",
        sessionId: session.id,
      })).map((item) => item.sequence),
    ).toEqual([1, 0]);
    await checkpoints.close();
    await settings.close();
  });

  it("counts a real committed delete fault as a partial committed result", async () => {
    const root = await mkdtemp(join(tmpdir(), "context-delete-commit-"));
    roots.push(root);
    let injected = false;
    const checkpoints = await FileSessionCheckpointStore.open(
      join(root, "checkpoints"),
      {
        faultInjector: {
          inject(point) {
            if (
              point === "after_checkpoint_delete_commit" &&
              !injected
            ) {
              injected = true;
              throw new Error("deterministic committed delete fault");
            }
          },
        },
      },
    );
    const settings = await FileSharedSettingsStore.open(
      join(root, "settings"),
    );
    const session = new AgentSession(
      {
        run: async (_task, options) =>
          result(options?.runId ?? "run", "completed", []),
      },
      { sessionIdFactory: () => "session-delete-commit" },
    );
    const core = createCore(
      { checkpoints, settings },
      {
        phases: [],
        checkpointIds: ["checkpoint-delete-commit"],
        candidateIds: [],
      },
    );
    await core.attachSession("project-a", "grant-a", session);
    await core.captureCheckpoint("project-a", session.id, "terminal");

    await expect(
      core.execute({
        schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
        requestId: "request-delete-commit",
        command: "delete_session",
        projectId: "project-a",
        grantId: "grant-a",
        sessionId: session.id,
        confirmed: true,
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: "DELETE_PARTIAL",
        details: { committed: true, deletedCheckpoints: 1 },
      },
    });
    expect(await checkpoints.list()).toEqual([]);
    await checkpoints.close();
    await settings.close();
  });

  it("fails fast at the 16 KiB context floor and then trims history safely", async () => {
    const resources = await createResources();
    await resources.settings.update(0, {
      contextMaxMessages: 8,
      contextMaxBytes: 16 * 1024,
    });
    const pending = deferred<AgentResult>();
    let sourceCalls = 0;
    const source = new AgentSession(
      {
        run: async (_task, options) => {
          sourceCalls += 1;
          if (sourceCalls > 1) return pending.promise;
          return result(options?.runId ?? "seed", "completed", [
            { role: "user", content: "old" },
            { role: "assistant", content: "x".repeat(40_000) },
          ]);
        },
      },
      {
        sessionIdFactory: () => "session-budget",
        runIdFactory: (() => {
          const ids = ["run-budget-seed", "run-budget-crash"];
          return () => ids.shift() ?? "run-budget-fallback";
        })(),
      },
    );
    const writer = createCore(resources, {
      phases: [],
      checkpointIds: ["checkpoint-budget"],
      candidateIds: ["candidate-budget"],
    });
    await writer.attachSession("project-a", "grant-a", source);
    await source.run("seed");
    const interrupted = source.run("interrupt");
    const checkpoint = await writer.captureCheckpoint(
      "project-a",
      source.id,
      "crash_boundary",
    );
    let agentCreations = 0;
    let restoredContext: Message[] = [];
    const core = new ContextResumeCore({
      checkpointStore: resources.checkpoints,
      settingsStore: resources.settings,
      runIdFactory: () => "run-budget-fresh",
      checkpointIdFactory: () => "checkpoint-budget-successor",
      revalidateCurrentWorkspaceGrant: async () => {},
      createAgent: () => {
        agentCreations += 1;
        return {
          run: async (_task, options) => {
            restoredContext = options?.contextMessages ?? [];
            return result(
              options?.runId ?? "missing",
              "completed",
              [],
            );
          },
        };
      },
      createFreshApprovalSession: () => ({
        approvalCallback: async (request) => ({
          requestId: request.requestId,
          callDigest: request.callDigest,
          decision: "denied",
        }),
        approvalAuthorizationValidator: () => false,
        close: () => {},
      }),
    });
    const request = {
      schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
      projectId: "project-a",
      grantId: "grant-a",
      sessionId: source.id,
      checkpointId: checkpoint.checkpointId,
      payloadDigest: checkpoint.integrity.payloadDigest,
      candidateId: "candidate-budget",
      sourceRunId: "run-budget-crash",
      confirmed: true,
    } as const;
    expect(
      await core.execute({
        ...request,
        requestId: "request-budget-too-large",
        command: "resume_checkpoint",
        instruction: "y".repeat(20_000),
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "CONTEXT_BUDGET_EXCEEDED" },
    });
    expect(agentCreations).toBe(0);

    expect(
      await core.execute({
        ...request,
        requestId: "request-budget-trimmed",
        command: "resume_checkpoint",
        instruction: "Re-read the current files.",
      }),
    ).toMatchObject({ ok: true });
    expect(agentCreations).toBe(1);
    expect(restoredContext).toEqual([]);

    pending.resolve(result("run-budget-crash", "cancelled", []));
    await interrupted;
    await resources.checkpoints.close();
    await resources.settings.close();
  });

  it("aborts an active recovery without holding the global lifecycle barrier", async () => {
    const resources = await createResources();
    const sourcePending = deferred<AgentResult>();
    const source = new AgentSession(
      { run: () => sourcePending.promise },
      {
        sessionIdFactory: () => "session-close-resume",
        runIdFactory: () => "run-close-source",
      },
    );
    const writer = createCore(resources, {
      phases: [],
      checkpointIds: ["checkpoint-close-source"],
      candidateIds: ["candidate-close-source"],
    });
    await writer.attachSession("project-a", "grant-a", source);
    const sourceRun = source.run("interrupted");
    const checkpoint = await writer.captureCheckpoint(
      "project-a",
      source.id,
      "crash_boundary",
    );
    const runEntered = deferred<void>();
    let observedAbort = false;
    const core = new ContextResumeCore({
      checkpointStore: resources.checkpoints,
      settingsStore: resources.settings,
      runIdFactory: () => "run-close-fresh",
      checkpointIdFactory: () => "checkpoint-close-successor",
      revalidateCurrentWorkspaceGrant: async () => {},
      createAgent: () => ({
        run: async (_task, options) => {
          runEntered.resolve();
          return new Promise<AgentResult>((resolve) => {
            const finish = () => {
              observedAbort = true;
              resolve(
                result(
                  options?.runId ?? "missing",
                  "cancelled",
                  [],
                ),
              );
            };
            if (options?.signal?.aborted) {
              finish();
            } else {
              options?.signal?.addEventListener("abort", finish, {
                once: true,
              });
            }
          });
        },
      }),
      createFreshApprovalSession: () => ({
        approvalCallback: async (request) => ({
          requestId: request.requestId,
          callDigest: request.callDigest,
          decision: "denied",
        }),
        approvalAuthorizationValidator: () => false,
        close: () => {},
      }),
    });
    const recovering = core.execute({
      schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
      requestId: "request-close-resume",
      command: "resume_checkpoint",
      projectId: "project-a",
      grantId: "grant-a",
      sessionId: source.id,
      checkpointId: checkpoint.checkpointId,
      payloadDigest: checkpoint.integrity.payloadDigest,
      candidateId: "candidate-close-source",
      sourceRunId: "run-close-source",
      instruction: "Re-read before continuing.",
      confirmed: true,
    });
    await runEntered.promise;
    await core.close();
    expect(observedAbort).toBe(true);
    await expect(recovering).resolves.toMatchObject({
      ok: false,
      error: { code: "CORE_FAILURE" },
    });

    sourcePending.resolve(result("run-close-source", "cancelled", []));
    await sourceRun;
    await resources.checkpoints.close();
    await resources.settings.close();
  });

  it("rejects authority-bearing or accessor restored Session context", () => {
    expect(
      () =>
        new AgentSession(
          { run: async () => result("run", "completed", []) },
          {
            restoredContext: {
              sessionId: "session-invalid",
              messages: [
                {
                  role: "assistant",
                  content: "text",
                  providerState: { secret: true },
                },
              ] as never,
              contextBoundaries: [],
            },
          },
        ),
    ).toThrow("Restored context may contain only user and assistant text.");

    let getterRead = false;
    const message = Object.defineProperty(
      { role: "user" },
      "content",
      {
        enumerable: true,
        get() {
          getterRead = true;
          return "unsafe";
        },
      },
    );
    expect(
      () =>
        new AgentSession(
          { run: async () => result("run", "completed", []) },
          {
            restoredContext: {
              sessionId: "session-accessor",
              messages: [message] as never,
              contextBoundaries: [],
            },
          },
        ),
    ).toThrow("Restored context may contain only user and assistant text.");
    expect(getterRead).toBe(false);

    let boundaryGetterRead = false;
    const boundary = Object.defineProperty(
      { runId: "run-boundary" },
      "timestamp",
      {
        enumerable: true,
        get() {
          boundaryGetterRead = true;
          return "2026-07-31T00:00:00.000Z";
        },
      },
    );
    expect(
      () =>
        new AgentSession(
          { run: async () => result("run", "completed", []) },
          {
            restoredContext: {
              sessionId: "session-boundary-accessor",
              messages: [],
              contextBoundaries: [boundary] as never,
            },
          },
        ),
    ).toThrow("Restored context boundary is invalid.");
    expect(boundaryGetterRead).toBe(false);

    const customMessages: unknown[] = [];
    Object.setPrototypeOf(customMessages, {});
    expect(
      () =>
        new AgentSession(
          { run: async () => result("run", "completed", []) },
          {
            restoredContext: {
              sessionId: "session-custom-array",
              messages: customMessages as never,
              contextBoundaries: [],
            },
          },
        ),
    ).toThrow("Restored session context is invalid.");

    expect(
      () =>
        new AgentSession(
          { run: async () => result("run", "completed", []) },
          {
            restoredContext: {
              sessionId: "session-too-many-messages",
              messages: Array.from({ length: 129 }, () => ({
                role: "user",
                content: "bounded",
              })) as never,
              contextBoundaries: [],
            },
          },
        ),
    ).toThrow("Restored session context is invalid.");
  });
});

async function createResources(): Promise<{
  root: string;
  checkpoints: FileSessionCheckpointStore;
  settings: FileSharedSettingsStore;
}> {
  const root = await mkdtemp(join(tmpdir(), "context-resume-core-"));
  roots.push(root);
  return {
    root,
    checkpoints: await FileSessionCheckpointStore.open(
      join(root, "checkpoints"),
    ),
    settings: await FileSharedSettingsStore.open(
      join(root, "settings"),
      { nowFactory: () => new Date("2026-07-31T00:00:00.000Z") },
    ),
  };
}

function createCore(
  resources: {
    checkpoints: ContextResumeCheckpointStore;
    settings: FileSharedSettingsStore;
  },
  options: {
    phases: string[];
    checkpointIds: string[];
    candidateIds: string[];
  },
): ContextResumeCore {
  return new ContextResumeCore({
    checkpointStore: resources.checkpoints,
    settingsStore: resources.settings,
    checkpointIdFactory: () =>
      options.checkpointIds.shift() ?? "checkpoint-fallback",
    candidateIdFactory: () =>
      options.candidateIds.shift() ?? "candidate-fallback",
    runIdFactory: () => "run-fresh",
    nowFactory: () => new Date("2026-07-31T00:05:00.000Z"),
    revalidateCurrentWorkspaceGrant: async ({ phase }) => {
      options.phases.push(phase);
    },
    createAgent: () => ({
      run: async (_task, runOptions) =>
        result(runOptions?.runId ?? "missing", "completed", []),
    }),
    createFreshApprovalSession: () => ({
      approvalCallback: async (request) => ({
        requestId: request.requestId,
        callDigest: request.callDigest,
        decision: "denied",
      }),
      approvalAuthorizationValidator: () => false,
      close: () => {},
    }),
  });
}

function result(
  runId: string,
  stopReason: AgentResult["stopReason"],
  messages: Message[],
): AgentResult {
  return {
    runId,
    status: stopReason,
    stopReason,
    messages,
    steps: 1,
    usage: {},
    workspaceDiff: {
      status: "unchanged",
      source: "declared_read_only",
      filesChanged: 0,
      files: [],
      truncation: { truncated: false, omittedFiles: 0 },
    },
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolve = (_value: T) => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function timestampFactory(values: string[]): () => Date {
  return () =>
    new Date(values.shift() ?? "2026-07-31T00:00:10.000Z");
}
