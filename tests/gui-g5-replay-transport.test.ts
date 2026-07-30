import { afterEach, describe, expect, it, vi } from "vitest";

import {
  GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION,
  GUI_CHECKPOINT_REPLAY_CONTRACT_LIMITS,
  decodeGuiCheckpointReplayCommand,
  type GuiCheckpointReplayBinding,
  type GuiCheckpointReplayProjection,
  type GuiCheckpointSessionCatalogProjection,
} from "../src/gui-replay/replay-contract.js";
import {
  GUI_CHECKPOINT_REPLAY_ENDPOINT,
  GuiCheckpointReplayTransportError,
  HttpGuiCheckpointReplayTransport,
} from "../src/gui-replay/replay-transport.js";

const project = {
  projectId: "project-a",
  grantId: "grant-a",
};
const binding: GuiCheckpointReplayBinding = {
  projectId: "project-a",
  sessionId: "session-a",
  checkpointId: "checkpoint-a-2",
  payloadDigest: "a".repeat(64),
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("G5 fixed same-origin checkpoint replay transport", () => {
  it("lists through the only fixed endpoint with an exact current project grant", async () => {
    const catalog = validCatalog();
    const fetchMock = vi.fn(
      async (url: string, init?: RequestInit) => {
        expect(url).toBe(GUI_CHECKPOINT_REPLAY_ENDPOINT);
        expect(init).toMatchObject({
          method: "POST",
          mode: "same-origin",
          credentials: "same-origin",
          redirect: "error",
          cache: "no-store",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
        });
        const body = JSON.parse(
          String(init?.body),
        ) as Record<string, unknown>;
        expect(body).toEqual({
          schemaVersion:
            GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION,
          requestId: expect.stringMatching(
            /^checkpoint-replay-[a-f0-9-]+$/u,
          ),
          command: "list_checkpoint_sessions",
          projectId: project.projectId,
          grantId: project.grantId,
        });
        expect(JSON.stringify(body)).not.toMatch(
          /(?:path|cwd|apiKey|provider|tool|approval|resume|delete|export)/iu,
        );
        return jsonResponse({
          schemaVersion:
            GUI_CHECKPOINT_REPLAY_CATALOG_SCHEMA_VERSION,
          requestId: String(body.requestId),
          ok: true,
          data: {
            kind: "checkpoint_session_catalog",
            catalog,
          },
        });
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      new HttpGuiCheckpointReplayTransport().listSessions(project),
    ).resolves.toEqual(catalog);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("opens only an exact list binding and strictly decodes the replay", async () => {
    const replay = validReplay();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        expect(url).toBe("/api/checkpoint-replay");
        const body = JSON.parse(
          String(init?.body),
        ) as Record<string, unknown>;
        expect(body).toEqual({
          schemaVersion: 1,
          requestId: expect.stringMatching(
            /^checkpoint-replay-/u,
          ),
          command: "open_checkpoint_replay",
          projectId: project.projectId,
          grantId: project.grantId,
          sessionId: binding.sessionId,
          checkpointId: binding.checkpointId,
          payloadDigest: binding.payloadDigest,
        });
        return jsonResponse({
          schemaVersion: 1,
          requestId: String(body.requestId),
          ok: true,
          data: {
            kind: "checkpoint_replay_opened",
            replay,
          },
        });
      }),
    );

    await expect(
      new HttpGuiCheckpointReplayTransport().openReplay(
        project,
        binding,
      ),
    ).resolves.toEqual(replay);
  });

  it("rejects project substitution before fetch and response substitution after fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      new HttpGuiCheckpointReplayTransport().openReplay(project, {
        ...binding,
        projectId: "project-other",
      }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(fetchMock).not.toHaveBeenCalled();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(
          String(init?.body),
        ) as Record<string, unknown>;
        return jsonResponse({
          schemaVersion: 1,
          requestId: `${String(body.requestId)}-forged`,
          ok: true,
          data: {
            kind: "checkpoint_session_catalog",
            catalog: validCatalog(),
          },
        });
      }),
    );
    await expect(
      new HttpGuiCheckpointReplayTransport().listSessions(project),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("rejects extra authority fields and enabled capabilities", async () => {
    const replay = {
      ...validReplay(),
      canResume: true,
      path: "/tmp/secret-workspace",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(
          String(init?.body),
        ) as Record<string, unknown>;
        return jsonResponse({
          schemaVersion: 1,
          requestId: String(body.requestId),
          ok: true,
          data: {
            kind: "checkpoint_replay_opened",
            replay,
          },
        });
      }),
    );

    const error = await new HttpGuiCheckpointReplayTransport()
      .openReplay(project, binding)
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "UNKNOWN_SCHEMA" });
    expect(String(error)).not.toContain("secret-workspace");
  });

  it("maps exact Host error codes to controlled local messages", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(
          String(init?.body),
        ) as Record<string, unknown>;
        return jsonResponse({
          schemaVersion: 1,
          requestId: String(body.requestId),
          ok: false,
          error: {
            code: "PROJECT_GRANT_REQUIRED",
          },
        });
      }),
    );

    const error = await new HttpGuiCheckpointReplayTransport()
      .listSessions(project)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(
      GuiCheckpointReplayTransportError,
    );
    expect(error).toMatchObject({
      code: "PROJECT_GRANT_REQUIRED",
      message: "当前项目授权已失效，请重新选择目录。",
    });
  });

  it("rejects non-JSON, invalid UTF-8, and bounded-stream overflow", async () => {
    const transport = new HttpGuiCheckpointReplayTransport();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response("not json", {
          status: 200,
          headers: { "Content-Type": "text/plain" },
        }),
      ),
    );
    await expect(
      transport.listSessions(project),
    ).rejects.toMatchObject({ code: "UNKNOWN_SCHEMA" });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(new Uint8Array([0xff]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    await expect(
      transport.listSessions(project),
    ).rejects.toMatchObject({ code: "UNKNOWN_SCHEMA" });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          " ".repeat(
            GUI_CHECKPOINT_REPLAY_CONTRACT_LIMITS.maxEnvelopeBytes +
              1,
          ),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      ),
    );
    await expect(
      transport.listSessions(project),
    ).rejects.toMatchObject({ code: "UNKNOWN_SCHEMA" });
  });

  it("keeps command decoding exact and maps fetch failure without external fallback", async () => {
    expect(() =>
      decodeGuiCheckpointReplayCommand({
        schemaVersion: 1,
        requestId: "request-a",
        command: "list_checkpoint_sessions",
        projectId: "project-a",
        grantId: "grant-a",
        path: "/tmp/untrusted",
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_SHAPE" }));

    const fetchMock = vi.fn(async (_url: string) => {
      throw new Error("offline");
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      new HttpGuiCheckpointReplayTransport().listSessions(project),
    ).rejects.toMatchObject({ code: "HOST_UNAVAILABLE" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      GUI_CHECKPOINT_REPLAY_ENDPOINT,
    );
  });
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function validCatalog(): GuiCheckpointSessionCatalogProjection {
  return {
    schemaVersion: 1,
    projectId: project.projectId,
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
