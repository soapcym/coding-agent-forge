import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { FixedDirectoryPicker } from "../src/gui-host/directory-picker.js";
import { HostCheckpointReplayCatalog } from "../src/gui-host/checkpoint-replay-catalog.js";
import { startLocalGuiHttpServer } from "../src/gui-host/http-server.js";
import { LocalGuiCoreHost } from "../src/gui-host/local-core-host.js";
import { ProjectGrantStore } from "../src/gui-host/project-grants.js";
import {
  decodeGuiCheckpointReplayResponseJson,
  type GuiCheckpointReplayCommand,
  type GuiCheckpointReplayProjection,
} from "../src/gui-replay/replay-contract.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) =>
      rm(path, { recursive: true, force: true }),
    ),
  );
});

describe("G5 Host-owned checkpoint replay endpoint", () => {
  it("fails closed when the optional catalog is absent or the command is malformed", async () => {
    const store = await ProjectGrantStore.create();
    const host = new LocalGuiCoreHost({
      grantStore: store,
      directoryPicker: new FixedDirectoryPicker(undefined),
    });

    await expect(
      host.executeCheckpointReplay(
        listCommand("missing-catalog", "project-a", "grant-a"),
      ),
    ).resolves.toEqual({
      schemaVersion: 1,
      requestId: "missing-catalog",
      ok: false,
      error: { code: "STORE_UNAVAILABLE" },
    });
    await expect(
      host.executeCheckpointReplay({
        ...listCommand("malformed", "project-a", "grant-a"),
        path: "/tmp/untrusted",
      }),
    ).resolves.toEqual({
      schemaVersion: 1,
      requestId: "malformed",
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });

    await host.close();
    await store.close();
  });

  it("revalidates the exact project grant around list and open operations", async () => {
    const { store, project } = await createGrantedProject();
    const listSessions = vi.fn(async (projectId: string) => ({
      schemaVersion: 1 as const,
      projectId,
      sessions: [],
      containsMessageContent: false as const,
      exposesStoragePaths: false as const,
    }));
    const replay = validReplay(project.projectId);
    const openReplay = vi.fn(async () => replay);
    const close = vi.fn(async () => undefined);
    const host = new LocalGuiCoreHost({
      grantStore: store,
      directoryPicker: new FixedDirectoryPicker(undefined),
      checkpointReplayCatalog: {
        listSessions,
        openReplay,
        close,
      },
    });

    const listedCommand = listCommand(
      "list-authorized",
      project.projectId,
      project.grantId,
    );
    await expect(
      host.executeCheckpointReplay(
        listCommand(
          "wrong-grant",
          project.projectId,
          "grant-forged",
        ),
      ),
    ).resolves.toEqual({
      schemaVersion: 1,
      requestId: "wrong-grant",
      ok: false,
      error: { code: "PROJECT_GRANT_REQUIRED" },
    });
    expect(listSessions).not.toHaveBeenCalled();

    const listed = await host.executeCheckpointReplay(listedCommand);
    expect(
      decodeGuiCheckpointReplayResponseJson(
        JSON.stringify(listed),
        listedCommand.requestId,
        listedCommand,
      ),
    ).toEqual(listed);
    expect(listSessions).toHaveBeenCalledWith(project.projectId);

    const openedCommand = openCommand(
      "open-authorized",
      project.projectId,
      project.grantId,
    );
    const opened = await host.executeCheckpointReplay(openedCommand);
    expect(
      decodeGuiCheckpointReplayResponseJson(
        JSON.stringify(opened),
        openedCommand.requestId,
        openedCommand,
      ),
    ).toEqual(opened);
    expect(openReplay).toHaveBeenCalledWith({
      projectId: project.projectId,
      sessionId: "session-a",
      checkpointId: "checkpoint-a",
      payloadDigest: "a".repeat(64),
    });

    await host.close();
    await host.close();
    expect(close).toHaveBeenCalledTimes(1);
    await store.close();
  });

  it("withholds a completed catalog read when the grant is revoked during the operation", async () => {
    const { store, project } = await createGrantedProject();
    const entered = deferred<void>();
    const release = deferred<void>();
    const host = new LocalGuiCoreHost({
      grantStore: store,
      directoryPicker: new FixedDirectoryPicker(undefined),
      checkpointReplayCatalog: {
        listSessions: async (projectId) => {
          entered.resolve();
          await release.promise;
          return {
            schemaVersion: 1,
            projectId,
            sessions: [],
            containsMessageContent: false,
            exposesStoragePaths: false,
          };
        },
        openReplay: async () => validReplay(project.projectId),
        close: async () => undefined,
      },
    });

    const pending = host.executeCheckpointReplay(
      listCommand(
        "revocation-race",
        project.projectId,
        project.grantId,
      ),
    );
    await entered.promise;
    await store.revoke(project.grantId);
    release.resolve();

    await expect(pending).resolves.toEqual({
      schemaVersion: 1,
      requestId: "revocation-race",
      ok: false,
      error: { code: "PROJECT_GRANT_REQUIRED" },
    });
    await host.close();
    await store.close();
  });

  it("withholds an in-flight read when Host close wins and closes the catalog once", async () => {
    const { store, project } = await createGrantedProject();
    const entered = deferred<void>();
    const release = deferred<void>();
    const close = vi.fn(async () => {
      await release.promise;
    });
    const host = new LocalGuiCoreHost({
      grantStore: store,
      directoryPicker: new FixedDirectoryPicker(undefined),
      checkpointReplayCatalog: {
        listSessions: async (projectId) => {
          entered.resolve();
          await release.promise;
          return {
            schemaVersion: 1,
            projectId,
            sessions: [],
            containsMessageContent: false,
            exposesStoragePaths: false,
          };
        },
        openReplay: async () => validReplay(project.projectId),
        close,
      },
    });

    const pending = host.executeCheckpointReplay(
      listCommand(
        "close-race",
        project.projectId,
        project.grantId,
      ),
    );
    await entered.promise;
    const closing = host.close();
    await Promise.resolve();
    expect(close).toHaveBeenCalledTimes(1);
    release.resolve();
    await closing;

    await expect(pending).resolves.toEqual({
      schemaVersion: 1,
      requestId: "close-race",
      ok: false,
      error: { code: "CATALOG_CLOSED" },
    });
    await store.close();
  });

  it("serves only the fixed capability-gated loopback route and releases the catalog on shutdown", async () => {
    const { store, project } = await createGrantedProject();
    const checkpointRoot = await createTemporaryDirectory(
      "studyai-replay-endpoint-store-",
    );
    const catalog = await HostCheckpointReplayCatalog.open(
      checkpointRoot,
    );
    const host = new LocalGuiCoreHost({
      grantStore: store,
      directoryPicker: new FixedDirectoryPicker(undefined),
      checkpointReplayCatalog: catalog,
    });
    const server = await startLocalGuiHttpServer({
      host,
      staticDirectory: join(process.cwd(), "gui-prototype"),
    });
    try {
      const page = await fetch(server.origin);
      const cookie =
        page.headers.get("set-cookie")?.split(";")[0] ?? "";
      const command = listCommand(
        "http-list",
        project.projectId,
        project.grantId,
      );
      const unauthorized = await fetch(
        `${server.origin}/api/checkpoint-replay`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(command),
        },
      );
      expect(unauthorized.status).toBe(403);

      const authorized = await fetch(
        `${server.origin}/api/checkpoint-replay`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: server.origin,
            Cookie: cookie,
          },
          body: JSON.stringify(command),
        },
      );
      expect(authorized.status).toBe(200);
      expect(authorized.headers.get("cache-control")).toBe("no-store");
      const response = decodeGuiCheckpointReplayResponseJson(
        await authorized.text(),
        command.requestId,
        command,
      );
      expect(response).toEqual({
        schemaVersion: 1,
        requestId: "http-list",
        ok: true,
        data: {
          kind: "checkpoint_session_catalog",
          catalog: {
            schemaVersion: 1,
            projectId: project.projectId,
            sessions: [],
            containsMessageContent: false,
            exposesStoragePaths: false,
          },
        },
      });
      expect(JSON.stringify(response)).not.toContain(checkpointRoot);
    } finally {
      await server.close();
      await store.close();
    }
    await expect(
      catalog.listSessions(project.projectId),
    ).rejects.toMatchObject({ code: "CATALOG_CLOSED" });
  });
});

