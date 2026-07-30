import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import {
  GUI_CHECKPOINT_REPLAY_CONTRACT_LIMITS,
  GuiCheckpointReplayContractError,
  decodeGuiCheckpointReplayProjectionJson,
  decodeGuiCheckpointSessionCatalogJson,
  validateGuiCheckpointReplayBinding,
  type GuiCheckpointReplayBinding,
  type GuiCheckpointReplayProjection,
  type GuiCheckpointSessionCatalogProjection,
} from "../src/gui-replay/replay-contract.js";

const binding: GuiCheckpointReplayBinding = {
  projectId: "project-a",
  sessionId: "session-a",
  checkpointId: "checkpoint-a-2",
  payloadDigest: "a".repeat(64),
};

describe("G5 browser-safe checkpoint replay contract", () => {
  it("strictly decodes and project-binds a newest-first content-free catalog", () => {
    const projection = validCatalog();
    const decoded = decodeGuiCheckpointSessionCatalogJson(
      JSON.stringify(projection),
      "project-a",
    );

    expect(decoded).toEqual(projection);
    decoded.sessions[0]!.binding.sessionId = "mutated";
    expect(projection.sessions[0]!.binding.sessionId).toBe("session-a");
  });

  it("rejects catalog substitution, authority fields, duplicate sessions, and rollback order", () => {
    expect(() =>
      decodeGuiCheckpointSessionCatalogJson(
        JSON.stringify(validCatalog()),
        "project-other",
      ),
    ).toThrowError(
      expect.objectContaining({ code: "BINDING_MISMATCH" }),
    );

    const authority = {
      ...validCatalog(),
      path: "/tmp/untrusted",
    };
    expectContractError(
      () =>
        decodeGuiCheckpointSessionCatalogJson(
          JSON.stringify(authority),
          "project-a",
        ),
      "INVALID_SHAPE",
      "/tmp/untrusted",
    );

    const duplicate = validCatalog();
    duplicate.sessions.push(structuredClone(duplicate.sessions[0]!));
    expectContractError(
      () =>
        decodeGuiCheckpointSessionCatalogJson(
          JSON.stringify(duplicate),
          "project-a",
        ),
      "SEMANTIC_MISMATCH",
    );

    const rollback = validCatalog();
    rollback.sessions.push({
      ...structuredClone(rollback.sessions[0]!),
      binding: {
        projectId: "project-a",
        sessionId: "session-b",
        checkpointId: "checkpoint-b-1",
        payloadDigest: "b".repeat(64),
      },
      createdAt: "2026-07-30T12:06:00.000Z",
    });
    expectContractError(
      () =>
        decodeGuiCheckpointSessionCatalogJson(
          JSON.stringify(rollback),
          "project-a",
        ),
      "SEMANTIC_MISMATCH",
    );
  });

  it("strictly decodes an exact-bound inert replay projection", () => {
    const projection = validReplay();
    const decoded = decodeGuiCheckpointReplayProjectionJson(
      JSON.stringify(projection),
      binding,
    );

    expect(decoded).toEqual(projection);
    expect(decoded).toMatchObject({
      mode: "read_only",
      executesModel: false,
      executesTools: false,
      mutatesWorkspace: false,
      canResume: false,
      canDelete: false,
      canExport: false,
      recovery: {
        executable: false,
        restoresProviderState: false,
        restoresApprovals: false,
        restoresWorkspaceGrant: false,
        replaysToolCalls: false,
      },
    });
  });

  it.each([
    ["projectId", "project-other"],
    ["sessionId", "session-other"],
    ["checkpointId", "checkpoint-other"],
    ["payloadDigest", "b".repeat(64)],
  ] as const)(
    "rejects a replay response with mismatched %s",
    (field, value) => {
      const projection = validReplay();
      projection.binding[field] = value;
      expectContractError(
        () =>
          decodeGuiCheckpointReplayProjectionJson(
            JSON.stringify(projection),
            binding,
          ),
        "BINDING_MISMATCH",
      );
    },
  );

  it("rejects added authority and any enabled capability without echoing values", () => {
    const authority = {
      ...validReplay(),
      path: "/tmp/secret-workspace",
      apiKey: "sk-test-secret",
    };
    expectContractError(
      () =>
        decodeGuiCheckpointReplayProjectionJson(
          JSON.stringify(authority),
          binding,
        ),
      "INVALID_SHAPE",
      "secret",
    );

    for (const field of [
      "executesModel",
      "executesTools",
      "mutatesWorkspace",
      "canResume",
      "canDelete",
      "canExport",
    ] as const) {
      const enabled = validReplay();
      enabled[field] = true as never;
      expectContractError(
        () =>
          decodeGuiCheckpointReplayProjectionJson(
            JSON.stringify(enabled),
            binding,
          ),
        "INVALID_SHAPE",
      );
    }
  });

  it("rejects semantic downgrade, duplicate evidence, and executable-looking recovery", () => {
    const partialWithoutIssue = validReplay();
    partialWithoutIssue.historyStatus = "partial";
    expectContractError(
      () =>
        decodeGuiCheckpointReplayProjectionJson(
          JSON.stringify(partialWithoutIssue),
          binding,
        ),
      "SEMANTIC_MISMATCH",
    );

    const duplicateIssue = validReplay();
    duplicateIssue.historyStatus = "partial";
    duplicateIssue.issues = [
      "evidence_unavailable",
      "evidence_unavailable",
    ];
    expectContractError(
      () =>
        decodeGuiCheckpointReplayProjectionJson(
          JSON.stringify(duplicateIssue),
          binding,
        ),
      "SEMANTIC_MISMATCH",
    );

    const unboundRecovery = validReplay();
    unboundRecovery.historyStatus = "partial";
    unboundRecovery.issues = ["evidence_unavailable"];
    unboundRecovery.recovery.candidateCount = 1;
    expectContractError(
      () =>
        decodeGuiCheckpointReplayProjectionJson(
          JSON.stringify(unboundRecovery),
          binding,
        ),
      "SEMANTIC_MISMATCH",
    );

    const missingRecovery = validReplay();
    missingRecovery.historyStatus = "partial";
    missingRecovery.issues = ["unclean_shutdown"];
    expectContractError(
      () =>
        decodeGuiCheckpointReplayProjectionJson(
          JSON.stringify(missingRecovery),
          binding,
        ),
      "SEMANTIC_MISMATCH",
    );

    const executable = validReplay();
    executable.recovery.executable = true as never;
    expectContractError(
      () =>
        decodeGuiCheckpointReplayProjectionJson(
          JSON.stringify(executable),
          binding,
        ),
      "INVALID_SHAPE",
    );

    const futureRun = validReplay();
    futureRun.runReferences[0]!.terminalAt =
      "2026-07-30T12:06:00.000Z";
    expectContractError(
      () =>
        decodeGuiCheckpointReplayProjectionJson(
          JSON.stringify(futureRun),
          binding,
        ),
      "SEMANTIC_MISMATCH",
    );

    const futureContext = validReplay();
    futureContext.contextBoundaries = [
      {
        runId: "run-1",
        timestamp: "2026-07-30T12:06:00.000Z",
        reason: "max_messages",
        droppedMessages: 1,
        droppedTurns: 1,
        retainedMessages: 1,
        estimatedBytes: 100,
      },
    ];
    expectContractError(
      () =>
        decodeGuiCheckpointReplayProjectionJson(
          JSON.stringify(futureContext),
          binding,
        ),
      "SEMANTIC_MISMATCH",
    );
  });

  it("gates unknown versions before v1 fields and rejects malformed or oversized JSON", () => {
    const future = {
      ...validReplay(),
      schemaVersion: 2,
      futureAuthority: { resume: true },
    };
    expectContractError(
      () =>
        decodeGuiCheckpointReplayProjectionJson(
          JSON.stringify(future),
          binding,
        ),
      "UNKNOWN_SCHEMA_VERSION",
    );
    expectContractError(
      () =>
        decodeGuiCheckpointReplayProjectionJson("{", binding),
      "MALFORMED_JSON",
    );
    expectContractError(
      () =>
        decodeGuiCheckpointReplayProjectionJson(
          " ".repeat(
            GUI_CHECKPOINT_REPLAY_CONTRACT_LIMITS.maxReplayBytes + 1,
          ),
          binding,
        ),
      "RESPONSE_TOO_LARGE",
    );
  });

  it("validates exact opaque bindings and stays browser-source safe", async () => {
    expect(validateGuiCheckpointReplayBinding(binding)).toEqual(binding);
    expect(() =>
      validateGuiCheckpointReplayBinding({
        ...binding,
        path: "/tmp/untrusted",
      }),
    ).toThrowError(
      expect.objectContaining({ code: "INVALID_SHAPE" }),
    );

    const source = await readFile(
      new URL("../src/gui-replay/replay-contract.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(
      /node:|Buffer|fetch\(|WebSocket|XMLHttpRequest|localStorage|sessionStorage|indexedDB|electron/iu,
    );
  });
});

function validCatalog(): GuiCheckpointSessionCatalogProjection {
  return {
    schemaVersion: 1,
    projectId: "project-a",
    sessions: [
      {
        binding: { ...binding },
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
  };
}

function validReplay(): GuiCheckpointReplayProjection {
  return {
    schemaVersion: 1,
    binding: { ...binding },
    createdAt: "2026-07-30T12:05:00.000Z",
    historyStatus: "complete",
    issues: [],
    messages: [
      {
        role: "user",
        content: "Review the recovered evidence.",
        contentSafety: "sensitive_possible",
        runId: "run-1",
      },
    ],
    contextBoundaries: [],
    runReferences: [
      {
        runId: "run-1",
        stopReason: "completed",
        terminalAt: "2026-07-30T12:04:00.000Z",
        evidence: "available",
      },
    ],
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

function expectContractError(
  operation: () => unknown,
  code: GuiCheckpointReplayContractError["code"],
  forbiddenText?: string,
): void {
  try {
    operation();
    throw new Error("Expected replay contract rejection.");
  } catch (error) {
    expect(error).toBeInstanceOf(GuiCheckpointReplayContractError);
    expect(error).toMatchObject({ code });
    if (forbiddenText !== undefined) {
      expect(String(error)).not.toContain(forbiddenText);
    }
  }
}
