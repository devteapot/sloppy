import { isContextOverflow, type Model } from "@earendil-works/pi-ai";
import { streamSimple as streamOpenAICodexSimple } from "@earendil-works/pi-ai/api/openai-codex-responses";

import { type LlmAdapterConfig, resolveEnforcedMaxOutputTokens } from "../llm/adapter-config";
import { resolveCodexCredentials } from "../llm/openai-codex-auth";
import {
  LlmAbortError,
  type LlmAdapter,
  type LlmChatOptions,
  LlmContextOverflowError,
  LlmRequestError,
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
    return config.reasoningEffort && config.reasoningEffort !== "none" ? undefined : "off";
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
 *
 * OpenAI Codex keeps Sloppy-owned `~/.codex/auth.json` resolution: pi's Models
 * collection expects a pi OAuth credential store, so Codex streams go through
 * the openai-codex-responses API with a Codex CLI access token.
 */
export class PiLlmAdapter implements LlmAdapter {
  readonly runtimeDescriptor: LlmRuntimeDescriptor;
  readonly model: Model<string>;
  private readonly apiKey?: string;
  private readonly thinkingLevel?: ReturnType<typeof thinkingLevelFromConfig>;
  private readonly protocol: LlmAdapterConfig["protocol"];
  private readonly codexAuthPath?: string;

  constructor(config: LlmAdapterConfig) {
    this.model = resolvePiModel(config);
    this.apiKey = config.apiKey;
    this.thinkingLevel = thinkingLevelFromConfig(config);
    this.protocol = config.protocol;
    this.codexAuthPath = config.codexAuthPath;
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
    const context = chatOptionsToContext(options);
    const reasoning = this.thinkingLevel === "off" ? undefined : this.thinkingLevel;
    const streamOptions = {
      signal: options.signal,
      maxTokens: options.maxTokens,
      reasoning,
    };

    const stream =
      this.protocol === "openai-codex"
        ? await this.openCodexStream(context, streamOptions)
        : getSharedPiModels().streamSimple(this.model, context, {
            ...streamOptions,
            apiKey: this.apiKey,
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

  private async openCodexStream(
    context: ReturnType<typeof chatOptionsToContext>,
    streamOptions: {
      signal?: AbortSignal;
      maxTokens?: number;
      reasoning?: Exclude<ReturnType<typeof thinkingLevelFromConfig>, "off">;
    },
  ) {
    try {
      const credentials = await resolveCodexCredentials({
        authPath: this.codexAuthPath,
        signal: streamOptions.signal,
      });
      return streamOpenAICodexSimple(this.model as Model<"openai-codex-responses">, context, {
        ...streamOptions,
        apiKey: credentials.accessToken,
      });
    } catch (error) {
      if (error instanceof LlmAbortError || streamOptions.signal?.aborted) {
        throw new LlmAbortError(error instanceof Error ? error.message : undefined);
      }
      throw new LlmRequestError(
        error instanceof Error ? error.message : "Failed to resolve OpenAI Codex credentials.",
        {
          code: "authentication",
          retryable: false,
          cause: error,
        },
      );
    }
  }
}
