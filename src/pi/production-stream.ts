import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  type AssistantMessage,
  type AssistantMessageEvent,
  createAssistantMessageEventStream,
  isRetryableAssistantError,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";

import { type LlmRequestPolicy, ResilientLlmAdapter, sleepWithAbort } from "../llm/resilience";
import { LlmAbortError, type LlmAdapter } from "../llm/types";

import { PiLlmAdapter } from "./adapter";
import { getSharedPiModels } from "./models";

export type ResolvedProductionStream = {
  streamFn: StreamFn;
  model: Model<string>;
  thinkingLevel: ReturnType<PiLlmAdapter["resolveThinkingLevel"]>;
  /** Production pi stream: forward live text/thinking from Agent events. */
  useAgentStreamCallbacks: true;
  requestPolicy?: Readonly<LlmRequestPolicy>;
};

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

function abortedMessage(model: Model<string>, errorMessage?: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "" }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: emptyUsage(),
    stopReason: "aborted",
    errorMessage: errorMessage ?? "aborted",
    timestamp: Date.now(),
  };
}

function errorMessage(model: Model<string>, message: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "" }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: emptyUsage(),
    stopReason: "error",
    errorMessage: message,
    timestamp: Date.now(),
  };
}

function isContentCommitEvent(event: AssistantMessageEvent): boolean {
  return (
    event.type === "text_delta" ||
    event.type === "thinking_delta" ||
    event.type === "toolcall_start" ||
    event.type === "toolcall_delta" ||
    event.type === "toolcall_end"
  );
}

function pushTerminal(
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  message: AssistantMessage,
): void {
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    stream.push({
      type: "error",
      reason: message.stopReason,
      error: message,
    });
  } else {
    const reason =
      message.stopReason === "toolUse"
        ? ("toolUse" as const)
        : message.stopReason === "length"
          ? ("length" as const)
          : message.stopReason === "deferred"
            ? ("deferred" as const)
            : ("stop" as const);
    stream.push({
      type: "done",
      reason,
      message,
    });
  }
  stream.end(message);
}

/**
 * Wrap a StreamFn with Sloppy request timeout + bounded retry.
 * Buffers events until the first content commit so a clean retry is possible;
 * once content streams, failures are not retried (matches ResilientLlmAdapter).
 */
export function createResilientStreamFn(
  base: StreamFn,
  policy: Readonly<LlmRequestPolicy>,
): StreamFn {
  return (model, context, options) => {
    const outer = createAssistantMessageEventStream();

    void (async () => {
      let attempt = 0;
      while (true) {
        if (options?.signal?.aborted) {
          pushTerminal(outer, abortedMessage(model));
          return;
        }

        const controller = new AbortController();
        const onParentAbort = () => controller.abort();
        options?.signal?.addEventListener("abort", onParentAbort, { once: true });

        let timedOut = false;
        const timeout = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, policy.timeoutMs);

        const buffer: AssistantMessageEvent[] = [];
        let committed = false;
        let sawTerminal = false;
        let finalMessage: AssistantMessage | undefined;

        try {
          const inner = await base(model, context, {
            ...options,
            signal: controller.signal,
          } satisfies SimpleStreamOptions);

          for await (const event of inner) {
            if (event.type === "done" || event.type === "error") {
              sawTerminal = true;
            }
            if (!committed) {
              buffer.push(event);
              if (isContentCommitEvent(event)) {
                committed = true;
                for (const buffered of buffer) {
                  outer.push(buffered);
                }
                buffer.length = 0;
              }
            } else {
              outer.push(event);
            }
          }

          finalMessage = await inner.result();
        } catch (error) {
          finalMessage =
            timedOut || options?.signal?.aborted || controller.signal.aborted
              ? abortedMessage(model, timedOut ? "Model request deadline exceeded." : undefined)
              : errorMessage(model, error instanceof Error ? error.message : String(error));
        } finally {
          clearTimeout(timeout);
          options?.signal?.removeEventListener("abort", onParentAbort);
        }

        if (!finalMessage) {
          finalMessage = errorMessage(model, "Stream ended without a result");
        }

        const canRetry =
          !committed &&
          finalMessage.stopReason === "error" &&
          isRetryableAssistantError(finalMessage) &&
          attempt < policy.maxRetries;

        if (canRetry) {
          const delay = Math.min(policy.baseRetryDelayMs * 2 ** attempt, policy.maxRetryDelayMs);
          attempt += 1;
          try {
            await sleepWithAbort(delay, options?.signal);
          } catch {
            pushTerminal(outer, abortedMessage(model));
            return;
          }
          continue;
        }

        if (!committed) {
          if (sawTerminal) {
            for (const buffered of buffer) {
              outer.push(buffered);
            }
            outer.end(finalMessage);
          } else {
            pushTerminal(outer, finalMessage);
          }
          return;
        }

        if (!sawTerminal) {
          pushTerminal(outer, finalMessage);
        } else {
          outer.end(finalMessage);
        }
        return;
      }
    })();

    return outer;
  };
}

export function unwrapLlmAdapter(llm: LlmAdapter): {
  adapter: LlmAdapter;
  requestPolicy?: Readonly<LlmRequestPolicy>;
} {
  if (llm instanceof ResilientLlmAdapter) {
    return {
      adapter: llm.underlying,
      requestPolicy: llm.requestPolicy,
    };
  }
  return { adapter: llm };
}

/**
 * Prefer a direct `Models.streamSimple` StreamFn for production PiLlmAdapter.
 * Test doubles and non-pi adapters keep the chat↔stream bridge.
 */
export async function tryResolveProductionStream(
  llm: LlmAdapter,
  signal?: AbortSignal,
): Promise<ResolvedProductionStream | null> {
  const { adapter, requestPolicy } = unwrapLlmAdapter(llm);
  if (!(adapter instanceof PiLlmAdapter)) {
    return null;
  }

  await adapter.ensureCredentials(signal);
  if (signal?.aborted) {
    throw new LlmAbortError();
  }

  const models = getSharedPiModels();
  const baseStreamFn: StreamFn = (model, context, options) =>
    models.streamSimple(model, context, options);

  return {
    streamFn: requestPolicy ? createResilientStreamFn(baseStreamFn, requestPolicy) : baseStreamFn,
    model: adapter.model,
    thinkingLevel: adapter.resolveThinkingLevel(),
    useAgentStreamCallbacks: true,
    requestPolicy,
  };
}
