import { createModels, type Model, type Models, type Provider } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import type { LlmProtocol } from "../config/schema";
import type { LlmAdapterConfig } from "../llm/adapter-config";

import { SloppyPiCredentialStore } from "./credential-store";

const ZERO_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

let sharedModels: Models | null = null;
let sharedCredentialStore: SloppyPiCredentialStore | null = null;

function builtInProviders(): Provider[] {
  return [
    anthropicProvider(),
    openaiProvider(),
    googleProvider(),
    openrouterProvider(),
    xaiProvider(),
    openaiCodexProvider(),
  ];
}

/** Shared pi credential store fed by Sloppy profile / Codex CLI auth. */
export function getSharedPiCredentialStore(): SloppyPiCredentialStore {
  if (!sharedCredentialStore) {
    sharedCredentialStore = new SloppyPiCredentialStore();
  }
  return sharedCredentialStore;
}

/** Shared pi Models registry with first-party providers registered once. */
export function getSharedPiModels(): Models {
  if (sharedModels) {
    return sharedModels;
  }
  const models = createModels({ credentials: getSharedPiCredentialStore() });
  for (const provider of builtInProviders()) {
    models.setProvider(provider);
  }
  sharedModels = models;
  return models;
}

/** Test helper: drop shared Models/credential state between cases. */
export function resetSharedPiModelsForTests(): void {
  sharedModels = null;
  sharedCredentialStore = null;
}

export function protocolToPiApi(protocol: LlmProtocol): Model<string>["api"] {
  switch (protocol) {
    case "anthropic-messages":
      return "anthropic-messages";
    case "openai-chat":
      return "openai-completions";
    case "openai-responses":
      return "openai-responses";
    case "openai-codex":
      return "openai-codex-responses";
    case "gemini":
      return "google-generative-ai";
  }
}

/**
 * Map a Sloppy endpoint onto a registered pi provider id.
 * Custom/local routers reuse the protocol's canonical provider and override baseUrl.
 */
export function endpointIdToPiProvider(endpointId: string, protocol: LlmProtocol): string {
  if (protocol === "openai-codex") {
    return "openai-codex";
  }
  if (protocol === "gemini") {
    return "google";
  }
  if (protocol === "anthropic-messages") {
    return "anthropic";
  }
  if (endpointId === "xai" || endpointId === "grok") {
    return "xai";
  }
  if (endpointId === "openrouter") {
    return "openrouter";
  }
  // openai-chat / openai-responses for openai, ollama, and arbitrary compatible routers
  return "openai";
}

function defaultBaseUrl(protocol: LlmProtocol, endpointId: string): string {
  switch (protocol) {
    case "anthropic-messages":
      return "https://api.anthropic.com";
    case "gemini":
      return "https://generativelanguage.googleapis.com";
    case "openai-codex":
      return "https://chatgpt.com/backend-api";
    case "openai-responses":
    case "openai-chat":
      if (endpointId === "openrouter") {
        return "https://openrouter.ai/api/v1";
      }
      if (endpointId === "xai" || endpointId === "grok") {
        return "https://api.x.ai/v1";
      }
      if (endpointId === "ollama") {
        return "http://localhost:11434/v1";
      }
      return "https://api.openai.com/v1";
  }
}

function isOfficialCodexBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return true;
  const normalized = baseUrl.replace(/\/+$/, "");
  return (
    normalized === "https://chatgpt.com/backend-api" ||
    normalized === "https://chatgpt.com/backend-api/codex"
  );
}

/**
 * Resolve a pi Model for a Sloppy LLM adapter config.
 * Prefers catalog entries from registered providers; falls back to an explicit
 * Model constructed from endpoint overrides (local/custom routers).
 */
export function resolvePiModel(config: LlmAdapterConfig): Model<string> {
  const models = getSharedPiModels();
  const providerId = endpointIdToPiProvider(config.endpointId, config.protocol);
  const catalogModel = models.getModel(providerId, config.model);
  const api = protocolToPiApi(config.protocol);

  // Prefer pi catalog entries when Sloppy only restates the official Codex URL.
  if (
    catalogModel &&
    catalogModel.api === api &&
    (config.protocol !== "openai-codex"
      ? !config.baseUrl || config.baseUrl === catalogModel.baseUrl
      : isOfficialCodexBaseUrl(config.baseUrl))
  ) {
    return {
      ...catalogModel,
      headers: {
        ...(catalogModel.headers ?? {}),
        ...(config.headers ?? {}),
      },
    } as Model<string>;
  }

  const baseUrl =
    config.protocol === "openai-codex" && isOfficialCodexBaseUrl(config.baseUrl)
      ? (catalogModel?.baseUrl ?? defaultBaseUrl(config.protocol, config.endpointId))
      : (config.baseUrl ??
        catalogModel?.baseUrl ??
        defaultBaseUrl(config.protocol, config.endpointId));

  const contextWindow = catalogModel?.contextWindow ?? 128_000;
  const maxTokens = config.maxOutputTokens ?? catalogModel?.maxTokens ?? 16_384;

  const model = {
    ...(catalogModel ?? {}),
    id: config.model,
    name: catalogModel?.name ?? config.model,
    api,
    provider: providerId,
    baseUrl,
    reasoning: catalogModel?.reasoning ?? Boolean(config.thinking?.enabled),
    input: catalogModel?.input ?? ["text"],
    cost: catalogModel?.cost ?? { ...ZERO_COST },
    contextWindow,
    maxTokens,
    headers: {
      ...(catalogModel?.headers ?? {}),
      ...(config.headers ?? {}),
    },
  } as Model<string>;

  if (api === "openai-completions" && config.compat) {
    const thinkingFormat =
      config.compat.thinkingFormat === "none"
        ? undefined
        : config.compat.thinkingFormat === "ollama"
          ? "openai"
          : config.compat.thinkingFormat;
    (model as { compat?: Record<string, unknown> }).compat = {
      supportsDeveloperRole: config.compat.supportsDeveloperRole,
      supportsReasoningEffort: config.compat.supportsReasoningEffort,
      maxTokensField: config.compat.maxTokensField,
      ...(thinkingFormat ? { thinkingFormat } : {}),
    };
  }

  return model;
}

/** Placeholder model used when bridging mock LlmAdapters that are not pi-backed. */
export function createBridgePlaceholderModel(options?: {
  id?: string;
  provider?: string;
  contextWindow?: number;
  maxTokens?: number;
}): Model<string> {
  return {
    id: options?.id ?? "sloppy-bridge",
    name: options?.id ?? "Sloppy bridge model",
    api: "openai-completions",
    provider: options?.provider ?? "sloppy-bridge",
    baseUrl: "http://127.0.0.1",
    reasoning: false,
    input: ["text", "image"],
    cost: { ...ZERO_COST },
    contextWindow: options?.contextWindow ?? 128_000,
    maxTokens: options?.maxTokens ?? 16_384,
  };
}
