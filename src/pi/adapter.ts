import {
  clampThinkingLevel,
  isContextOverflow,
  type Model,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";

import { type LlmAdapterConfig, resolveEnforcedMaxOutputTokens } from "../llm/adapter-config";
import { resolvePiThinkingLevel } from "../llm/thinking";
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

import {
  endpointIdToPiProvider,
  getSharedPiCredentialStore,
  getSharedPiModels,
  resolvePiModel,
} from "./models";
import { chatOptionsToContext, responseFromAssistant } from "./stream-bridge";

/**
 * Production LlmAdapter backed by pi-ai Models.streamSimple.
 *
 * Auth is pi-primary: Sloppy profile resolution seeds `SloppyPiCredentialStore`
 * (API keys) or the Codex CLI oauth file (`openai-codex`). Requests always go
 * through `Models.streamSimple` so provider auth/refresh matches base pi.
 *
 * Agent turns use this adapter's model + thinking level with a direct StreamFn;
 * `chat()` remains for compaction summaries and non-Agent callers.
 */
export class PiLlmAdapter implements LlmAdapter {
  readonly runtimeDescriptor: LlmRuntimeDescriptor;
  readonly model: Model<string>;
  private readonly apiKey?: string;
  private readonly thinkingLevel: ModelThinkingLevel;
  private readonly protocol: LlmAdapterConfig["protocol"];
  private readonly codexAuthPath?: string;
  private readonly providerId: string;

  constructor(config: LlmAdapterConfig) {
    this.model = resolvePiModel(config);
    this.apiKey = config.apiKey;
    this.thinkingLevel = clampThinkingLevel(this.model, resolvePiThinkingLevel(config));
    this.protocol = config.protocol;
    this.codexAuthPath = config.codexAuthPath;
    this.providerId = endpointIdToPiProvider(config.endpointId, config.protocol);
    this.runtimeDescriptor = {
      endpointId: config.endpointId,
      protocol: config.protocol,
      model: config.model,
      maxOutputTokens: resolveEnforcedMaxOutputTokens(config.protocol, config.maxOutputTokens),
      capabilities: config.capabilities ?? {},
      ownsToolLoop: false,
    };
  }

  /** Pi thinking level already clamped to the model's supported set. */
  resolveThinkingLevel(): ModelThinkingLevel {
    return this.thinkingLevel;
  }

  /** Seed/refresh the shared pi credential store before a stream or chat call. */
  async ensureCredentials(signal?: AbortSignal): Promise<void> {
    await this.syncCredentials(signal);
  }

  async chat(options: LlmChatOptions): Promise<LlmResponse> {
    await this.syncCredentials(options.signal);
    const models = getSharedPiModels();
    const context = chatOptionsToContext(options);
    const reasoning = this.thinkingLevel === "off" ? undefined : this.thinkingLevel;
    const stream = models.streamSimple(this.model, context, {
      signal: options.signal,
      maxTokens: options.maxTokens,
      reasoning,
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
    // Match pi-agent-core `estimateTokens` text heuristic (chars/4).
    return {
      tokens: Math.ceil(text.length / 4),
      source: "local",
    };
  }

  private async syncCredentials(signal?: AbortSignal): Promise<void> {
    const store = getSharedPiCredentialStore();
    if (this.protocol === "openai-codex") {
      store.useCodexAuthPath(this.codexAuthPath);
      try {
        await store.ensureCodexReady({ signal });
      } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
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
      return;
    }

    if (this.apiKey) {
      await store.setApiKey(this.providerId, this.apiKey, { signal });
    }
  }
}
