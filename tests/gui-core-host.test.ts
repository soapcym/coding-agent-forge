import {
  mkdir,
  chmod,
  readFile,
  realpath,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { AgentLoop } from "../src/agent/agent-loop.js";
import type { ModelResponse } from "../src/core/types.js";
import {
  GUI_CORE_SCHEMA_VERSION,
  decodeGuiCoreCommand,
  decodeGuiCoreResponse,
  decodeGuiEvent,
  type GuiCoreCommand,
} from "../src/gui-prototype/core-contract.js";
import {
  GUI_INSPECTOR_SCHEMA_VERSION,
  decodeGuiInspectorResponse,
} from "../src/gui-prototype/inspector-contract.js";
import {
  applyCoreEvents,
  createCoreGuiState,
  mergeCoreSnapshot,
  setEventGapFailure,
} from "../src/gui-prototype/core-state.js";
import { responseMatchesCommand } from "../src/gui-prototype/transport.js";
import { FixedDirectoryPicker } from "../src/gui-host/directory-picker.js";
import { startLocalGuiHttpServer } from "../src/gui-host/http-server.js";
import {
  createGrantValidatedReadOnlyTools,
  LocalGuiCoreHost,
  type GuiSessionFactory,
} from "../src/gui-host/local-core-host.js";
import {
  ProjectGrantError,
  ProjectGrantStore,
} from "../src/gui-host/project-grants.js";
import { LocalWorkspaceInspector } from "../src/gui-host/workspace-inspector.js";
import type {
  ModelAdapter,
  ModelCallOptions,
} from "../src/models/model.js";
import { AgentSession } from "../src/session/agent-session.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import type { Tool } from "../src/tools/tool.js";
import { InMemoryTrajectorySink } from "../src/trajectory/trajectory.js";
import { DeclaredReadOnlyWorkspaceDiffTracker } from "../src/trajectory/workspace-diff.js";

function command(
  requestId: string,
  input: CommandInput,
): GuiCoreCommand {
  return {
    schemaVersion: GUI_CORE_SCHEMA_VERSION,
    requestId,
    ...input,
  } as GuiCoreCommand;
}

type CommandInput<T = GuiCoreCommand> = T extends GuiCoreCommand
  ? Omit<T, "schemaVersion" | "requestId">
  : never;

async function successful(
  host: LocalGuiCoreHost,
  input: GuiCoreCommand,
) {
  const response = await host.execute(input);
  expect(response.ok).toBe(true);
  if (!response.ok) {
    throw new Error(response.error.message);
  }
  return response.data;
}

async function waitForTerminalEvents(
  host: LocalGuiCoreHost,
  input: {
    projectId: string;
    grantId: string;
    sessionId: string;
  },
) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const data = await successful(
      host,
      command(`poll-${attempt}`, {
        command: "poll_events",
        ...input,
        afterSequence: -1,
      }),
    );
    if (
      data.kind === "events" &&
      data.events.some((event) =>
        [
          "run_completed",
          "run_stopped",
          "run_failed",
          "run_cancelled",
        ].includes(event.type),
      )
    ) {
      return data.events;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("Timed out waiting for terminal GUI event.");
}

describe("G1B GUI Core contract", () => {
  it("fails closed on unknown schemas, commands, path injection, and extra fields", () => {
    expect(() =>
      decodeGuiCoreCommand({
        schemaVersion: 2,
        requestId: "request-1",
        command: "get_snapshot",
      }),
    ).toThrow("Unsupported GUI Core schema");
    expect(() =>
      decodeGuiCoreCommand({
        schemaVersion: 1,
        requestId: "request-1",
        command: "future_command",
      }),
    ).toThrow("Unknown GUI Core command");
    expect(() =>
      decodeGuiCoreCommand({
        schemaVersion: 1,
        requestId: "request-1",
        command: "request_project_grant",
        path: "/forged/renderer/path",
      }),
    ).toThrow("extra fields");
    expect(() =>
      decodeGuiCoreCommand({
        schemaVersion: 1,
        requestId: "request-1",
        command: "submit_task",
        projectId: "project-1",
        grantId: "grant-1",
        sessionId: "session-1",
        task: "x".repeat(16 * 1024 + 1),
      }),
    ).toThrow("invalid");
  });

  it("strictly decodes responses and event payloads", () => {
    expect(() =>
      decodeGuiCoreResponse({
        schemaVersion: 1,
        requestId: "request-1",
        ok: true,
        data: {
          kind: "project_selected",
          projectId: "project-1",
          path: "/must-not-cross",
        },
      }),
    ).toThrow("Invalid GUI project selection");
    expect(() =>
      decodeGuiEvent({
        schemaVersion: 1,
        sessionId: "session-1",
        runId: "run-1",
        sequence: 0,
        timestamp: "2026-07-29T00:00:00.000Z",
        type: "assistant_text",
        step: 1,
        text: "safe",
        truncated: false,
      }),
    ).toThrow("extra event fields");
    expect(() =>
      decodeGuiEvent({
        schemaVersion: 1,
        sessionId: "session-1",
        runId: "run-1",
        sequence: 0,
        timestamp: "2026-07-29T00:00:00.000Z",
        type: "future_event",
      }),
    ).toThrow("Unknown GUI event");
    expect(() =>
      decodeGuiEvent({
        schemaVersion: 1,
        sessionId: "session-1",
        runId: "run-1",
        sequence: 0,
        timestamp: "2026-07-29T00:00:00.000Z",
        type: "assistant_text",
        step: 1,
        text: "😀".repeat(10_000),
        truncated: false,
        redacted: false,
      }),
    ).toThrow("Invalid GUI event text");
    expect(() =>
      decodeGuiCoreResponse({
        schemaVersion: 1,
        requestId: "request-1",
        ok: true,
        data: {
          kind: "events",
          projectId: "project-1",
          sessionId: "session-1",
          events: [
            {
              schemaVersion: 1,
              sessionId: "session-other",
              runId: "run-1",
              sequence: 0,
              timestamp: "2026-07-29T00:00:00.000Z",
              type: "run_cancelled",
              steps: 0,
            },
          ],
        },
      }),
    ).toThrow("event stream ordering");
    expect(() =>
      decodeGuiCoreResponse({
        schemaVersion: 1,
        requestId: "request-1",
        ok: true,
        data: {
          kind: "snapshot",
          snapshot: {
            selectedProjectId: "project-1",
            projects: [
              {
                projectId: "project-1",
                grantId: "grant-1",
                displayName: "Safe",
                authorization: "granted",
                selected: false,
              },
            ],
          },
        },
      }),
    ).toThrow("Invalid GUI snapshot");
  });

  it("ignores duplicate events and stops at deterministic sequence gaps", () => {
    const initial = createCoreGuiState({
      selectedProjectId: "project-1",
      projects: [
        {
          projectId: "project-1",
          grantId: "grant-1",
          displayName: "Safe",
          authorization: "granted",
          selected: true,
          session: { sessionId: "session-1", status: "idle" },
        },
      ],
    });
    const event = {
      schemaVersion: 1,
      sessionId: "session-1",
      runId: "run-1",
      sequence: 0,
      timestamp: "2026-07-29T00:00:00.000Z",
      type: "run_started",
      contextMessageCount: 0,
    } as const;
    const once = applyCoreEvents(initial, "project-1", [event]);
    const duplicate = applyCoreEvents(once, "project-1", [event]);
    expect(duplicate.projects[0]?.events).toHaveLength(1);

    const gap = applyCoreEvents(duplicate, "project-1", [
      { ...event, sequence: 2 },
    ]);
    expect(gap.connection).toBe("event-gap");
    expect(gap.projects[0]?.events).toHaveLength(1);
  });

  it("starts a fresh renderer cursor when Core replaces a session", () => {
    const state = applyCoreEvents(
      createCoreGuiState({
        selectedProjectId: "project-1",
        projects: [
          {
            projectId: "project-1",
            grantId: "grant-1",
            displayName: "Safe",
            authorization: "granted",
            selected: true,
            session: { sessionId: "session-old", status: "idle" },
          },
        ],
      }),
      "project-1",
      [
        {
          schemaVersion: 1,
          sessionId: "session-old",
          runId: "run-old",
          sequence: 0,
          timestamp: "2026-07-29T00:00:00.000Z",
          type: "run_started",
          contextMessageCount: 0,
        },
      ],
    );
    const reset = mergeCoreSnapshot(state, {
      selectedProjectId: "project-1",
      projects: [
        {
          projectId: "project-1",
          grantId: "grant-1",
          displayName: "Safe",
          authorization: "granted",
          selected: true,
          session: { sessionId: "session-new", status: "idle" },
        },
      ],
    });
    expect(reset.projects[0]).toMatchObject({
      events: [],
      lastSequence: -1,
    });
  });

  it("represents a Host EVENT_GAP as a terminal renderer stream state", () => {
    const state = setEventGapFailure(
      createCoreGuiState({ projects: [] }),
      "EVENT_GAP",
    );
    expect(state).toMatchObject({
      connection: "event-gap",
      hostError: "EVENT_GAP",
    });
  });

  it("correlates every success payload with the originating command target", () => {
    expect(
      responseMatchesCommand(
        {
          command: "cancel_run",
          projectId: "project-1",
          grantId: "grant-1",
          sessionId: "session-1",
          runId: "run-1",
        },
        {
          kind: "cancel_requested",
          projectId: "project-1",
          sessionId: "session-1",
          runId: "run-other",
        },
      ),
    ).toBe(false);
    expect(
      responseMatchesCommand(
        {
          command: "poll_events",
          projectId: "project-1",
          grantId: "grant-1",
          sessionId: "session-1",
          afterSequence: -1,
        },
        {
          kind: "events",
          projectId: "project-other",
          sessionId: "session-1",
          events: [],
        },
      ),
    ).toBe(false);
  });
});

describe("G1B trusted project grants", () => {
  it("persists only opaque project references in the public list and revalidates identity", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-gui-grants-"));
    const projectDirectory = join(root, "project-alpha");
    const storeDirectory = join(root, "store");
    await mkdir(projectDirectory);
    const store = await ProjectGrantStore.create(storeDirectory);
    const project = await store.grantDirectory(projectDirectory);

    const publicText = await readFile(
      join(storeDirectory, "projects-v1.json"),
      "utf8",
    );
    const vaultText = await readFile(
      join(storeDirectory, "grant-vault-v1.json"),
      "utf8",
    );
    expect(publicText).toContain(project.projectId);
    expect(publicText).toContain(project.grantId);
    expect(publicText).not.toContain(projectDirectory);
    expect(vaultText).toContain(projectDirectory);
    expect(JSON.stringify(store.list())).not.toContain(projectDirectory);
    expect(
      (await stat(join(storeDirectory, "projects-v1.json"))).mode & 0o777,
    ).toBe(0o600);
    expect(
      (await stat(join(storeDirectory, "grant-vault-v1.json"))).mode &
        0o777,
    ).toBe(0o600);

    await store.close();
    const restored = await ProjectGrantStore.create(storeDirectory);
    expect(restored.list()).toEqual([project]);
    await expect(
      restored.resolve(project.projectId, project.grantId),
    ).resolves.toMatchObject({
      canonicalPath: await realpath(projectDirectory),
    });

    await restored.revoke(project.grantId);
    await expect(
      restored.resolve(project.projectId, project.grantId),
    ).rejects.toMatchObject({ code: "GRANT_REVOKED" });
    await restored.close();
  });

  it("fails closed on corrupt, symlink-like, or unknown store data", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-gui-corrupt-"));
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "projects-v1.json"),
      JSON.stringify({
        schemaVersion: 99,
        projects: [],
      }),
      { mode: 0o600 },
    );
    await writeFile(
      join(root, "grant-vault-v1.json"),
      JSON.stringify({
        schemaVersion: 1,
        grants: [],
      }),
      { mode: 0o600 },
    );
    await expect(ProjectGrantStore.create(root)).rejects.toBeInstanceOf(
      ProjectGrantError,
    );

    const target = await mkdtemp(
      join(tmpdir(), "studyai-gui-store-target-"),
    );
    const link = join(
      await mkdtemp(join(tmpdir(), "studyai-gui-store-link-")),
      "store",
    );
    await symlink(target, link);
    await expect(ProjectGrantStore.create(link)).rejects.toMatchObject({
      code: "GRANT_INVALID",
    });
  });

  it("rejects the fifty-first project before persisting an undecodable store", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-gui-limit-"));
    const store = await ProjectGrantStore.create(join(root, "store"));
    for (let index = 0; index < 50; index += 1) {
      const directory = join(root, `project-${index}`);
      await mkdir(directory);
      await store.grantDirectory(directory);
    }
    const overflow = join(root, "project-overflow");
    await mkdir(overflow);
    await expect(store.grantDirectory(overflow)).rejects.toMatchObject({
      code: "GRANT_INVALID",
    });
    await store.close();
    const restored = await ProjectGrantStore.create(join(root, "store"));
    expect(restored.list()).toHaveLength(50);
    await restored.close();
  });

  it("rejects an existing grant vault with unsafe file permissions", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-gui-mode-"));
    const storeDirectory = join(root, "store");
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const store = await ProjectGrantStore.create(storeDirectory);
    await store.grantDirectory(workspace);
    await store.close();
    await chmod(join(storeDirectory, "grant-vault-v1.json"), 0o644);
    await expect(
      ProjectGrantStore.create(storeDirectory),
    ).rejects.toMatchObject({ code: "GRANT_INVALID" });
  });

  it("serializes concurrent grants into one reloadable snapshot", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-gui-concurrent-"));
    const storeDirectory = join(root, "store");
    const alpha = join(root, "alpha");
    const beta = join(root, "beta");
    await mkdir(alpha);
    await mkdir(beta);
    const store = await ProjectGrantStore.create(storeDirectory);
    await Promise.all([
      store.grantDirectory(alpha),
      store.grantDirectory(beta),
    ]);
    await store.close();
    const restored = await ProjectGrantStore.create(storeDirectory);
    expect(restored.list()).toHaveLength(2);
    await restored.close();
  });

  it("fails closed when a second Host process attempts to own the same store", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-gui-owner-"));
    const storeDirectory = join(root, "store");
    const owner = await ProjectGrantStore.create(storeDirectory);
    await expect(
      ProjectGrantStore.create(storeDirectory),
    ).rejects.toMatchObject({ code: "GRANT_INVALID" });
    await owner.close();
    const successor = await ProjectGrantStore.create(storeDirectory);
    await successor.close();
  });

  it("waits for an in-flight mutation before close and rejects later mutations", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-gui-close-"));
    const storeDirectory = join(root, "store");
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const store = await ProjectGrantStore.create(storeDirectory);
    const grant = store.grantDirectory(workspace);
    const closing = store.close();
    await expect(grant).resolves.toMatchObject({
      authorization: "granted",
    });
    await closing;
    await expect(store.grantDirectory(workspace)).rejects.toMatchObject({
      code: "GRANT_INVALID",
    });
    const successor = await ProjectGrantStore.create(storeDirectory);
    expect(successor.list()).toHaveLength(1);
    await successor.close();
  });

  it("does not publish an in-memory grant when persistence fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-gui-persist-"));
    const storeDirectory = join(root, "store");
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const store = await ProjectGrantStore.create(storeDirectory);
    await chmod(storeDirectory, 0o500);
    try {
      await expect(
        store.grantDirectory(workspace),
      ).rejects.toBeInstanceOf(Error);
      expect(store.list()).toEqual([]);
    } finally {
      await chmod(storeDirectory, 0o700);
      await store.close();
    }
  });
});

