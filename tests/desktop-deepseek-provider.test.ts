import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { DeepSeekResponsesConfig } from "../src/config/deepseek-responses-config.js";
import {
  DesktopLiveProviderUnavailableError,
  DesktopModelProvider,
} from "../src/gui-host/desktop-model-provider.js";
import { createLocalGuiHostResources } from "../src/gui-host/runtime-resources.js";
import { decodeGuiCoreResponse } from "../src/gui-prototype/core-contract.js";
import type { ModelAdapter } from "../src/models/model.js";

const SAFE_CONFIG: DeepSeekResponsesConfig = {
  apiKey: "deepseek-test-secret-that-must-stay-host-only",
  baseUrl: "https://api.deepseek.com",
  modelId: "deepseek-v4-flash",
  maxOutputTokens: 8_000,
  timeoutMs: 300_000,
  reasoningEffort: "high",
};

describe("Desktop DeepSeek provider boundary", () => {
  it("reports a fixed renderer-safe ready status without constructing a model", async () => {
    const createDeepSeekModel = vi.fn(() => ({
      name: "unused-deepseek",
      complete: vi.fn(),
    } as unknown as ModelAdapter));
    const provider = await DesktopModelProvider.create({
      mode: "deepseek_live",
      envFilePath: "/project/.env",
      loadDeepSeekConfig: async () => ({ ...SAFE_CONFIG }),
      createDeepSeekModel,
    });

    expect(provider.status()).toEqual({
      mode: "deepseek_live",
      configuration: "ready",
      displayName: "DeepSeek V4 Flash live",
      networkRequests: true,
      credentialsExposedToRenderer: false,
      liveSessionsPersisted: false,
    });
    expect(createDeepSeekModel).not.toHaveBeenCalled();
    expect(JSON.stringify(provider.status())).not.toContain(SAFE_CONFIG.apiKey);
    expect(JSON.stringify(provider.status())).not.toContain(SAFE_CONFIG.baseUrl);
    expect(JSON.stringify(provider.status())).not.toContain("reasoningEffort");
  });

  it("fails closed on invalid DeepSeek configuration without MiniMax fallback", async () => {
    const createDeepSeekModel = vi.fn();
    const provider = await DesktopModelProvider.create({
      mode: "deepseek_live",
      envFilePath: "/project/.env",
      loadDeepSeekConfig: async () =>
        ({
          ...SAFE_CONFIG,
          baseUrl: "https://attacker.invalid",
        }) as unknown as DeepSeekResponsesConfig,
      createDeepSeekModel,
    });

    expect(provider.status()).toMatchObject({
      mode: "deepseek_live",
      configuration: "unavailable",
      displayName: "DeepSeek V4 Flash live",
    });
    expect(() => provider.createAgent(process.cwd(), [])).toThrow(
      DesktopLiveProviderUnavailableError,
    );
    expect(createDeepSeekModel).not.toHaveBeenCalled();
    expect(JSON.stringify(provider.status())).not.toContain("attacker");
    expect(JSON.stringify(provider.status())).not.toContain("MiniMax");
  });

  it("runs a mock GUI session while redacting secrets and discarding live checkpoints", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-desktop-deepseek-"));
    const workspace = join(root, "workspace");
    await mkdir(workspace, { recursive: true });
    const model: ModelAdapter = {
      name: "mock-deepseek-responses",
      async complete() {
        return {
          content: `Mock DeepSeek completed safely. ${SAFE_CONFIG.apiKey}`,
          toolCalls: [],
          providerState: {
            reasoning: "private DeepSeek reasoning",
            authorization: SAFE_CONFIG.apiKey,
          },
        };
      },
    };
    const resources = await createLocalGuiHostResources({
      storageDirectory: join(root, "storage"),
      directoryPicker: { pickDirectory: async () => workspace },
      provider: {
        mode: "deepseek_live",
        envFilePath: join(root, ".env"),
        loadDeepSeekConfig: async () => ({ ...SAFE_CONFIG }),
        createDeepSeekModel: () => model,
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
      expect(created).toMatchObject({
        ok: true,
        data: {
          session: { providerMode: "deepseek_live" },
        },
      });
      if (!created.ok || created.data.kind !== "session_created") return;
      const sessionId = created.data.session.sessionId;
      await resources.host.execute({
        schemaVersion: 1,
        requestId: "task",
        command: "submit_task",
        projectId,
        grantId,
        sessionId,
        task: "safe deterministic task",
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
      expect(responseText).toContain("Mock DeepSeek completed safely.");
      expect(responseText).toContain("[REDACTED]");
      expect(responseText).not.toContain(SAFE_CONFIG.apiKey);
      expect(responseText).not.toContain("private DeepSeek reasoning");
      expect(responseText).not.toContain("authorization");

      const snapshot = await resources.host.execute({
        schemaVersion: 1,
        requestId: "snapshot",
        command: "get_snapshot",
      });
      expect(snapshot).toMatchObject({
        ok: true,
        data: {
          snapshot: {
            provider: {
              mode: "deepseek_live",
              configuration: "ready",
              credentialsExposedToRenderer: false,
              liveSessionsPersisted: false,
            },
          },
        },
      });
      expect(JSON.stringify(snapshot)).not.toContain(SAFE_CONFIG.apiKey);
      const replay = await resources.host.executeCheckpointReplay({
        schemaVersion: 1,
        requestId: "deepseek-replay-catalog",
        command: "list_checkpoint_sessions",
        projectId,
        grantId,
      });
      expect(replay).toMatchObject({
        ok: true,
        data: { catalog: { sessions: [] } },
      });
    } finally {
      await resources.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("returns a fixed DeepSeek unavailable GUI error without configuration detail", async () => {
    const root = await mkdtemp(join(tmpdir(), "studyai-deepseek-unavailable-"));
    const workspace = join(root, "workspace");
    await mkdir(workspace, { recursive: true });
    const resources = await createLocalGuiHostResources({
      storageDirectory: join(root, "storage"),
      directoryPicker: { pickDirectory: async () => workspace },
      provider: {
        mode: "deepseek_live",
        envFilePath: join(root, ".env"),
        loadDeepSeekConfig: async () => {
          throw new Error(`invalid ${SAFE_CONFIG.apiKey}`);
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
        error: {
          code: "LIVE_PROVIDER_UNAVAILABLE",
          message: expect.stringContaining("DeepSeek V4 Flash"),
        },
      });
      expect(JSON.stringify(response)).not.toContain(SAFE_CONFIG.apiKey);
      expect(JSON.stringify(response)).not.toContain("MiniMax");
    } finally {
      await resources.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("DeepSeek default entrypoints and renderer contract", () => {
  it("makes live TUI and product GUI entrypoints DeepSeek while keeping explicit compatibility modes", async () => {
    const packageJson = JSON.parse(
      await readFile(join(process.cwd(), "package.json"), "utf8"),
    ) as { scripts: Record<string, string> };
    expect(packageJson.scripts["tui:live"]).toBe(
      "tsx src/cli/deepseek-live-main.ts",
    );
    expect(packageJson.scripts["tui:deepseek"]).toBe(
      "tsx src/cli/deepseek-live-main.ts",
    );
    expect(packageJson.scripts["tui:minimax"]).toBe(
      "tsx src/cli/live-main.ts",
    );

    const electronEntry = await readFile(
      join(process.cwd(), "src/electron/runtime-main.ts"),
      "utf8",
    );
    const guiEntry = await readFile(
      join(process.cwd(), "src/gui-host/main.ts"),
      "utf8",
    );
    expect(electronEntry).toContain('mode: "deepseek_live"');
    expect(electronEntry).toContain('.getPath("appData")');
    expect(electronEntry).toContain(
      'applicationSupportDirectory, "studyAI", "live.env"',
    );
    expect(electronEntry).not.toContain("ELECTRON_REPOSITORY_ROOT");
    expect(guiEntry).toContain('mode: "deepseek_live"');
    expect(guiEntry).toContain('repositoryRoot, ".env"');
  });

  it("accepts only the fixed DeepSeek renderer projection", () => {
    const provider = {
      mode: "deepseek_live",
      configuration: "ready",
      displayName: "DeepSeek V4 Flash live",
      networkRequests: true,
      credentialsExposedToRenderer: false,
      liveSessionsPersisted: false,
    } as const;
    const response = {
      schemaVersion: 1,
      requestId: "deepseek-contract",
      ok: true,
      data: {
        kind: "snapshot",
        snapshot: { projects: [], provider },
      },
    } as const;
    expect(decodeGuiCoreResponse(response)).toEqual(response);

    for (const forbidden of [
      { endpoint: SAFE_CONFIG.baseUrl },
      { apiKey: SAFE_CONFIG.apiKey },
      { reasoning: "private" },
      { providerState: { continuation: "private" } },
    ]) {
      expect(() =>
        decodeGuiCoreResponse({
          ...response,
          data: {
            ...response.data,
            snapshot: {
              ...response.data.snapshot,
              provider: { ...provider, ...forbidden },
            },
          },
        }),
      ).toThrow("Invalid GUI snapshot response");
    }
    expect(() =>
      decodeGuiCoreResponse({
        ...response,
        data: {
          ...response.data,
          snapshot: {
            ...response.data.snapshot,
            provider: { ...provider, displayName: "MiniMax live" },
          },
        },
      }),
    ).toThrow("Invalid GUI snapshot response");
  });
});
