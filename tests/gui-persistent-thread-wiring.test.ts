import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentLoop } from "../src/agent/agent-loop.js";
import type { ModelResponse } from "../src/core/types.js";
import {
  GUI_CORE_SCHEMA_VERSION,
  type GuiCoreResponseData,
} from "../src/gui-prototype/core-contract.js";
import {
  GUI_THREAD_SCHEMA_VERSION,
  decodeGuiThreadCommand,
  decodeGuiThreadResponse,
  type GuiThreadProjection,
  type GuiThreadResponseData,
} from "../src/gui-thread/thread-contract.js";
import {
  applyGuiThreadCatalog,
  applyGuiThreadInstructionAccepted,
  applyGuiThreadProjection,
  bindGuiThreadBrowserState,
} from "../src/gui-thread/thread-browser-state.js";
import {
  renderGuiThreadCatalog,
  renderGuiThreadHistory,
} from "../src/gui-thread/thread-browser-view.js";
import {
  GuiThreadTransportError,
  HttpGuiThreadTransport,
} from "../src/gui-thread/thread-transport.js";
import { LocalGuiCoreHost } from "../src/gui-host/local-core-host.js";
import { createLocalGuiHostResources } from "../src/gui-host/runtime-resources.js";
import { ProjectGrantStore } from "../src/gui-host/project-grants.js";
import type { ModelAdapter, ModelCallOptions } from "../src/models/model.js";
import { AgentSession } from "../src/session/agent-session.js";
import { FileThreadStore } from "../src/thread/file-thread-store.js";
import type { ThreadSummarizer } from "../src/thread/thread.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import { InMemoryTrajectorySink } from "../src/trajectory/trajectory.js";
import { DeclaredReadOnlyWorkspaceDiffTracker } from "../src/trajectory/workspace-diff.js";

const closeCallbacks: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closeCallbacks.length > 0) {
    await closeCallbacks.pop()!().catch(() => undefined);
  }
});

