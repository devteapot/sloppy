import { describe, expect, test } from "bun:test";

import { createLlmAdapter } from "../src/llm/factory";
import { PiLlmAdapter } from "../src/pi/adapter";
import { convertAgentMessagesToLlm, injectSlopStateMessages } from "../src/pi/messages";
import { endpointIdToPiProvider, resolvePiModel } from "../src/pi/models";

describe("pi model resolution", () => {
  test("maps protocols onto registered pi providers", () => {
    expect(endpointIdToPiProvider("anthropic", "anthropic-messages")).toBe("anthropic");
    expect(endpointIdToPiProvider("gemini", "gemini")).toBe("google");
    expect(endpointIdToPiProvider("ollama", "openai-chat")).toBe("openai");
    expect(endpointIdToPiProvider("xai", "openai-responses")).toBe("xai");
    expect(endpointIdToPiProvider("openai-codex", "openai-codex")).toBe("openai-codex");
  });

  test("builds an explicit model for local OpenAI-compatible endpoints", () => {
    const model = resolvePiModel({
      endpointId: "ollama",
      protocol: "openai-chat",
      authType: "none",
      model: "llama3.2",
      baseUrl: "http://localhost:11434/v1",
    });

    expect(model.provider).toBe("openai");
    expect(model.api).toBe("openai-completions");
    expect(model.baseUrl).toBe("http://localhost:11434/v1");
    expect(model.id).toBe("llama3.2");
  });
});

describe("pi message helpers", () => {
  test("injects ephemeral slop-state without dropping prior messages", () => {
    const messages = injectSlopStateMessages(
      [{ role: "user", content: "hello", timestamp: 1 }],
      "<slop-state>tree</slop-state>",
    );
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      role: "user",
      content: "<slop-state>tree</slop-state>",
    });
    expect(convertAgentMessagesToLlm(messages)).toHaveLength(2);
  });
});

describe("PiLlmAdapter factory", () => {
  test("createLlmAdapter returns PiLlmAdapter for Anthropic", () => {
    const adapter = createLlmAdapter({
      endpointId: "anthropic",
      protocol: "anthropic-messages",
      authType: "env",
      model: "claude-sonnet-4-6",
      apiKey: "test-key",
    });
    expect(adapter).toBeInstanceOf(PiLlmAdapter);
    expect(adapter.runtimeDescriptor?.protocol).toBe("anthropic-messages");
  });

  test("openai-codex resolves Codex CLI auth instead of pi's empty oauth store", async () => {
    const adapter = createLlmAdapter({
      endpointId: "openai-codex",
      protocol: "openai-codex",
      authType: "codex",
      model: "gpt-5.6-luna",
      codexAuthPath: "/tmp/sloppy-missing-codex-auth.json",
    });
    expect(adapter).toBeInstanceOf(PiLlmAdapter);

    await expect(
      adapter.chat({
        system: "test",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        maxTokens: 128,
      }),
    ).rejects.toThrow(/No Codex auth file found|Codex auth/);
  });
});
