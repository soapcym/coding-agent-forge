import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import * as catalogModule from "../src/gui-host/checkpoint-replay-catalog.js";
import {
  HostCheckpointReplayCatalog,
} from "../src/gui-host/checkpoint-replay-catalog.js";
import {
  decodeGuiCheckpointReplayProjectionJson,
  decodeGuiCheckpointSessionCatalogJson,
} from "../src/gui-replay/replay-contract.js";
import { FileSessionCheckpointStore } from "../src/persistence/file-session-checkpoint-store.js";
import {
  sealSessionCheckpoint,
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

describe("G5 Host checkpoint replay catalog", () => {
  it("lists one latest exact binding per session without content or paths", async () => {
    const root = await createStoreRoot();
    const older = await completeCheckpoint({
      projectId: "project-a",
      sessionId: "session-a",
      checkpointId: "checkpoint-a-1",
      sequence: 1,
      createdAt: "2026-07-30T12:00:00.000Z",
    });
    const newer = await completeCheckpoint({
      projectId: "project-a",
      sessionId: "session-a",
      checkpointId: "checkpoint-a-2",
      sequence: 2,
      createdAt: "2026-07-30T12:05:00.000Z",
    });
    const otherProject = await completeCheckpoint({
      projectId: "project-b",
      sessionId: "session-b",
      checkpointId: "checkpoint-b-1",
      sequence: 1,
      createdAt: "2026-07-30T12:06:00.000Z",
    });
    await seedStore(root, [older, newer, otherProject]);

    const catalog = await HostCheckpointReplayCatalog.open(root);
    const result = await catalog.listSessions("project-a");

    expect(result).toEqual({
      schemaVersion: 1,
      projectId: "project-a",
      sessions: [
        {
          binding: {
            projectId: "project-a",
            sessionId: "session-a",
            checkpointId: "checkpoint-a-2",
            payloadDigest: newer.integrity.payloadDigest,
          },
          sequence: 2,
          createdAt: "2026-07-30T12:05:00.000Z",
          reason: "terminal",
          lifecycle: "idle",
          historyStatus: "complete",
          availableCheckpointCount: 2,
        },
      ],
      containsMessageContent: false,
      exposesStoragePaths: false,
    });
    const serialized = JSON.stringify(result);
    expect(
      decodeGuiCheckpointSessionCatalogJson(
        serialized,
        "project-a",
      ),
    ).toEqual(result);
    expect(serialized).not.toContain(root);
    expect(serialized).not.toContain(
      newer.session.messages[0]!.content,
    );
    await catalog.close();
  });

  it("opens only the exact digest-bound checkpoint as a redacted read-only projection", async () => {
    const root = await createStoreRoot();
    const checkpoint = await completeCheckpoint({
      projectId: "project-a",
      sessionId: "session-a",
      checkpointId: "checkpoint-a-1",
      sequence: 1,
      createdAt: "2026-07-30T12:00:00.000Z",
    });
    await seedStore(root, [checkpoint]);
    const catalog = await HostCheckpointReplayCatalog.open(root);
    const projection = await catalog.openReplay({
      projectId: checkpoint.projectId,
      sessionId: checkpoint.sessionId,
      checkpointId: checkpoint.checkpointId,
      payloadDigest: checkpoint.integrity.payloadDigest,
    });

    expect(projection).toMatchObject({
      schemaVersion: 1,
      binding: {
        projectId: "project-a",
        sessionId: "session-a",
        checkpointId: "checkpoint-a-1",
        payloadDigest: checkpoint.integrity.payloadDigest,
      },
      historyStatus: "complete",
      runReferences: [
        {
          runId: "run-1",
          stopReason: "completed",
          evidence: "available",
        },
      ],
      recovery: {
        candidateCount: 0,
        executable: false,
        freshRunRequired: true,
        freshApprovalRequired: true,
        restoresProviderState: false,
        restoresApprovals: false,
        restoresWorkspaceGrant: false,
        replaysToolCalls: false,
      },
      diff: {
        available: false,
        reason: "not_in_checkpoint",
      },
      mode: "read_only",
      executesModel: false,
      executesTools: false,
      mutatesWorkspace: false,
      canResume: false,
      canDelete: false,
      canExport: false,
    });
    const serialized = JSON.stringify(projection);
    expect(
      decodeGuiCheckpointReplayProjectionJson(
        serialized,
        projection.binding,
      ),
    ).toEqual(projection);
    expect(serialized).not.toContain(root);
    expect(serialized).not.toContain("trajectoryRunId");
    expect(serialized).not.toContain("integrity");
    expect(serialized).not.toContain("candidateId");
    expect(serialized).not.toContain("sourceRunId");

    projection.messages[0]!.content = "mutated projection";
    const reopened = await catalog.openReplay({
      projectId: checkpoint.projectId,
      sessionId: checkpoint.sessionId,
      checkpointId: checkpoint.checkpointId,
      payloadDigest: checkpoint.integrity.payloadDigest,
    });
    expect(reopened.messages[0]!.content).not.toBe(
      "mutated projection",
    );
    await catalog.close();
  });

  it("redacts crash-recovery handles while preserving fixed fresh-only requirements", async () => {
    const root = await createStoreRoot();
    const checkpoint = sealSessionCheckpoint(
      await loadPayload("crash-checkpoint-payload-v1.json"),
    );
    await seedStore(root, [checkpoint]);
    const catalog = await HostCheckpointReplayCatalog.open(root);
    const projection = await catalog.openReplay({
      projectId: checkpoint.projectId,
      sessionId: checkpoint.sessionId,
      checkpointId: checkpoint.checkpointId,
      payloadDigest: checkpoint.integrity.payloadDigest,
    });

    expect(projection.recovery).toEqual({
      candidateCount: 1,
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
    });
    expect(JSON.stringify(projection)).not.toContain("recovery-run-2");
    expect(JSON.stringify(projection)).not.toContain("run-2");
    await catalog.close();
  });

  it.each([
    ["projectId", "project-other", "REPLAY_BINDING_STALE"],
    ["sessionId", "session-other", "REPLAY_BINDING_STALE"],
    ["payloadDigest", "a".repeat(64), "REPLAY_BINDING_STALE"],
    ["checkpointId", "checkpoint-missing", "SESSION_NOT_FOUND"],
  ] as const)(
    "fails closed when exact %s binding does not match",
    async (field, value, code) => {
      const root = await createStoreRoot();
      const checkpoint = await completeCheckpoint({
        projectId: "project-a",
        sessionId: "session-a",
        checkpointId: "checkpoint-a-1",
        sequence: 1,
        createdAt: "2026-07-30T12:00:00.000Z",
      });
      await seedStore(root, [checkpoint]);
      const catalog = await HostCheckpointReplayCatalog.open(root);
      const request = {
        projectId: checkpoint.projectId,
        sessionId: checkpoint.sessionId,
        checkpointId: checkpoint.checkpointId,
        payloadDigest: checkpoint.integrity.payloadDigest,
        [field]: value,
      };

      await expect(catalog.openReplay(request)).rejects.toMatchObject({
        code,
      });
      await catalog.close();
    },
  );

  it("rejects malformed or authority-shaped requests and operations after close", async () => {
    const root = await createStoreRoot();
    const catalog = await HostCheckpointReplayCatalog.open(root);
    await expect(
      catalog.openReplay({
        projectId: "../workspace",
        sessionId: "session-a",
        checkpointId: "checkpoint-a-1",
        payloadDigest: "a".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(
      catalog.listSessions("../project"),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(
      catalog.openReplay({
        projectId: "project-a",
        sessionId: "session-a",
        checkpointId: "checkpoint-a-1",
        payloadDigest: "a".repeat(64),
        path: "/tmp/untrusted",
      } as never),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await catalog.close();
    await catalog.close();
    await expect(
      catalog.listSessions("project-a"),
    ).rejects.toMatchObject({ code: "CATALOG_CLOSED" });
  });

  it("exports no write, delete, resume, export, trajectory, or approval operation", () => {
    const exports = Object.keys(catalogModule);
    expect(
      Object.getOwnPropertyNames(
        HostCheckpointReplayCatalog.prototype,
      ).sort(),
    ).toEqual([
      "assertOpen",
      "close",
      "constructor",
      "listSessions",
      "openReplay",
    ]);
    for (const name of [
      "write",
      "delete",
      "resume",
      "export",
      "resolveTrajectory",
      "approve",
      "grant",
    ]) {
      expect(exports).not.toContain(name);
    }
  });
});

async function createStoreRoot(): Promise<string> {
  const root = await mkdtemp(
    join(tmpdir(), "studyai-gui-replay-catalog-"),
  );
  temporaryDirectories.push(root);
  return root;
}

async function seedStore(
  root: string,
  checkpoints: readonly SessionCheckpointV1[],
): Promise<void> {
  const store = await FileSessionCheckpointStore.open(root);
  for (const checkpoint of checkpoints) {
    await store.write(checkpoint);
  }
  await store.close();
}

async function completeCheckpoint(
  values: {
    projectId: string;
    sessionId: string;
    checkpointId: string;
    sequence: number;
    createdAt: string;
  },
): Promise<SessionCheckpointV1> {
  const payload = await loadPayload(
    "complete-checkpoint-payload-v1.json",
  );
  payload.projectId = values.projectId;
  payload.sessionId = values.sessionId;
  payload.checkpointId = values.checkpointId;
  payload.sequence = values.sequence;
  payload.createdAt = values.createdAt;
  payload.replay.checkpointId = values.checkpointId;
  return sealSessionCheckpoint(payload);
}

async function loadPayload(
  name: string,
): Promise<SessionCheckpointPayload> {
  return JSON.parse(
    await readFile(
      new URL(`./fixtures/persistence/${name}`, import.meta.url),
      "utf8",
    ),
  ) as SessionCheckpointPayload;
}
