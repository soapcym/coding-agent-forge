import type { LiveModelConfig } from "../config/live-model-config.js";

interface MiniMaxModelRecord {
  id: string;
}

interface MiniMaxModelsResponse {
  data: MiniMaxModelRecord[];
}

export interface MiniMaxProbeResult {
  endpoint: string;
  modelId: string;
  modelAvailable: boolean;
  availableModels: string[];
}

function isModelsResponse(value: unknown): value is MiniMaxModelsResponse {
  return (
    typeof value === "object" &&
    value !== null &&
    "data" in value &&
    Array.isArray(value.data) &&
    value.data.every(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        "id" in item &&
        typeof item.id === "string",
    )
  );
}

export async function probeMiniMax(
  config: LiveModelConfig,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<MiniMaxProbeResult> {
  const endpoint = `${config.baseUrl}/v1/models`;
  const response = await fetchImpl(endpoint, {
    method: "GET",
    headers: {
      accept: "application/json",
      "x-api-key": config.apiKey,
    },
    signal: AbortSignal.timeout(Math.min(config.timeoutMs, 30_000)),
  });

  if (!response.ok) {
    const body = (await response.text()).slice(0, 500);
    throw new Error(
      `MiniMax model probe failed with HTTP ${response.status}: ${body}`,
    );
  }

  const payload: unknown = await response.json();
  if (!isModelsResponse(payload)) {
    throw new Error("MiniMax model probe returned an unexpected response.");
  }

  const availableModels = payload.data.map((model) => model.id);
  return {
    endpoint,
    modelId: config.modelId,
    modelAvailable: availableModels.includes(config.modelId),
    availableModels,
  };
}
