import type { ModelRequest, ModelResponse } from "../core/types.js";
import type { ModelAdapter, ModelCallOptions } from "./model.js";

export interface FakeModelOptions {
  repeatLastResponse?: boolean;
}

export type FakeModelResponseFactory = (
  request: ModelRequest,
  callIndex: number,
) => ModelResponse | Promise<ModelResponse>;

export type FakeModelScriptedResponse =
  | ModelResponse
  | FakeModelResponseFactory;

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

  constructor(
    private readonly scriptedResponses: FakeModelScriptedResponse[],
    private readonly options: FakeModelOptions = {},
  ) {
    if (scriptedResponses.length === 0) {
      throw new Error("FakeModel requires at least one scripted response.");
    }
  }

  async complete(
    request: ModelRequest,
    options: ModelCallOptions = {},
  ): Promise<ModelResponse> {
    options.signal?.throwIfAborted();
    this.requests.push(structuredClone(request));

    const scripted =
      this.scriptedResponses[this.cursor] ??
      (this.options.repeatLastResponse
        ? this.scriptedResponses.at(-1)
        : undefined);
    if (!scripted) {
      throw new Error(
        `FakeModel exhausted after ${this.scriptedResponses.length} scripted responses.`,
      );
    }

    const callIndex = this.cursor;
    this.cursor += 1;
    const response =
      typeof scripted === "function"
        ? await scripted(structuredClone(request), callIndex)
        : scripted;
    options.signal?.throwIfAborted();
    return structuredClone(response);
  }
}
