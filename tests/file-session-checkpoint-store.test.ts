import {
  chmod,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import * as storeModule from "../src/persistence/file-session-checkpoint-store.js";
import {
  FILE_SESSION_CHECKPOINT_STORE_SCHEMA_VERSION,
  FileSessionCheckpointStore,
  FileSessionCheckpointStoreError,
  type SessionCheckpointStoreFaultPoint,
} from "../src/persistence/file-session-checkpoint-store.js";
import {
  SESSION_CHECKPOINT_RETENTION_LIMITS,
  sealSessionCheckpoint,
  serializeSessionCheckpoint,
  type SessionCheckpointPayload,
  type SessionCheckpointV1,
} from "../src/persistence/session-checkpoint.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) =>
      rm(path, { recursive: true, force: true }),
    ),
  );
});

describe("G5 file-backed session checkpoint store", () => {
  it("creates a private Host-owned layout and atomically stores a sealed checkpoint", async () => {
    const root = await createTemporaryStoreRoot();
    const store = await FileSessionCheckpointStore.open(root);
    const checkpoint = await loadCheckpoint(
      "session-a",
      "checkpoint-a-1",
      1,
      "12:00",
    );

    const result = await store.write(checkpoint);
    const checkpointEntries = await readdir(join(root, "checkpoints-v1"));

    expect(result).toEqual({
      created: true,
      checkpoint: expect.objectContaining({
        checkpointId: checkpoint.checkpointId,
        projectId: checkpoint.projectId,
        sessionId: checkpoint.sessionId,
        payloadDigest: checkpoint.integrity.payloadDigest,
        serializedBytes: Buffer.byteLength(
          serializeSessionCheckpoint(checkpoint),
          "utf8",
        ),
      }),
      evicted: [],
    });
    expect(checkpointEntries).toHaveLength(1);
    expect(checkpointEntries[0]).toMatch(
      /^[a-f0-9]{64}\.checkpoint-v1\.json$/u,
    );
    expect(mode(await stat(root))).toBe(0o700);
    expect(mode(await stat(join(root, "checkpoints-v1")))).toBe(0o700);
    expect(mode(await stat(join(root, "quarantine-v1")))).toBe(0o700);
    expect(
      mode(await stat(join(root, "checkpoint-store-v1.json"))),
    ).toBe(0o600);
    expect(
      mode(
        await stat(
          join(root, "checkpoints-v1", checkpointEntries[0]!),
        ),
      ),
    ).toBe(0o600);
    expect(
      mode(await stat(join(root, "checkpoint-store-owner-v1.lock"))),
    ).toBe(0o600);
    expect(
      checkpointEntries.some(
        (entry) =>
          entry.startsWith(".write-") ||
          entry.startsWith(".delete-"),
      ),
    ).toBe(false);

    await store.close();
    await expect(
      stat(join(root, "checkpoint-store-owner-v1.lock")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("lists newest-first, returns clones, filters by opaque IDs, and deletes idempotently", async () => {
    const root = await createTemporaryStoreRoot();
    const store = await FileSessionCheckpointStore.open(root);
    const older = await loadCheckpoint(
      "session-a",
      "checkpoint-a-1",
      1,
      "12:00",
    );
    const newer = await loadCheckpoint(
      "session-a",
      "checkpoint-a-2",
      2,
      "12:05",
    );
    await store.write(older);
    await store.write(newer);

    expect(
      (await store.list()).map((item) => item.checkpointId),
    ).toEqual(["checkpoint-a-2", "checkpoint-a-1"]);
    expect(
      (
        await store.list({
          projectId: newer.projectId,
          sessionId: "session-a",
        })
      ).map((item) => item.checkpointId),
    ).toEqual(["checkpoint-a-2", "checkpoint-a-1"]);
    expect(await store.list({ sessionId: "session-missing" })).toEqual(
      [],
    );

    const firstRead = await store.read("checkpoint-a-2");
    expect(firstRead).toEqual(newer);
    firstRead!.session.messages[0]!.content = "mutated clone";
    expect(
      (await store.read("checkpoint-a-2"))?.session.messages[0]
        ?.content,
    ).not.toBe("mutated clone");

    expect(await store.delete("checkpoint-a-1")).toBe(true);
    expect(await store.delete("checkpoint-a-1")).toBe(false);
    expect(await store.read("checkpoint-a-1")).toBeUndefined();
    expect(
      (await store.list()).map((item) => item.checkpointId),
    ).toEqual(["checkpoint-a-2"]);
    await store.close();
  });

  it("serializes concurrent calls and applies deterministic retention without widening hard caps", async () => {
    const root = await createTemporaryStoreRoot();
    const store = await FileSessionCheckpointStore.open(root, {
      retentionPolicy: {
        ...SESSION_CHECKPOINT_RETENTION_LIMITS,
        maxSessions: 2,
        maxCheckpoints: 2,
        maxCheckpointsPerSession: 2,
      },
    });
    const checkpoints = [
      await loadCheckpoint(
        "session-a",
        "checkpoint-a-1",
        1,
        "12:00",
      ),
      await loadCheckpoint(
        "session-b",
        "checkpoint-b-1",
        1,
        "12:01",
      ),
      await loadCheckpoint(
        "session-a",
        "checkpoint-a-2",
        2,
        "12:02",
      ),
    ];

    await Promise.all(
      checkpoints.map((checkpoint) => store.write(checkpoint)),
    );

    expect(
      (await store.list()).map((item) => item.checkpointId),
    ).toEqual(["checkpoint-a-2", "checkpoint-b-1"]);
    expect(await readdir(join(root, "checkpoints-v1"))).toHaveLength(2);
    await store.close();
  });

  it("rejects a checkpoint that cannot fit and refuses conflicting use of one checkpoint ID", async () => {
    const root = await createTemporaryStoreRoot();
    const tinyStore = await FileSessionCheckpointStore.open(root, {
      retentionPolicy: {
        ...SESSION_CHECKPOINT_RETENTION_LIMITS,
        maxTotalBytes: 1,
      },
    });
    const checkpoint = await loadCheckpoint(
      "session-a",
      "checkpoint-a-1",
      1,
      "12:00",
    );
    await expect(tinyStore.write(checkpoint)).rejects.toMatchObject({
      code: "RETENTION_REJECTED",
      committed: false,
    });
    expect(await tinyStore.list()).toEqual([]);
    await tinyStore.close();

    const conflictRoot = await createTemporaryStoreRoot();
    const store = await FileSessionCheckpointStore.open(conflictRoot);
    await store.write(checkpoint);
    expect((await store.write(structuredClone(checkpoint))).created).toBe(
      false,
    );
    const conflicting = structuredClone(checkpoint);
    conflicting.session.messages[0]!.content = "different";
    const resealed = sealSessionCheckpoint(
      withoutIntegrity(conflicting),
    );
    await expect(store.write(resealed)).rejects.toMatchObject({
      code: "CHECKPOINT_CONFLICT",
    });
    await store.close();
  });

  it("quarantines integrity failures and overly permissive checkpoint files without returning their content", async () => {
    const root = await createTemporaryStoreRoot();
    const store = await FileSessionCheckpointStore.open(root);
    const checkpoint = await loadCheckpoint(
      "session-a",
      "checkpoint-a-1",
      1,
      "12:00",
    );
    await store.write(checkpoint);
    const checkpointPath = await onlyCheckpointPath(root);
    const tampered = structuredClone(checkpoint);
    tampered.session.messages[0]!.content = "tampered after seal";
    await writeFile(checkpointPath, JSON.stringify(tampered), {
      encoding: "utf8",
      mode: 0o600,
    });

    await expect(store.read(checkpoint.checkpointId)).rejects.toMatchObject({
      code: "CHECKPOINT_QUARANTINED",
    });
    expect(await store.list()).toEqual([]);
    expect(store.getRecoveryReport().quarantinedCheckpoints).toBe(1);
    const quarantined = await readdir(join(root, "quarantine-v1"));
    expect(quarantined).toHaveLength(1);
    expect(
      mode(await stat(join(root, "quarantine-v1", quarantined[0]!))),
    ).toBe(0o600);

    await store.write(checkpoint);
    await chmod(await onlyCheckpointPath(root), 0o644);
    expect(await store.list()).toEqual([]);
    expect(store.getRecoveryReport().quarantinedCheckpoints).toBe(2);

    await store.write(checkpoint);
    await chmod(await onlyCheckpointPath(root), 0o1600);
    expect(await store.list()).toEqual([]);
    expect(store.getRecoveryReport().quarantinedCheckpoints).toBe(3);
    await store.close();
  });

  it("quarantines a valid checkpoint stored beneath a mismatched opaque identifier", async () => {
    const root = await createTemporaryStoreRoot();
    const store = await FileSessionCheckpointStore.open(root);
    const checkpoint = await loadCheckpoint(
      "session-a",
      "checkpoint-a-1",
      1,
      "12:00",
    );
    await store.write(checkpoint);
    const forgedId = "checkpoint-forged";
    await rename(
      await onlyCheckpointPath(root),
      join(
        root,
        "checkpoints-v1",
        `${createHash("sha256").update(forgedId).digest("hex")}.checkpoint-v1.json`,
      ),
    );

    await expect(store.read(forgedId)).rejects.toMatchObject({
      code: "CHECKPOINT_QUARANTINED",
    });
    expect(await store.list()).toEqual([]);
    await store.close();
  });

  it("quarantines unexpected regular entries and fails closed for unsupported entry types", async () => {
    const root = await createTemporaryStoreRoot();
    const store = await FileSessionCheckpointStore.open(root);
    await writeFile(
      join(root, "checkpoints-v1", "renderer-path.json"),
      "{\"cwd\":\"/tmp/untrusted\"}",
      { encoding: "utf8", mode: 0o600 },
    );

    expect(await store.list()).toEqual([]);
    expect(store.getRecoveryReport().quarantinedEntries).toBe(1);
    expect(await readdir(join(root, "checkpoints-v1"))).toEqual([]);

    await symlink(
      join(root, "checkpoint-store-v1.json"),
      join(
        root,
        "checkpoints-v1",
        `${"a".repeat(64)}.checkpoint-v1.json`,
      ),
    );
    await expect(store.list()).rejects.toMatchObject({
      code: "STORE_INVALID",
    });
    await store.close();
  });

  it("recovers abandoned write temps and delete tombstones before listing committed data", async () => {
    const root = await createTemporaryStoreRoot();
    const initial = await FileSessionCheckpointStore.open(root);
    await initial.close();
    await writeFile(
      join(root, ".metadata-write-deadbeef.tmp"),
      "partial",
      { encoding: "utf8", mode: 0o600 },
    );
    await writeFile(
      join(root, "checkpoints-v1", ".write-deadbeef.tmp"),
      "partial",
      { encoding: "utf8", mode: 0o600 },
    );
    await writeFile(
      join(
        root,
        "checkpoints-v1",
        `.delete-${"a".repeat(64)}-deadbeef.tombstone`,
      ),
      "deleted",
      { encoding: "utf8", mode: 0o600 },
    );

    const recovered = await FileSessionCheckpointStore.open(root);
    expect(recovered.getRecoveryReport()).toMatchObject({
      discardedWriteTemps: 2,
      completedDeleteTombstones: 1,
    });
    expect(await recovered.list()).toEqual([]);
    expect(await readdir(join(root, "checkpoints-v1"))).toEqual([]);
    await recovered.close();
  });

  it("recovers a metadata commit whose durability follow-up failed", async () => {
    const root = await createTemporaryStoreRoot();
    await expect(
      FileSessionCheckpointStore.open(root, {
        faultInjector: {
          inject(point) {
            if (point === "after_metadata_commit") {
              throw new Error("metadata durability fault");
            }
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "IO_FAILURE",
      committed: true,
    });
    expect(
      JSON.parse(
        await readFile(
          join(root, "checkpoint-store-v1.json"),
          "utf8",
        ),
      ),
    ).toEqual({
      storeSchemaVersion: 1,
      checkpointSchemaVersion: 1,
    });
    await expect(
      stat(join(root, "checkpoint-store-owner-v1.lock")),
    ).rejects.toMatchObject({ code: "ENOENT" });

    const recovered = await FileSessionCheckpointStore.open(root);
    expect(await recovered.list()).toEqual([]);
    await recovered.close();
  });

  it("reports post-commit write/delete/quarantine failures and recovers them without widening authority", async () => {
    const root = await createTemporaryStoreRoot();
    let armedFault: SessionCheckpointStoreFaultPoint | undefined =
      "after_checkpoint_commit";
    const store = await FileSessionCheckpointStore.open(root, {
      faultInjector: {
        inject(point) {
          if (point === armedFault) {
            armedFault = undefined;
            throw new Error(`injected ${point}`);
          }
        },
      },
    });
    const checkpoint = await loadCheckpoint(
      "session-a",
      "checkpoint-a-1",
      1,
      "12:00",
    );

    await expect(store.write(checkpoint)).rejects.toMatchObject({
      code: "IO_FAILURE",
      committed: true,
    });
    expect(
      (await store.list()).map((item) => item.checkpointId),
    ).toEqual(["checkpoint-a-1"]);

    armedFault = "after_checkpoint_delete_commit";
    await expect(
      store.delete(checkpoint.checkpointId),
    ).rejects.toMatchObject({
      code: "IO_FAILURE",
      committed: true,
    });
    expect(await store.list()).toEqual([]);
    expect(
      store.getRecoveryReport().completedDeleteTombstones,
    ).toBe(1);

    await store.write(checkpoint);
    const tampered = structuredClone(checkpoint);
    tampered.session.messages[0]!.content = "tampered";
    await writeFile(await onlyCheckpointPath(root), JSON.stringify(tampered), {
      encoding: "utf8",
      mode: 0o600,
    });
    armedFault = "after_quarantine_move";
    await expect(
      store.read(checkpoint.checkpointId),
    ).rejects.toMatchObject({
      code: "IO_FAILURE",
      committed: true,
    });
    expect(await store.list()).toEqual([]);
    expect(store.getRecoveryReport().quarantinedCheckpoints).toBe(1);
    await store.close();
  });

  it("marks partial multi-delete retention as committed and converges on the next open", async () => {
    const root = await createTemporaryStoreRoot();
    const broad = await FileSessionCheckpointStore.open(root);
    await broad.write(
      await loadCheckpoint(
        "session-a",
        "checkpoint-a-1",
        1,
        "12:00",
      ),
    );
    await broad.write(
      await loadCheckpoint(
        "session-b",
        "checkpoint-b-1",
        1,
        "12:01",
      ),
    );
    await broad.write(
      await loadCheckpoint(
        "session-c",
        "checkpoint-c-1",
        1,
        "12:02",
      ),
    );
    await broad.close();

    let deleteCommits = 0;
    await expect(
      FileSessionCheckpointStore.open(root, {
        retentionPolicy: {
          ...SESSION_CHECKPOINT_RETENTION_LIMITS,
          maxSessions: 1,
          maxCheckpoints: 1,
          maxCheckpointsPerSession: 1,
        },
        faultInjector: {
          inject(point) {
            if (
              point === "after_checkpoint_delete_commit" &&
              ++deleteCommits === 2
            ) {
              throw new Error("second delete fault");
            }
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "IO_FAILURE",
      committed: true,
    });

    const recovered = await FileSessionCheckpointStore.open(root, {
      retentionPolicy: {
        ...SESSION_CHECKPOINT_RETENTION_LIMITS,
        maxSessions: 1,
        maxCheckpoints: 1,
        maxCheckpointsPerSession: 1,
      },
    });
    expect(
      (await recovered.list()).map((item) => item.checkpointId),
    ).toEqual(["checkpoint-c-1"]);
    expect(
      recovered.getRecoveryReport().completedDeleteTombstones,
    ).toBe(1);
    await recovered.close();
  });

  it("makes a post-unlink close failure terminal for the in-memory store", async () => {
    const root = await createTemporaryStoreRoot();
    const store = await FileSessionCheckpointStore.open(root, {
      faultInjector: {
        inject(point) {
          if (point === "after_owner_lock_delete") {
            throw new Error("close durability fault");
          }
        },
      },
    });

    await expect(store.close()).rejects.toMatchObject({
      code: "IO_FAILURE",
      committed: true,
    });
    await expect(store.list()).rejects.toMatchObject({
      code: "STORE_CLOSED",
    });
    await expect(
      stat(join(root, "checkpoint-store-owner-v1.lock")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("enforces one Host owner and never auto-recovers a stale cross-process lock", async () => {
    const root = await createTemporaryStoreRoot();
    const first = await FileSessionCheckpointStore.open(root);
    await expect(
      FileSessionCheckpointStore.open(root),
    ).rejects.toMatchObject({ code: "STORE_LOCKED" });
    await first.close();

    await writeFile(
      join(root, "checkpoint-store-owner-v1.lock"),
      `${JSON.stringify({
        storeSchemaVersion:
          FILE_SESSION_CHECKPOINT_STORE_SCHEMA_VERSION,
        pid: 99_999_999,
        token: "a".repeat(64),
        createdAt: "2026-07-31T00:00:00.000Z",
      })}\n`,
      { encoding: "utf8", mode: 0o600, flag: "wx" },
    );
    await expect(
      FileSessionCheckpointStore.open(root),
    ).rejects.toMatchObject({ code: "STALE_LOCK" });
    expect(
      await readFile(
        join(root, "checkpoint-store-owner-v1.lock"),
        "utf8",
      ),
    ).toContain("99999999");
    await unlink(join(root, "checkpoint-store-owner-v1.lock"));
  });

  it("rolls back a post-create owner-lock failure and rejects special mode bits", async () => {
    const root = await createTemporaryStoreRoot();
    await expect(
      FileSessionCheckpointStore.open(root, {
        faultInjector: {
          inject(point) {
            if (point === "after_owner_lock_create") {
              throw new Error("owner lock durability fault");
            }
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "IO_FAILURE",
      committed: false,
    });
    await expect(
      stat(join(root, "checkpoint-store-owner-v1.lock")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    const recovered = await FileSessionCheckpointStore.open(root);
    await recovered.close();

    const strandedRoot = await createTemporaryStoreRoot();
    await expect(
      FileSessionCheckpointStore.open(strandedRoot, {
        faultInjector: {
          inject(point) {
            if (
              point === "during_owner_lock_create" ||
              point === "during_owner_lock_cleanup"
            ) {
              throw new Error(`owner lock ${point} fault`);
            }
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "IO_FAILURE",
      committed: true,
    });
    expect(
      await readFile(
        join(
          strandedRoot,
          "checkpoint-store-owner-v1.lock",
        ),
        "utf8",
      ),
    ).toContain(`"pid":${process.pid}`);
    await unlink(
      join(strandedRoot, "checkpoint-store-owner-v1.lock"),
    );

    await chmod(root, 0o1700);
    await expect(
      FileSessionCheckpointStore.open(root),
    ).rejects.toMatchObject({ code: "STORE_INVALID" });
    expect(specialMode(await stat(root))).toBe(0o1700);
  });

  it("fails closed on unknown store versions and migrates only through the explicit boundary", async () => {
    const root = await createTemporaryStoreRoot();
    const initial = await FileSessionCheckpointStore.open(root);
    await initial.close();
    const v2Metadata = await readFixture("store-metadata-v2.json");
    await writeFile(
      join(root, "checkpoint-store-v1.json"),
      v2Metadata,
      { encoding: "utf8", mode: 0o600 },
    );
    const futureArtifacts = new Map([
      [
        join(root, ".metadata-write-deadbeef.tmp"),
        "future-metadata-transaction",
      ],
      [
        join(root, "checkpoints-v1", ".write-deadbeef.tmp"),
        "future-write-transaction",
      ],
      [
        join(
          root,
          "checkpoints-v1",
          `.delete-${"b".repeat(64)}-deadbeef.tombstone`,
        ),
        "future-delete-transaction",
      ],
    ]);
    for (const [path, content] of futureArtifacts) {
      await writeFile(path, content, {
        encoding: "utf8",
        mode: 0o600,
      });
    }

    await expect(
      FileSessionCheckpointStore.open(root),
    ).rejects.toMatchObject({ code: "MIGRATION_REQUIRED" });
    for (const [path, content] of futureArtifacts) {
      expect(await readFile(path, "utf8")).toBe(content);
    }

    const requests: unknown[] = [];
    const migrated = await FileSessionCheckpointStore.open(root, {
      migrate: async (request) => {
        requests.push(request);
        return {
          storeSchemaVersion: 1,
          checkpointSchemaVersion: 1,
        };
      },
    });
    expect(requests).toEqual([
      expect.objectContaining({
        sourceMetadata: {
          storeSchemaVersion: 2,
          checkpointSchemaVersion: 1,
        },
        sourceStoreSchemaVersion: 2,
        targetStoreSchemaVersion: 1,
        targetCheckpointSchemaVersion: 1,
      }),
    ]);
    expect(migrated.getRecoveryReport().metadataMigrated).toBe(true);
    expect(migrated.getRecoveryReport()).toMatchObject({
      discardedWriteTemps: 2,
      completedDeleteTombstones: 1,
    });
    expect(
      JSON.parse(
        await readFile(
          join(root, "checkpoint-store-v1.json"),
          "utf8",
        ),
      ),
    ).toEqual({
      storeSchemaVersion: 1,
      checkpointSchemaVersion: 1,
    });
    await migrated.close();
  });

  it("quarantines malformed metadata and reconstructs only the known v1 envelope", async () => {
    const root = await createTemporaryStoreRoot();
    const initial = await FileSessionCheckpointStore.open(root);
    await initial.close();
    await writeFile(
      join(root, "checkpoint-store-v1.json"),
      "{",
      { encoding: "utf8", mode: 0o600 },
    );

    const recovered = await FileSessionCheckpointStore.open(root);
    expect(recovered.getRecoveryReport()).toMatchObject({
      quarantinedMetadata: 1,
      metadataRecovered: true,
      metadataMigrated: false,
    });
    expect(await readdir(join(root, "quarantine-v1"))).toHaveLength(1);
    await recovered.close();
  });

  it("keeps storage isolated from executable resume, Session, GUI, Host, and live runtime wiring", async () => {
    expect(Object.keys(storeModule)).not.toContain("resume");
    expect(Object.keys(storeModule)).not.toContain("executeResume");
    expect(Object.keys(storeModule)).not.toContain("restoreSession");
    const source = await readFile(
      new URL(
        "../src/persistence/file-session-checkpoint-store.ts",
        import.meta.url,
      ),
      "utf8",
    );
    expect(source).not.toMatch(
      /from ["'][^"']*(?:agent-session|session\/events|gui-|local-core-host|models|trajectory)[^"']*["']/u,
    );
  });

  it("rejects invalid opaque lookup identifiers and operations after close", async () => {
    const root = await createTemporaryStoreRoot();
    const store = await FileSessionCheckpointStore.open(root);
    await expect(store.read("../checkpoint")).rejects.toMatchObject({
      code: "CHECKPOINT_INVALID",
    });
    await expect(
      store.list({ sessionId: "/tmp/session" }),
    ).rejects.toMatchObject({ code: "CHECKPOINT_INVALID" });
    await store.close();
    await expect(store.list()).rejects.toMatchObject({
      code: "STORE_CLOSED",
    });
    expect(
      new FileSessionCheckpointStoreError(
        "IO_FAILURE",
        "post-commit",
        true,
      ).committed,
    ).toBe(true);
  });
});

async function createTemporaryStoreRoot(): Promise<string> {
  const path = await mkdtemp(
    join(tmpdir(), "studyai-checkpoint-store-"),
  );
  temporaryDirectories.push(path);
  return path;
}

async function readFixture(name: string): Promise<string> {
  return readFile(
    new URL(`./fixtures/persistence/${name}`, import.meta.url),
    "utf8",
  );
}

async function loadCheckpoint(
  sessionId: string,
  checkpointId: string,
  sequence: number,
  clock: string,
): Promise<SessionCheckpointV1> {
  const payload = JSON.parse(
    await readFixture("complete-checkpoint-payload-v1.json"),
  ) as SessionCheckpointPayload;
  payload.sessionId = sessionId;
  payload.checkpointId = checkpointId;
  payload.sequence = sequence;
  payload.createdAt = `2026-07-30T${clock}:00.000Z`;
  payload.replay.checkpointId = checkpointId;
  payload.session.messages = payload.session.messages.map((message) => ({
    ...message,
    runId: `run-${sessionId}`,
  }));
  payload.session.runReferences = [
    {
      runId: `run-${sessionId}`,
      stopReason: "completed",
      terminalAt: `2026-07-30T${clock}:00.000Z`,
      evidence: "trajectory_reference",
      trajectoryRunId: `run-${sessionId}`,
    },
  ];
  return sealSessionCheckpoint(payload);
}

function withoutIntegrity(
  checkpoint: SessionCheckpointV1,
): SessionCheckpointPayload {
  const {
    integrity: _integrity,
    ...payload
  } = structuredClone(checkpoint);
  return payload;
}

async function onlyCheckpointPath(root: string): Promise<string> {
  const entries = await readdir(join(root, "checkpoints-v1"));
  expect(entries).toHaveLength(1);
  return join(root, "checkpoints-v1", entries[0]!);
}

function mode(info: { mode: number | bigint }): number {
  return Number(info.mode) & 0o777;
}

function specialMode(info: { mode: number | bigint }): number {
  return Number(info.mode) & 0o7777;
}
