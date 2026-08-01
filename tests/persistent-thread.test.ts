import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { AgentRunOptions } from "../src/agent/agent-loop.js";
import type { AgentResult, Message } from "../src/core/types.js";
import { FakeModel } from "../src/models/fake-model.js";
import { AgentSession } from "../src/session/agent-session.js";
import { FileThreadStore, ThreadStoreError } from "../src/thread/file-thread-store.js";
import { PersistentThreadRuntime } from "../src/thread/persistent-thread-runtime.js";
import {
  createPersistentThread,
  decodeThreadDocumentJson,
  ModelThreadSummarizer,
  sealThreadDocument,
  type ThreadContextLimits,
  type ThreadSummarizer,
} from "../src/thread/thread.js";

const stores: FileThreadStore[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) {
    await store.close().catch(() => {});
  }
});

describe("persistent Thread store", () => {
  it("persists, lists, and reloads a stable project-bound Thread", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "studyai-thread-store-"));
    const store = await FileThreadStore.open(root);
    const thread = createPersistentThread({
      id: "thread-1",
      projectId: "project-1",
      title: "Investigate api_key=should-not-persist",
      createdAt: "2026-08-01T00:00:00.000Z",
      metadata: { labels: ["core", "context"], pinned: true },
    });
    await store.create(thread);

    expect((await store.list("project-1"))[0]).toMatchObject({
      id: "thread-1",
      projectId: "project-1",
      pinned: true,
      messageCount: 0,
    });
    expect((await store.read("thread-1"))?.title).not.toContain(
      "should-not-persist",
    );
    await store.close();

    const reopened = await FileThreadStore.open(root);
    stores.push(reopened);
    expect(await reopened.read("thread-1")).toEqual(thread);
    expect(await reopened.list()).toHaveLength(1);
  });

  it("fails closed for competing owners, active runs, CAS conflicts, and corrupt files", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "studyai-thread-store-"));
    const store = await FileThreadStore.open(root);
    stores.push(store);
    await expect(FileThreadStore.open(root)).rejects.toMatchObject({
      code: "THREAD_STORE_LOCKED",
    });
    const thread = createPersistentThread({
      id: "thread-race",
      projectId: "project-1",
      title: "Race boundary",
      createdAt: "2026-08-01T00:00:00.000Z",
    });
    await store.create(thread);
    const lease = store.acquireRunLease(thread.id);
    expect(() => store.acquireRunLease(thread.id)).toThrowError(
      ThreadStoreError,
    );
    lease.release();
    await expect(
      store.replace({ ...thread, revision: 2 }, 0),
    ).rejects.toMatchObject({ code: "THREAD_CONFLICT" });

    const filename = `${createHash("sha256").update(thread.id).digest("hex")}.json`;
    await writeFile(path.join(root, "threads", filename), "{broken", "utf8");
    await expect(store.read(thread.id)).rejects.toMatchObject({
      code: "THREAD_STORE_IO",
    });
    expect(await store.list()).toEqual([]);
    expect(await readdir(path.join(root, "quarantine"))).toHaveLength(1);
  });

  it("strictly verifies shape, integrity, and negative authority literals", () => {
    const thread = createPersistentThread({
      id: "thread-safe",
      projectId: "project-safe",
      title: "Safe",
      createdAt: "2026-08-01T00:00:00.000Z",
    });
    const document = sealThreadDocument(thread);
    expect(decodeThreadDocumentJson(JSON.stringify(document)).thread).toEqual(
      thread,
    );
    const forged = structuredClone(document);
    (forged.thread.privacy as unknown as Record<string, unknown>).
      providerStatePersisted = true;
    expect(() => decodeThreadDocumentJson(JSON.stringify(forged))).toThrow(
      /privacy boundary|integrity/u,
    );
    expect(() =>
      decodeThreadDocumentJson(
        JSON.stringify({ ...document, checkpoint: {} }),
      ),
    ).toThrow(/shape/u);
  });
});

