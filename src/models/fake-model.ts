import type { ModelRequest, ModelResponse } from "../core/types.js";
import type { ModelAdapter } from "./model.js";

/**
 * A deterministic test double for the model boundary.
 *
 * It returns pre-scripted responses so tests can exercise exact tool calls,
 * errors, and stop conditions without network access or model randomness.
 */
export class FakeModel implements ModelAdapter {
  readonly name = "fake-model";
  readonly requests: ModelRequest[] = [];

  private cursor = 0;

  constructor(private readonly scriptedResponses: ModelResponse[]) {
    if (scriptedResponses.length === 0) {
      throw new Error("FakeModel requires at least one scripted response.");
    }
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(structuredClone(request));

    const response = this.scriptedResponses[this.cursor];
    if (!response) {
      throw new Error(
        `FakeModel exhausted after ${this.scriptedResponses.length} scripted responses.`,
      );
    }

    this.cursor += 1;
    return structuredClone(response);
  }
}
