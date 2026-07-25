export const MINIMAX_CN_ANTHROPIC_BASE_URL =
  "https://api.minimaxi.com/anthropic";
export const DEFAULT_MODEL_ID = "MiniMax-M2.5";
export const DEFAULT_MAX_TOKENS = 8_000;
export const DEFAULT_SUMMARY_MAX_TOKENS = 2_000;
export const DEFAULT_TIMEOUT_MS = 300_000;

export interface LiveModelConfig {
  apiKey: string;
  baseUrl: string;
  modelId: string;
  maxTokens: number;
  summaryMaxTokens: number;
  timeoutMs: number;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value || value === "replace_with_your_minimax_key") {
    throw new Error(
      `${name} is required. Copy .env.example to .env and set the real value.`,
    );
  }
  return value;
}

function positiveInteger(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const raw = env[name]?.trim();
  if (!raw) {
    return fallback;
  }

  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer; received "${raw}".`);
  }
  return parsed;
}

function baseUrl(env: NodeJS.ProcessEnv): string {
  const raw =
    env.ANTHROPIC_BASE_URL?.trim() || MINIMAX_CN_ANTHROPIC_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`ANTHROPIC_BASE_URL is not a valid URL: "${raw}".`);
  }

  if (parsed.protocol !== "https:") {
    throw new Error("ANTHROPIC_BASE_URL must use HTTPS.");
  }

  return raw.replace(/\/+$/, "");
}

export function loadLiveModelConfig(
  env: NodeJS.ProcessEnv = process.env,
): LiveModelConfig {
  return {
    apiKey: required(env, "ANTHROPIC_API_KEY"),
    baseUrl: baseUrl(env),
    modelId: env.MODEL_ID?.trim() || DEFAULT_MODEL_ID,
    maxTokens: positiveInteger(
      env,
      "MODEL_MAX_TOKENS",
      DEFAULT_MAX_TOKENS,
    ),
    summaryMaxTokens: positiveInteger(
      env,
      "SUMMARY_MAX_TOKENS",
      DEFAULT_SUMMARY_MAX_TOKENS,
    ),
    timeoutMs: positiveInteger(
      env,
      "MODEL_TIMEOUT_MS",
      DEFAULT_TIMEOUT_MS,
    ),
  };
}
