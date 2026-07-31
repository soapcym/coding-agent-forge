import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { ModelAdapter } from "../src/models/model.js";
import { createLocalGuiHostResources } from "../src/gui-host/runtime-resources.js";
import {
  DesktopLiveProviderUnavailableError,
  DesktopModelProvider,
} from "../src/gui-host/desktop-model-provider.js";

const SAFE_CONFIG = {
  apiKey: "test-secret-that-must-never-cross-host",
  baseUrl: "https://api.minimaxi.com/anthropic",
  modelId: "MiniMax-M2.5",
  maxTokens: 8000,
  summaryMaxTokens: 2000,
  timeoutMs: 300000,
} as const;

describe("Desktop MiniMax provider boundary", () => {
  it("keeps offline mode deterministic without reading ambient live config", async () => {
    const loadConfig = vi.fn(async () => SAFE_CONFIG);
    const provider = await DesktopModelProvider.create({
      mode: "offline_fake",
      envFilePath: "/must/not/be/read",
      loadConfig,
    });

    expect(provider.status()).toEqual({
      mode: "offline_fake",
      configuration: "ready",
      displayName: "Offline FakeModel",
      networkRequests: false,
      credentialsExposedToRenderer: false,
      liveSessionsPersisted: false,
    });
    expect(loadConfig).not.toHaveBeenCalled();
  });

  it("rejects missing or non-MiniMax configuration without exposing details", async () => {
    const provider = await DesktopModelProvider.create({
      mode: "minimax_live",
      envFilePath: "/missing/.env",
      loadConfig: async () => ({
        ...SAFE_CONFIG,
        baseUrl: "https://attacker.invalid/anthropic",
      }),
    });

    expect(provider.status()).toMatchObject({
      mode: "minimax_live",
      configuration: "unavailable",
    });
    expect(() => provider.createAgent(process.cwd(), [])).toThrow(
      DesktopLiveProviderUnavailableError,
    );
    expect(JSON.stringify(provider.status())).not.toContain(SAFE_CONFIG.apiKey);
    expect(JSON.stringify(provider.status())).not.toContain("attacker");
  });

  it.each([
    ["oversized model id", { modelId: "m".repeat(129) }],
    ["control-bearing model id", { modelId: "MiniMax\nInjected" }],
    ["oversized output budget", { maxTokens: 32_769 }],
    ["oversized summary budget", { summaryMaxTokens: 8_193 }],
    ["oversized timeout", { timeoutMs: 600_001 }],
  ])("rejects %s before constructing a live model", async (_label, patch) => {
    const createLiveModel = vi.fn(() => ({
      name: "must-not-be-created",
      complete: vi.fn(),
    } as unknown as ModelAdapter));
    const provider = await DesktopModelProvider.create({
      mode: "minimax_live",
      envFilePath: "/host/.env",
      loadConfig: async () => ({ ...SAFE_CONFIG, ...patch }),
      createLiveModel,
    });

    expect(provider.status().configuration).toBe("unavailable");
    expect(() => provider.createAgent(process.cwd(), [])).toThrow(
      DesktopLiveProviderUnavailableError,
    );
    expect(createLiveModel).not.toHaveBeenCalled();
  });

  it("runs a mock live Desktop session while projecting no provider secrets", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-desktop-live-"));
    const workspace = join(root, "workspace");
    const storageDirectory = join(root, "storage");
    await import("node:fs/promises").then(({ mkdir }) =>
      mkdir(workspace, { recursive: true }),
    );
    const model: ModelAdapter = {
      name: "mock-minimax",
      async complete() {
        return {
          content: `Mock MiniMax completed safely. ${SAFE_CONFIG.apiKey}`,
          toolCalls: [],
          providerState: {
            thinking: "private reasoning",
            apiKey: SAFE_CONFIG.apiKey,
            headers: { authorization: SAFE_CONFIG.apiKey },
          },
        };
      },
    };
    const resources = await createLocalGuiHostResources({
      storageDirectory,
      directoryPicker: { pickDirectory: async () => workspace },
      provider: {
        mode: "minimax_live",
        envFilePath: join(root, ".env"),
        loadConfig: async () => ({ ...SAFE_CONFIG }),
        createLiveModel: () => model,
      },
    });
    try {
      const grant = await resources.host.execute({
        schemaVersion: 1,
        requestId: "grant",
        command: "request_project_grant",
      });
      expect(grant.ok).toBe(true);
      if (!grant.ok || grant.data.kind !== "project_granted") return;
      const { projectId, grantId } = grant.data.project;
      const created = await resources.host.execute({
        schemaVersion: 1,
        requestId: "session",
        command: "create_session",
        projectId,
        grantId,
      });
      expect(created.ok).toBe(true);
      if (!created.ok || created.data.kind !== "session_created") return;
      expect(created.data.session.providerMode).toBe("minimax_live");
      const sessionId = created.data.session.sessionId;
      await resources.host.execute({
        schemaVersion: 1,
        requestId: "task",
        command: "submit_task",
        projectId,
        grantId,
        sessionId,
        task: "safe test task",
      });

      let responseText = "";
      for (let attempt = 0; attempt < 30; attempt += 1) {
        const polled = await resources.host.execute({
          schemaVersion: 1,
          requestId: `poll-${attempt}`,
          command: "poll_events",
          projectId,
          grantId,
          sessionId,
          afterSequence: -1,
        });
        responseText = JSON.stringify(polled);
        if (responseText.includes("run_completed")) break;
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      expect(responseText).toContain("Mock MiniMax completed safely.");
      expect(responseText).toContain("[REDACTED]");
      expect(responseText).not.toContain(SAFE_CONFIG.apiKey);
      expect(responseText).not.toContain("private reasoning");
      expect(responseText).not.toContain("authorization");

      const snapshot = await resources.host.execute({
        schemaVersion: 1,
        requestId: "snapshot",
        command: "get_snapshot",
      });
      expect(JSON.stringify(snapshot)).not.toContain(SAFE_CONFIG.apiKey);
      expect(snapshot).toMatchObject({
        ok: true,
        data: {
          kind: "snapshot",
          snapshot: {
            provider: {
              mode: "minimax_live",
              configuration: "ready",
              credentialsExposedToRenderer: false,
              liveSessionsPersisted: false,
            },
          },
        },
      });
      const replay = await resources.host.executeCheckpointReplay({
        schemaVersion: 1,
        requestId: "live-replay-catalog",
        command: "list_checkpoint_sessions",
        projectId,
        grantId,
      });
      expect(replay).toMatchObject({
        ok: true,
        data: {
          catalog: { sessions: [] },
        },
      });
    } finally {
      await resources.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("blocks live session creation on invalid config instead of falling back", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-desktop-invalid-"));
    const workspace = join(root, "workspace");
    await import("node:fs/promises").then(({ mkdir }) =>
      mkdir(workspace, { recursive: true }),
    );
    const resources = await createLocalGuiHostResources({
      storageDirectory: join(root, "storage"),
      directoryPicker: { pickDirectory: async () => workspace },
      provider: {
        mode: "minimax_live",
        envFilePath: join(root, ".env"),
        loadConfig: async () => {
          throw new Error(`bad key ${SAFE_CONFIG.apiKey}`);
        },
      },
    });
    try {
      const grant = await resources.host.execute({
        schemaVersion: 1,
        requestId: "grant",
        command: "request_project_grant",
      });
      if (!grant.ok || grant.data.kind !== "project_granted") return;
      const response = await resources.host.execute({
        schemaVersion: 1,
        requestId: "session",
        command: "create_session",
        projectId: grant.data.project.projectId,
        grantId: grant.data.project.grantId,
      });
      expect(response).toMatchObject({
        ok: false,
        error: { code: "LIVE_PROVIDER_UNAVAILABLE" },
      });
      expect(JSON.stringify(response)).not.toContain(SAFE_CONFIG.apiKey);
    } finally {
      await resources.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