describe("GUI persistent Thread wiring", () => {
  it("strictly rejects renderer authority and unsafe or oversized projections", () => {
    expect(() =>
      decodeGuiThreadCommand({
        schemaVersion: 1,
        requestId: "thread-request",
        projectId: "project-1",
        grantId: "grant-1",
        command: "open_thread",
        threadId: "thread-1",
        path: "/renderer/forbidden",
      }),
    ).toThrow("Invalid GUI Thread request");
    expect(() =>
      decodeGuiThreadCommand({
        schemaVersion: 1,
        requestId: "thread-request",
        projectId: "project-1",
        grantId: "grant-1",
        command: "continue_thread",
        threadId: "thread-1",
        instruction: "x".repeat(64 * 1024 + 1),
      }),
    ).toThrow("Invalid GUI Thread request");
    expect(() =>
      decodeGuiThreadResponse({
        schemaVersion: 1,
        requestId: "thread-request",
        ok: true,
        data: {
          kind: "thread_opened",
          projectId: "project-1",
          thread: {
            ...safeThreadProjection(),
            providerState: { private: true },
          },
        },
      }),
    ).toThrow("Invalid GUI Thread success response");
  });

  it("keeps renderer Thread state project-bound and accepts only correlated safe transport data", async () => {
    const project = { projectId: "project-1", grantId: "grant-1" };
    let state = bindGuiThreadBrowserState(undefined, project);
    const projection = safeThreadProjection();
    state = applyGuiThreadCatalog(
      state,
      [
        {
          threadId: projection.threadId,
          title: projection.title,
          createdAt: projection.createdAt,
          updatedAt: projection.updatedAt,
          messageCount: 0,
          runCount: 0,
        },
      ],
      false,
    );
    state = applyGuiThreadProjection(state, projection);
    expect(JSON.stringify(renderGuiThreadCatalog(state))).toContain("thread-open");
    expect(JSON.stringify(renderGuiThreadHistory(state))).toContain("不会恢复 provider state");
    expect(JSON.stringify(renderGuiThreadHistory(state))).not.toContain("thread-create");
    state = applyGuiThreadInstructionAccepted(
      state,
      projection.threadId,
      "session-current",
    );
    expect(state.currentSessionId).toBe("session-current");
    const rebound = bindGuiThreadBrowserState(state, {
      projectId: "project-2",
      grantId: "grant-2",
    });
    expect(rebound.catalog).toEqual([]);
    expect(rebound.selected).toBeUndefined();
    expect(rebound.currentSessionId).toBeUndefined();

    const transport = new HttpGuiThreadTransport(async (command) => ({
      schemaVersion: 1,
      requestId: (command as { requestId: string }).requestId,
      ok: true,
      data: {
        kind: "thread_opened",
        projectId: project.projectId,
        thread: projection,
      },
    }));
    await expect(
      transport.command({
        command: "open_thread",
        ...project,
        threadId: projection.threadId,
      }),
    ).resolves.toMatchObject({ kind: "thread_opened" });

    const hostile = new HttpGuiThreadTransport(async (command) => ({
      schemaVersion: 1,
      requestId: (command as { requestId: string }).requestId,
      ok: true,
      data: {
        kind: "thread_opened",
        projectId: project.projectId,
        thread: { ...projection, checkpoint: "private" },
      },
    }));
    await expect(
      hostile.command({
        command: "open_thread",
        ...project,
        threadId: projection.threadId,
      }),
    ).rejects.toBeInstanceOf(GuiThreadTransportError);
  });

  it("persists, scopes, lists, opens, and continues Threads across Host restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-gui-thread-restart-"));
    const storage = join(root, "host");
    const alpha = join(root, "alpha");
    const beta = join(root, "beta");
    await mkdir(storage);
    await mkdir(alpha);
    await mkdir(beta);
    let resources = await createLocalGuiHostResources({
      storageDirectory: storage,
      directoryPicker: new QueueDirectoryPicker([alpha, beta]),
      provider: { mode: "offline_fake" },
    });
    let closed = false;
    closeCallbacks.push(async () => {
      if (!closed) await resources.close();
    });
    const alphaProject = await grantProject(resources.host, "grant-alpha");
    const betaProject = await grantProject(resources.host, "grant-beta");
    const created = await threadSuccess(resources.host, "create-alpha", {
      command: "create_thread",
      ...alphaProject,
    });
    expect(created.kind).toBe("thread_created");
    if (created.kind !== "thread_created") throw new Error("Missing Thread.");
    const threadId = created.thread.threadId;

    const first = await threadSuccess(resources.host, "continue-1", {
      command: "continue_thread",
      ...alphaProject,
      threadId,
      instruction: "first safe turn",
    });
    expect(first).toMatchObject({
      kind: "thread_instruction_accepted",
      createsFreshSession: true,
      createsFreshRun: true,
      requiresFreshApproval: true,
      restoresProviderState: false,
      restoresToolCalls: false,
      restoresApprovals: false,
      restoresGrants: false,
    });
    if (first.kind !== "thread_instruction_accepted") throw new Error("Missing run.");
    await waitForHistory(resources.host, alphaProject, threadId, 2, 1);

    const second = await threadSuccess(resources.host, "continue-2", {
      command: "continue_thread",
      ...alphaProject,
      threadId,
      instruction: "second safe turn",
    });
    if (second.kind !== "thread_instruction_accepted") throw new Error("Missing run.");
    expect(second.sessionId).not.toBe(first.sessionId);
    expect(second.runId).not.toBe(first.runId);
    await waitForHistory(resources.host, alphaProject, threadId, 4, 2);

    const betaList = await threadSuccess(resources.host, "list-beta", {
      command: "list_threads",
      ...betaProject,
    });
    expect(betaList).toMatchObject({ kind: "thread_catalog", threads: [] });
    const crossScope = await resources.host.executeThread(
      threadCommand("cross-scope", {
        command: "open_thread",
        ...betaProject,
        threadId,
      }),
    );
    expect(crossScope).toMatchObject({
      ok: false,
      error: { code: "THREAD_NOT_FOUND" },
    });

    await resources.close();
    closed = true;
    resources = await createLocalGuiHostResources({
      storageDirectory: storage,
      directoryPicker: new QueueDirectoryPicker([]),
      provider: { mode: "offline_fake" },
    });
    closed = false;

    const list = await threadSuccess(resources.host, "list-after-restart", {
      command: "list_threads",
      ...alphaProject,
    });
    expect(list).toMatchObject({
      kind: "thread_catalog",
      truncated: false,
      threads: [{ threadId, messageCount: 4, runCount: 2 }],
    });
    const opened = await threadSuccess(resources.host, "open-after-restart", {
      command: "open_thread",
      ...alphaProject,
      threadId,
    });
    expect(opened.kind).toBe("thread_opened");
    if (opened.kind !== "thread_opened") throw new Error("Missing history.");
    expect(opened.thread.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(JSON.stringify(opened)).not.toMatch(
      /canonicalPath|providerState|toolCalls|toolInput|toolOutput|checkpoint|trajectory|apiKey|grantId/u,
    );

    const third = await threadSuccess(resources.host, "continue-after-restart", {
      command: "continue_thread",
      ...alphaProject,
      threadId,
      instruction: "third safe turn after restart",
    });
    if (third.kind !== "thread_instruction_accepted") throw new Error("Missing run.");
    expect(third.sessionId).not.toBe(second.sessionId);
    expect(third.runId).not.toBe(second.runId);
    await waitForHistory(resources.host, alphaProject, threadId, 6, 3);
  });

  it("isolates cancelled and failed runs from durable chat while allowing a fresh next Session", async () => {
    const fixture = await createDirectHostFixture([
      new AbortableModel(),
      new FailingModel(),
      new CompletingModel("safe answer"),
    ]);
    const created = await threadSuccess(fixture.host, "create", {
      command: "create_thread",
      ...fixture.project,
    });
    if (created.kind !== "thread_created") throw new Error("Missing Thread.");
    const threadId = created.thread.threadId;

    const cancelled = await threadSuccess(fixture.host, "cancel-start", {
      command: "continue_thread",
      ...fixture.project,
      threadId,
      instruction: "cancel this turn",
    });
    if (cancelled.kind !== "thread_instruction_accepted") throw new Error("Missing run.");
    const cancel = await coreSuccess(fixture.host, "cancel", {
      command: "cancel_run",
      ...fixture.project,
      sessionId: cancelled.sessionId,
      runId: cancelled.runId,
    });
    expect(cancel.kind).toBe("cancel_requested");
    await waitForHistory(fixture.host, fixture.project, threadId, 0, 1);

    const failed = await threadSuccess(fixture.host, "failure-start", {
      command: "continue_thread",
      ...fixture.project,
      threadId,
      instruction: "fail this turn",
    });
    if (failed.kind !== "thread_instruction_accepted") throw new Error("Missing run.");
    expect(failed.sessionId).not.toBe(cancelled.sessionId);
    await waitForHistory(fixture.host, fixture.project, threadId, 0, 2);

    const completed = await threadSuccess(fixture.host, "success-start", {
      command: "continue_thread",
      ...fixture.project,
      threadId,
      instruction: "complete fresh turn",
    });
    if (completed.kind !== "thread_instruction_accepted") throw new Error("Missing run.");
    expect(new Set([cancelled.sessionId, failed.sessionId, completed.sessionId]).size).toBe(3);
    const opened = await waitForHistory(
      fixture.host,
      fixture.project,
      threadId,
      2,
      3,
    );
    expect(opened.thread.messages.map((message) => message.content)).toEqual([
      "complete fresh turn",
      "safe answer",
    ]);
  });

  it("quarantines a corrupt Thread without losing the project catalog", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-gui-thread-corrupt-"));
    const storage = join(root, "host");
    const workspace = join(root, "workspace");
    await mkdir(storage);
    await mkdir(workspace);
    const resources = await createLocalGuiHostResources({
      storageDirectory: storage,
      directoryPicker: new QueueDirectoryPicker([workspace]),
      provider: { mode: "offline_fake" },
    });
    closeCallbacks.push(() => resources.close());
    const project = await grantProject(resources.host, "grant");
    const first = await threadSuccess(resources.host, "first", {
      command: "create_thread",
      ...project,
    });
    const second = await threadSuccess(resources.host, "second", {
      command: "create_thread",
      ...project,
    });
    if (first.kind !== "thread_created" || second.kind !== "thread_created") {
      throw new Error("Missing Threads.");
    }
    const corruptName = `${createHash("sha256")
      .update(first.thread.threadId)
      .digest("hex")}.json`;
    await writeFile(
      join(storage, "persistent-threads", "threads", corruptName),
      "{broken",
      "utf8",
    );
    const list = await threadSuccess(resources.host, "list", {
      command: "list_threads",
      ...project,
    });
    expect(list).toMatchObject({
      kind: "thread_catalog",
      threads: [{ threadId: second.thread.threadId }],
    });
  });
});

