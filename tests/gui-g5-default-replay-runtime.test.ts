import {
  readFile,
  mkdtemp,
  mkdir,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { HostCheckpointReplayCatalog } from "../src/gui-host/checkpoint-replay-catalog.js";
import { FixedDirectoryPicker } from "../src/gui-host/directory-picker.js";
import { ProjectGrantStore } from "../src/gui-host/project-grants.js";
import { createLocalGuiHostResources } from "../src/gui-host/runtime-resources.js";
import { FileSessionCheckpointStore } from "../src/persistence/file-session-checkpoint-store.js";
import {
  sealSessionCheckpoint,
  type SessionCheckpointPayload,
} from "../src/persistence/session-checkpoint.js";

const temporaryDirectories: string[] = [];
const checkpointDirectoryName = "session-checkpoints";

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) =>
      rm(path, { recursive: true, force: true }),
    ),
  );
});

describe("G5 default read-only replay runtime composition", () => {
  it("opens the Host-chosen private catalog and serves exact grant-bound read-only replay", async () => {
    const root = await createTemporaryDirectory(
      "studyai-default-replay-runtime-",
    );
    const workspace = join(root, "workspace");
    await mkdir(workspace);

    const initialGrantStore = await ProjectGrantStore.create(root);
    const project = await initialGrantStore.grantDirectory(workspace);
    await initialGrantStore.close();

    const checkpoint = await checkpointFor(project.projectId);
    const checkpointStore = await FileSessionCheckpointStore.open(
      join(root, checkpointDirectoryName),
    );
    await checkpointStore.write(checkpoint);
    await checkpointStore.close();

    const resources = await createLocalGuiHostResources({
      storageDirectory: root,
      directoryPicker: new FixedDirectoryPicker(undefined),
    });
    expect(Object.keys(resources).sort()).toEqual([
      "close",
      "host",
      "inspector",
    ]);

    const listed = await resources.host.executeCheckpointReplay({
      schemaVersion: 1,
      requestId: "list-default-runtime",
      command: "list_checkpoint_sessions",
      projectId: project.projectId,
      grantId: project.grantId,
    });
    expect(listed).toMatchObject({
      schemaVersion: 1,
      requestId: "list-default-runtime",
      ok: true,
      data: {
        kind: "checkpoint_session_catalog",
        catalog: {
          projectId: project.projectId,
          containsMessageContent: false,
          exposesStoragePaths: false,
          sessions: [
            {
              binding: {
                projectId: project.projectId,
                sessionId: checkpoint.sessionId,
                checkpointId: checkpoint.checkpointId,
                payloadDigest: checkpoint.integrity.payloadDigest,
              },
            },
          ],
        },
      },
    });

    const opened = await resources.host.executeCheckpointReplay({
      schemaVersion: 1,
      requestId: "open-default-runtime",
      command: "open_checkpoint_replay",
      projectId: project.projectId,
      grantId: project.grantId,
      sessionId: checkpoint.sessionId,
      checkpointId: checkpoint.checkpointId,
      payloadDigest: checkpoint.integrity.payloadDigest,
    });
    expect(opened).toMatchObject({
      schemaVersion: 1,
      requestId: "open-default-runtime",
      ok: true,
      data: {
        kind: "checkpoint_replay_opened",
        replay: {
          mode: "read_only",
          executesModel: false,
          executesTools: false,
          mutatesWorkspace: false,
          canResume: false,
          canDelete: false,
          canExport: false,
        },
      },
    });
    expect(JSON.stringify([listed, opened])).not.toContain(root);

    await resources.close();
    await resources.close();
    const reopened = await createLocalGuiHostResources({
      storageDirectory: root,
      directoryPicker: new FixedDirectoryPicker(undefined),
    });
    await reopened.close();
  });

  it("releases the grant owner lock when the private catalog cannot open", async () => {
    const root = await createTemporaryDirectory(
      "studyai-default-replay-failure-",
    );
    const catalogOwner = await HostCheckpointReplayCatalog.open(
      join(root, checkpointDirectoryName),
    );

    await expect(
      createLocalGuiHostResources({
        storageDirectory: root,
        directoryPicker: new FixedDirectoryPicker(undefined),
      }),
    ).rejects.toMatchObject({ code: "STORE_UNAVAILABLE" });

    const grantStore = await ProjectGrantStore.create(root);
    await grantStore.close();
    await catalogOwner.close();
  });

  it("surfaces grant shutdown failure after releasing the replay catalog", async () => {
    const root = await createTemporaryDirectory(
      "studyai-default-replay-close-",
    );
    const resources = await createLocalGuiHostResources({
      storageDirectory: root,
      directoryPicker: new FixedDirectoryPicker(undefined),
    });
    const grantLockPath = join(root, "host-owner-v1.lock");
    const grantLock = JSON.parse(
      await readFile(grantLockPath, "utf8"),
    ) as Record<string, unknown>;
    grantLock.token = "f".repeat(64);
    await writeFile(grantLockPath, `${JSON.stringify(grantLock)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });

    await expect(resources.close()).rejects.toThrow();

    const catalog = await HostCheckpointReplayCatalog.open(
      join(root, checkpointDirectoryName),
    );
    await catalog.close();
    await unlink(grantLockPath);
    const successorGrantStore = await ProjectGrantStore.create(root);
    await successorGrantStore.close();
  });

  it("keeps the default runtime paths private while sharing one Core-owned checkpoint store", async () => {
    const source = await readFile(
      new URL("../src/gui-host/runtime-resources.ts", import.meta.url),
      "utf8",
    );
    const main = await readFile(
      new URL("../src/gui-host/main.ts", import.meta.url),
      "utf8",
    );

    expect(source).toContain(
      'const CHECKPOINT_STORAGE_DIRECTORY = "session-checkpoints"',
    );
    expect(source).toContain("ContextResumeCore");
    expect(source).toContain(
      "HostCheckpointReplayCatalog.fromStore",
    );
    expect(source).toContain(
      'const SHARED_SETTINGS_DIRECTORY = "shared-settings"',
    );
    expect(source).not.toMatch(
      /(?:request|raw|renderer).*(?:storageDirectory|canonicalPath)/u,
    );
    expect(source).not.toMatch(
      /(?:process\.env|ANTHROPIC_API_KEY|api\.minimax)/u,
    );
    expect(main).toContain("createLocalGuiHostResources");
    expect(main).not.toContain("HostCheckpointReplayCatalog");
    expect(main).not.toContain(checkpointDirectoryName);
    expect(main).toContain("process.exitCode = 1");
    expect(main).not.toContain("process.stderr.write(error");
  });
});

async function createTemporaryDirectory(prefix: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(path);
  return path;
}

async function checkpointFor(
  projectId: string,
): Promise<ReturnType<typeof sealSessionCheckpoint>> {
  const payload = JSON.parse(
    await readFile(
      new URL(
        "./fixtures/persistence/complete-checkpoint-payload-v1.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as SessionCheckpointPayload;
  payload.projectId = projectId;
  payload.sessionId = "session-default-runtime";
  payload.checkpointId = "checkpoint-default-runtime";
  payload.replay.checkpointId = payload.checkpointId;
  return sealSessionCheckpoint(payload);
}
