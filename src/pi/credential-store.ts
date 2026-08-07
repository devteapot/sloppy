import type {
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
  OAuthCredential,
} from "@earendil-works/pi-ai";

import {
  type CodexCredentials,
  getCodexAuthStatus,
  resolveCodexCredentials,
} from "../llm/openai-codex-auth";
import { persistCodexOAuthCredential, readCodexOAuthCredential } from "./codex-oauth";

/**
 * pi CredentialStore backed by Sloppy-resolved secrets.
 *
 * - `openai-codex` reads/writes the Codex CLI `~/.codex/auth.json` oauth shape
 * - other providers keep api_key credentials seeded from Sloppy profile resolution
 *
 * This lets every provider (including Codex) authenticate through
 * `Models.streamSimple` / `Models.getAuth` instead of raw API bypasses.
 */
export class SloppyPiCredentialStore implements CredentialStore {
  private readonly memory = new Map<string, Credential>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private codexAuthPath?: string;

  useCodexAuthPath(authPath?: string): void {
    this.codexAuthPath = authPath;
  }

  async setApiKey(providerId: string, key: string, options?: AuthOperationOptions): Promise<void> {
    await this.modify(providerId, async () => ({ type: "api_key", key }), options);
  }

  async clearApiKey(providerId: string, options?: AuthOperationOptions): Promise<void> {
    if (providerId === "openai-codex") {
      return;
    }
    await this.delete(providerId, options);
  }

  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    if (providerId === "openai-codex") {
      return readCodexOAuthCredential(this.codexAuthPath);
    }
    return this.memory.get(providerId);
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    const items: CredentialInfo[] = [...this.memory.entries()].map(([providerId, credential]) => ({
      providerId,
      type: credential.type,
    }));
    const codex = await readCodexOAuthCredential(this.codexAuthPath);
    if (codex) {
      items.push({ providerId: "openai-codex", type: "oauth" });
    }
    return items;
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    return this.enqueue(
      providerId,
      async () => {
        const current =
          providerId === "openai-codex"
            ? await readCodexOAuthCredential(this.codexAuthPath)
            : this.memory.get(providerId);
        const next = await fn(current);
        options?.signal?.throwIfAborted();
        if (next === undefined) {
          return current;
        }
        if (providerId === "openai-codex") {
          if (next.type !== "oauth") {
            throw new Error("openai-codex credentials must be oauth.");
          }
          await persistCodexOAuthCredential(next, this.codexAuthPath, options?.signal);
          return next;
        }
        this.memory.set(providerId, next);
        return next;
      },
      options,
    );
  }

  delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    return this.enqueue(
      providerId,
      async () => {
        if (providerId === "openai-codex") {
          // Keep the Codex CLI auth file; Sloppy/pi logout should not erase `codex login`.
          return;
        }
        this.memory.delete(providerId);
      },
      options,
    );
  }

  /**
   * Ensure Codex CLI credentials are present and fresh enough for Models.getAuth.
   * Surfaces Sloppy's clearer auth-file errors before pi's generic "not configured".
   */
  async ensureCodexReady(options?: { signal?: AbortSignal }): Promise<CodexCredentials> {
    const status = await getCodexAuthStatus({ authPath: this.codexAuthPath });
    if (!status.available) {
      throw new Error(status.reason ?? `Codex auth is unavailable at ${status.authPath}.`);
    }
    return resolveCodexCredentials({
      authPath: this.codexAuthPath,
      signal: options?.signal,
    });
  }

  private enqueue<T>(
    providerId: string,
    task: () => Promise<T>,
    options?: AuthOperationOptions,
  ): Promise<T> {
    const signal = options?.signal;
    const previous = this.chains.get(providerId) ?? Promise.resolve();
    const queued = (async () => {
      await previous.catch(() => undefined);
      signal?.throwIfAborted();
      return task();
    })();
    const tail = queued.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(providerId, tail);
    void tail.then(() => {
      if (this.chains.get(providerId) === tail) {
        this.chains.delete(providerId);
      }
    });
    if (!signal) {
      return queued;
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        const error = new Error("Credential store operation aborted.");
        error.name = "AbortError";
        reject(error);
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      queued.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }
}

export type { OAuthCredential };