async function createDirectHostFixture(models: ModelAdapter[]) {
  const root = await mkdtemp(join(tmpdir(), "studyai-gui-thread-direct-"));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const grants = await ProjectGrantStore.create();
  const threads = await FileThreadStore.open(join(root, "threads"));
  const host = new LocalGuiCoreHost({
    grantStore: grants,
    directoryPicker: new QueueDirectoryPicker([workspace]),
    threadStore: threads,
    threadSummarizer: deterministicSummarizer(),
    sessionFactory: (canonicalWorkspace, options) => {
      const model = models.shift();
      if (!model) throw new Error("Missing fixture model.");
      return new AgentSession(
        new AgentLoop(
          model,
          new ToolRegistry(),
          new InMemoryTrajectorySink(),
          {
            cwd: canonicalWorkspace,
            workspaceDiffTracker: new DeclaredReadOnlyWorkspaceDiffTracker(),
          },
        ),
        options,
      );
    },
  });
  closeCallbacks.push(async () => {
    await host.close();
    await threads.close();
    await grants.close();
  });
  return { host, project: await grantProject(host, "grant") };
}

function deterministicSummarizer(): ThreadSummarizer {
  return {
    summarize: async () => ({
      content: "deterministic summary",
      redacted: false,
      truncated: false,
    }),
  };
}

