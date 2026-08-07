import type { LlmProtocol } from "../config/schema";

import { endpointIdToPiProvider, getSharedPiCredentialStore } from "./models";

/**
 * Seed pi Models credentials from a resolved Sloppy profile credential.
 * Profiles remain the selection/lease layer; request auth is pi-primary.
 */
export async function syncPiProviderCredential(options: {
  endpointId: string;
  protocol: LlmProtocol;
  apiKey?: string;
  codexAuthPath?: string;
  signal?: AbortSignal;
}): Promise<void> {
  const store = getSharedPiCredentialStore();
  const providerId = endpointIdToPiProvider(options.endpointId, options.protocol);

  if (options.protocol === "openai-codex") {
    // File-backed oauth; readiness is checked at chat time for clearer errors.
    store.useCodexAuthPath(options.codexAuthPath);
    return;
  }

  if (options.apiKey) {
    await store.setApiKey(providerId, options.apiKey, { signal: options.signal });
  }
}
