import { isContextOverflow, type Model } from "@earendil-works/pi-ai";

import {
  resolveEnforcedMaxOutputTokens,
  type LlmAdapterConfig,
} from "../llm/adapter-config";
import {
  LlmAbortError,
  LlmContextOverflowError,
  LlmRequestError,
  type LlmAdapter,
  type LlmChatOptions,
  type LlmResponse,
  type LlmRuntimeDescriptor,
  type LlmTokenCount,
  type ThinkingOutputDelta,
} from "../llm/types";

import { getSharedPiModels, resolvePiModel } from "./models";
import { chatOptionsToContext, responseFromAssistant } from "./stream-bridge";

function thinkingLevelFromConfig(
  config: LlmAdapterConfig,
): "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | undefined {
  if (!config.thinking?.enabled) {
    return config.reasoningEffort && config.reasoningEffort !== "none"
      ? undefined
      : "off";
  }
  const effort = config.thinking.effort ?? config.reasoningEffort;
  if (!effort || effort === "none") {
    return "medium";
  }
  if (effort === "max") {
    return "xhigh";
  }
  return effort;
}

/**
 * Production LlmAdapter backed by pi-ai Models.streamSimple.
 * Replaces the hand-written Anthropic/Gemini/OpenAI protocol clients.
 */
export class PiLlmAdapter implements LlmAdapter {
  readonly runtimeDescriptor: LlmRuntimeDescriptor;
  readonly model: Model<string>;
  private readonly apiKey?: string;
  private readonly thinkingLevel?: ReturnType<typeof thinkingLevelFromConfig>;

  constructor(config: LlmAdapterConfig) {
    this.model = resolvePiModel(config);
    this.apiKey = config.apiKey;
    this.thinkingLevel = thinkingLevelFromConfig(config);
    this.runtimeDescriptor = {
      endpointId: config.endpointId,
      protocol: config.protocol,
      model: config.model,
      maxOutputTokens: resolveEnforcedMaxOutputTokens(config.protocol, config.maxOutputTokens),
      capabilities: config.capabilities ?? {},
      ownsToolLoop: false,
    };
  }

  async chat(options: LlmChatOptions): Promise<LlmResponse> {
    const models = getSharedPiModels();
    const context = chatOptionsToContext(options);
    const stream = models.streamSimple(this.model, context, {
      apiKey: this.apiKey,
      signal: options.signal,
      maxTokens: options.maxTokens,
      reasoning: this.thinkingLevel === "off" ? undefined : this.thinkingLevel,
    });

    let lastText = "";
    for await (const event of stream) {
      if (options.signal?.aborted) {
        throw new LlmAbortError();
      }
      if (event.type === "text_delta") {
        const delta = event.delta;
        if (delta) {
          lastText += delta;
          options.onText?.(delta);
        }
      } else if (event.type === "thinking_delta") {
        options.onThinking?.({
          format: "raw",
          display: "visible",
          delta: event.delta,
          provider: event.partial.provider,
          model: event.partial.model,
        } satisfies ThinkingOutputDelta);
      }
    }

    const message = await stream.result();
    if (message.stopReason === "aborted" || options.signal?.aborted) {
      throw new LlmAbortError(message.errorMessage);
    }
    if (message.stopReason === "error") {
      if (isContextOverflow(message, this.model.contextWindow)) {
        throw new LlmContextOverflowError(message.errorMessage ?? "Context overflow");
      }
      throw new LlmRequestError(message.errorMessage ?? "LLM request failed", {
        code: "provider",
        retryable: false,
        partialOutput: lastText.length > 0,
      });
    }

    return responseFromAssistant(message);
  }

  async countTextTokens(text: string, _options?: { signal?: AbortSignal }): Promise<LlmTokenCount> {
    void _options;
    return {
      tokens: Math.ceil(text.length / 4),
      source: "local",
    };
  }
}
