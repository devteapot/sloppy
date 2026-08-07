import { describe, expect, test } from "bun:test";

import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

import { ResilientLlmAdapter } from "../src/llm/resilience";
import type { LlmAdapter } from "../src/llm/types";
import { createResilientStreamFn, unwrapLlmAdapter } from "../src/pi/production-stream";

function mockAdapter(chat: LlmAdapter["chat"]): LlmAdapter {
  return {
    chat,
    runtimeDescriptor: {
      endpointId: "mock",
      protocol: "openai-responses",
      model: "mock",
      maxOutputTokens: 1024,
      capabilities: { tools: true, images: false },
      ownsToolLoop: false,
    },
  };
}

describe("production stream resilience unwrap", () => {
  test("unwrapLlmAdapter exposes the inner adapter and policy", () => {
    const inner = mockAdapter(async () => ({
      content: [{ type: "text", text: "ok" }],
      stopReason: "end_turn",
      usage: {},
    }));
    const resilient = new ResilientLlmAdapter(inner, {
      timeoutMs: 5_000,
      maxRetries: 1,
      baseRetryDelayMs: 1,
      maxRetryDelayMs: 10,
    });

    const unwrapped = unwrapLlmAdapter(resilient);
    expect(unwrapped.adapter).toBe(inner);
    expect(unwrapped.requestPolicy?.maxRetries).toBe(1);
  });
});

describe("createResilientStreamFn", () => {
  test("retries a clean retryable error before any content", async () => {
    let attempts = 0;
    const base = () => {
      attempts += 1;
      const stream = createAssistantMessageEventStream();
      void (async () => {
        const message = {
          role: "assistant" as const,
          content: [{ type: "text" as const, text: "" }],
          api: "openai-responses" as const,
          provider: "mock",
          model: "mock",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: attempts === 1 ? ("error" as const) : ("stop" as const),
          errorMessage: attempts === 1 ? "503 Service Unavailable" : undefined,
          timestamp: Date.now(),
        };
        stream.push({ type: "start", partial: message });
        if (attempts === 1) {
          stream.push({ type: "error", reason: "error", error: message });
        } else {
          stream.push({ type: "done", reason: "stop", message });
        }
        stream.end(message);
      })();
      return stream;
    };

    const resilient = createResilientStreamFn(base, {
      timeoutMs: 30_000,
      maxRetries: 2,
      baseRetryDelayMs: 1,
      maxRetryDelayMs: 5,
    });

    const placeholderModel = {
      id: "mock",
      name: "mock",
      api: "openai-responses",
      provider: "mock",
      baseUrl: "https://example.test",
      reasoning: false,
      input: ["text"] as Array<"text" | "image">,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 1024,
    };

    const stream = await resilient(placeholderModel as never, { messages: [] }, {});
    const result = await stream.result();
    expect(attempts).toBe(2);
    expect(result.stopReason).toBe("stop");
  });
});
