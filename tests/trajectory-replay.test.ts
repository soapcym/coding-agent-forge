import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { AgentLoop } from "../src/agent/agent-loop.js";
import {
  TRAJECTORY_SCHEMA_VERSION,
  type TrajectoryRecord,
  type TrajectoryRunFinishedRecord,
  type TrajectoryRunStartedRecord,
  type TrajectoryStepRecord,
} from "../src/core/types.js";
import { FakeModel } from "../src/models/fake-model.js";
import { echoTool } from "../src/tools/echo-tool.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import { readSessionReplay } from "../src/trajectory/replay.js";
import {
  JsonlTrajectorySink,
  TRAJECTORY_SERIALIZATION_LIMITS,
  serializeTrajectoryRecord,
} from "../src/trajectory/trajectory.js";
import {
  DeclaredReadOnlyWorkspaceDiffTracker,
  SnapshotWorkspaceDiffTracker,
} from "../src/trajectory/workspace-diff.js";

describe("versioned JSONL trajectory and read-only replay", () => {
  it("records a complete deterministic run with usage, stop reason, and no-change diff", async () => {
    const filePath = await fixturePath("complete.jsonl");
    const sink = new JsonlTrajectorySink(filePath);
    await sink.reset();
    const model = new FakeModel([
      {
        content: "Calling echo.",
        toolCalls: [
          { id: "call-1", name: "echo", input: { text: "observed" } },
        ],
        usage: { inputTokens: 10, outputTokens: 4 },
        providerState: {
          thinking: "local reasoning remains inspectable",
          apiKey: "must-not-persist",
          ANTHROPIC_API_KEY: "anthropic-secret",
          access_token: "access-secret",
          clientSecret: "client-secret",
          idToken: "id-secret",
        },
      },
      {
        content: "Finished.",
        toolCalls: [],
        usage: { inputTokens: 20, outputTokens: 6 },
      },
    ]);
    const agent = new AgentLoop(
      model,
      new ToolRegistry([echoTool]),
      sink,
      {
        runIdFactory: () => "run-complete",
        nowFactory: monotonicClock(),
        workspaceDiffTracker: new DeclaredReadOnlyWorkspaceDiffTracker(),
      },
    );

    const result = await agent.run("Exercise trajectory lifecycle.");
    const raw = await readFile(filePath, "utf8");
    const lines = raw.trim().split("\n");
    const records = lines.map((line) => JSON.parse(line)) as TrajectoryRecord[];

    expect(result).toMatchObject({
      status: "completed",
      stopReason: "completed",
      usage: { inputTokens: 30, outputTokens: 10 },
      workspaceDiff: {
        status: "unchanged",
        source: "declared_read_only",
        filesChanged: 0,
      },
    });
    expect(records.map((record) => record.recordType)).toEqual([
      "run_started",
      "step",
      "step",
      "run_finished",
    ]);
    expect(records.map((record) => record.sequence)).toEqual([0, 1, 2, 3]);
    expect(records.every((record) => record.schemaVersion === 1)).toBe(true);
    expect(records[0]).toMatchObject({
      metadata: {
        model: "fake-model",
        workspaceRoot: ".",
        workspaceDiffMode: "declared_read_only",
        privacy: {
          requestProviderStatePersisted: false,
          responseProviderStatePersisted: true,
          environmentCaptured: false,
          authorizationCaptured: false,
        },
      },
    });
    expect(records[1]).toMatchObject({
      outcome: "continued",
      durationMs: 10,
      modelResponse: {
        providerState: {
          thinking: "local reasoning remains inspectable",
          apiKey: "[REDACTED]",
          ANTHROPIC_API_KEY: "[REDACTED]",
          access_token: "[REDACTED]",
          clientSecret: "[REDACTED]",
          idToken: "[REDACTED]",
        },
      },
      serialization: {
        redacted: true,
        redactedPaths: [
          "$.modelResponse.providerState.apiKey",
          "$.modelResponse.providerState.ANTHROPIC_API_KEY",
          "$.modelResponse.providerState.access_token",
          "$.modelResponse.providerState.clientSecret",
          "$.modelResponse.providerState.idToken",
        ],
      },
    });
    expect(records[2]).toMatchObject({
      outcome: "completed",
      stopReason: "completed",
    });
    expect(records[3]).toMatchObject({
      recordType: "run_finished",
      stopReason: "completed",
      steps: 2,
      usage: { inputTokens: 30, outputTokens: 10 },
    });
    expect(raw).not.toContain("must-not-persist");
    expect(raw).not.toContain("anthropic-secret");
    expect(raw).not.toContain("access-secret");
    expect(raw).not.toContain("client-secret");
    expect(raw).not.toContain("id-secret");
    const replay = await readSessionReplay(filePath, {
      runId: "run-complete",
    });
    expect(replay).toMatchObject({
      runId: "run-complete",
      complete: true,
      stopReason: "completed",
      usage: { inputTokens: 30, outputTokens: 10 },
      workspaceDiff: {
        status: "unchanged",
        source: "declared_read_only",
      },
      issues: [],
    });
    expect(replay.timeline.map((record) => record.recordType)).toEqual([
      "run_started",
      "step",
      "step",
      "run_finished",
    ]);
  });

  it("bounds oversized records and exposes truncation metadata", async () => {
    const filePath = await fixturePath("bounded.jsonl");
    const sink = new JsonlTrajectorySink(filePath);
    await sink.reset();
    const agent = new AgentLoop(
      new FakeModel([
        {
          content: "界".repeat(180_000),
          toolCalls: [],
        },
      ]),
      new ToolRegistry(),
      sink,
      {
        runIdFactory: () => "bounded-run",
        nowFactory: monotonicClock(),
      },
    );

    await agent.run("Return a deliberately oversized response.");
    const lines = (await readFile(filePath, "utf8")).trim().split("\n");
    const byteLengths = lines.map((line) => Buffer.byteLength(line, "utf8"));
    const records = lines.map((line) => JSON.parse(line)) as TrajectoryRecord[];

    expect(Math.max(...byteLengths)).toBeLessThanOrEqual(
      TRAJECTORY_SERIALIZATION_LIMITS.maxRecordBytes,
    );
    expect(
      records.some((record) => record.serialization?.truncated === true),
    ).toBe(true);
    const replay = await readSessionReplay(filePath, {
      runId: "bounded-run",
    });
    expect(replay.complete).toBe(true);
    expect(replay.stopReason).toBe("completed");
  });

  it("replays a bounded long message history with its original count", async () => {
    const filePath = await fixturePath("bounded-history.jsonl");
    const records = completeRecords("bounded-history-run");
    const messages = Array.from({ length: 200 }, (_, index) => ({
      role: "user" as const,
      content: `message-${index}`,
    }));
    const longStep: TrajectoryStepRecord = {
      ...records[1],
      requestMessageCount: messages.length,
      requestMessages: messages,
    };
    await writeFile(
      filePath,
      `${[records[0], longStep, records[2]]
        .map(serializeTrajectoryRecord)
        .join("\n")}\n`,
      "utf8",
    );

    const replay = await readSessionReplay(filePath);
    const replayedStep = replay.timeline.find(
      (record) => record.recordType === "step",
    );

    expect(replay.complete).toBe(true);
    expect(replayedStep).toMatchObject({
      recordType: "step",
      requestMessageCount: 200,
      serialization: {
        truncated: true,
        omittedArrayItems: 72,
      },
    });
    if (replayedStep?.recordType === "step") {
      expect(replayedStep.requestMessages).toHaveLength(128);
    }
  });

  it("keeps schema-valid message and tool-call shapes at the node limit", async () => {
    const filePath = await fixturePath("bounded-nodes.jsonl");
    const records = completeRecords("bounded-node-run");
    const messages = Array.from({ length: 128 }, (_, messageIndex) => ({
      role: "assistant" as const,
      content: `assistant-${messageIndex}`,
      toolCalls: Array.from({ length: 128 }, (_, callIndex) => ({
        id: `call-${messageIndex}-${callIndex}`,
        name: "echo",
        input: { text: "bounded" },
      })),
    }));
    const complexStep: TrajectoryStepRecord = {
      ...records[1],
      requestMessageCount: messages.length,
      requestMessages: messages,
    };
    await writeFile(
      filePath,
      `${[records[0], complexStep, records[2]]
        .map(serializeTrajectoryRecord)
        .join("\n")}\n`,
      "utf8",
    );

    const replay = await readSessionReplay(filePath);

    expect(replay.complete).toBe(true);
    expect(replay.issues).toEqual([]);
    expect(
      replay.timeline.find((record) => record.recordType === "step"),
    ).toMatchObject({
      serialization: { truncated: true },
    });
  });

  it("uses a content-free snapshot hook for future write-tool diffs", async () => {
    const snapshots = [
      {
        files: [
          { path: "src/a.ts", digest: "a".repeat(64), bytes: 10 },
          { path: "src/deleted.ts", digest: "b".repeat(64), bytes: 5 },
        ],
      },
      {
        files: [
          { path: "src/a.ts", digest: "c".repeat(64), bytes: 12 },
          { path: "src/added.ts", digest: "d".repeat(64), bytes: 7 },
        ],
      },
    ];
    let cursor = 0;
    const tracker = new SnapshotWorkspaceDiffTracker(async () => {
      const snapshot = snapshots[cursor];
      cursor += 1;
      if (!snapshot) {
        throw new Error("Unexpected snapshot request.");
      }
      return snapshot;
    });
    const filePath = await fixturePath("diff.jsonl");
    const sink = new JsonlTrajectorySink(filePath);
    await sink.reset();
    const agent = new AgentLoop(
      new FakeModel([{ content: "Done.", toolCalls: [] }]),
      new ToolRegistry(),
      sink,
      {
        runIdFactory: () => "diff-run",
        nowFactory: monotonicClock(),
        workspaceDiffTracker: tracker,
      },
    );

    const result = await agent.run("Simulate a future write-capable host.");

    expect(result.workspaceDiff).toEqual({
      status: "changed",
      source: "snapshot_hook",
      filesChanged: 3,
      files: [
        {
          path: "src/a.ts",
          kind: "modified",
          beforeDigest: "a".repeat(64),
          afterDigest: "c".repeat(64),
          beforeBytes: 10,
          afterBytes: 12,
        },
        {
          path: "src/added.ts",
          kind: "added",
          afterDigest: "d".repeat(64),
          afterBytes: 7,
        },
        {
          path: "src/deleted.ts",
          kind: "deleted",
          beforeDigest: "b".repeat(64),
          beforeBytes: 5,
        },
      ],
      truncation: { truncated: false, omittedFiles: 0 },
    });
  });

  it("fails closed to an unavailable summary when a diff hook escapes the workspace", async () => {
    const tracker = new SnapshotWorkspaceDiffTracker(async () => ({
      files: [{ path: "../outside.env", digest: "e".repeat(64), bytes: 12 }],
    }));
    const filePath = await fixturePath("diff-invalid.jsonl");
    const sink = new JsonlTrajectorySink(filePath);
    await sink.reset();
    const agent = new AgentLoop(
      new FakeModel([{ content: "Done.", toolCalls: [] }]),
      new ToolRegistry(),
      sink,
      {
        runIdFactory: () => "diff-invalid-run",
        nowFactory: monotonicClock(),
        workspaceDiffTracker: tracker,
      },
    );

    const result = await agent.run("Reject unsafe diff paths.");

    expect(result.workspaceDiff).toEqual({
      status: "unavailable",
      source: "snapshot_hook",
      filesChanged: 0,
      files: [],
      truncation: { truncated: false, omittedFiles: 0 },
      error: "Workspace diff capture failed.",
    });
    expect(await readFile(filePath, "utf8")).not.toContain("outside.env");
  });

  it("records an explicit cancelled stop reason without calling the model", async () => {
    const filePath = await fixturePath("cancelled.jsonl");
    const sink = new JsonlTrajectorySink(filePath);
    await sink.reset();
    const model = new FakeModel([{ content: "Must not run.", toolCalls: [] }]);
    const agent = new AgentLoop(model, new ToolRegistry(), sink, {
      runIdFactory: () => "cancelled-run",
      nowFactory: monotonicClock(),
    });
    const controller = new AbortController();
    controller.abort("caller stopped");

    const result = await agent.run("Do not start.", {
      signal: controller.signal,
      stopOnAbort: true,
    });

    expect(result).toMatchObject({
      status: "cancelled",
      stopReason: "cancelled",
      steps: 0,
      error: "caller stopped",
      workspaceDiff: {
        status: "unavailable",
        source: "unconfigured",
      },
    });
    expect(model.requests).toHaveLength(0);
    const replay = await readSessionReplay(filePath);
    expect(replay).toMatchObject({
      complete: true,
      stopReason: "cancelled",
    });
    expect(replay.timeline.map((record) => record.recordType)).toEqual([
      "run_started",
      "run_finished",
    ]);
  });

  it("recovers valid order while reporting damaged, unknown, and sensitive lines", async () => {
    const filePath = await fixturePath("damaged.jsonl");
    const records = completeRecords("recover-run");
    const other = completeRecords("other-run");
    const sensitive = {
      ...records[1],
      sequence: 9,
      step: 9,
      modelResponse: {
        content: "unsafe",
        toolCalls: [],
        ANTHROPIC_API_KEY: "raw-secret",
      },
    };
    const unknown = { ...records[1], schemaVersion: 99, sequence: 8, step: 8 };
    const lines = [
      serializeTrajectoryRecord(records[0]),
      "{broken-json",
      JSON.stringify(unknown),
      JSON.stringify(sensitive),
      serializeTrajectoryRecord(records[2]),
      serializeTrajectoryRecord(records[1]),
      ...other.map(serializeTrajectoryRecord),
    ];
    await writeFile(filePath, `${lines.join("\n")}\n`, "utf8");

    const ambiguous = await readSessionReplay(filePath);
    expect(ambiguous.complete).toBe(false);
    expect(ambiguous.availableRunIds).toEqual(["other-run", "recover-run"]);
    expect(ambiguous.issues.map((entry) => entry.code)).toEqual(
      expect.arrayContaining([
        "MALFORMED_JSON",
        "UNKNOWN_SCHEMA_VERSION",
        "SENSITIVE_FIELD",
        "AMBIGUOUS_RUN_ID",
      ]),
    );

    const replay = await readSessionReplay(filePath, {
      runId: "recover-run",
    });
    expect(replay.complete).toBe(true);
    expect(replay.timeline.map((record) => record.sequence)).toEqual([0, 1, 2]);
    expect(replay.issues.map((entry) => entry.code)).toEqual(
      expect.arrayContaining([
        "MALFORMED_JSON",
        "UNKNOWN_SCHEMA_VERSION",
        "SENSITIVE_FIELD",
        "OUT_OF_ORDER",
      ]),
    );
  });

  it("returns a partial timeline for incomplete runs and rejects duplicates", async () => {
    const incompletePath = await fixturePath("incomplete.jsonl");
    const records = completeRecords("incomplete-run");
    await writeFile(
      incompletePath,
      `${records.slice(0, 2).map(serializeTrajectoryRecord).join("\n")}\n`,
      "utf8",
    );

    const incomplete = await readSessionReplay(incompletePath);
    expect(incomplete.complete).toBe(false);
    expect(incomplete.timeline).toHaveLength(2);
    expect(incomplete.issues).toContainEqual(
      expect.objectContaining({ code: "MISSING_RUN_FINISH" }),
    );

    const duplicatePath = await fixturePath("duplicate.jsonl");
    await writeFile(
      duplicatePath,
      `${[
        records[0],
        records[1],
        records[1],
        records[2],
      ]
        .map(serializeTrajectoryRecord)
        .join("\n")}\n`,
      "utf8",
    );
    const duplicate = await readSessionReplay(duplicatePath);
    expect(duplicate.complete).toBe(false);
    expect(duplicate.issues).toContainEqual(
      expect.objectContaining({ code: "DUPLICATE_SEQUENCE" }),
    );

    const missingStepPath = await fixturePath("missing-step.jsonl");
    await writeFile(
      missingStepPath,
      `${[records[0], records[2]]
        .map(serializeTrajectoryRecord)
        .join("\n")}\n`,
      "utf8",
    );
    const missingStep = await readSessionReplay(missingStepPath);
    expect(missingStep.complete).toBe(false);
    expect(missingStep.issues).toContainEqual(
      expect.objectContaining({ code: "INVALID_STEP_ORDER" }),
    );
  });

  it("skips oversized and structurally invalid lines without losing a valid run", async () => {
    const filePath = await fixturePath("line-limits.jsonl");
    const records = completeRecords("valid-run");
    const invalid = { ...records[1] } as Record<string, unknown>;
    delete invalid.requestMessages;
    const forgedSerialization = JSON.parse(
      serializeTrajectoryRecord(records[1]),
    ) as Record<string, unknown>;
    (forgedSerialization.serialization as Record<string, unknown>).retainedBytes =
      0;
    const oversized = JSON.stringify({
      padding: "x".repeat(
        TRAJECTORY_SERIALIZATION_LIMITS.maxRecordBytes + 1,
      ),
    });
    await writeFile(
      filePath,
      `${[
        serializeTrajectoryRecord(records[0]),
        oversized,
        JSON.stringify(invalid),
        JSON.stringify(forgedSerialization),
        serializeTrajectoryRecord(records[1]),
        serializeTrajectoryRecord(records[2]),
      ].join("\n")}\n`,
      "utf8",
    );

    const replay = await readSessionReplay(filePath);

    expect(replay.complete).toBe(true);
    expect(replay.issues.map((entry) => entry.code)).toEqual(
      expect.arrayContaining(["LINE_TOO_LARGE", "INVALID_RECORD"]),
    );
  });

  it("rejects unsafe or inconsistent workspace diff summaries during replay", async () => {
    const filePath = await fixturePath("unsafe-diff.jsonl");
    const records = completeRecords("unsafe-diff-run");
    const unsafeFinish: TrajectoryRunFinishedRecord = {
      ...records[2],
      workspaceDiff: {
        status: "changed",
        source: "snapshot_hook",
        filesChanged: 1,
        files: [
          {
            path: "../../outside",
            kind: "added",
            afterDigest: "not-a-sha256",
            afterBytes: 1,
          },
        ],
        truncation: { truncated: false, omittedFiles: 0 },
      },
    };
    await writeFile(
      filePath,
      `${[records[0], records[1], unsafeFinish]
        .map(serializeTrajectoryRecord)
        .join("\n")}\n`,
      "utf8",
    );

    const replay = await readSessionReplay(filePath);

    expect(replay.complete).toBe(false);
    expect(replay.issues.map((entry) => entry.code)).toEqual(
      expect.arrayContaining(["INVALID_RECORD", "MISSING_RUN_FINISH"]),
    );
  });

  it("rejects impossible zero-step completion", async () => {
    const filePath = await fixturePath("zero-step-completed.jsonl");
    const records = completeRecords("zero-step-run");
    const impossibleFinish: TrajectoryRunFinishedRecord = {
      ...records[2],
      sequence: 1,
      steps: 0,
    };
    await writeFile(
      filePath,
      `${[records[0], impossibleFinish]
        .map(serializeTrajectoryRecord)
        .join("\n")}\n`,
      "utf8",
    );

    const replay = await readSessionReplay(filePath);

    expect(replay.complete).toBe(false);
    expect(replay.issues.map((entry) => entry.code)).toEqual(
      expect.arrayContaining(["INVALID_RECORD", "MISSING_RUN_FINISH"]),
    );
  });
});