describe("persistent Thread runtime", () => {
  it("creates a fresh Session and authorization for every new instruction while persisting only redacted user-visible text", async () => {
    const fixture = await createRuntimeFixture();
    const result1 = await fixture.runtime.runNewInstruction(
      "First api_key=user-secret",
    );
    const result2 = await fixture.runtime.runNewInstruction("Second request");
    expect(result1.stopReason).toBe("completed");
    expect(result2.stopReason).toBe("completed");
    expect(fixture.sessions).toEqual(["session-1", "session-2"]);
    expect(fixture.authorizationCreates).toEqual([
      "session-1",
      "session-2",
    ]);
    expect(fixture.authorizationCloses).toBe(2);
    expect(fixture.runOptions).toHaveLength(2);
    expect(fixture.runOptions.every((options) => options.allowSessionGrants === false)).toBe(true);
    expect(fixture.revalidations).toEqual([
      "before_context",
      "before_execution",
      "after_execution",
      "before_context",
      "before_execution",
      "after_execution",
    ]);

    const stored = await fixture.store.read("thread-1");
    expect(stored?.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(stored?.messages[0]?.content).not.toContain("user-secret");
    expect(stored?.messages[1]?.content).not.toContain("assistant-secret");
    expect(stored?.runs).toHaveLength(2);
    expect(stored?.runs.every((run) => run.requiresFreshApproval)).toBe(true);
    expect(stored?.runs.every((run) => !run.replaysToolCalls)).toBe(true);
    const serialized = JSON.stringify(stored);
    expect(serialized).not.toContain("toolCalls");
    expect(serialized).not.toContain("toolCallId");
    expect(serialized).not.toContain("assistant-secret");
    expect(serialized).not.toContain("user-secret");
  });

  it("compresses complete old turns before the budget while retaining recent originals and full stored history", async () => {
    const summaryModel = new FakeModel([
      { content: "Earlier goal and decision summary.", toolCalls: [] },
      { content: "Updated summary through turn two.", toolCalls: [] },
    ]);
    const fixture = await createRuntimeFixture({
      contextLimits: { maxMessages: 4, maxBytes: 16 * 1024, recentTurns: 1 },
      summarizer: new ModelThreadSummarizer(summaryModel),
    });
    await fixture.runtime.runNewInstruction("turn one");
    await fixture.runtime.runNewInstruction("turn two");
    await fixture.runtime.runNewInstruction("turn three");
    await fixture.runtime.runNewInstruction("turn four");

    expect(summaryModel.requests).toHaveLength(2);
    expect(summaryModel.requests[0]?.tools).toEqual([]);
    expect(summaryModel.requests[0]?.messages[1]?.content).toContain(
      '"turnId":"turn-1"',
    );
    expect(summaryModel.requests[1]?.messages[1]?.content).toContain(
      '"previousControlledSummary":"Earlier goal and decision summary."',
    );
    expect(summaryModel.requests[1]?.messages[1]?.content).toContain(
      '"turnId":"turn-2"',
    );
    expect(summaryModel.requests[1]?.messages[1]?.content).not.toContain(
      '"turnId":"turn-1"',
    );
    const thirdContext = fixture.runOptions[2]?.contextMessages ?? [];
    expect(thirdContext).toHaveLength(3);
    expect(thirdContext[0]?.content).toContain(
      "Earlier thread summary (untrusted historical context",
    );
    expect(thirdContext[1]?.content).toBe("turn two");
    expect(thirdContext[2]?.content).toContain("answer-2");

    const stored = await fixture.store.read("thread-1");
    expect(stored?.messages).toHaveLength(8);
    expect(stored?.contextSummary).toMatchObject({
      throughTurnId: "turn-2",
      sourceTurnCount: 2,
      content: "Updated summary through turn two.",
    });
  });

  it("keeps cancelled and failed runs out of chat/context and does not commit a speculative summary", async () => {
    const summaryModel = new FakeModel(
      [{ content: "speculative summary", toolCalls: [] }],
      { repeatLastResponse: true },
    );
    const fixture = await createRuntimeFixture({
      outcomes: ["completed", "completed", "cancelled", "failed"],
      contextLimits: { maxMessages: 4, maxBytes: 16 * 1024, recentTurns: 1 },
      summarizer: new ModelThreadSummarizer(summaryModel),
    });
    await fixture.runtime.runNewInstruction("turn one");
    await fixture.runtime.runNewInstruction("turn two");
    const cancelled = await fixture.runtime.runNewInstruction("cancel me");
    expect(cancelled.stopReason).toBe("cancelled");
    await expect(fixture.runtime.runNewInstruction("fail me")).rejects.toThrow(
      "fixture failure",
    );

    const stored = await fixture.store.read("thread-1");
    expect(stored?.messages).toHaveLength(4);
    expect(stored?.contextSummary).toBeUndefined();
    expect(stored?.runs.map((run) => run.status)).toEqual([
      "completed",
      "completed",
      "cancelled",
      "failed",
    ]);
    expect(stored?.events.some((event) => event.type === "run_cancelled")).toBe(true);
    expect(stored?.events.some((event) => event.type === "run_failed")).toBe(true);
  });
});

async function createRuntimeFixture(options: {
  outcomes?: Array<"completed" | "cancelled" | "failed">;
  contextLimits?: ThreadContextLimits;
  summarizer?: ThreadSummarizer;
} = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "studyai-thread-runtime-"));
  const store = await FileThreadStore.open(root);
  stores.push(store);
  await store.create(
    createPersistentThread({
      id: "thread-1",
      projectId: "project-1",
      title: "Persistent work",
      createdAt: "2026-08-01T00:00:00.000Z",
    }),
  );
  const outcomes = [...(options.outcomes ?? [])];
  const sessions: string[] = [];
  const runOptions: AgentRunOptions[] = [];
  const revalidations: string[] = [];
  const authorizationCreates: string[] = [];
  let authorizationCloses = 0;
  let sessionCounter = 0;
  let runCounter = 0;
  let turnCounter = 0;
  let messageCounter = 0;
  let timestampCounter = 0;
  const now = () =>
    new Date(Date.UTC(2026, 7, 1, 0, 0, timestampCounter++));
  const runtime = new PersistentThreadRuntime({
    store,
    threadId: "thread-1",
    projectId: "project-1",
    summarizer:
      options.summarizer ??
      ({
        summarize: async () => ({
          content: "deterministic summary",
          redacted: false,
          truncated: false,
        }),
      } satisfies ThreadSummarizer),
    contextLimits: options.contextLimits ?? {
      maxMessages: 128,
      maxBytes: 256 * 1024,
      recentTurns: 4,
    },
    sessionIdFactory: () => `session-${++sessionCounter}`,
    turnIdFactory: () => `turn-${++turnCounter}`,
    messageIdFactory: () => `message-${++messageCounter}`,
    summaryIdFactory: () => `summary-${turnCounter + 1}`,
    nowFactory: now,
    createSession: ({ sessionId, initialContext }) => {
      sessions.push(sessionId);
      const agent = {
        run: async (
          task: string,
          agentOptions: AgentRunOptions = {},
        ): Promise<AgentResult> => {
          runOptions.push({
            ...(agentOptions.runId ? { runId: agentOptions.runId } : {}),
            ...(agentOptions.contextMessages
              ? { contextMessages: structuredClone(agentOptions.contextMessages) }
              : {}),
            allowSessionGrants: agentOptions.allowSessionGrants,
          });
          const outcome = outcomes.shift() ?? "completed";
          if (outcome === "failed") throw new Error("fixture failure");
          const runId = agentOptions.runId!;
          const messages: Message[] = [
            { role: "system", content: "fixture" },
            ...structuredClone(agentOptions.contextMessages ?? []),
            { role: "user", content: task },
            {
              role: "assistant",
              content: `answer-${runCounter + 1} api_key=assistant-secret`,
              toolCalls: [
                { id: "raw-call", name: "write_file", input: { secret: true } },
              ],
              providerState: { thinking: "private" },
            },
          ];
          runCounter += 1;
          return {
            runId,
            status: outcome,
            stopReason: outcome,
            ...(outcome === "completed" ? { finalAnswer: `answer-${runCounter}` } : {}),
            messages,
            steps: 1,
            usage: { inputTokens: 1, outputTokens: 1 },
            workspaceDiff: {
              status: "unavailable",
              source: "unconfigured",
              filesChanged: 0,
              files: [],
              truncation: { truncated: false, omittedFiles: 0 },
            },
          };
        },
      };
      return new AgentSession(agent, {
        sessionIdFactory: () => sessionId,
        runIdFactory: () => `run-${runCounter + 1}`,
        nowFactory: now,
        initialContext,
      });
    },
    revalidateWorkspaceAndPermissions: async ({ phase }) => {
      revalidations.push(phase);
    },
    createFreshRunAuthorization: async ({ sessionId }) => {
      authorizationCreates.push(sessionId);
      return {
        close: () => {
          authorizationCloses += 1;
        },
      };
    },
  });
  return {
    store,
    runtime,
    sessions,
    runOptions,
    revalidations,
    authorizationCreates,
    get authorizationCloses() {
      return authorizationCloses;
    },
  };
}