describe("G1B Local GUI Core Host", () => {
  it("runs isolated project -> session -> FakeModel event -> terminal loops without exposing paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-gui-host-"));
    const alphaDirectory = join(root, "alpha");
    const betaDirectory = join(root, "beta");
    await mkdir(alphaDirectory);
    await mkdir(betaDirectory);
    const store = await ProjectGrantStore.create();
    const picker = new QueueDirectoryPicker([
      alphaDirectory,
      betaDirectory,
    ]);
    const host = new LocalGuiCoreHost({
      grantStore: store,
      directoryPicker: picker,
    });

    const alphaGrant = await successful(
      host,
      command("grant-alpha", { command: "request_project_grant" }),
    );
    const betaGrant = await successful(
      host,
      command("grant-beta", { command: "request_project_grant" }),
    );
    expect(alphaGrant.kind).toBe("project_granted");
    expect(betaGrant.kind).toBe("project_granted");
    if (
      alphaGrant.kind !== "project_granted" ||
      betaGrant.kind !== "project_granted"
    ) {
      throw new Error("Missing projects.");
    }
    expect(JSON.stringify(alphaGrant)).not.toContain(alphaDirectory);
    expect(JSON.stringify(betaGrant)).not.toContain(betaDirectory);

    const alphaSessionData = await successful(
      host,
      command("session-alpha", {
        command: "create_session",
        projectId: alphaGrant.project.projectId,
        grantId: alphaGrant.project.grantId,
      }),
    );
    const betaSessionData = await successful(
      host,
      command("session-beta", {
        command: "create_session",
        projectId: betaGrant.project.projectId,
        grantId: betaGrant.project.grantId,
      }),
    );
    if (
      alphaSessionData.kind !== "session_created" ||
      betaSessionData.kind !== "session_created"
    ) {
      throw new Error("Missing sessions.");
    }

    const accepted = await successful(
      host,
      command("task-alpha", {
        command: "submit_task",
        projectId: alphaGrant.project.projectId,
        grantId: alphaGrant.project.grantId,
        sessionId: alphaSessionData.session.sessionId,
        task: "完成离线 GUI 闭环",
      }),
    );
    expect(accepted.kind).toBe("task_accepted");
    const alphaEvents = await waitForTerminalEvents(host, {
      projectId: alphaGrant.project.projectId,
      grantId: alphaGrant.project.grantId,
      sessionId: alphaSessionData.session.sessionId,
    });
    expect(alphaEvents.map((event) => event.sequence)).toEqual(
      alphaEvents.map((_, index) => index),
    );
    expect(alphaEvents.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        "user_message",
        "run_started",
        "model_requested",
        "assistant_text",
        "run_completed",
      ]),
    );
    expect(
      alphaEvents.find((event) => event.type === "assistant_text"),
    ).toMatchObject({ text: "FakeModel 已完成本地 GUI 任务。" });
    expect(JSON.stringify(alphaEvents)).not.toContain(alphaDirectory);

    const betaPoll = await successful(
      host,
      command("poll-beta", {
        command: "poll_events",
        projectId: betaGrant.project.projectId,
        grantId: betaGrant.project.grantId,
        sessionId: betaSessionData.session.sessionId,
        afterSequence: -1,
      }),
    );
    expect(betaPoll).toMatchObject({ kind: "events", events: [] });

    const forged = await host.execute(
      command("forged", {
        command: "submit_task",
        projectId: alphaGrant.project.projectId,
        grantId: betaGrant.project.grantId,
        sessionId: alphaSessionData.session.sessionId,
        task: "must fail",
      }),
    );
    expect(forged).toMatchObject({
      ok: false,
      error: { code: "GRANT_NOT_FOUND" },
    });

    const reset = await successful(
      host,
      command("reset-alpha", {
        command: "reset_session",
        projectId: alphaGrant.project.projectId,
        grantId: alphaGrant.project.grantId,
        sessionId: alphaSessionData.session.sessionId,
        confirmed: true,
      }),
    );
    expect(reset).toMatchObject({
      kind: "session_reset",
      previousEvidenceRetained: true,
    });
    expect(
      host.archivedEvidenceCount(alphaGrant.project.projectId),
    ).toBe(1);
  });

  it("cancels only the exact active run and emits the Core cancelled terminal state", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-gui-cancel-"));
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const store = await ProjectGrantStore.create();
    const host = new LocalGuiCoreHost({
      grantStore: store,
      directoryPicker: new FixedDirectoryPicker(workspace),
      sessionFactory: abortableSessionFactory(),
    });
    const granted = await successful(
      host,
      command("grant", { command: "request_project_grant" }),
    );
    if (granted.kind !== "project_granted") {
      throw new Error("Missing project.");
    }
    const created = await successful(
      host,
      command("session", {
        command: "create_session",
        projectId: granted.project.projectId,
        grantId: granted.project.grantId,
      }),
    );
    if (created.kind !== "session_created") {
      throw new Error("Missing session.");
    }
    const accepted = await successful(
      host,
      command("task", {
        command: "submit_task",
        projectId: granted.project.projectId,
        grantId: granted.project.grantId,
        sessionId: created.session.sessionId,
        task: "wait until cancelled",
      }),
    );
    if (accepted.kind !== "task_accepted") {
      throw new Error("Missing run.");
    }
    const stale = await host.execute(
      command("stale-cancel", {
        command: "cancel_run",
        projectId: granted.project.projectId,
        grantId: granted.project.grantId,
        sessionId: created.session.sessionId,
        runId: "run-stale",
      }),
    );
    expect(stale).toMatchObject({
      ok: false,
      error: { code: "STALE_RUN" },
    });
    const cancelled = await successful(
      host,
      command("cancel", {
        command: "cancel_run",
        projectId: granted.project.projectId,
        grantId: granted.project.grantId,
        sessionId: created.session.sessionId,
        runId: accepted.runId,
      }),
    );
    expect(cancelled.kind).toBe("cancel_requested");
    const events = await waitForTerminalEvents(host, {
      projectId: granted.project.projectId,
      grantId: granted.project.grantId,
      sessionId: created.session.sessionId,
    });
    expect(events.some((event) => event.type === "run_cancelled")).toBe(
      true,
    );
    expect(
      events.some(
        (event) =>
          event.type === "task_state_changed" &&
          event.state === "cancelling",
      ),
    ).toBe(true);
  });

  it("rejects revoked grants before session operations", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-gui-revoke-"));
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const store = await ProjectGrantStore.create();
    const host = new LocalGuiCoreHost({
      grantStore: store,
      directoryPicker: new FixedDirectoryPicker(workspace),
    });
    const granted = await successful(
      host,
      command("grant", { command: "request_project_grant" }),
    );
    if (granted.kind !== "project_granted") {
      throw new Error("Missing project.");
    }
    await store.revoke(granted.project.grantId);
    const response = await host.execute(
      command("session", {
        command: "create_session",
        projectId: granted.project.projectId,
        grantId: granted.project.grantId,
      }),
    );
    expect(response).toMatchObject({
      ok: false,
      error: { code: "GRANT_REVOKED" },
    });
  });

  it("revalidates a grant immediately before every read-only tool handler", async () => {
    let valid = true;
    let executions = 0;
    const tool: Tool = {
      definition: {
        name: "safe_read",
        description: "test",
        inputSchema: { type: "object" },
      },
      readOnly: true,
      executionMode: "parallel",
      permission: { mode: "allow", reason: "test" },
      async execute() {
        executions += 1;
        return { output: "ok" };
      },
    };
    const wrapped = createGrantValidatedReadOnlyTools(
      [tool],
      async () => {
        if (!valid) {
          throw new Error("revoked");
        }
      },
    );
    const registry = new ToolRegistry(wrapped);
    await expect(
      registry.execute(
        { id: "first-read", name: "safe_read", input: {} },
        { cwd: process.cwd() },
      ),
    ).resolves.toMatchObject({ ok: true, output: "ok" });
    valid = false;
    await expect(
      registry.execute(
        { id: "second-read", name: "safe_read", input: {} },
        { cwd: process.cwd() },
      ),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: "TOOL_EXECUTION_ERROR",
    });
    expect(executions).toBe(1);
  });

  it("rejects an event cursor ahead of the current stream", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-gui-cursor-"));
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const store = await ProjectGrantStore.create();
    const host = new LocalGuiCoreHost({
      grantStore: store,
      directoryPicker: new FixedDirectoryPicker(workspace),
    });
    const granted = await successful(
      host,
      command("grant", { command: "request_project_grant" }),
    );
    if (granted.kind !== "project_granted") {
      throw new Error("Missing project.");
    }
    const created = await successful(
      host,
      command("session", {
        command: "create_session",
        projectId: granted.project.projectId,
        grantId: granted.project.grantId,
      }),
    );
    if (created.kind !== "session_created") {
      throw new Error("Missing session.");
    }
    const response = await host.execute(
      command("poll", {
        command: "poll_events",
        projectId: granted.project.projectId,
        grantId: granted.project.grantId,
        sessionId: created.session.sessionId,
        afterSequence: 0,
      }),
    );
    expect(response).toMatchObject({
      ok: false,
      error: { code: "EVENT_GAP" },
    });
  });

  it("bounds archived session evidence across repeated new-session requests", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-gui-archive-"));
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const store = await ProjectGrantStore.create();
    const host = new LocalGuiCoreHost({
      grantStore: store,
      directoryPicker: new FixedDirectoryPicker(workspace),
    });
    const granted = await successful(
      host,
      command("grant", { command: "request_project_grant" }),
    );
    if (granted.kind !== "project_granted") {
      throw new Error("Missing project.");
    }
    for (let index = 0; index < 60; index += 1) {
      await successful(
        host,
        command(`session-${index}`, {
          command: "create_session",
          projectId: granted.project.projectId,
          grantId: granted.project.grantId,
        }),
      );
    }
    expect(
      host.archivedEvidenceCount(granted.project.projectId),
    ).toBe(50);
  });
});

