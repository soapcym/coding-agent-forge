import Anthropic from "@anthropic-ai/sdk";
import type {
  ContentBlockParam,
  Message as AnthropicMessage,
  MessageCreateParamsNonStreaming,
  MessageParam,
  Tool,
  ToolResultBlockParam,
} from "@anthropic-ai/sdk/resources/messages/messages";

import type {
  Message,
  ModelRequest,
  ModelResponse,
  ToolDefinition,
} from "../core/types.js";
import type { LiveModelConfig } from "../config/live-model-config.js";
import type { ModelAdapter, ModelCallOptions } from "./model.js";

interface AnthropicProviderState {
  kind: "anthropic-content";
  content: ContentBlockParam[];
}

const SILENT_PROVIDER_LOGGER = {
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
  debug: () => undefined,
};

export interface AnthropicCompatibleModelOptions {
  fetch?: typeof globalThis.fetch;
}

function isAnthropicProviderState(
  value: unknown,
): value is AnthropicProviderState {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  return (
    "kind" in value &&
    value.kind === "anthropic-content" &&
    "content" in value &&
    Array.isArray(value.content)
  );
}

function toolDefinition(definition: ToolDefinition): Tool {
  if (definition.inputSchema.type !== "object") {
    throw new Error(
      `Tool "${definition.name}" must have an object JSON input schema.`,
    );
  }

  return {
    name: definition.name,
    description: definition.description,
    input_schema: definition.inputSchema as Tool.InputSchema,
  };
}

function assistantContent(message: Message): ContentBlockParam[] {
  if (isAnthropicProviderState(message.providerState)) {
    return structuredClone(message.providerState.content);
  }

  const content: ContentBlockParam[] = [];
  if (message.content) {
    content.push({ type: "text", text: message.content });
  }
  for (const call of message.toolCalls ?? []) {
    content.push({
      type: "tool_use",
      id: call.id,
      name: call.name,
      input: structuredClone(call.input),
    });
  }
  return content;
}

function toolResult(message: Message): ToolResultBlockParam {
  if (!message.toolCallId) {
    throw new Error("Tool result message is missing toolCallId.");
  }

  return {
    type: "tool_result",
    tool_use_id: message.toolCallId,
    content: message.content,
    ...(message.isError ? { is_error: true } : {}),
  };
}

export function toAnthropicMessages(messages: Message[]): MessageParam[] {
  const result: MessageParam[] = [];
  let pendingToolResults: ToolResultBlockParam[] = [];

  const flushToolResults = (): void => {
    if (pendingToolResults.length === 0) {
      return;
    }
    result.push({ role: "user", content: pendingToolResults });
    pendingToolResults = [];
  };

  for (const message of messages) {
    if (message.role === "system") {
      continue;
    }
    if (message.role === "tool") {
      pendingToolResults.push(toolResult(message));
      continue;
    }

    flushToolResults();
    if (message.role === "user") {
      result.push({ role: "user", content: message.content });
      continue;
    }

    result.push({
      role: "assistant",
      content: assistantContent(message),
    });
  }

  flushToolResults();
  return result;
}

function reusableContent(message: AnthropicMessage): ContentBlockParam[] {
  // Anthropic response blocks are valid continuation params for the corresponding
  // thinking/text/tool_use block types. Preserve the complete ordered list so
  // MiniMax can continue its interleaved reasoning after a tool result.
  return structuredClone(message.content) as unknown as ContentBlockParam[];
}

export class AnthropicCompatibleModel implements ModelAdapter {
  readonly name: string;

  private readonly client: Anthropic;

  constructor(
    private readonly config: LiveModelConfig,
    options: AnthropicCompatibleModelOptions = {},
  ) {
    this.name = `anthropic-compatible:${config.modelId}`;
    this.client = new Anthropic({
      apiKey: config.apiKey,
      baseURL: config.baseUrl,
      timeout: config.timeoutMs,
      maxRetries: 0,
      logLevel: "off",
      logger: SILENT_PROVIDER_LOGGER,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  async complete(
    request: ModelRequest,
    options: ModelCallOptions = {},
  ): Promise<ModelResponse> {
    const system = request.messages
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n\n");

    const params: MessageCreateParamsNonStreaming = {
      model: this.config.modelId,
      max_tokens: this.config.maxTokens,
      messages: toAnthropicMessages(request.messages),
      ...(system ? { system } : {}),
      ...(request.tools.length > 0
        ? { tools: request.tools.map(toolDefinition) }
        : {}),
    };

    const response = await this.client.messages.create(params, {
      signal: options.signal,
    });
    const text = response.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    const toolCalls = response.content
      .filter((block) => block.type === "tool_use")
      .map((block) => ({
        id: block.id,
        name: block.name,
        input: structuredClone(block.input),
      }));

    return {
      content: text,
      toolCalls,
      usage: {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      },
      providerState: {
        kind: "anthropic-content",
        content: reusableContent(response),
      } satisfies AnthropicProviderState,
    };
  }
}
