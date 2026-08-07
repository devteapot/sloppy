import { isSensitiveLlmHeaderName, type LlmProtocol } from "../config/schema";
import { PiLlmAdapter } from "../pi/adapter";
import { type LlmAdapterConfig } from "./adapter-config";
import { validateOpenAICodexBaseUrl } from "./openai-codex";
import type { LlmAdapter } from "./types";

export type { LlmAdapterConfig } from "./adapter-config";
export { resolveEnforcedMaxOutputTokens } from "./adapter-config";
export { getLlmRuntimeDescriptor, resolveLlmMaxTokens } from "./types";

function requireApiKey(config: LlmAdapterConfig): string {
  const apiKey = config.apiKey;
  if (!apiKey) {
    if (config.authHint) {
      throw new Error(`No API key was resolved for ${config.endpointId}. ${config.authHint}`);
    }

    throw new Error(
      `No API key was resolved for ${config.endpointId}. Store a key in the app or choose another profile before starting a model turn.`,
    );
  }

  return apiKey;
}

function apiKeyOrLocal(config: LlmAdapterConfig): string {
  return config.authType === "none" ? (config.apiKey ?? "local") : requireApiKey(config);
}

function apiKeyUnlessNoAuth(config: LlmAdapterConfig): string | undefined {
  return config.authType === "none" ? config.apiKey : requireApiKey(config);
}

export interface LlmProtocolDriver {
  validate(config: LlmAdapterConfig): string | undefined;
  create(config: LlmAdapterConfig): LlmAdapter;
}

function validateNonCodexAuth(config: LlmAdapterConfig): string | undefined {
  return config.authType === "codex"
    ? `LLM endpoint '${config.endpointId}' uses Codex auth with protocol '${config.protocol}'. Codex auth is only valid with openai-codex.`
    : undefined;
}

function validateEndpointTransport(config: LlmAdapterConfig): string | undefined {
  if (!config.baseUrl) {
    return undefined;
  }

  let url: URL;
  try {
    url = new URL(config.baseUrl);
  } catch {
    return `LLM endpoint '${config.endpointId}' has an invalid base URL.`;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return `LLM endpoint '${config.endpointId}' base URL must use http or https.`;
  }
  if (url.username || url.password || url.search || url.hash) {
    return `LLM endpoint '${config.endpointId}' base URL must not contain credentials, query parameters, or a fragment.`;
  }

  const credentialBearing =
    config.authType !== "none" ||
    config.apiKey !== undefined ||
    config.hasSecretHeaders === true ||
    Object.keys(config.headers ?? {}).some(isSensitiveLlmHeaderName);
  if (credentialBearing && url.protocol !== "https:") {
    return `LLM endpoint '${config.endpointId}' must use https when credentials or secret headers are configured.`;
  }
  return undefined;
}

function resolveApiKey(config: LlmAdapterConfig): string | undefined {
  switch (config.protocol) {
    case "openai-codex":
      return undefined;
    case "openai-chat":
    case "openai-responses":
      return apiKeyUnlessNoAuth(config) ?? (config.authType === "none" ? "local" : undefined);
    case "anthropic-messages":
    case "gemini":
      return apiKeyOrLocal(config);
  }
}

const protocolDrivers = {
  "anthropic-messages": {
    validate: validateNonCodexAuth,
    create: (config) =>
      new PiLlmAdapter({
        ...config,
        apiKey: resolveApiKey(config),
      }),
  },
  "openai-chat": {
    validate: validateNonCodexAuth,
    create: (config) =>
      new PiLlmAdapter({
        ...config,
        apiKey: resolveApiKey(config),
      }),
  },
  "openai-responses": {
    validate: validateNonCodexAuth,
    create: (config) =>
      new PiLlmAdapter({
        ...config,
        apiKey: resolveApiKey(config),
      }),
  },
  "openai-codex": {
    validate: (config) => {
      if (config.authType !== "codex") {
        return `LLM endpoint '${config.endpointId}' uses protocol openai-codex, which requires auth.type=codex.`;
      }
      if (config.headers && Object.keys(config.headers).length > 0) {
        return `LLM endpoint '${config.endpointId}' configures custom headers, but protocol 'openai-codex' owns its authentication headers.`;
      }
      const invalidBaseUrl = validateOpenAICodexBaseUrl(config.baseUrl);
      if (invalidBaseUrl) {
        return `LLM endpoint '${config.endpointId}' is unsafe: ${invalidBaseUrl}`;
      }
      return undefined;
    },
    create: (config) => new PiLlmAdapter(config),
  },
  gemini: {
    validate: validateNonCodexAuth,
    create: (config) =>
      new PiLlmAdapter({
        ...config,
        apiKey: resolveApiKey(config),
      }),
  },
} satisfies Record<LlmProtocol, LlmProtocolDriver>;

export function validateLlmAdapterConfig(config: LlmAdapterConfig): string | undefined {
  return validateEndpointTransport(config) ?? protocolDrivers[config.protocol].validate(config);
}

export function createLlmAdapter(config: LlmAdapterConfig): LlmAdapter {
  const invalidReason = validateLlmAdapterConfig(config);
  if (invalidReason) {
    throw new Error(invalidReason);
  }

  return protocolDrivers[config.protocol].create(config);
}