describe("G1B loopback HTTP transport", () => {
  it("binds loopback and gates Core commands with Host, Origin, content type, and capability cookie", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-gui-http-"));
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const store = await ProjectGrantStore.create();
    const host = new LocalGuiCoreHost({
      grantStore: store,
      directoryPicker: new FixedDirectoryPicker(workspace),
    });
    const server = await startLocalGuiHttpServer({
      host,
      inspector: new LocalWorkspaceInspector(store),
      staticDirectory: join(process.cwd(), "gui-prototype"),
    });
    try {
      expect(server.origin).toMatch(/^http:\/\/127\.0\.0\.1:/u);
      const page = await fetch(server.origin);
      expect(page.status).toBe(200);
      const cookie = page.headers.get("set-cookie");
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("SameSite=Strict");

      const payload = command("snapshot", {
        command: "get_snapshot",
      });
      const unauthorized = await fetch(`${server.origin}/api/core`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(unauthorized.status).toBe(403);

      const authorized = await fetch(`${server.origin}/api/core`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: server.origin,
          Cookie: cookie?.split(";")[0] ?? "",
        },
        body: JSON.stringify(payload),
      });
      expect(authorized.status).toBe(200);
      const response = decodeGuiCoreResponse(await authorized.json());
      expect(response).toMatchObject({
        ok: true,
        data: { kind: "snapshot" },
      });

      const inspectorPayload = {
        schemaVersion: GUI_INSPECTOR_SCHEMA_VERSION,
        requestId: "inspector-http",
        projectId: "project-forged",
        grantId: "grant-forged",
        command: "open_workspace_inspector",
      };
      const inspectorResponse = await fetch(
        `${server.origin}/api/inspector`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: server.origin,
            Cookie: cookie?.split(";")[0] ?? "",
          },
          body: JSON.stringify(inspectorPayload),
        },
      );
      expect(inspectorResponse.status).toBe(200);
      expect(
        decodeGuiInspectorResponse(await inspectorResponse.json()),
      ).toMatchObject({
        ok: false,
        error: { code: "PROJECT_NOT_FOUND" },
      });

      const foreignOrigin = await fetch(`${server.origin}/api/core`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://evil.invalid",
          Cookie: cookie?.split(";")[0] ?? "",
        },
        body: JSON.stringify(payload),
      });
      expect(foreignOrigin.status).toBe(403);
    } finally {
      await server.close();
    }
  });
});

class QueueDirectoryPicker {
  constructor(private readonly directories: string[]) {}

  async pickDirectory(): Promise<string | undefined> {
    return this.directories.shift();
  }
}

class AbortableModel implements ModelAdapter {
  readonly name = "abortable-fake-model";

  async complete(
    _request: Parameters<ModelAdapter["complete"]>[0],
    options: ModelCallOptions = {},
  ): Promise<ModelResponse> {
    return new Promise<ModelResponse>((_resolve, reject) => {
      const rejectCancelled = () => {
        reject(new Error("cancelled"));
      };
      if (options.signal?.aborted) {
        rejectCancelled();
        return;
      }
      options.signal?.addEventListener("abort", rejectCancelled, {
        once: true,
      });
    });
  }
}

function abortableSessionFactory(): GuiSessionFactory {
  return (workspace, options) =>
    new AgentSession(
      new AgentLoop(
        new AbortableModel(),
        new ToolRegistry(),
        new InMemoryTrajectorySink(),
        {
          cwd: workspace,
          workspaceDiffTracker:
            new DeclaredReadOnlyWorkspaceDiffTracker(),
        },
      ),
      options,
    );
}
