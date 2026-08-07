export type { CodexAuthStatus, CodexCredentials, FetchLike } from "./openai-codex-auth";
export { getCodexAuthStatus, resolveCodexCredentials } from "./openai-codex-auth";

export const DEFAULT_CODEX_BASE_URL = "https://chatgpt.com/backend-api";

const ALLOWED_CODEX_PATHS = new Set(["/backend-api", "/backend-api/codex"]);

export function validateOpenAICodexBaseUrl(baseUrl?: string): string | undefined {
  if (!baseUrl) {
    return undefined;
  }
  try {
    const candidate = new URL(baseUrl);
    const normalizedPath = candidate.pathname.replace(/\/+$/, "") || "/";
    if (
      candidate.origin !== "https://chatgpt.com" ||
      !ALLOWED_CODEX_PATHS.has(normalizedPath) ||
      candidate.username ||
      candidate.password ||
      candidate.search ||
      candidate.hash
    ) {
      return "OpenAI Codex subscription auth may only be sent to https://chatgpt.com/backend-api.";
    }
    return undefined;
  } catch {
    return "OpenAI Codex subscription auth requires a valid official Codex base URL.";
  }
}