function listCommand(
  requestId: string,
  projectId: string,
  grantId: string,
): Extract<
  GuiCheckpointReplayCommand,
  { command: "list_checkpoint_sessions" }
> {
  return {
    schemaVersion: 1,
    requestId,
    command: "list_checkpoint_sessions",
    projectId,
    grantId,
  };
}

function openCommand(
  requestId: string,
  projectId: string,
  grantId: string,
): Extract<
  GuiCheckpointReplayCommand,
  { command: "open_checkpoint_replay" }
> {
  return {
    schemaVersion: 1,
    requestId,
    command: "open_checkpoint_replay",
    projectId,
    grantId,
    sessionId: "session-a",
    checkpointId: "checkpoint-a",
    payloadDigest: "a".repeat(64),
  };
}

async function createGrantedProject() {
  const workspace = await createTemporaryDirectory(
    "studyai-replay-endpoint-workspace-",
  );
  const store = await ProjectGrantStore.create();
  const project = await store.grantDirectory(workspace);
  return { store, project };
}

async function createTemporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

function validReplay(projectId: string): GuiCheckpointReplayProjection {
  return {
    schemaVersion: 1,
    binding: {
      projectId,
      sessionId: "session-a",
      checkpointId: "checkpoint-a",
      payloadDigest: "a".repeat(64),
    },
    createdAt: "2026-07-30T12:00:00.000Z",
    historyStatus: "complete",
    issues: [],
    messages: [],
    contextBoundaries: [],
    runReferences: [],
    recovery: {
      candidateCount: 0,
      executable: false,
      freshRunRequired: true,
      explicitConfirmationRequired: true,
      freshInstructionRequired: true,
      freshApprovalRequired: true,
      workspaceRevalidationRequired: true,
      grantRevalidationRequired: true,
      restoresProviderState: false,
      restoresApprovals: false,
      restoresWorkspaceGrant: false,
      replaysToolCalls: false,
    },
    diff: {
      available: false,
      reason: "not_in_checkpoint",
    },
    contentMayContainSensitiveData: true,
    mode: "read_only",
    executesModel: false,
    executesTools: false,
    mutatesWorkspace: false,
    canResume: false,
    canDelete: false,
    canExport: false,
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