class QueueDirectoryPicker {
  constructor(private readonly directories: string[]) {}
  async pickDirectory(): Promise<string | undefined> {
    return this.directories.shift();
  }
}

class AbortableModel implements ModelAdapter {
  readonly name = "abortable-thread-model";
  async complete(
    _request: Parameters<ModelAdapter["complete"]>[0],
    options: ModelCallOptions = {},
  ): Promise<ModelResponse> {
    return new Promise((_resolve, reject) => {
      const cancel = () => reject(new Error("cancelled"));
      if (options.signal?.aborted) return cancel();
      options.signal?.addEventListener("abort", cancel, { once: true });
    });
  }
}

class FailingModel implements ModelAdapter {
  readonly name = "failing-thread-model";
  async complete(): Promise<ModelResponse> {
    throw new Error("fixture failure");
  }
}

class CompletingModel implements ModelAdapter {
  readonly name = "completing-thread-model";
  constructor(private readonly answer: string) {}
  async complete(): Promise<ModelResponse> {
    return { content: this.answer, toolCalls: [] };
  }
}

async function grantProject(host: LocalGuiCoreHost, requestId: string) {
  const data = await coreSuccess(host, requestId, {
    command: "request_project_grant",
  });
  if (data.kind !== "project_granted") throw new Error("Missing project grant.");
  return {
    projectId: data.project.projectId,
    grantId: data.project.grantId,
  };
}

async function coreSuccess(
  host: LocalGuiCoreHost,
  requestId: string,
  input: Record<string, unknown>,
): Promise<GuiCoreResponseData> {
  const response = await host.execute({
    schemaVersion: GUI_CORE_SCHEMA_VERSION,
    requestId,
    ...input,
  });
  expect(response.ok).toBe(true);
  if (!response.ok) throw new Error(response.error.message);
  return response.data;
}

async function threadSuccess(
  host: LocalGuiCoreHost,
  requestId: string,
  input: Record<string, unknown>,
): Promise<GuiThreadResponseData> {
  const response = await host.executeThread(threadCommand(requestId, input));
  expect(response.ok).toBe(true);
  if (!response.ok) throw new Error(response.error.message);
  return response.data;
}

function threadCommand(requestId: string, input: Record<string, unknown>) {
  return {
    schemaVersion: GUI_THREAD_SCHEMA_VERSION,
    requestId,
    ...input,
  };
}

async function waitForHistory(
  host: LocalGuiCoreHost,
  project: { projectId: string; grantId: string },
  threadId: string,
  messageCount: number,
  runCount: number,
) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const response = await host.executeThread(
      threadCommand(`wait-${runCount}-${attempt}`, {
        command: "open_thread",
        ...project,
        threadId,
      }),
    );
    if (
      response.ok &&
      response.data.kind === "thread_opened" &&
      response.data.thread.messageCount === messageCount &&
      response.data.thread.runCount === runCount
    ) {
      return response.data;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("Timed out waiting for persistent Thread commit.");
}

function safeThreadProjection(): GuiThreadProjection {
  return {
    threadId: "thread-1",
    title: "Safe",
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    messageCount: 0,
    runCount: 0,
    messages: [],
    historyTruncated: false,
    continuation: {
      createsFreshSession: true,
      createsFreshRun: true,
      revalidatesWorkspaceAndPermissions: true,
      requiresFreshApproval: true,
      restoresProviderState: false,
      restoresToolCalls: false,
      restoresApprovals: false,
      restoresGrants: false,
    },
  };
}
