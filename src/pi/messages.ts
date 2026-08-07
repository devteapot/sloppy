import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  ImageContent,
  Message,
  TextContent,
  Tool,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import type { LlmTool } from "@slop-ai/consumer/browser";
import type { ConversationHistory } from "../core/history";
import type {
  AssistantContentBlock,
  ConversationMessage,
  MessageContentBlock,
  TextContentBlock,
  ThinkingOutputBlock,
  ToolResultContentBlock,
  ToolUseContentBlock,
} from "../llm/types";

function textBlocks(content: MessageContentBlock[]): string {
  return content
    .filter((block): block is TextContentBlock => block.type === "text")
    .map((block) => block.text)
    .join("");
}

function toPiUserContent(
  content: MessageContentBlock[],
): string | Array<TextContent | ImageContent> {
  const parts: Array<TextContent | ImageContent> = [];
  for (const block of content) {
    if (block.type === "text") {
      parts.push({ type: "text", text: block.text });
    } else if (block.type === "image") {
      parts.push({ type: "image", data: block.data, mimeType: block.mediaType });
    } else if (block.type === "tool_result") {
    }
  }
  if (parts.length === 1 && parts[0]?.type === "text") {
    return parts[0].text;
  }
  if (parts.length === 0) {
    return textBlocks(content) || "";
  }
  return parts;
}

export function conversationMessageToAgentMessages(message: ConversationMessage): AgentMessage[] {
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
    return [
      {
        role: "assistant",
        content: content.length > 0 ? content : [{ type: "text", text: "" }],
        api: "openai-completions",
        provider: "sloppy",
        model: "history",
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
      } satisfies AssistantMessage,
    ];
  }

  const toolResults = message.content.filter(
    (block): block is ToolResultContentBlock => block.type === "tool_result",
  );
  if (toolResults.length > 0 && toolResults.length === message.content.length) {
    return toolResults.map(
      (block): ToolResultMessage => ({
        role: "toolResult",
        toolCallId: block.toolUseId,
        toolName: "",
        content: [{ type: "text", text: block.content }],
        isError: block.isError === true,
        timestamp: Date.now(),
      }),
    );
  }

  return [
    {
      role: "user",
      content: toPiUserContent(message.content),
      timestamp: Date.now(),
    },
  ];
}

export function historyToAgentMessages(history: ConversationHistory): AgentMessage[] {
  return history
    .activeEntries()
    .flatMap((entry) => conversationMessageToAgentMessages(entry.message));
}

export function injectSlopStateMessages(
  messages: AgentMessage[],
  stateContext: string,
  trailImages?: ReadonlyArray<{
    caption: string;
    image: { type: "image"; mediaType: string; data: string };
  }>,
): AgentMessage[] {
  const content: string | Array<TextContent | ImageContent> =
    trailImages && trailImages.length > 0
      ? [
          { type: "text", text: stateContext },
          ...trailImages.flatMap(
            (trailImage): Array<TextContent | ImageContent> => [
              { type: "text", text: trailImage.caption },
              {
                type: "image",
                data: trailImage.image.data,
                mimeType: trailImage.image.mediaType,
              },
            ],
          ),
        ]
      : stateContext;
  return [
    ...messages,
    {
      role: "user",
      content,
      timestamp: Date.now(),
    },
  ];
}

export function convertAgentMessagesToLlm(messages: AgentMessage[]): Message[] {
  return messages.flatMap((message) => {
    if (message.role === "user" || message.role === "assistant" || message.role === "toolResult") {
      return [message];
    }
    return [];
  });
}

export function assistantMessageToSloppyContent(
  message: AssistantMessage,
): AssistantContentBlock[] {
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
  return content;
}

export function assistantThinkingBlocks(message: AssistantMessage): ThinkingOutputBlock[] {
  return message.content
    .filter((block) => block.type === "thinking")
    .map((block) => ({
      type: "thinking" as const,
      format: "raw" as const,
      display: "visible" as const,
      text: block.thinking,
      provider: message.provider,
      model: message.model,
    }));
}

export function toolResultMessageToSloppy(message: ToolResultMessage): ToolResultContentBlock {
  const text = message.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("");
  return {
    type: "tool_result",
    toolUseId: message.toolCallId,
    content: text,
    isError: message.isError === true,
  };
}

export function llmToolsToPiTools(tools: LlmTool[]): Tool[] {
  return tools.map((tool) => ({
    name: tool.function.name,
    description: tool.function.description,
    parameters: tool.function.parameters as Tool["parameters"],
  }));
}

export function llmToolsToAgentTools(tools: LlmTool[], execute: AgentTool["execute"]): AgentTool[] {
  return tools.map((tool) => ({
    name: tool.function.name,
    label: tool.function.name,
    description: tool.function.description,
    parameters: tool.function.parameters as AgentTool["parameters"],
    execute,
  }));
}

export function extractAssistantText(message: AssistantMessage): string {
  return message.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("");
}

export function toolUseBlocksFromAssistant(message: AssistantMessage): ToolUseContentBlock[] {
  return message.content
    .filter((block) => block.type === "toolCall")
    .map((block) => ({
      type: "tool_use" as const,
      id: block.id,
      name: block.name,
      input: (block.arguments ?? {}) as Record<string, unknown>,
    }));
}
