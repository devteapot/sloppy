import { Agent, type AgentEvent, type StreamFn } from "@earendil-works/pi-agent-core";
import {
  type AssistantMessage,
  isContextOverflow,
  type Model,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import type { SloppyConfig } from "../config/schema";
import {
  buildContextBudget,
  compactConversationHistory,
  estimateRequestTokens,
} from "../core/compaction";
import { buildStateContext, buildSystemPrompt } from "../core/context";
import { debug } from "../core/debug";
import type { ConversationHistory } from "../core/history";
import { CANCELLED_TOOL_BATCH_RESULT } from "../core/history";
import type { ProviderRuntimeHub } from "../core/hub";
import type { ImageRegistry } from "../core/images";
import {
  type ApprovalState,
  idleApproval,
  planIteration,
  resumingApproval,
  suspendedResult,
} from "../core/loop/approval-suspension";
import type {
  AgentToolEvent,
  PendingApprovalContinuation,
  RunLoopHooks,
  RunLoopResult,
} from "../core/loop/contracts";
import { executeToolCalls, resumeToolExecutionState } from "../core/loop/tool-scheduler";
import {
  getLlmRuntimeDescriptor,
  isLlmAbortError,
  LlmAbortError,
  type LlmAdapter,
  type LlmChatOptions,
  LlmContextOverflowError,
  LlmRequestError,
  type LlmResponse,
  resolveLlmMaxTokens,
  type ToolResultContentBlock,
} from "../llm/types";

import { PiLlmAdapter } from "./adapter";
import {
  convertAgentMessagesToLlm,
  extractAssistantText,
  historyToAgentMessages,
  injectSlopStateMessages,
  toolUseBlocksFromAssistant,
} from "./messages";
import { tryResolveProductionStream } from "./production-stream";
import {
  bridgeModelForAdapter,
  createStreamFnFromLlmAdapter,
  type StreamBridgeCallbacks,
} from "./stream-bridge";
import { buildSloppyAgentTools, finalizePendingApproval, type SloppyToolBox } from "./tools";

export type PiRunLoopOptions = {
  config: SloppyConfig;
  hub: ProviderRuntimeHub;
  history: ConversationHistory;
  llm: LlmAdapter;
  streamFn?: StreamFn;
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
};

type ResolvedStream = {
  streamFn: StreamFn;
  model: Model<string>;
  thinkingLevel: ModelThinkingLevel;
  /** When true, text/thinking must be forwarded from agent stream events. */
  useAgentStreamCallbacks: boolean;
};

async function resolveStreamAndModel(
  llm: LlmAdapter,
  override: StreamFn | undefined,
  callbacks: StreamBridgeCallbacks,
  signal?: AbortSignal,
): Promise<ResolvedStream> {
  if (override) {
    const production = llm instanceof PiLlmAdapter ? llm : null;
    return {
      streamFn: override,
      model: production?.model ?? bridgeModelForAdapter(llm),
      thinkingLevel: production?.resolveThinkingLevel() ?? "off",
      useAgentStreamCallbacks: true,
    };
  }

  // Production PiLlmAdapter (including ResilientLlmAdapter wrappers): direct
  // Models.streamSimple — no chat↔stream round-trip.
  const production = await tryResolveProductionStream(llm, signal);
  if (production) {
    return {
      streamFn: production.streamFn,
      model: production.model,
      thinkingLevel: production.thinkingLevel,
      useAgentStreamCallbacks: true,
    };
  }

  // Test doubles and non-pi adapters keep the chat bridge.
  return {
    streamFn: createStreamFnFromLlmAdapter(llm, callbacks),
    model: bridgeModelForAdapter(llm),
    thinkingLevel: "off",
    useAgentStreamCallbacks: false,
  };
}

function usageFromAssistant(message: AssistantMessage): LlmResponse["usage"] {
  return {
    inputTokens: message.usage.input || undefined,
    outputTokens: message.usage.output || undefined,
    thinkingTokens: message.usage.reasoning,
  };
}

function assistantErrorLooksLikeOverflow(errorMessage: string | undefined): boolean {
  if (!errorMessage) return false;
  const message = errorMessage.toLowerCase();
  return [
    "context window was exceeded",
    "context window exceeded",
    "context length exceeded",
    "context overflow",
    "maximum context length",
    "exceeds the context window",
    "prompt is too long",
    "input is too long",
    "too many input tokens",
  ].some((pattern) => message.includes(pattern));
}

/**
 * SLOP-native agent turn runner backed by pi-agent-core.
 *
 * pi owns LLM streaming, tool-call parsing, and same-turn tool continuation.
 * Sloppy owns `<slop-state>` projection, affordance/policy execution, and approvals.
 */
export async function runPiLoop(options: PiRunLoopOptions): Promise<RunLoopResult> {
  const system = options.systemPrompt ?? buildSystemPrompt(options.config);
  let approval: ApprovalState = options.resume
    ? resumingApproval(options.resume.continuation, options.resume.resolvedToolResult)
    : idleApproval;
  const toolPolicy = options.hooks?.toolPolicy;
  const transformInvoke = options.hooks?.transformInvoke;
  const beforeNextTurn = options.hooks?.beforeNextTurn;
  const roleId = options.hooks?.roleId;
  const localTools = options.hooks?.localTools;
  const usage = { inputTokens: 0, outputTokens: 0, thinkingTokens: 0 };
  const runtime = getLlmRuntimeDescriptor(options.llm);
  const { streamFn, model, thinkingLevel, useAgentStreamCallbacks } = await resolveStreamAndModel(
    options.llm,
    options.streamFn,
    {
      onText: options.onText,
      onThinking: options.onThinking,
    },
    options.signal,
  );

  const recordUsage = (
    responseUsage: LlmResponse["usage"],
    stateContextTokenCount?: { tokens?: number; source: "provider" | "local" | "unavailable" },
  ): void => {
    usage.inputTokens += responseUsage.inputTokens ?? 0;
    usage.outputTokens += responseUsage.outputTokens ?? 0;
    usage.thinkingTokens += responseUsage.thinkingTokens ?? 0;
    options.onTurnUsage?.({
      inputTokens: responseUsage.inputTokens,
      outputTokens: responseUsage.outputTokens,
      thinkingTokens: responseUsage.thinkingTokens,
      inputTokenSource: responseUsage.inputTokens === undefined ? "unavailable" : "reported",
      outputTokenSource: responseUsage.outputTokens === undefined ? "unavailable" : "reported",
      thinkingTokenSource: responseUsage.thinkingTokens === undefined ? "unavailable" : "reported",
      stateContextTokens: stateContextTokenCount?.tokens,
      stateContextTokenSource: stateContextTokenCount?.source ?? "unavailable",
    });
  };

  // Long-lived within this turn (including overflow recovery). Approval
  // suspend rebuilds from durable history on the next runPiLoop call.
  let agent: Agent | null = null;
  let unsubscribe: (() => void) | null = null;
  let lastText = "";
  const assistantBox: { current: AssistantMessage | null } = { current: null };
  let activeToolBox: SloppyToolBox | null = null;

  const disposeAgent = () => {
    unsubscribe?.();
    unsubscribe = null;
    agent = null;
    activeToolBox = null;
  };

  try {
    for (let iteration = 0; iteration < options.config.agent.maxIterations; iteration += 1) {
      const plan = planIteration(approval, iteration);
      if (plan.kind === "skip") continue;

      if (plan.kind === "resume") {
        const resumeState = resumeToolExecutionState(plan.continuation, plan.resolvedToolResult);
        const resumedExecution = await executeToolCalls({
          toolCalls: plan.continuation.toolCalls,
          startIndex: resumeState.startIndex,
          toolResults: resumeState.toolResults,
          iteration,
          toolSet: options.hub.getRuntimeToolSet(),
          localTools: localTools?.() ?? [],
          hub: options.hub,
          config: options.config,
          onToolCall: options.onToolCall,
          onToolResult: options.onToolResult,
          onToolEvent: options.onToolEvent,
          toolPolicy,
          transformInvoke,
          roleId,
          signal: options.signal,
          imageRegistry: options.imageRegistry,
        });

        if (resumedExecution.status === "waiting_approval") {
          return { ...suspendedResult(resumedExecution.pending), usage: { ...usage } };
        }
        if (resumedExecution.status === "cancelled") {
          options.history.addToolBatchResults(
            plan.continuation.toolCalls,
            resumedExecution.toolResults,
            CANCELLED_TOOL_BATCH_RESULT,
          );
          throw new LlmAbortError();
        }

        options.history.addToolResults(resumedExecution.toolResults);
        approval = idleApproval;
        if (beforeNextTurn) {
          await beforeNextTurn(options.hub, options.signal);
        }
        continue;
      }

      if (options.signal?.aborted) {
        throw new LlmAbortError();
      }

      const stateContext = buildStateContext(options.hub.getProviderViews(), options.config);
      const trailImages = options.imageRegistry?.collectTrailImages() ?? [];
      let stateContextTokenCount: {
        tokens?: number;
        source: "provider" | "local" | "unavailable";
      } = { source: "unavailable" };
      if (options.llm.countTextTokens) {
        try {
          stateContextTokenCount = await options.llm.countTextTokens(stateContext, {
            signal: options.signal,
          });
        } catch (error) {
          if (options.signal?.aborted || isLlmAbortError(error)) {
            throw error;
          }
        }
      }

      const toolSet = options.hub.getRuntimeToolSet();
      const activeLocalTools = localTools?.() ?? [];
      const toolsEnabled = runtime?.capabilities.tools !== false;
      const advertisedTools = toolsEnabled
        ? [...toolSet.tools, ...activeLocalTools.map((item) => item.tool)]
        : [];
      const maxTokens = resolveLlmMaxTokens(options.llm, options.config.llm.maxTokens);

      const requestTokens = () =>
        estimateRequestTokens({
          system,
          messages: options.history.buildRequestMessages(stateContext, trailImages),
          tools: advertisedTools,
        });

      const compact = async (force = false) =>
        compactConversationHistory({
          history: options.history,
          llm: options.llm,
          config: options.config,
          contextWindowTokens: options.contextWindowTokens ?? model.contextWindow,
          estimatedTokensBefore: requestTokens(),
          maxOutputTokens: maxTokens,
          force,
          signal: options.signal,
          onSummaryCall: (summaryResponse) => recordUsage(summaryResponse.usage),
        });

      await compact();

      if (
        runtime?.capabilities.images === false &&
        (trailImages.length > 0 ||
          options.history
            .activeEntries()
            .some((entry) => entry.message.content.some((block) => block.type === "image")))
      ) {
        throw new LlmRequestError(
          `LLM model '${runtime.model}' on endpoint '${runtime.endpointId}' does not support image input.`,
          {
            code: "invalid_request",
            retryable: false,
          },
        );
      }

      const estimatedInputTokens = requestTokens();
      const budget = buildContextBudget({
        config: options.config,
        contextWindowTokens: options.contextWindowTokens ?? model.contextWindow,
        estimatedInputTokens,
        outputReserveTokens: maxTokens,
      });
      if (
        budget.usableInputTokens !== undefined &&
        estimatedInputTokens > budget.usableInputTokens
      ) {
        throw new LlmContextOverflowError(
          `The request still needs approximately ${estimatedInputTokens} input tokens after compaction, but only ${budget.usableInputTokens} are available after reserving model output. Unfocus or unload provider state, close large filesystem views, or use a model with a larger context window.`,
        );
      }

      const toolBox: SloppyToolBox = {
        toolCalls: [],
        completedResults: [],
        pendingApproval: null,
      };
      activeToolBox = toolBox;

      const agentTools = toolsEnabled
        ? buildSloppyAgentTools({
            hub: options.hub,
            config: options.config,
            toolSet,
            localTools: activeLocalTools,
            iteration,
            onToolCall: options.onToolCall,
            onToolResult: options.onToolResult,
            onToolEvent: options.onToolEvent,
            toolPolicy,
            transformInvoke,
            roleId,
            signal: options.signal,
            imageRegistry: options.imageRegistry,
            box: toolBox,
          })
        : [];

      lastText = "";
      assistantBox.current = null;

      if (!agent) {
        agent = new Agent({
          initialState: {
            systemPrompt: system,
            model,
            // AgentState types omit "off"; runtime accepts ModelThinkingLevel.
            thinkingLevel: thinkingLevel as never,
            tools: agentTools,
            messages: historyToAgentMessages(options.history),
          },
          streamFn,
          convertToLlm: convertAgentMessagesToLlm,
          transformContext: async (messages) =>
            injectSlopStateMessages(
              messages,
              buildStateContext(options.hub.getProviderViews(), options.config),
              options.imageRegistry?.collectTrailImages(),
            ),
          toolExecution: "parallel",
          beforeToolCall: async () => {
            if (!toolsEnabled) {
              return {
                block: true,
                reason: `LLM model '${runtime?.model}' on endpoint '${runtime?.endpointId}' returned a tool call even though tools are disabled for that model.`,
                terminate: true,
              };
            }
            return undefined;
          },
          // When any tool hits approval, force the whole parallel batch to stop.
          afterToolCall: async () => {
            if (activeToolBox?.pendingApproval) {
              return { terminate: true };
            }
            return undefined;
          },
          shouldStopAfterTurn: async ({ message }) => {
            if (options.signal?.aborted) {
              return true;
            }
            if (activeToolBox?.pendingApproval) {
              return true;
            }
            if (!toolsEnabled && toolUseBlocksFromAssistant(message).length > 0) {
              return true;
            }
            return false;
          },
          prepareNextTurnWithContext: async (_context, signal) => {
            if (beforeNextTurn) {
              await beforeNextTurn(options.hub, signal);
            }
            return undefined;
          },
        });

        unsubscribe = agent.subscribe((event: AgentEvent) => {
          if (useAgentStreamCallbacks) {
            if (
              event.type === "message_update" &&
              event.assistantMessageEvent.type === "text_delta"
            ) {
              const delta = event.assistantMessageEvent.delta;
              if (delta) {
                lastText += delta;
                options.onText?.(delta);
              }
            } else if (
              event.type === "message_update" &&
              event.assistantMessageEvent.type === "thinking_delta"
            ) {
              options.onThinking?.({
                format: "raw",
                display: "visible",
                delta: event.assistantMessageEvent.delta,
                provider: event.message.role === "assistant" ? event.message.provider : undefined,
                model: event.message.role === "assistant" ? event.message.model : undefined,
              });
            }
          } else if (
            event.type === "message_update" &&
            event.assistantMessageEvent.type === "text_delta"
          ) {
            const delta = event.assistantMessageEvent.delta;
            if (delta) lastText += delta;
          }
          if (event.type === "message_end" && event.message.role === "assistant") {
            assistantBox.current = event.message;
            const calls = toolUseBlocksFromAssistant(event.message);
            if (calls.length > 0 && activeToolBox) {
              activeToolBox.toolCalls = calls;
            }
            // Age trail TTLs after each completed model request (before tools),
            // matching the pre-pi loop: ingestion between requests is not aged
            // until after the next request that displays the image.
            options.imageRegistry?.onTurn();
          }
        });
      } else {
        agent.state.systemPrompt = system;
        agent.state.model = model;
        (agent.state as { thinkingLevel: ModelThinkingLevel }).thinkingLevel = thinkingLevel;
        agent.state.tools = agentTools;
        agent.state.messages = historyToAgentMessages(options.history);
      }

      try {
        if (options.signal) {
          const onAbort = () => agent?.abort();
          options.signal.addEventListener("abort", onAbort, { once: true });
          try {
            await agent.continue();
          } finally {
            options.signal.removeEventListener("abort", onAbort);
          }
        } else {
          await agent.continue();
        }
      } catch (error) {
        if (options.signal?.aborted || isLlmAbortError(error)) {
          throw new LlmAbortError();
        }
        throw error;
      }

      if (toolBox.pendingApproval) {
        const pending = finalizePendingApproval(toolBox) ?? toolBox.pendingApproval;
        if (assistantBox.current) {
          const toolCalls = toolUseBlocksFromAssistant(assistantBox.current);
          const text = extractAssistantText(assistantBox.current);
          options.history.addAssistantContent([
            ...(text ? [{ type: "text" as const, text }] : []),
            ...toolCalls,
          ]);
          recordUsage(usageFromAssistant(assistantBox.current), stateContextTokenCount);
        }
        return { ...suspendedResult(pending), usage: { ...usage } };
      }

      const maybeAssistant = assistantBox.current;
      if (!maybeAssistant) {
        if (options.signal?.aborted) {
          throw new LlmAbortError();
        }
        const errorMessage = agent.state.errorMessage;
        throw new LlmRequestError(errorMessage ?? "pi agent produced no assistant message", {
          code: "provider",
          retryable: false,
          partialOutput: lastText.length > 0,
        });
      }
      // Callback-updated box; assert after the null check for control-flow.
      const finalAssistant = maybeAssistant as AssistantMessage;

      if (
        options.signal?.aborted &&
        finalAssistant.stopReason !== "stop" &&
        finalAssistant.stopReason !== "length"
      ) {
        throw new LlmAbortError(finalAssistant.errorMessage);
      }

      if (!toolsEnabled && toolUseBlocksFromAssistant(finalAssistant).length > 0) {
        throw new LlmRequestError(
          `LLM model '${runtime?.model}' on endpoint '${runtime?.endpointId}' returned a tool call even though tools are disabled for that model.`,
          {
            code: "provider",
            retryable: false,
            partialOutput: lastText.length > 0,
          },
        );
      }
      if (finalAssistant.stopReason === "aborted") {
        throw new LlmAbortError(finalAssistant.errorMessage);
      }
      if (finalAssistant.stopReason === "error") {
        if (
          isContextOverflow(finalAssistant, model.contextWindow) ||
          assistantErrorLooksLikeOverflow(finalAssistant.errorMessage)
        ) {
          const recovery = await compact(true);
          if (!recovery.compacted) {
            throw new LlmContextOverflowError(finalAssistant.errorMessage ?? "Context overflow");
          }
          // Reuse the same Agent; next iteration refreshes messages from compacted history.
          continue;
        }
        throw new LlmRequestError(finalAssistant.errorMessage ?? "LLM request failed", {
          code: "provider",
          retryable: false,
          partialOutput: lastText.length > 0,
        });
      }

      const baselineCount = historyToAgentMessages(options.history).length;
      const produced = agent.state.messages.slice(baselineCount);
      for (const message of produced) {
        if (message.role === "assistant") {
          const toolCalls = toolUseBlocksFromAssistant(message);
          const text = extractAssistantText(message);
          options.history.addAssistantContent([
            ...(text ? [{ type: "text" as const, text }] : []),
            ...toolCalls,
          ]);
          recordUsage(usageFromAssistant(message), stateContextTokenCount);
        } else if (message.role === "toolResult") {
          options.history.addToolResults([
            {
              type: "tool_result",
              toolUseId: message.toolCallId,
              content: message.content
                .filter((block) => block.type === "text")
                .map((block) => block.text)
                .join(""),
              isError: message.isError === true,
            },
          ]);
        }
      }

      debug("loop", "turn", {
        iteration,
        stop_reason: finalAssistant.stopReason,
        tool_calls: toolBox.toolCalls.length,
        engine: "pi-agent-core",
      });

      if (beforeNextTurn) {
        await beforeNextTurn(options.hub, options.signal);
      }

      return {
        status: "completed",
        response: options.history.latestAssistantText(),
        usage: { ...usage },
      };
    }
  } finally {
    disposeAgent();
  }

  throw new Error(
    `Exceeded max iterations (${options.config.agent.maxIterations}). Increase agent.maxIterations in config or set SLOPPY_MAX_ITERATIONS for this run.`,
  );
}
