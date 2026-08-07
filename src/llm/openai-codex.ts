export type { CodexAuthStatus, CodexCredentials, FetchLike } from "./openai-codex-auth";
export { getCodexAuthStatus, resolveCodexCredentials } from "./openai-codex-auth";

export const DEFAULT_CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";

export function validateOpenAICodexBaseUrl(baseUrl?: string): string | undefined {
  if (!baseUrl) {
    return undefined;
  }
  try {
    const candidate = new URL(baseUrl);
    const normalizedPath = candidate.pathname.replace(/\/+$/, "");
    if (
      candidate.origin !== "https://chatgpt.com" ||
      normalizedPath !== "/backend-api/codex" ||
      candidate.username ||
      candidate.password ||
      candidate.search ||
      candidate.hash
    ) {
      return "OpenAI Codex subscription auth may only be sent to https://chatgpt.com/backend-api/codex.";
    }
    return undefined;
  } catch {
    return "OpenAI Codex subscription auth requires a valid official Codex base URL.";
  }
}
