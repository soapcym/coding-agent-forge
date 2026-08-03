import { AgentLoop } from "../agent/agent-loop.js";
import { createPlanCoordinator } from "../planning/coordinator.js";
import {
  assertDeepSeekResponsesConfig,
  type DeepSeekResponsesConfig,
} from "../config/deepseek-responses-config.js";
import { loadDeepSeekResponsesConfigFromEnvFile } from "../config/deepseek-responses-env-file.js";
import {
  MINIMAX_CN_ANTHROPIC_BASE_URL,
  type LiveModelConfig,
} from "../config/live-model-config.js";
import { loadLiveModelConfigFromEnvFile } from "../config/live-model-env-file.js";
import type { ModelAdapter } from "../models/model.js";
import type { ModelCallOptions } from "../models/model.js";
import type { ModelRequest, ModelResponse } from "../core/types.js";
import type { Tool } from "../tools/tool.js";
import { ToolRegistry } from "../tools/tool-registry.js";
import type { TrajectorySink } from "../trajectory/trajectory.js";
import { DeclaredReadOnlyWorkspaceDiffTracker } from "../trajectory/workspace-diff.js";
import { createDefaultOfflineAgent } from "./local-core-host.js";
import { FakeModel } from "../models/fake-model.js";
import {
  ModelThreadSummarizer,
  type ThreadSummarizer,
} from "../thread/thread.js";
import { ProjectContextManager } from "../context/project-context.js";
import { createInspectWorkspaceChangesTool } from "../tools/workspace-changes-tool.js";

const MINIMAX_GLOBAL_ANTHROPIC_BASE_URL =
  "https://api.minimax.io/anthropic";
const ALLOWED_BASE_URLS = new Set([
  MINIMAX_CN_ANTHROPIC_BASE_URL,
  MINIMAX_GLOBAL_ANTHROPIC_BASE_URL,
]);
const MAX_MODEL_ID_LENGTH = 128;
const MAX_MODEL_TOKENS = 32_768;
const MAX_SUMMARY_TOKENS = 8_192;
const MAX_TIMEOUT_MS = 600_000;

export type DesktopProviderMode =
  | "offline_fake"
  | "deepseek_live"
  | "minimax_live";

export interface GuiProviderStatus {
  mode: DesktopProviderMode;
  configuration: "ready" | "unavailable";
  displayName:
    | "Offline FakeModel"
    | "DeepSeek V4 Flash live"
    | "MiniMax live";
  networkRequests: boolean;
  credentialsExposedToRenderer: false;
  liveSessionsPersisted: false;
}

export interface DesktopModelProviderOptions {
  mode: DesktopProviderMode;
  envFilePath?: string;
  loadConfig?: (path: string) => Promise<LiveModelConfig>;
  createLiveModel?: (config: LiveModelConfig) => ModelAdapter;
  loadDeepSeekConfig?: (path: string) => Promise<DeepSeekResponsesConfig>;
  createDeepSeekModel?: (config: DeepSeekResponsesConfig) => ModelAdapter;
}

type DesktopProviderSelection =
  | { readonly mode: "offline_fake" }
  | {
      readonly mode: "deepseek_live";
      readonly config: DeepSeekResponsesConfig | undefined;
      readonly createModel: (config: DeepSeekResponsesConfig) => ModelAdapter;
    }
  | {
      readonly mode: "minimax_live";
      readonly config: LiveModelConfig | undefined;
      readonly createModel: (config: LiveModelConfig) => ModelAdapter;
    };

class DiscardDesktopLiveTrajectorySink implements TrajectorySink {
  async append(): Promise<void> {
    // Live provider state, thinking, and raw tool IO are never persisted.
  }
}

export class DesktopLiveProviderUnavailableError extends Error {
  constructor(readonly mode: Exclude<DesktopProviderMode, "offline_fake">) {
    super("Live provider configuration is unavailable or invalid.");
    this.name = "DesktopLiveProviderUnavailableError";
  }
}

/** Host-only provider selection. The renderer sees status(), never config. */
export class DesktopModelProvider {
  private constructor(private readonly selection: DesktopProviderSelection) {}

