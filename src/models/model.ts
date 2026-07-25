import type { ModelRequest, ModelResponse } from "../core/types.js";

export interface ModelAdapter {
  readonly name: string;
  complete(request: ModelRequest): Promise<ModelResponse>;
}
