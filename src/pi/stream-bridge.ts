import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Context,
  type Model,
  type SimpleStreamOptions,
  type StreamFn,
} from "@earendil-works/pi-ai";
import type { LlmTool } from "@slop-ai/consumer/browser";

import {
  LlmAbortError,
  LlmContextOverflowError,
  LlmRequestError,
  type AssistantContentBlock,
  type ConversationMessage,
  type LlmAdapter,
  type LlmChatOptions,
  type LlmResponse,
  type ThinkingOutputBlock,
  type ToolUseContentBlock,
} from "../llm/types";
import { isContextOverflow } from "@earendil-works/pi-ai";

import {
  assistantMessageToSloppyContent,
  assistantThinkingBlocks,
  llmToolsToPiTools,
} from "./messages";
import { createBridgePlaceholderModel } from "./models";

function messageContentToPi(
  message: ConversationMessage,
): Context["messages"][number] | Context["messages"][number][] {
  if (message.role === "assistant") {
    const content: AssistantMessage["content"] = [];
    for (const block of message.content) {
      if (block.type === "text") {
        content.push({ type: "text", text: block.text });
      } else if (block.type === "tool_use") {
        content.push({
          type: "toolCall",
          id: block.id,
          name: block.name,
          arguments: block.input,
        });
      }
    }
    return {
      role: "assistant",
      content,
      api: "openai-completions",
      provider: "sloppy-bridge",
      model: "bridge",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: content.some((block) => block.type === "toolCall") ? "toolUse" : "stop",
      timestamp: Date.now(),
    };
  }

  const toolResults = message.content.filter((block) => block.type === "tool_result");
  if (toolResults.length > 0 && toolResults.length === message.content.length) {
    return toolResults.map((block) => ({
      role: "toolResult" as const,
      toolCallId: block.toolUseId,
      toolName: "",
      content: [{ type: "text" as const, text: block.content }],
      isError: block.isError === true,
      timestamp: Date.now(),
    }));
  }

  const parts = message.content.flatMap((block) => {
    if (block.type === "text") {
      return [{ type: "text" as const, text: block.text }];
    }
    if (block.type === "image") {
      return [{ type: "image" as const, data: block.data, mimeType: block.mediaType }];
    }
    return [];
  });
  return {
    role: "user",
    content: parts.length === 1 && parts[0]?.type === "text" ? parts[0].text : parts,
    timestamp: Date.now(),
  };
}

function chatOptionsToContext(options: LlmChatOptions): Context {
  return {
    systemPrompt: options.system,
    messages: options.messages.flatMap((message) => {
      const converted = messageContentToPi(message);
      return Array.isArray(converted) ? converted : [converted];
    }),
    tools: options.tools ? llmToolsToPiTools(options.tools) : undefined,
  };
}

function stopReasonFromAssistant(message: AssistantMessage): LlmResponse["stopReason"] {
  if (message.stopReason === "toolUse") {
    return "tool_use";
  }
  if (message.stopReason === "length") {
    return "max_tokens";
  }
  return "end_turn";
}

function responseFromAssistant(message: AssistantMessage): LlmResponse {
  const content = assistantMessageToSloppyContent(message);
  const thinking = assistantThinkingBlocks(message);
  return {
    content,
    thinking: thinking.length > 0 ? thinking : undefined,
    stopReason: stopReasonFromAssistant(message),
    usage: {
      inputTokens: message.usage.input || undefined,
      outputTokens: message.usage.output || undefined,
      thinkingTokens: message.usage.reasoning,
    },
  };
}

function normalizeBridgeError(error: unknown, signal?: AbortSignal): Error {
  if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
    return new LlmAbortError();
  }
  if (error instanceof LlmAbortError || error instanceof LlmRequestError || error instanceof LlmContextOverflowError) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (isContextOverflow({ errorMessage: message } as AssistantMessage)) {
    return new LlmContextOverflowError(message);
  }
  return new LlmRequestError(message, {
    code: "provider",
    retryable: false,
    cause: error,
  });
}

/**
 * Build a pi StreamFn that delegates to an existing Sloppy LlmAdapter.
 * Used so the pi Agent loop can host both production pi-ai models and test mocks.
 */
