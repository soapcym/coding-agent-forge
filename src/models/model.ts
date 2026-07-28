import type { ModelRequest, ModelResponse } from "../core/types.js";

export interface ModelCallOptions {
  signal?: AbortSignal;
}

export interface ModelAdapter {
  readonly name: string;
  complete(
    request: ModelRequest,
    options?: ModelCallOptions,
  ): Promise<ModelResponse>;
}