  static async create(
    options: DesktopModelProviderOptions,
  ): Promise<DesktopModelProvider> {
    if (options.mode === "offline_fake") {
      return new DesktopModelProvider({ mode: "offline_fake" });
    }
    if (options.mode === "deepseek_live") {
      const createModel =
        options.createDeepSeekModel ??
        ((config: DeepSeekResponsesConfig) =>
          new LazyDeepSeekResponsesModel(config));
      let config: DeepSeekResponsesConfig | undefined;
      try {
        if (!options.envFilePath) throw new Error("Missing Host config path.");
        config = await (
          options.loadDeepSeekConfig ??
          loadDeepSeekResponsesConfigFromEnvFile
        )(options.envFilePath);
        assertDeepSeekResponsesConfig(config);
      } catch {
        config = undefined;
      }
      return new DesktopModelProvider({
        mode: "deepseek_live",
        config,
        createModel,
      });
    }
    const createModel =
      options.createLiveModel ??
      ((config: LiveModelConfig) => new LazyAnthropicCompatibleModel(config));
    let config: LiveModelConfig | undefined;
    try {
      if (!options.envFilePath) throw new Error("Missing Host config path.");
      config = await (options.loadConfig ?? loadLiveModelConfigFromEnvFile)(
        options.envFilePath,
      );
      assertDesktopMiniMaxConfig(config);
    } catch {
      config = undefined;
    }
    return new DesktopModelProvider({
      mode: "minimax_live",
      config,
      createModel,
    });
  }

  status(): GuiProviderStatus {
    const live = this.selection.mode !== "offline_fake";
    return {
      mode: this.selection.mode,
      configuration:
        this.selection.mode === "offline_fake" || this.selection.config
          ? "ready"
          : "unavailable",
      displayName:
        this.selection.mode === "deepseek_live"
          ? "DeepSeek V4 Flash live"
          : this.selection.mode === "minimax_live"
            ? "MiniMax live"
            : "Offline FakeModel",
      networkRequests: live,
      credentialsExposedToRenderer: false,
      liveSessionsPersisted: false,
    };
  }

  createAgent(cwd: string, readOnlyTools: readonly Tool[]): AgentLoop {
    if (this.selection.mode === "offline_fake") {
      return createDefaultOfflineAgent(cwd, readOnlyTools);
    }
    if (this.selection.mode === "deepseek_live") {
      if (!this.selection.config) {
        throw new DesktopLiveProviderUnavailableError("deepseek_live");
      }
      return createDesktopLiveAgent(
        cwd,
        readOnlyTools,
        this.selection.createModel(this.selection.config),
        this.selection.config.apiKey,
      );
    }
    if (!this.selection.config) {
      throw new DesktopLiveProviderUnavailableError("minimax_live");
    }
    return createDesktopLiveAgent(
      cwd,
      readOnlyTools,
      this.selection.createModel(this.selection.config),
      this.selection.config.apiKey,
    );
  }

  createThreadSummarizer(): ThreadSummarizer {
    if (this.selection.mode === "offline_fake") {
      return new ModelThreadSummarizer(
        new FakeModel(
          [
            {
              content:
                "Earlier completed Thread turns were compacted by the deterministic offline FakeModel.",
              toolCalls: [],
            },
          ],
          { repeatLastResponse: true },
        ),
      );
    }
    if (this.selection.mode === "deepseek_live") {
      if (!this.selection.config) {
        return unavailableThreadSummarizer("deepseek_live");
      }
      return new ModelThreadSummarizer(
        new ExactSecretRedactingModel(
          this.selection.createModel(this.selection.config),
          this.selection.config.apiKey,
        ),
      );
    }
    if (!this.selection.config) {
      return unavailableThreadSummarizer("minimax_live");
    }
    return new ModelThreadSummarizer(
      new ExactSecretRedactingModel(
        this.selection.createModel(this.selection.config),
        this.selection.config.apiKey,
      ),
    );
  }
}

function unavailableThreadSummarizer(
  mode: Exclude<DesktopProviderMode, "offline_fake">,
): ThreadSummarizer {
  return {
    async summarize() {
      throw new DesktopLiveProviderUnavailableError(mode);
    },
  };
}