export function createStreamFnFromLlmAdapter(adapter: LlmAdapter): StreamFn {
  return (_model: Model<string>, context: Context, options?: SimpleStreamOptions) => {
    const stream = createAssistantMessageEventStream();

    void (async () => {
      try {
        const tools: LlmTool[] | undefined = context.tools?.map((tool) => ({
          name: tool.name,
          description: tool.description ?? "",
          input_schema: tool.parameters as LlmTool["input_schema"],
        }));

        const messages: ConversationMessage[] = [];
        for (const message of context.messages) {
          if (message.role === "user") {
            const content =
              typeof message.content === "string"
                ? [{ type: "text" as const, text: message.content }]
                : message.content.flatMap((block) => {
                    if (block.type === "text") {
                      return [{ type: "text" as const, text: block.text }];
                    }
                    if (block.type === "image") {
                      return [
                        {
                          type: "image" as const,
                          mediaType: block.mimeType,
                          data: block.data,
                        },
                      ];
                    }
                    return [];
                  });
            messages.push({ role: "user", content });
          } else if (message.role === "assistant") {
            const content: AssistantContentBlock[] = [];
            for (const block of message.content) {
              if (block.type === "text") {
                content.push({ type: "text", text: block.text });
              } else if (block.type === "toolCall") {
                content.push({
                  type: "tool_use",
                  id: block.id,
                  name: block.name,
                  input: (block.arguments ?? {}) as Record<string, unknown>,
                });
              }
            }
            messages.push({ role: "assistant", content });
          } else if (message.role === "toolResult") {
            messages.push({
              role: "user",
              content: [
                {
                  type: "tool_result",
                  toolUseId: message.toolCallId,
                  content: message.content
                    .filter((block) => block.type === "text")
                    .map((block) => block.text)
                    .join(""),
                  isError: message.isError,
                },
              ],
            });
          }
        }

        let emittedText = "";
        const response = await adapter.chat({
          system: context.systemPrompt ?? "",
          messages,
          tools,
          maxTokens: options?.maxTokens ?? _model.maxTokens,
          signal: options?.signal,
          onText: (chunk) => {
            emittedText += chunk;
          },
          onThinking: undefined,
        });

        const assistantContent: AssistantMessage["content"] = [];
        for (const block of response.content) {
          if (block.type === "text") {
            assistantContent.push({ type: "text", text: block.text });
          } else if (block.type === "tool_use") {
            assistantContent.push({
              type: "toolCall",
              id: block.id,
              name: block.name,
              arguments: block.input,
            });
          }
        }
        for (const block of response.thinking ?? []) {
          assistantContent.push({ type: "thinking", thinking: block.text });
        }

        const assistant: AssistantMessage = {
          role: "assistant",
          content: assistantContent.length > 0 ? assistantContent : [{ type: "text", text: emittedText }],
          api: _model.api,
          provider: _model.provider,
          model: _model.id,
          usage: {
            input: response.usage.inputTokens ?? 0,
            output: response.usage.outputTokens ?? 0,
            cacheRead: 0,
            cacheWrite: 0,
            reasoning: response.usage.thinkingTokens,
            totalTokens:
              (response.usage.inputTokens ?? 0) + (response.usage.outputTokens ?? 0),
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason:
            response.stopReason === "tool_use"
              ? "toolUse"
              : response.stopReason === "max_tokens"
                ? "length"
                : "stop",
          timestamp: Date.now(),
        };

        stream.push({ type: "start", partial: assistant });
        for (const block of assistant.content) {
          if (block.type === "text" && block.text) {
            stream.push({
              type: "text_delta",
              contentIndex: 0,
              delta: block.text,
              partial: assistant,
            });
          }
        }
        stream.push({ type: "done", reason: assistant.stopReason, message: assistant });
        stream.end(assistant);
      } catch (error) {
        const normalized = normalizeBridgeError(error, options?.signal);
        const failed: AssistantMessage = {
          role: "assistant",
          content: [],
          api: _model.api,
          provider: _model.provider,
          model: _model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: options?.signal?.aborted ? "aborted" : "error",
          errorMessage: normalized.message,
          timestamp: Date.now(),
        };
        stream.push({ type: "error", reason: failed.stopReason === "aborted" ? "aborted" : "error", error: normalized, partial: failed });
        stream.end(failed);
      }
    })();

    return stream;
  };
}

export function bridgeModelForAdapter(adapter: LlmAdapter): Model<string> {
  const descriptor = adapter.runtimeDescriptor;
  return createBridgePlaceholderModel({
    id: descriptor?.model,
    provider: descriptor?.endpointId,
    maxTokens: descriptor?.maxOutputTokens,
  });
}

export { responseFromAssistant, chatOptionsToContext, stopReasonFromAssistant };