async function fixturePath(name: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "trajectory-replay-"));
  return join(directory, name);
}

function monotonicClock(): () => Date {
  let milliseconds = Date.parse("2026-07-27T00:00:00.000Z");
  return () => {
    const current = new Date(milliseconds);
    milliseconds += 10;
    return current;
  };
}

function completeRecords(
  runId: string,
): [
  TrajectoryRunStartedRecord,
  TrajectoryStepRecord,
  TrajectoryRunFinishedRecord,
] {
  const start: TrajectoryRunStartedRecord = {
    schemaVersion: TRAJECTORY_SCHEMA_VERSION,
    recordType: "run_started",
    runId,
    sequence: 0,
    timestamp: "2026-07-27T00:00:00.000Z",
    metadata: {
      model: "fake-model",
      maxSteps: 1,
      workspaceRoot: ".",
      workspaceDiffMode: "declared_read_only",
      privacy: {
        requestProviderStatePersisted: false,
        responseProviderStatePersisted: true,
        environmentCaptured: false,
        authorizationCaptured: false,
      },
      serializationLimits: { ...TRAJECTORY_SERIALIZATION_LIMITS },
    },
  };
  const step: TrajectoryStepRecord = {
    schemaVersion: TRAJECTORY_SCHEMA_VERSION,
    recordType: "step",
    runId,
    sequence: 1,
    timestamp: "2026-07-27T00:00:00.010Z",
    step: 1,
    startedAt: "2026-07-27T00:00:00.000Z",
    completedAt: "2026-07-27T00:00:00.010Z",
    durationMs: 10,
    requestMessageCount: 2,
    requestMessages: [
      { role: "system", content: "system" },
      { role: "user", content: "task" },
    ],
    modelResponse: { content: "done", toolCalls: [] },
    observations: [],
    outcome: "completed",
    stopReason: "completed",
  };
  const finish: TrajectoryRunFinishedRecord = {
    schemaVersion: TRAJECTORY_SCHEMA_VERSION,
    recordType: "run_finished",
    runId,
    sequence: 2,
    timestamp: "2026-07-27T00:00:00.020Z",
    stopReason: "completed",
    steps: 1,
    durationMs: 20,
    usage: {},
    finalAnswer: "done",
    workspaceDiff: {
      status: "unchanged",
      source: "declared_read_only",
      filesChanged: 0,
      files: [],
      truncation: { truncated: false, omittedFiles: 0 },
    },
  };
  return [start, step, finish];
}
