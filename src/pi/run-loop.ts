import { Agent, type AgentEvent, type StreamFn } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, isContextOverflow } from "@earendil-works/pi-ai";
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
  type ToolUseContentBlock,
} from "../llm/types";

import { PiLlmAdapter } from "./adapter";
import {
  convertAgentMessagesToLlm,
  extractAssistantText,
  historyToAgentMessages,
  injectSlopStateMessages,
  toolUseBlocksFromAssistant,
} from "./messages";
import {
  bridgeModelForAdapter,
  createStreamFnFromLlmAdapter,
  type StreamBridgeCallbacks,
} from "./stream-bridge";
import { buildSloppyAgentTools } from "./tools";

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
};

function resolveStreamAndModel(
  llm: LlmAdapter,
  override: StreamFn | undefined,
  callbacks: StreamBridgeCallbacks,
): {
  streamFn: StreamFn;
  model: ReturnType<typeof bridgeModelForAdapter>;
  /** When true, text/thinking must be forwarded from agent stream events. */
  useAgentStreamCallbacks: boolean;
} {
  // Always bridge through LlmAdapter.chat so profile resilience wrappers and
  // test doubles keep working. PiLlmAdapter.chat itself calls pi-ai streamSimple.
  // Bridge callbacks preserve Sloppy thinking metadata pi events cannot carry.
  if (override) {
    return {
      streamFn: override,
      model: llm instanceof PiLlmAdapter ? llm.model : bridgeModelForAdapter(llm),
      useAgentStreamCallbacks: true,
    };
  }
  return {
    streamFn: createStreamFnFromLlmAdapter(llm, callbacks),
    model: llm instanceof PiLlmAdapter ? llm.model : bridgeModelForAdapter(llm),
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
  const { streamFn, model, useAgentStreamCallbacks } = resolveStreamAndModel(
    options.llm,
    options.streamFn,
    {
      onText: options.onText,
      onThinking: options.onThinking,
    },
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
    let stateContextTokenCount: { tokens?: number; source: "provider" | "local" | "unavailable" } =
      { source: "unavailable" };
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
        messages: options.history.buildRequestMessages(stateContext),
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
      options.history
        .activeEntries()
        .some((entry) => entry.message.content.some((block) => block.type === "image"))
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
    if (budget.usableInputTokens !== undefined && estimatedInputTokens > budget.usableInputTokens) {
      throw new LlmContextOverflowError(
        `The request still needs approximately ${estimatedInputTokens} input tokens after compaction, but only ${budget.usableInputTokens} are available after reserving model output. Unfocus or unload provider state, close large filesystem views, or use a model with a larger context window.`,
      );
    }

    const toolBox = {
      toolCalls: [] as ToolUseContentBlock[],
      completedResults: [] as Array<{ toolCallId: string; block: ToolResultContentBlock }>,
      pendingApproval: null as PendingApprovalContinuation | null,
    };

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
          box: toolBox,
        })
      : [];

    const agent = new Agent({
      initialState: {
        systemPrompt: system,
        model,
        tools: agentTools,
        messages: historyToAgentMessages(options.history),
      },
      streamFn,
      convertToLlm: convertAgentMessagesToLlm,
      // Refresh `<slop-state>` each provider request so delegated work is visible.
      transformContext: async (messages) =>
        injectSlopStateMessages(
          messages,
          buildStateContext(options.hub.getProviderViews(), options.config),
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
      shouldStopAfterTurn: async ({ message }) => {
        if (options.signal?.aborted) {
          return true;
        }
        // When tools are disabled, unknown tool calls become error results and would
        // otherwise re-prompt forever against a mock that keeps emitting tool_use.
        if (!toolsEnabled && toolUseBlocksFromAssistant(message).length > 0) {
          return true;
        }
        return false;
      },
      // Await delegated children between pi turns (after tools, before next LLM call).
      // Do not treat a shut-down abort here as failure: shutdown waits for in-flight
      // model work, and shouldStopAfterTurn exits before another provider request.
      prepareNextTurnWithContext: async (_context, signal) => {
        if (beforeNextTurn) {
          await beforeNextTurn(options.hub, signal);
        }
        return undefined;
      },
    });

    let lastText = "";
    const assistantBox: { current: AssistantMessage | null } = { current: null };
    const unsubscribe = agent.subscribe((event: AgentEvent) => {
      if (useAgentStreamCallbacks) {
        if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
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
        // Keep the latest assistant message from this run (tool follow-ups overwrite).
        assistantBox.current = event.message;
        const calls = toolUseBlocksFromAssistant(event.message);
        if (calls.length > 0) {
          // Capture the full assistant tool-call batch up front so approval
          // suspensions can cancel tools that never started executing.
          toolBox.toolCalls = calls;
        }
      }
    });

    try {
      if (options.signal) {
        const onAbort = () => agent.abort();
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
      unsubscribe();
      if (options.signal?.aborted || isLlmAbortError(error)) {
        throw new LlmAbortError();
      }
      throw error;
    }
    unsubscribe();

    if (toolBox.pendingApproval) {
      // Persist the assistant tool-call message that requested approval.
      // Completed/cancelled tool results are applied later by resume or
      // clearPendingApproval from the pending continuation payload.
      if (assistantBox.current) {
        const toolCalls = toolUseBlocksFromAssistant(assistantBox.current);
        const text = extractAssistantText(assistantBox.current);
        options.history.addAssistantContent([
          ...(text ? [{ type: "text" as const, text }] : []),
          ...toolCalls,
        ]);
        recordUsage(usageFromAssistant(assistantBox.current), stateContextTokenCount);
      }
      return { ...suspendedResult(toolBox.pendingApproval), usage: { ...usage } };
    }

    const finalAssistant = assistantBox.current;
    if (!finalAssistant) {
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

    // Shutdown aborts the turn signal but waits for in-flight model work to settle.
    // Only surface abort when the pi run did not complete a normal assistant reply.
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
        continue;
      }
      throw new LlmRequestError(finalAssistant.errorMessage ?? "LLM request failed", {
        code: "provider",
        retryable: false,
        partialOutput: lastText.length > 0,
      });
    }

    // Sync durable Sloppy history from the pi agent transcript produced this iteration.
    // Prefer reconstructing from agent.state.messages after the baseline snapshot.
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

    // pi already continued through tool results to a final assistant reply when needed.
    return {
      status: "completed",
      response: options.history.latestAssistantText(),
      usage: { ...usage },
    };
  }

  throw new Error(
    `Exceeded max iterations (${options.config.agent.maxIterations}). Increase agent.maxIterations in config or set SLOPPY_MAX_ITERATIONS for this run.`,
  );
}
