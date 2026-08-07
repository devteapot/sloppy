import { describe, expect, test } from "bun:test";

import {
  DEFAULT_LLM_ENDPOINTS,
  lookupPiModelLimits,
  mergeLlmEndpoints,
  resolveEndpointModelMetadata,
} from "../src/llm/catalog";

describe("default LLM endpoint catalog", () => {
  test("ships endpoint metadata aligned with pi-ai catalogs", () => {
    expect(DEFAULT_LLM_ENDPOINTS.openai?.protocol).toBe("openai-responses");
    expect(DEFAULT_LLM_ENDPOINTS.openai?.models["gpt-5.4"]?.contextWindowTokens).toBe(272_000);
    expect(DEFAULT_LLM_ENDPOINTS.anthropic?.defaultModel).toBe("claude-sonnet-4-6");
    expect(DEFAULT_LLM_ENDPOINTS.xai).toMatchObject({
      protocol: "openai-responses",
      baseUrl: "https://api.x.ai/v1",
      auth: { type: "env", env: "XAI_API_KEY" },
      defaultModel: "grok-4.5",
    });
    expect(DEFAULT_LLM_ENDPOINTS.xai?.models["grok-4.5"]).toMatchObject({
      contextWindowTokens: 500_000,
      capabilities: { tools: true, images: true },
    });
    expect(DEFAULT_LLM_ENDPOINTS.openrouter?.models["openai/gpt-5.4"]?.contextWindowTokens).toBe(
      1_050_000,
    );
    expect(DEFAULT_LLM_ENDPOINTS.ollama?.baseUrl).toBe("http://localhost:11434/v1");
  });

  test("ships the GPT-5.6 family for native Codex subscription profiles", () => {
    const endpoint = DEFAULT_LLM_ENDPOINTS["openai-codex"];

    expect(endpoint?.defaultModel).toBe("gpt-5.6-sol");
    for (const model of ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"]) {
      expect(endpoint?.models[model]).toMatchObject({
        contextWindowTokens: 272_000,
        maxOutputTokens: 128_000,
        capabilities: { tools: true, images: true },
      });
    }
    expect(endpoint?.models["gpt-5.5"]).toBeDefined();
  });

  test("resolves live pi catalog limits when Sloppy omits windows", () => {
    const pi = lookupPiModelLimits("anthropic", "anthropic-messages", "claude-sonnet-4-6");
    expect(pi?.contextWindowTokens).toBe(1_000_000);
    expect(pi?.maxOutputTokens).toBe(128_000);

    const merged = resolveEndpointModelMetadata(
      {
        protocol: "anthropic-messages",
        models: {
          "claude-sonnet-4-6": {
            capabilities: { tools: true, images: true },
          },
        },
      },
      "claude-sonnet-4-6",
      "anthropic",
    );
    expect(merged?.contextWindowTokens).toBe(1_000_000);
  });

  test("merges custom endpoint model metadata over built-ins", () => {
    const endpoints = mergeLlmEndpoints({
      openai: {
        protocol: "openai-chat",
        auth: { type: "env", env: "CUSTOM_OPENAI_KEY" },
        models: {
          "gpt-5.4": {
            contextWindowTokens: 123,
          },
          "local/test": {
            contextWindowTokens: 456,
          },
        },
      },
    });

    expect(endpoints.openai?.auth).toEqual({ type: "env", env: "CUSTOM_OPENAI_KEY" });
    expect(endpoints.openai?.models["gpt-5.4"]?.contextWindowTokens).toBe(123);
    expect(endpoints.openai?.models["gpt-5.4"]?.capabilities?.tools).toBe(true);
    expect(endpoints.openai?.models["local/test"]?.contextWindowTokens).toBe(456);
  });
});
