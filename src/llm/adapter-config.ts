import type {
  LlmEndpointAuthConfig,
  LlmEndpointModelCapabilitiesConfig,
  LlmEndpointModelCompatConfig,
  LlmProtocol,
  LlmReasoningEffort,
} from "../config/schema";
import type { EffectiveThinkingConfig } from "./thinking";

export type LlmAdapterConfig = {
  endpointId: string;
  protocol: LlmProtocol;
  authType: LlmEndpointAuthConfig["type"];
  model: string;
  reasoningEffort?: LlmReasoningEffort;
  thinking?: EffectiveThinkingConfig;
  apiKey?: string;
  authHint?: string;
  /** Override path to the Codex CLI auth store (`~/.codex/auth.json` by default). */
  codexAuthPath?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  hasSecretHeaders?: boolean;
  maxOutputTokens?: number;
  capabilities?: LlmEndpointModelCapabilitiesConfig;
  compat?: LlmEndpointModelCompatConfig;
};

export function resolveEnforcedMaxOutputTokens(
  protocol: LlmProtocol,
  configuredMaxOutputTokens: number | undefined,
): number | undefined {
  // The Codex subscription Responses endpoint owns its output ceiling and does
  // not accept the public Responses API's max_output_tokens request field.
  return protocol === "openai-codex" ? undefined : configuredMaxOutputTokens;
}
