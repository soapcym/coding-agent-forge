export const DEEPSEEK_RESPONSES_BASE_URL = "https://api.deepseek.com";
export const DEEPSEEK_RESPONSES_MODEL_ID = "deepseek-v4-flash";
export const DEFAULT_DEEPSEEK_MAX_OUTPUT_TOKENS = 8_000;
export const DEFAULT_DEEPSEEK_TIMEOUT_MS = 300_000;
export const DEFAULT_DEEPSEEK_REASONING_EFFORT = "high" as const;

const MAX_OUTPUT_TOKENS = 384_000;
const MAX_TIMEOUT_MS = 600_000;

export type DeepSeekReasoningEffort = "none" | "high" | "max";

export interface DeepSeekResponsesConfig {
  apiKey: string;
  baseUrl: typeof DEEPSEEK_RESPONSES_BASE_URL;
  modelId: typeof DEEPSEEK_RESPONSES_MODEL_ID;
  maxOutputTokens: number;
  timeoutMs: number;
  reasoningEffort: DeepSeekReasoningEffort;
}

function requiredApiKey(env: NodeJS.ProcessEnv): string {
  const value = env.DEEPSEEK_API_KEY?.trim();
  if (!value || value === "replace_with_your_deepseek_key") {
    throw new Error(
      "DEEPSEEK_API_KEY is required in the Host-side DeepSeek configuration.",
    );
  }
  return value;
}

function positiveInteger(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  maximum: number,
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new Error(`${name} must be an integer between 1 and ${maximum}.`);
  }
  return parsed;
}

function exactBaseUrl(env: NodeJS.ProcessEnv): typeof DEEPSEEK_RESPONSES_BASE_URL {
  const raw = env.DEEPSEEK_BASE_URL?.trim() || DEEPSEEK_RESPONSES_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("DEEPSEEK_BASE_URL is invalid.");
  }
  const normalized = raw.replace(/\/+$/u, "");
  if (
    normalized !== DEEPSEEK_RESPONSES_BASE_URL ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error("DEEPSEEK_BASE_URL is not on the Host allowlist.");
  }
  return DEEPSEEK_RESPONSES_BASE_URL;
}

function exactModelId(env: NodeJS.ProcessEnv): typeof DEEPSEEK_RESPONSES_MODEL_ID {
  const value =
    env.DEEPSEEK_MODEL_ID?.trim() || DEEPSEEK_RESPONSES_MODEL_ID;
  if (value !== DEEPSEEK_RESPONSES_MODEL_ID) {
    throw new Error("DEEPSEEK_MODEL_ID is not supported by Responses mode.");
  }
  return DEEPSEEK_RESPONSES_MODEL_ID;
}

function reasoningEffort(env: NodeJS.ProcessEnv): DeepSeekReasoningEffort {
  const value =
    env.DEEPSEEK_REASONING_EFFORT?.trim() ||
    DEFAULT_DEEPSEEK_REASONING_EFFORT;
  if (value !== "none" && value !== "high" && value !== "max") {
    throw new Error(
      "DEEPSEEK_REASONING_EFFORT must be none, high, or max.",
    );
  }
  return value;
}

export function loadDeepSeekResponsesConfig(
  env: NodeJS.ProcessEnv = process.env,
): DeepSeekResponsesConfig {
  const config: DeepSeekResponsesConfig = {
    apiKey: requiredApiKey(env),
    baseUrl: exactBaseUrl(env),
    modelId: exactModelId(env),
    maxOutputTokens: positiveInteger(
      env,
      "DEEPSEEK_MAX_OUTPUT_TOKENS",
      DEFAULT_DEEPSEEK_MAX_OUTPUT_TOKENS,
      MAX_OUTPUT_TOKENS,
    ),
    timeoutMs: positiveInteger(
      env,
      "DEEPSEEK_TIMEOUT_MS",
      DEFAULT_DEEPSEEK_TIMEOUT_MS,
      MAX_TIMEOUT_MS,
    ),
    reasoningEffort: reasoningEffort(env),
  };
  assertDeepSeekResponsesConfig(config);
  return config;
}

export function assertDeepSeekResponsesConfig(
  config: DeepSeekResponsesConfig,
): void {
  if (
    typeof config.apiKey !== "string" ||
    config.apiKey.trim().length === 0 ||
    config.apiKey === "replace_with_your_deepseek_key" ||
    config.baseUrl !== DEEPSEEK_RESPONSES_BASE_URL ||
    config.modelId !== DEEPSEEK_RESPONSES_MODEL_ID ||
    !Number.isSafeInteger(config.maxOutputTokens) ||
    config.maxOutputTokens < 1 ||
    config.maxOutputTokens > MAX_OUTPUT_TOKENS ||
    !Number.isSafeInteger(config.timeoutMs) ||
    config.timeoutMs < 1 ||
    config.timeoutMs > MAX_TIMEOUT_MS ||
    (config.reasoningEffort !== "none" &&
      config.reasoningEffort !== "high" &&
      config.reasoningEffort !== "max")
  ) {
    throw new Error("DeepSeek Responses Host configuration is invalid.");
  }
}
