import type { SloppyConfig } from "../config/schema";
import type { LlmAdapter, LlmChatOptions, ToolResultContentBlock } from "../llm/types";
import { runPiLoop } from "../pi/run-loop";
import type { ConversationHistory } from "./history";
import type { ProviderRuntimeHub } from "./hub";
import type { ImageRegistry } from "./images";
import type {
  AgentToolEvent,
  PendingApprovalContinuation,
  RunLoopHooks,
  RunLoopResult,
} from "./loop/contracts";

export type {
  AgentToolEvent,
  AgentToolInvocation,
  AgentToolResult,
  LocalRuntimeTool,
  LocalRuntimeToolContext,
  LocalRuntimeToolResult,
  PendingApprovalContinuation,
  RunLoopHooks,
  RunLoopResult,
} from "./loop/contracts";

export { truncateToolResult } from "./loop/result-format";

/**
 * Run one agent turn.
 *
 * Implementation lives in `src/pi/run-loop.ts` on top of pi-agent-core.
 * This module remains the stable import path for Agent/Session.
 */
export async function runLoop(options: {
  config: SloppyConfig;
  hub: ProviderRuntimeHub;
  history: ConversationHistory;
  llm: LlmAdapter;
  contextWindowTokens?: number;
  signal?: AbortSignal;
  onText?: (chunk: string) => void;
  onThinking?: LlmChatOptions["onThinking"];
  onToolCall?: (summary: string) => void;
  onToolResult?: (summary: string) => void;
  onToolEvent?: (event: AgentToolEvent) => void;
  onTurnUsage?: (usage: {
    inputTokens?: number;
    outputTokens?: number;
    thinkingTokens?: number;
    inputTokenSource: "reported" | "unavailable";
    outputTokenSource: "reported" | "unavailable";
    thinkingTokenSource?: "reported" | "unavailable";
    stateContextTokens?: number;
    stateContextTokenSource: "provider" | "local" | "unavailable";
  }) => void;
  resume?: {
    continuation: PendingApprovalContinuation;
    resolvedToolResult: ToolResultContentBlock;
  };
  systemPrompt?: string;
  hooks?: RunLoopHooks;
  imageRegistry?: ImageRegistry;
}): Promise<RunLoopResult> {
  return runPiLoop(options);
}
