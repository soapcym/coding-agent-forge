import type {
  Message,
  ModelRequest,
  ModelResponse,
  ToolCall,
  ToolDefinition,
} from "../core/types.js";
import {
  assertDeepSeekResponsesConfig,
  type DeepSeekResponsesConfig,
} from "../config/deepseek-responses-config.js";
import type { ModelAdapter, ModelCallOptions } from "./model.js";

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_CONTINUATION_BUNDLES = 64;
const FUNCTION_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/u;

export type DeepSeekResponsesErrorCode =
  | "ABORTED"
  | "TIMEOUT"
  | "NETWORK_ERROR"
  | "AUTHENTICATION_FAILED"
  | "INSUFFICIENT_BALANCE"
  | "RATE_LIMITED"
  | "REQUEST_REJECTED"
  | "PROVIDER_UNAVAILABLE"
  | "INVALID_RESPONSE"
  | "RESPONSE_INCOMPLETE"
  | "RESPONSE_FAILED"
  | "INVALID_TOOL_ARGUMENTS"
  | "UNEXPECTED_SERVER_TOOL";

export class DeepSeekResponsesError extends Error {
  constructor(
    readonly code: DeepSeekResponsesErrorCode,
    message: string,
    readonly status?: number,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "DeepSeekResponsesError";
  }
}

export type DeepSeekInputItem =
  | {
      type: "message";
      role: "system" | "user" | "assistant";
      content: string | Array<{
        type: "input_text" | "output_text";
        text: string;
      }>;
    }
  | {
      type: "reasoning";
      id?: string;
      status?: "in_progress" | "completed" | "incomplete";
      content: Array<{ type: "reasoning_text"; text: string }>;
    }
  | {
      type: "function_call";
      id?: string;
      status?: "in_progress" | "completed" | "incomplete";
      call_id: string;
      name: string;
      arguments: string;
    }
  | {
      type: "function_call_output";
      call_id: string;
      output: string;
    };

type ReusableOutputItem = Exclude<
  DeepSeekInputItem,
  { type: "function_call_output" }
>;

interface DeepSeekResponseObject {
  id?: unknown;
  object?: unknown;
  status?: unknown;
  error?: unknown;
  incomplete_details?: unknown;
  output?: unknown;
  usage?: unknown;
}

interface ParsedResponse {
  content: string;
  toolCalls: ToolCall[];
  reusableItems: ReusableOutputItem[];
  usage?: { inputTokens?: number; outputTokens?: number };
}

export interface DeepSeekResponsesModelOptions {
  fetch?: typeof globalThis.fetch;
}

export function toDeepSeekInputItems(messages: Message[]): DeepSeekInputItem[] {
  return mapMessages(messages, new Map());
}

export class DeepSeekResponsesModel implements ModelAdapter {
  readonly name: string;

  private readonly fetch: typeof globalThis.fetch;
  private readonly continuationBundles = new Map<string, ReusableOutputItem[]>();

  constructor(
    private readonly config: DeepSeekResponsesConfig,
    options: DeepSeekResponsesModelOptions = {},
  ) {
    assertDeepSeekResponsesConfig(config);
    this.name = `deepseek-responses:${config.modelId}`;
    this.fetch = options.fetch ?? globalThis.fetch;
  }