function createDesktopLiveAgent(
  cwd: string,
  readOnlyTools: readonly Tool[],
  model: ModelAdapter,
  apiKey: string,
): AgentLoop {
  const projectContext = new ProjectContextManager({ cwd });
  const registry = new ToolRegistry([
    ...readOnlyTools,
    createInspectWorkspaceChangesTool(() => projectContext.snapshot()),
  ]);
  return new AgentLoop(
    new ExactSecretRedactingModel(model, apiKey),
    registry,
    new DiscardDesktopLiveTrajectorySink(),
    {
      cwd,
      workspaceDiffTracker: new DeclaredReadOnlyWorkspaceDiffTracker(),
      projectContext,
      planCoordinator: createPlanCoordinator(registry),
    },
  );
}

class LazyDeepSeekResponsesModel implements ModelAdapter {
  readonly name: string;
  private model: Promise<ModelAdapter> | undefined;

  constructor(private readonly config: DeepSeekResponsesConfig) {
    this.name = `deepseek-responses:${config.modelId}`;
  }

  async complete(
    request: ModelRequest,
    options: ModelCallOptions = {},
  ): Promise<ModelResponse> {
    this.model ??= import("../models/deepseek-responses-model.js").then(
      ({ DeepSeekResponsesModel }) => new DeepSeekResponsesModel(this.config),
    );
    return (await this.model).complete(request, options);
  }
}

class ExactSecretRedactingModel implements ModelAdapter {
  readonly name: string;

  constructor(
    private readonly delegate: ModelAdapter,
    private readonly secret: string,
  ) {
    this.name = delegate.name;
  }

  async complete(
    request: ModelRequest,
    options: ModelCallOptions = {},
  ): Promise<ModelResponse> {
    const response = await this.delegate.complete(request, options);
    if (
      response.toolCalls.some(
        (call) => call.id.includes(this.secret) || call.name.includes(this.secret),
      )
    ) {
      throw new Error("Live model response was rejected safely.");
    }
    return {
      ...response,
      content: redactExactSecret(response.content, this.secret),
      toolCalls: response.toolCalls.map((call) => ({
        id: call.id,
        name: call.name,
        input: redactJsonSecrets(call.input, this.secret),
      })),
    };
  }
}

class LazyAnthropicCompatibleModel implements ModelAdapter {
  readonly name: string;
  private model: Promise<ModelAdapter> | undefined;

  constructor(private readonly config: LiveModelConfig) {
    this.name = `anthropic-compatible:${config.modelId}`;
  }

  async complete(
    request: ModelRequest,
    options: ModelCallOptions = {},
  ): Promise<ModelResponse> {
    this.model ??= import("../models/anthropic-compatible-model.js").then(
      ({ AnthropicCompatibleModel }) =>
        new AnthropicCompatibleModel(this.config),
    );
    return (await this.model).complete(request, options);
  }
}

function assertDesktopMiniMaxConfig(config: LiveModelConfig): void {
  const parsed = new URL(config.baseUrl);
  if (
    !ALLOWED_BASE_URLS.has(config.baseUrl) ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error("Desktop MiniMax endpoint is not allowed.");
  }
  if (
    config.modelId.length < 1 ||
    config.modelId.length > MAX_MODEL_ID_LENGTH ||
    /[\u0000-\u001f\u007f]/u.test(config.modelId) ||
    config.maxTokens > MAX_MODEL_TOKENS ||
    config.summaryMaxTokens > MAX_SUMMARY_TOKENS ||
    config.timeoutMs > MAX_TIMEOUT_MS
  ) {
    throw new Error("Desktop MiniMax limits are invalid.");
  }
}

function redactExactSecret(value: string, secret: string): string {
  return secret.length > 0 ? value.replaceAll(secret, "[REDACTED]") : value;
}

function redactJsonSecrets(value: unknown, secret: string): unknown {
  if (typeof value === "string") return redactExactSecret(value, secret);
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonSecrets(item, secret));
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        redactExactSecret(key, secret),
        redactJsonSecrets(item, secret),
      ]),
    );
  }
  return value;
}
