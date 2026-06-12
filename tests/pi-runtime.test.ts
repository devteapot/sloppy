import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createLlmAdapter } from "../src/llm/factory";
import { PiLlmAdapter } from "../src/pi/adapter";
import { convertAgentMessagesToLlm, injectSlopStateMessages } from "../src/pi/messages";
import {
  endpointIdToPiProvider,
  getSharedPiCredentialStore,
  getSharedPiModels,
  resetSharedPiModelsForTests,
  resolvePiModel,
} from "../src/pi/models";
import { syncPiProviderCredential } from "../src/pi/sync-credentials";

afterEach(() => {
  resetSharedPiModelsForTests();
  delete process.env.SLOPPY_CODEX_AUTH_PATH;
});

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

  test("prefers pi catalog baseUrl for official Codex endpoints", () => {
    const model = resolvePiModel({
      endpointId: "openai-codex",
      protocol: "openai-codex",
      authType: "codex",
      model: "gpt-5.6-luna",
      baseUrl: "https://chatgpt.com/backend-api/codex",
    });
    expect(model.provider).toBe("openai-codex");
    expect(model.baseUrl).toBe("https://chatgpt.com/backend-api");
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

  test("interleaves trail image captions into the ephemeral state message", () => {
    const messages = injectSlopStateMessages(
      [{ role: "user", content: "hello", timestamp: 1 }],
      "<slop-state>tree</slop-state>",
      [
        {
          caption: "image /gallery/img-1 (camera frame, ttl 3):",
          image: { type: "image", mediaType: "image/jpeg", data: "anVuaw==" },
        },
      ],
    );
    expect(messages[1]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "<slop-state>tree</slop-state>" },
        { type: "text", text: "image /gallery/img-1 (camera frame, ttl 3):" },
        { type: "image", data: "anVuaw==", mimeType: "image/jpeg" },
      ],
      timestamp: expect.any(Number),
    });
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

  test("openai-codex resolves Codex CLI auth through the shared pi credential store", async () => {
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

describe("pi credential bridge", () => {
  test("seeds api keys into Models so getAuth succeeds without request overrides", async () => {
    await syncPiProviderCredential({
      endpointId: "anthropic",
      protocol: "anthropic-messages",
      apiKey: "sk-ant-test",
    });

    const models = getSharedPiModels();
    const model = resolvePiModel({
      endpointId: "anthropic",
      protocol: "anthropic-messages",
      authType: "env",
      model: "claude-sonnet-4-6",
      apiKey: "sk-ant-test",
    });
    const auth = await models.getAuth(model);
    expect(auth?.auth.apiKey).toBe("sk-ant-test");
  });

  test("exposes Codex oauth credentials from the CLI auth file to Models", async () => {
    const dir = join(tmpdir(), `sloppy-codex-bridge-${crypto.randomUUID()}`);
    await mkdir(dir, { recursive: true });
    const authPath = join(dir, "auth.json");
    // Minimal unsigned JWT-like payload with exp + chatgpt_account_id claim nest.
    const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({
        exp: Math.floor(Date.now() / 1000) + 3600,
        "https://api.openai.com/auth": { chatgpt_account_id: "acct_test" },
      }),
    ).toString("base64url");
    const access = `${header}.${payload}.sig`;
    await writeFile(
      authPath,
      JSON.stringify({
        tokens: {
          access_token: access,
          refresh_token: "refresh-test",
          account_id: "acct_test",
        },
      }),
    );

    const store = getSharedPiCredentialStore();
    store.useCodexAuthPath(authPath);
    const credential = await store.read("openai-codex");
    expect(credential).toMatchObject({
      type: "oauth",
      access,
      refresh: "refresh-test",
      accountId: "acct_test",
    });

    const models = getSharedPiModels();
    const model = resolvePiModel({
      endpointId: "openai-codex",
      protocol: "openai-codex",
      authType: "codex",
      model: "gpt-5.6-luna",
      codexAuthPath: authPath,
    });
    const auth = await models.getAuth(model);
    expect(auth?.auth.apiKey).toBe(access);
  });
});
