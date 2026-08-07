import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  type AssistantMessage,
  type Context,
  createAssistantMessageEventStream,
  type ImageContent,
  isContextOverflow,
  type Model,
  type SimpleStreamOptions,
  type TextContent,
  type ThinkingContent,
  type ToolCall,
} from "@earendil-works/pi-ai";
import type { LlmTool } from "@slop-ai/consumer/browser";

import {
  type AssistantContentBlock,
  type ConversationMessage,
  LlmAbortError,
  type LlmAdapter,
  type LlmChatOptions,
  LlmContextOverflowError,
  LlmRequestError,
  type LlmResponse,
  type MessageContentBlock,
  type ThinkingOutputDelta,
} from "../llm/types";

import { assistantMessageToSloppyContent } from "./messages";
import { createBridgePlaceholderModel } from "./models";

export type StreamBridgeCallbacks = {
  onText?: (chunk: string) => void;
  onThinking?: (delta: ThinkingOutputDelta) => void;
};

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

  const parts: Array<TextContent | ImageContent> = [];
  for (const block of message.content) {
    if (block.type === "text") {
      parts.push({ type: "text", text: block.text });
    } else if (block.type === "image") {
      parts.push({ type: "image", data: block.data, mimeType: block.mediaType });
    }
  }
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

function llmToolsToPiTools(tools: LlmTool[]) {
  return tools.map((tool) => ({
    name: tool.function.name,
    description: tool.function.description,
    parameters: tool.function.parameters as Context extends { tools?: infer T }
      ? T extends Array<infer U>
        ? U extends { parameters: infer P }
          ? P
          : never
        : never
      : never,
  }));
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
  const thinking = message.content
    .filter((block) => block.type === "thinking")
    .map((block) => ({
      type: "thinking" as const,
      format: "raw" as const,
      display: "visible" as const,
      text: block.thinking,
      provider: message.provider,
      model: message.model,
    }));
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
  if (
    error instanceof LlmAbortError ||
    error instanceof LlmRequestError ||
    error instanceof LlmContextOverflowError
  ) {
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

function emptyUsage(): AssistantMessage["usage"] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/**
 * Build a pi StreamFn that delegates to an existing Sloppy LlmAdapter.
 *
 * Used for test doubles and non-pi adapters. Production `PiLlmAdapter` turns
 * use `Models.streamSimple` directly via `tryResolveProductionStream`.
 *
 * Live `onText` / `onThinking` callbacks preserve Sloppy thinking metadata that
 * pi's event stream cannot carry; pi events are still emitted for agent-core.
 */
export function createStreamFnFromLlmAdapter(
  adapter: LlmAdapter,
  callbacks?: StreamBridgeCallbacks,
): StreamFn {
  return (model: Model<string>, context: Context, options?: SimpleStreamOptions) => {
    const stream = createAssistantMessageEventStream();

    void (async () => {
      try {
        const tools: LlmTool[] | undefined = context.tools?.map((tool) => ({
          type: "function" as const,
          function: {
            name: tool.name,
            description: tool.description ?? "",
            parameters: (tool.parameters ?? {}) as Record<string, unknown>,
          },
        }));

        const messages: ConversationMessage[] = [];
        for (const message of context.messages) {
          if (message.role === "user") {
            const content: MessageContentBlock[] = [];
            if (typeof message.content === "string") {
              content.push({ type: "text", text: message.content });
            } else {
              for (const block of message.content) {
                if (block.type === "text") {
                  content.push({ type: "text", text: block.text });
                } else if (block.type === "image") {
                  content.push({
                    type: "image",
                    mediaType: block.mimeType,
                    data: block.data,
                  });
                }
              }
            }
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

        const assistantContent: AssistantMessage["content"] = [];
        const assistant: AssistantMessage = {
          role: "assistant",
          content: assistantContent,
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: emptyUsage(),
          stopReason: "stop",
          timestamp: Date.now(),
        };

        let contentIndex = -1;
        let mode: "none" | "thinking" | "text" = "none";
        let streamedText = false;
        let streamedThinking = false;

        const closeOpenBlock = () => {
          if (mode === "thinking" && contentIndex >= 0) {
            const block = assistantContent[contentIndex] as ThinkingContent;
            stream.push({
              type: "thinking_end",
              contentIndex,
              content: block.thinking,
              partial: assistant,
            });
          } else if (mode === "text" && contentIndex >= 0) {
            const block = assistantContent[contentIndex] as TextContent;
            stream.push({
              type: "text_end",
              contentIndex,
              content: block.text,
              partial: assistant,
            });
          }
          mode = "none";
        };

        const ensureThinkingBlock = () => {
          if (mode === "thinking") return;
          closeOpenBlock();
          contentIndex = assistantContent.length;
          assistantContent.push({ type: "thinking", thinking: "" });
          mode = "thinking";
          stream.push({ type: "thinking_start", contentIndex, partial: assistant });
        };

        const ensureTextBlock = () => {
          if (mode === "text") return;
          closeOpenBlock();
          contentIndex = assistantContent.length;
          assistantContent.push({ type: "text", text: "" });
          mode = "text";
          stream.push({ type: "text_start", contentIndex, partial: assistant });
        };

        stream.push({ type: "start", partial: assistant });

        const response = await adapter.chat({
          system: context.systemPrompt ?? "",
          messages,
          tools,
          maxTokens: options?.maxTokens ?? model.maxTokens,
          signal: options?.signal,
          onText: (chunk) => {
            streamedText = true;
            callbacks?.onText?.(chunk);
            if (!chunk) return;
            ensureTextBlock();
            const block = assistantContent[contentIndex] as TextContent;
            block.text += chunk;
            stream.push({
              type: "text_delta",
              contentIndex,
              delta: chunk,
              partial: assistant,
            });
          },
          onThinking: (delta) => {
            streamedThinking = true;
            callbacks?.onThinking?.(delta);
            if (delta.delta) {
              ensureThinkingBlock();
              const block = assistantContent[contentIndex] as ThinkingContent;
              block.thinking += delta.delta;
              stream.push({
                type: "thinking_delta",
                contentIndex,
                delta: delta.delta,
                partial: assistant,
              });
            }
          },
        });

        closeOpenBlock();

        // Adapters that skip streaming callbacks still need content on the final message.
        if (!streamedThinking) {
          for (const block of response.thinking ?? []) {
            contentIndex = assistantContent.length;
            assistantContent.push({ type: "thinking", thinking: block.text });
            stream.push({ type: "thinking_start", contentIndex, partial: assistant });
            if (block.text) {
              stream.push({
                type: "thinking_delta",
                contentIndex,
                delta: block.text,
                partial: assistant,
              });
            }
            stream.push({
              type: "thinking_end",
              contentIndex,
              content: block.text,
              partial: assistant,
            });
          }
        }

        if (!streamedText) {
          for (const block of response.content) {
            if (block.type !== "text" || !block.text) continue;
            contentIndex = assistantContent.length;
            assistantContent.push({ type: "text", text: block.text });
            stream.push({ type: "text_start", contentIndex, partial: assistant });
            stream.push({
              type: "text_delta",
              contentIndex,
              delta: block.text,
              partial: assistant,
            });
            stream.push({
              type: "text_end",
              contentIndex,
              content: block.text,
              partial: assistant,
            });
          }
        }

        for (const block of response.content) {
          if (block.type !== "tool_use") continue;
          contentIndex = assistantContent.length;
          const toolCall: ToolCall = {
            type: "toolCall",
            id: block.id,
            name: block.name,
            arguments: block.inputError
              ? {
                  ...block.input,
                  __sloppyInputError: block.inputError,
                }
              : block.input,
          };
          assistantContent.push(toolCall);
          stream.push({ type: "toolcall_start", contentIndex, partial: assistant });
          stream.push({
            type: "toolcall_end",
            contentIndex,
            toolCall,
            partial: assistant,
          });
        }

        const stopReason =
          response.stopReason === "tool_use"
            ? ("toolUse" as const)
            : response.stopReason === "max_tokens"
              ? ("length" as const)
              : ("stop" as const);

        assistant.stopReason = stopReason;
        assistant.usage = {
          input: response.usage.inputTokens ?? 0,
          output: response.usage.outputTokens ?? 0,
          cacheRead: 0,
          cacheWrite: 0,
          reasoning: response.usage.thinkingTokens,
          totalTokens: (response.usage.inputTokens ?? 0) + (response.usage.outputTokens ?? 0),
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };

        if (assistantContent.length === 0) {
          assistantContent.push({ type: "text", text: "" });
        }

        stream.push({ type: "done", reason: stopReason, message: assistant });
        stream.end(assistant);
      } catch (error) {
        const normalized = normalizeBridgeError(error, options?.signal);
        const failed: AssistantMessage = {
          role: "assistant",
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: emptyUsage(),
          stopReason: options?.signal?.aborted ? "aborted" : "error",
          errorMessage: normalized.message,
          timestamp: Date.now(),
        };
        stream.push({
          type: "error",
          reason: failed.stopReason === "aborted" ? "aborted" : "error",
          error: failed,
        });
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

export { chatOptionsToContext, responseFromAssistant, stopReasonFromAssistant };
