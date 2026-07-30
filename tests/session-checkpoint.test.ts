import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import * as checkpointModule from "../src/persistence/session-checkpoint.js";
import {
  SESSION_CHECKPOINT_LIMITS,
  SESSION_CHECKPOINT_RETENTION_LIMITS,
  decodeSessionCheckpointJson,
  readSessionCheckpointReplay,
  retainSessionCheckpoints,
  sealSessionCheckpoint,
  serializeSessionCheckpoint,
  validateSessionCheckpoint,
  type SessionCheckpointPayload,
  type SessionCheckpointV1,
} from "../src/persistence/session-checkpoint.js";

describe("future G5 session checkpoint prework", () => {
  it("seals, validates, and deterministically serializes a complete checkpoint", async () => {
    const payload = await loadPayload("complete-checkpoint-payload-v1.json");
    const checkpoint = sealSessionCheckpoint(payload);
    const serialized = serializeSessionCheckpoint(checkpoint);
    const decoded = decodeSessionCheckpointJson(serialized);

    expect(checkpoint).toMatchObject({
      schemaVersion: 1,
      checkpointId: "checkpoint-session-demo-2",
      session: {
        lifecycle: "idle",
        omittedMessageCount: 0,
      },
      replay: {
        capability: "read_only_replay",
        historyStatus: "complete",
        executesModel: false,
        executesTools: false,
        mutatesWorkspace: false,
      },
      privacy: {
        providerStatePersisted: false,
        toolCallInputsPersisted: false,
        approvalStatePersisted: false,
        workspaceGrantPersisted: false,
        environmentPersisted: false,
        contentMayContainSensitiveData: true,
      },
      integrity: {
        algorithm: "sha256",
        payloadDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
      },
    });
    expect(decoded).toEqual({
      ok: true,
      checkpoint,
      issues: [],
    });
    expect(serialized).toBe(serializeSessionCheckpoint(checkpoint));

    const reordered = Object.fromEntries(
      Object.entries(payload).reverse(),
    ) as unknown as SessionCheckpointPayload;
    expect(sealSessionCheckpoint(reordered).integrity).toEqual(
      checkpoint.integrity,
    );
  });

  it("returns an inspection-only replay projection and exports no resume executor", async () => {
    const payload = await loadPayload("complete-checkpoint-payload-v1.json");
    const serialized = serializeSessionCheckpoint(
      sealSessionCheckpoint(payload),
    );
    const result = readSessionCheckpointReplay(serialized);

    expect(result).toMatchObject({
      ok: true,
      replay: {
        mode: "read_only",
        checkpointId: payload.checkpointId,
        historyStatus: "complete",
        executesModel: false,
        executesTools: false,
        mutatesWorkspace: false,
      },
      issues: [],
    });
    expect(Object.keys(checkpointModule)).not.toContain("resume");
    expect(Object.keys(checkpointModule)).not.toContain("executeResume");
    expect(Object.keys(checkpointModule)).not.toContain("restoreSession");
  });

  it("represents crash recovery only as a blocked, fresh-run candidate", async () => {
    const payload = await loadPayload("crash-checkpoint-payload-v1.json");
    const checkpoint = sealSessionCheckpoint(payload);
    const candidate = checkpoint.recoveryCandidates[0];

    expect(checkpoint).toMatchObject({
      reason: "crash_boundary",
      session: { lifecycle: "interrupted" },
      replay: {
        historyStatus: "partial",
        issues: expect.arrayContaining(["unclean_shutdown"]),
      },
    });
    expect(candidate).toEqual({
      kind: "crash_recovery",
      candidateId: "recovery-run-2",
      sourceCheckpointId: "checkpoint-session-demo-3",
      sourceRunId: "run-2",
      createdAt: "2026-07-30T12:05:00.000Z",
      reason: "unclean_shutdown",
      executionState: "blocked",
      requiresNewRun: true,
      requiresUserConfirmation: true,
      requiresFreshInstruction: true,
      requiresFreshApproval: true,
      requiresWorkspaceRevalidation: true,
      requiresGrantRevalidation: true,
      restoresProviderState: false,
      restoresApprovals: false,
      restoresWorkspaceGrant: false,
      replaysToolCalls: false,
      stateMayHaveChanged: true,
    });
  });

  it("rejects a fixture that attempts to persist executable recovery authority", async () => {
    const payload = await loadPayload(
      "invalid-executable-candidate-payload-v1.json",
    );

    expect(() => sealSessionCheckpoint(payload)).toThrow(
      /Expected literal "blocked"/u,
    );
  });

  it.each([
    ["cwd", "/tmp/workspace"],
    ["providerState", { signature: "opaque" }],
    ["approvalToken", "approved"],
    ["workspaceGrant", "grant-secret"],
    ["apiKey", "secret"],
  ])("fails closed for unknown authority-bearing field %s", async (field, value) => {
    const payload = await loadPayload("complete-checkpoint-payload-v1.json");
    const malicious = {
      ...payload,
      [field]: value,
    };

    expect(() =>
      sealSessionCheckpoint(malicious as SessionCheckpointPayload),
    ).toThrow(/contains an unknown field/u);
  });

  it("rejects unknown message fields such as provider state and tool calls", async () => {
    const payload = await loadPayload("complete-checkpoint-payload-v1.json");
    const providerPayload = structuredClone(payload) as unknown as {
      session: { messages: Array<Record<string, unknown>> };
    };
    providerPayload.session.messages[0]!.providerState = {
      signature: "private",
    };
    expect(() =>
      sealSessionCheckpoint(
        providerPayload as unknown as SessionCheckpointPayload,
      ),
    ).toThrow(/contains an unknown field/u);

    const toolPayload = structuredClone(payload) as unknown as {
      session: { messages: Array<Record<string, unknown>> };
    };
    toolPayload.session.messages[1]!.toolCalls = [
      { name: "write_file", input: { path: "README.md" } },
    ];
    expect(() =>
      sealSessionCheckpoint(
        toolPayload as unknown as SessionCheckpointPayload,
      ),
    ).toThrow(/contains an unknown field/u);
  });

  it("detects integrity tampering before returning checkpoint data", async () => {
    const payload = await loadPayload("complete-checkpoint-payload-v1.json");
    const checkpoint = sealSessionCheckpoint(payload);
    const tampered = structuredClone(checkpoint);
    tampered.session.messages[0]!.content = "tampered";
    const result = validateSessionCheckpoint(tampered);

    expect(result).toEqual({
      ok: false,
      issues: [
        {
          code: "INTEGRITY_MISMATCH",
          path: "$.integrity.payloadDigest",
          message: "Checkpoint payload digest does not match.",
          recoverable: true,
        },
      ],
    });
  });

  it("returns bounded recoverable issues for malformed, oversized, and unknown-version input", async () => {
    const malformed = decodeSessionCheckpointJson("{");
    expect(malformed).toMatchObject({
      ok: false,
      issues: [{ code: "MALFORMED_JSON", recoverable: true }],
    });

    const oversized = decodeSessionCheckpointJson(
      "x".repeat(SESSION_CHECKPOINT_LIMITS.maxCheckpointBytes + 1),
    );
    expect(oversized).toMatchObject({
      ok: false,
      issues: [{ code: "CHECKPOINT_TOO_LARGE", recoverable: true }],
    });

    const payload = await loadPayload("complete-checkpoint-payload-v1.json");
    const unknownVersion = {
      ...payload,
      schemaVersion: 2,
    };
    expect(() =>
      sealSessionCheckpoint(
        unknownVersion as unknown as SessionCheckpointPayload,
      ),
    ).toThrow(/schema version 2 is not supported/u);
  });

  it("rejects non-JSON object and array ambiguity before sealing", async () => {
    const negativeZero = await loadPayload(
      "complete-checkpoint-payload-v1.json",
    );
    negativeZero.sequence = -0;
    expect(() => sealSessionCheckpoint(negativeZero)).toThrow(
      /Expected a safe integer/u,
    );

    const sparse = await loadPayload(
      "complete-checkpoint-payload-v1.json",
    );
    sparse.session.messages = new Array(
      1,
    ) as SessionCheckpointPayload["session"]["messages"];
    expect(() => sealSessionCheckpoint(sparse)).toThrow(
      /Sparse arrays are not allowed/u,
    );

    const symbolPayload = await loadPayload(
      "complete-checkpoint-payload-v1.json",
    );
    Object.defineProperty(symbolPayload, Symbol("hidden"), {
      value: "hidden",
      enumerable: true,
    });
    expect(() => sealSessionCheckpoint(symbolPayload)).toThrow(
      /Symbol properties are not allowed/u,
    );

    const accessorPayload = await loadPayload(
      "complete-checkpoint-payload-v1.json",
    );
    let getterInvoked = false;
    Object.defineProperty(accessorPayload, "checkpointId", {
      get() {
        getterInvoked = true;
        return "checkpoint-accessor";
      },
      enumerable: true,
    });
    expect(() => sealSessionCheckpoint(accessorPayload)).toThrow(
      /enumerable data properties/u,
    );
    expect(getterInvoked).toBe(false);
  });

  it("enforces message, string, and replay issue limits before sealing", async () => {
    const payload = await loadPayload("complete-checkpoint-payload-v1.json");
    payload.session.messages = Array.from(
      { length: SESSION_CHECKPOINT_LIMITS.maxMessages + 1 },
      (_, index) => ({
        role: "user" as const,
        content: `message-${index}`,
        contentSafety: "sensitive_possible" as const,
      }),
    );
    expect(() => sealSessionCheckpoint(payload)).toThrow(
      /Array exceeds maximum length 128/u,
    );

    const stringPayload = await loadPayload(
      "complete-checkpoint-payload-v1.json",
    );
    stringPayload.session.messages[0]!.content = "界".repeat(30_000);
    expect(() => sealSessionCheckpoint(stringPayload)).toThrow(
      /String exceeds 65536 bytes/u,
    );

    const issuesPayload = await loadPayload(
      "complete-checkpoint-payload-v1.json",
    );
    issuesPayload.replay.issues = Array.from(
      { length: SESSION_CHECKPOINT_LIMITS.maxReplayIssues + 1 },
      () => "evidence_unavailable" as const,
    );
    expect(() => sealSessionCheckpoint(issuesPayload)).toThrow(
      /Array exceeds maximum length 32/u,
    );

    const aggregatePayload = await loadPayload(
      "complete-checkpoint-payload-v1.json",
    );
    aggregatePayload.session.messages = Array.from(
      { length: 9 },
      () => ({
        role: "user" as const,
        content: "a".repeat(SESSION_CHECKPOINT_LIMITS.maxStringBytes),
        contentSafety: "sensitive_possible" as const,
      }),
    );
    expect(() => sealSessionCheckpoint(aggregatePayload)).toThrow(
      /Checkpoint exceeds 524288 bytes/u,
    );
  });

  it("requires replay truncation and crash metadata to match checkpoint state", async () => {
    const truncated = await loadPayload(
      "complete-checkpoint-payload-v1.json",
    );
    truncated.session.omittedMessageCount = 1;
    expect(() => sealSessionCheckpoint(truncated)).toThrow(
      /history_truncated must match omittedMessageCount/u,
    );

    const crash = await loadPayload("crash-checkpoint-payload-v1.json");
    crash.recoveryCandidates = [];
    expect(() => sealSessionCheckpoint(crash)).toThrow(
      /Interrupted checkpoints require/u,
    );

    const mismatch = await loadPayload(
      "complete-checkpoint-payload-v1.json",
    );
    mismatch.replay.checkpointId = "checkpoint-other";
    expect(() => sealSessionCheckpoint(mismatch)).toThrow(
      /must reference its containing checkpoint/u,
    );
  });

  it("retains checkpoints newest-first with deterministic session and per-session bounds", async () => {
    const base = await loadPayload("complete-checkpoint-payload-v1.json");
    const checkpoints = [
      checkpointFor(base, "session-a", "checkpoint-a-1", 1, "12:00"),
      checkpointFor(base, "session-b", "checkpoint-b-1", 1, "12:02"),
      checkpointFor(base, "session-a", "checkpoint-a-2", 2, "12:03"),
      checkpointFor(base, "session-c", "checkpoint-c-1", 1, "12:01"),
    ];
    const retained = retainSessionCheckpoints(
      [checkpoints[0]!, checkpoints[3]!, checkpoints[1]!, checkpoints[2]!],
      {
        maxSessions: 2,
        maxCheckpoints: 4,
        maxCheckpointsPerSession: 1,
        maxTotalBytes: SESSION_CHECKPOINT_RETENTION_LIMITS.maxTotalBytes,
      },
    );

    expect(retained.retained.map((item) => item.checkpointId)).toEqual([
      "checkpoint-a-2",
      "checkpoint-b-1",
    ]);
    expect(retained.evicted).toEqual([
      {
        checkpointId: "checkpoint-c-1",
        sessionId: "session-c",
        reason: "session_limit",
      },
      {
        checkpointId: "checkpoint-a-1",
        sessionId: "session-a",
        reason: "per_session_limit",
      },
    ]);
    expect(retained.retainedBytes).toBeGreaterThan(0);
  });

  it("enforces global checkpoint and byte retention without widening hard caps", async () => {
    const base = await loadPayload("complete-checkpoint-payload-v1.json");
    const newest = checkpointFor(
      base,
      "session-a",
      "checkpoint-a-2",
      2,
      "12:03",
    );
    const older = checkpointFor(
      base,
      "session-a",
      "checkpoint-a-1",
      1,
      "12:00",
    );
    const newestBytes = Buffer.byteLength(
      serializeSessionCheckpoint(newest),
      "utf8",
    );

    const countLimited = retainSessionCheckpoints([older, newest], {
      maxSessions: 1,
      maxCheckpoints: 1,
      maxCheckpointsPerSession: 2,
      maxTotalBytes: SESSION_CHECKPOINT_RETENTION_LIMITS.maxTotalBytes,
    });
    expect(countLimited.retained.map((item) => item.checkpointId)).toEqual([
      "checkpoint-a-2",
    ]);
    expect(countLimited.evicted[0]?.reason).toBe("checkpoint_limit");

    const byteLimited = retainSessionCheckpoints([older, newest], {
      maxSessions: 1,
      maxCheckpoints: 2,
      maxCheckpointsPerSession: 2,
      maxTotalBytes: newestBytes,
    });
    expect(byteLimited.retained.map((item) => item.checkpointId)).toEqual([
      "checkpoint-a-2",
    ]);
    expect(byteLimited.evicted[0]?.reason).toBe("byte_limit");

    expect(() =>
      retainSessionCheckpoints([newest], {
        ...SESSION_CHECKPOINT_RETENTION_LIMITS,
        maxCheckpoints:
          SESSION_CHECKPOINT_RETENTION_LIMITS.maxCheckpoints + 1,
      }),
    ).toThrow(/cannot exceed hard maximum/u);
  });

  it("rejects duplicate checkpoint IDs instead of silently selecting one", async () => {
    const base = await loadPayload("complete-checkpoint-payload-v1.json");
    const checkpoint = checkpointFor(
      base,
      "session-a",
      "checkpoint-a-1",
      1,
      "12:00",
    );

    expect(() =>
      retainSessionCheckpoints([checkpoint, structuredClone(checkpoint)]),
    ).toThrow(/Duplicate checkpoint ID/u);
  });

  it("bounds the retention candidate set before validating every checkpoint", () => {
    const oversized = Array.from(
      { length: SESSION_CHECKPOINT_LIMITS.maxRetentionCandidates + 1 },
      () => ({}) as SessionCheckpointV1,
    );

    expect(() => retainSessionCheckpoints(oversized)).toThrow(
      /Retention input exceeds 200 checkpoints/u,
    );
  });

  it("rejects ambiguous cross-project, duplicate-sequence, and backward session histories", async () => {
    const base = await loadPayload("complete-checkpoint-payload-v1.json");
    const first = checkpointFor(
      base,
      "session-a",
      "checkpoint-a-1",
      1,
      "12:00",
    );
    const duplicateSequence = checkpointFor(
      base,
      "session-a",
      "checkpoint-a-other",
      1,
      "12:01",
    );
    expect(() =>
      retainSessionCheckpoints([first, duplicateSequence]),
    ).toThrow(/Duplicate checkpoint sequence/u);

    const otherProjectPayload = structuredClone(base);
    otherProjectPayload.projectId = "project-other";
    const otherProject = checkpointFor(
      otherProjectPayload,
      "session-a",
      "checkpoint-a-2",
      2,
      "12:01",
    );
    expect(() =>
      retainSessionCheckpoints([first, otherProject]),
    ).toThrow(/belongs to multiple projects/u);

    const laterSequenceWithOlderTime = checkpointFor(
      base,
      "session-a",
      "checkpoint-a-2",
      2,
      "11:59",
    );
    expect(() =>
      retainSessionCheckpoints([first, laterSequenceWithOlderTime]),
    ).toThrow(/chronology moves backward/u);
  });
});

async function loadPayload(
  name: string,
): Promise<SessionCheckpointPayload> {
  const raw = await readFile(
    new URL(`./fixtures/persistence/${name}`, import.meta.url),
    "utf8",
  );
  return JSON.parse(raw) as SessionCheckpointPayload;
}

function checkpointFor(
  base: SessionCheckpointPayload,
  sessionId: string,
  checkpointId: string,
  sequence: number,
  clock: string,
): SessionCheckpointV1 {
  const payload = structuredClone(base);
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