  async complete(
    request: ModelRequest,
    options: ModelCallOptions = {},
  ): Promise<ModelResponse> {
    if (options.signal?.aborted) {
      throw new DeepSeekResponsesError(
        "ABORTED",
        "DeepSeek Responses request was cancelled.",
      );
    }
    const input = mapMessages(request.messages, this.continuationBundles);
    validateFunctionPairs(input);
    const body = {
      model: this.config.modelId,
      input,
      stream: false,
      max_output_tokens: this.config.maxOutputTokens,
      reasoning: { effort: this.config.reasoningEffort },
      ...(request.tools.length > 0
        ? { tools: request.tools.map(toFunctionTool) }
        : {}),
    };

    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("DeepSeek request timed out."));
    }, this.config.timeoutMs);
    timeout.unref?.();

    let response: Response;
    let raw: string;
    try {
      response = await this.fetch(`${this.config.baseUrl}/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.config.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        await discardBoundedBody(response);
        throw httpError(response.status);
      }
      raw = await readBoundedBody(response);
    } catch (error) {
      if (error instanceof DeepSeekResponsesError) throw error;
      if (options.signal?.aborted) {
        throw new DeepSeekResponsesError(
          "ABORTED",
          "DeepSeek Responses request was cancelled.",
        );
      }
      if (timedOut) {
        throw new DeepSeekResponsesError(
          "TIMEOUT",
          "DeepSeek Responses request timed out.",
          undefined,
          true,
        );
      }
      throw new DeepSeekResponsesError(
        "NETWORK_ERROR",
        "DeepSeek Responses request failed before a response was received.",
        undefined,
        true,
      );
    } finally {
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", onAbort);
    }
    let decoded: DeepSeekResponseObject;
    try {
      decoded = JSON.parse(raw) as DeepSeekResponseObject;
    } catch {
      throw new DeepSeekResponsesError(
        "INVALID_RESPONSE",
        "DeepSeek returned invalid JSON.",
      );
    }
    const parsed = parseResponse(decoded);
    const safeContent = redactExactSecret(parsed.content, this.config.apiKey);
    const safeToolCalls = parsed.toolCalls.map((call) => {
      if (
        call.id.includes(this.config.apiKey) ||
        call.name.includes(this.config.apiKey) ||
        jsonContainsExactSecret(call.input, this.config.apiKey)
      ) {
        throw new DeepSeekResponsesError(
          "INVALID_RESPONSE",
          "DeepSeek returned an unsafe tool-call identity.",
        );
      }
      return { ...call, input: structuredClone(call.input) };
    });
    if (safeToolCalls.length > 0) {
      this.rememberContinuation(
        continuationKey(safeContent, safeToolCalls),
        parsed.reusableItems,
      );
    }
    return {
      content: safeContent,
      toolCalls: safeToolCalls,
      ...(parsed.usage ? { usage: parsed.usage } : {}),
      // Raw reasoning and Responses items deliberately remain inside this
      // adapter. Omitting providerState keeps them out of Session snapshots,
      // trajectories, checkpoints, renderer projections, and logs.
    };
  }

  private rememberContinuation(
    key: string,
    items: ReusableOutputItem[],
  ): void {
    if (this.continuationBundles.has(key)) {
      this.continuationBundles.delete(key);
    }
    this.continuationBundles.set(key, structuredClone(items));
    while (this.continuationBundles.size > MAX_CONTINUATION_BUNDLES) {
      const oldest = this.continuationBundles.keys().next().value as
        | string
        | undefined;
      if (oldest === undefined) break;
      this.continuationBundles.delete(oldest);
    }
  }
}

function mapMessages(
  messages: Message[],
  continuations: ReadonlyMap<string, ReusableOutputItem[]>,
): DeepSeekInputItem[] {
  const items: DeepSeekInputItem[] = [];
  for (const message of messages) {
    if (message.role === "system" || message.role === "user") {
      items.push({
        type: "message",
        role: message.role,
        content: message.content,
      });
      continue;
    }
    if (message.role === "tool") {
      if (!message.toolCallId) {
        throw new DeepSeekResponsesError(
          "REQUEST_REJECTED",
          "A tool result is missing its call identifier.",
        );
      }
      items.push({
        type: "function_call_output",
        call_id: message.toolCallId,
        output: message.content,
      });
      continue;
    }

    const toolCalls = message.toolCalls ?? [];
    const retained = continuations.get(
      continuationKey(message.content, toolCalls),
    );
    if (retained) {
      items.push(...structuredClone(retained));
      continue;
    }
    if (message.content.length > 0) {
      items.push({
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: message.content }],
      });
    }
    for (const call of toolCalls) {
      items.push({
        type: "function_call",
        call_id: call.id,
        name: call.name,
        arguments: stringifyToolInput(call.input),
      });
    }
  }
  return items;
}

function toFunctionTool(definition: ToolDefinition): Record<string, unknown> {
  if (
    !FUNCTION_NAME_PATTERN.test(definition.name) ||
    definition.inputSchema.type !== "object"
  ) {
    throw new DeepSeekResponsesError(
      "REQUEST_REJECTED",
      "A function tool definition is not compatible with DeepSeek Responses.",
    );
  }
  return {
    type: "function",
    name: definition.name,
    description: definition.description,
    parameters: structuredClone(definition.inputSchema),
  };
}

function stringifyToolInput(input: unknown): string {
  try {
    const serialized = JSON.stringify(input);
    if (serialized === undefined) throw new Error("not JSON");
    return serialized;
  } catch {
    throw new DeepSeekResponsesError(
      "REQUEST_REJECTED",
      "A function call contains non-JSON input.",
    );
  }
}

function continuationKey(content: string, calls: readonly ToolCall[]): string {
  return JSON.stringify([
    content,
    calls.map((call) => [call.id, call.name, stringifyToolInput(call.input)]),
  ]);
}

function validateFunctionPairs(items: readonly DeepSeekInputItem[]): void {
  const calls = new Set<string>();
  const outputs = new Set<string>();
  for (const item of items) {
    if (item.type === "function_call") {
      if (!item.call_id || calls.has(item.call_id)) {
        throw new DeepSeekResponsesError(
          "REQUEST_REJECTED",
          "Function call identifiers must be non-empty and unique.",
        );
      }
      calls.add(item.call_id);
    } else if (item.type === "function_call_output") {
      if (!item.call_id || outputs.has(item.call_id)) {
        throw new DeepSeekResponsesError(
          "REQUEST_REJECTED",
          "Function output identifiers must be non-empty and unique.",
        );
      }
      outputs.add(item.call_id);
    }
  }
  for (const callId of calls) {
    if (!outputs.has(callId)) {
      throw new DeepSeekResponsesError(
        "REQUEST_REJECTED",
        "A prior function call is missing its function output.",
      );
    }
  }
  for (const callId of outputs) {
    if (!calls.has(callId)) {
      throw new DeepSeekResponsesError(
        "REQUEST_REJECTED",
        "A function output has no matching prior function call.",
      );
    }
  }
}

function parseResponse(response: DeepSeekResponseObject): ParsedResponse {
  if (response.object !== "response") {
    throw invalidResponse();
  }
  if (response.status === "incomplete") {
    throw new DeepSeekResponsesError(
      "RESPONSE_INCOMPLETE",
      "DeepSeek Responses output was incomplete.",
    );
  }
  if (response.status === "failed") {
    throw new DeepSeekResponsesError(
      "RESPONSE_FAILED",
      "DeepSeek Responses generation failed.",
      undefined,
      true,
    );
  }
  if (response.status !== "completed" || !Array.isArray(response.output)) {
    throw invalidResponse();
  }

  const text: string[] = [];
  const toolCalls: ToolCall[] = [];
  const reusableItems: ReusableOutputItem[] = [];
  const callIds = new Set<string>();

  for (const raw of response.output) {
    const item = asRecord(raw);
    if (item.type === "reasoning") {
      const content = parseTextParts(item.content, "reasoning_text");
      reusableItems.push({
        type: "reasoning",
        ...(typeof item.id === "string" ? { id: item.id } : {}),
        ...(validItemStatus(item.status) ? { status: item.status } : {}),
        content: content.map((value) => ({
          type: "reasoning_text",
          text: value,
        })),
      });
      continue;
    }
    if (item.type === "message") {
      const content = parseTextParts(item.content, "output_text");
      text.push(...content);
      reusableItems.push({
        type: "message",
        role: "assistant",
        content: content.map((value) => ({
          type: "output_text",
          text: value,
        })),
      });
      continue;
    }
    if (item.type === "function_call") {
      if (
        typeof item.call_id !== "string" ||
        item.call_id.length === 0 ||
        callIds.has(item.call_id) ||
        typeof item.name !== "string" ||
        !FUNCTION_NAME_PATTERN.test(item.name) ||
        typeof item.arguments !== "string"
      ) {
        throw invalidResponse();
      }
      let input: unknown;
      try {
        input = JSON.parse(item.arguments);
      } catch {
        throw new DeepSeekResponsesError(
          "INVALID_TOOL_ARGUMENTS",
          "DeepSeek returned invalid JSON function arguments.",
        );
      }
      callIds.add(item.call_id);
      toolCalls.push({ id: item.call_id, name: item.name, input });
      reusableItems.push({
        type: "function_call",
        ...(typeof item.id === "string" ? { id: item.id } : {}),
        ...(validItemStatus(item.status) ? { status: item.status } : {}),
        call_id: item.call_id,
        name: item.name,
        arguments: item.arguments,
      });
      continue;
    }
    if (item.type === "web_search_call" || item.type === "custom_tool_call") {
      throw new DeepSeekResponsesError(
        "UNEXPECTED_SERVER_TOOL",
        "DeepSeek returned a server-side tool that was not enabled.",
      );
    }
    throw invalidResponse();
  }

  const usage = parseUsage(response.usage);
  return {
    content: text.join("\n"),
    toolCalls,
    reusableItems,
    ...(usage ? { usage } : {}),
  };
}

function parseTextParts(value: unknown, expectedType: string): string[] {
  if (!Array.isArray(value)) throw invalidResponse();
  return value.map((raw) => {
    const part = asRecord(raw);
    if (part.type !== expectedType || typeof part.text !== "string") {
      throw invalidResponse();
    }
    return part.text;
  });
}

function parseUsage(
  value: unknown,
): { inputTokens?: number; outputTokens?: number } | undefined {
  if (value === undefined || value === null) return undefined;
  const usage = asRecord(value);
  const inputTokens = nonNegativeInteger(usage.input_tokens);
  const outputTokens = nonNegativeInteger(usage.output_tokens);
  if (inputTokens === undefined || outputTokens === undefined) {
    throw invalidResponse();
  }
  return { inputTokens, outputTokens };
}

function nonNegativeInteger(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && Number(value) >= 0
    ? Number(value)
    : undefined;
}

function validItemStatus(
  value: unknown,
): value is "in_progress" | "completed" | "incomplete" {
  return value === "in_progress" || value === "completed" || value === "incomplete";
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidResponse();
  }
  return value as Record<string, unknown>;
}

function invalidResponse(): DeepSeekResponsesError {
  return new DeepSeekResponsesError(
    "INVALID_RESPONSE",
    "DeepSeek returned an invalid Responses payload.",
  );
}

function httpError(status: number): DeepSeekResponsesError {
  if (status === 401) {
    return new DeepSeekResponsesError(
      "AUTHENTICATION_FAILED",
      "DeepSeek authentication failed.",
      status,
    );
  }
  if (status === 402) {
    return new DeepSeekResponsesError(
      "INSUFFICIENT_BALANCE",
      "DeepSeek rejected the request because the account has insufficient balance.",
      status,
    );
  }
  if (status === 429) {
    return new DeepSeekResponsesError(
      "RATE_LIMITED",
      "DeepSeek rate-limited the request.",
      status,
      true,
    );
  }
  if (status === 400 || status === 422) {
    return new DeepSeekResponsesError(
      "REQUEST_REJECTED",
      "DeepSeek rejected the Responses request.",
      status,
    );
  }
  return new DeepSeekResponsesError(
    "PROVIDER_UNAVAILABLE",
    "DeepSeek Responses is temporarily unavailable.",
    status,
    status >= 500,
  );
}

async function readBoundedBody(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        throw new DeepSeekResponsesError(
          "INVALID_RESPONSE",
          "DeepSeek response exceeded the local size limit.",
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = Buffer.concat(
    chunks.map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)),
    bytes,
  );
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(combined);
  } catch {
    throw invalidResponse();
  }
}

async function discardBoundedBody(response: Response): Promise<void> {
  try {
    await readBoundedBody(response);
  } catch {
    // HTTP status is authoritative; raw provider error bodies are never exposed.
  }
}

function redactExactSecret(value: string, secret: string): string {
  return secret.length > 0 ? value.replaceAll(secret, "[REDACTED]") : value;
}

function jsonContainsExactSecret(value: unknown, secret: string): boolean {
  if (secret.length === 0) return false;
  if (typeof value === "string") return value.includes(secret);
  if (Array.isArray(value)) {
    return value.some((item) => jsonContainsExactSecret(item, secret));
  }
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).some(
      ([key, item]) =>
        key.includes(secret) || jsonContainsExactSecret(item, secret),
    );
  }
  return false;
}
