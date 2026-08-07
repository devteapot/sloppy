import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { OAuthCredential } from "@earendil-works/pi-ai";

type CodexAuthFile = {
  auth_mode?: string;
  OPENAI_API_KEY?: unknown;
  tokens?: {
    id_token?: string;
    access_token?: string;
    refresh_token?: string;
    account_id?: string;
  };
  last_refresh?: string;
};

function codexAuthPath(override?: string): string {
  if (override?.trim()) {
    return resolve(override.trim());
  }
  const envOverride = process.env.SLOPPY_CODEX_AUTH_PATH?.trim();
  if (envOverride) {
    return resolve(envOverride);
  }
  const home = process.env.HOME;
  return resolve(home ? `${home}/.codex/auth.json` : ".codex/auth.json");
}

function jwtPayload(token: string): Record<string, unknown> | null {
  const [, payload] = token.split(".");
  if (!payload) return null;
  try {
    const normalized = payload.replaceAll("-", "+").replaceAll("_", "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    return JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function tokenExpiryMs(token: string): number | undefined {
  const exp = jwtPayload(token)?.exp;
  return typeof exp === "number" ? exp * 1000 : undefined;
}

function tokenAccountId(token: string): string | undefined {
  const payload = jwtPayload(token);
  const direct = payload?.chatgpt_account_id;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  for (const value of Object.values(payload ?? {})) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const accountId = (value as { chatgpt_account_id?: unknown }).chatgpt_account_id;
    if (typeof accountId === "string" && accountId.trim()) return accountId.trim();
  }
  return undefined;
}

async function readAuthFile(authPath: string): Promise<CodexAuthFile | null> {
  try {
    return JSON.parse(await readFile(authPath, "utf8")) as CodexAuthFile;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export async function readCodexOAuthCredential(
  authPathOverride?: string,
): Promise<OAuthCredential | undefined> {
  const authPath = codexAuthPath(authPathOverride);
  const auth = await readAuthFile(authPath);
  const access = auth?.tokens?.access_token?.trim();
  if (!access) {
    return undefined;
  }
  const refresh = auth?.tokens?.refresh_token?.trim();
  if (!refresh) {
    return undefined;
  }
  const accountId = auth?.tokens?.account_id?.trim() || tokenAccountId(access);
  if (!accountId) {
    return undefined;
  }
  return {
    type: "oauth",
    access,
    refresh,
    expires: tokenExpiryMs(access) ?? Date.now() + 60_000,
    accountId,
  };
}

export async function persistCodexOAuthCredential(
  credential: OAuthCredential,
  authPathOverride?: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const authPath = codexAuthPath(authPathOverride);
  const existing = (await readAuthFile(authPath)) ?? {};
  const accountId =
    (typeof credential.accountId === "string" && credential.accountId.trim()) ||
    tokenAccountId(credential.access) ||
    existing.tokens?.account_id;
  const next: CodexAuthFile = {
    ...existing,
    tokens: {
      ...existing.tokens,
      access_token: credential.access,
      refresh_token: credential.refresh || existing.tokens?.refresh_token,
      account_id: accountId,
    },
    last_refresh: new Date().toISOString(),
  };
  signal?.throwIfAborted();
  await mkdir(dirname(authPath), { recursive: true });
  signal?.throwIfAborted();
  const tempPath = `${authPath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  let renamed = false;
  let failed = false;
  let failure: unknown;
  try {
    signal?.throwIfAborted();
    await writeFile(tempPath, `${JSON.stringify(next, null, 2)}\n`, {
      mode: 0o600,
      signal,
    });
    signal?.throwIfAborted();
    await rename(tempPath, authPath);
    renamed = true;
  } catch (error) {
    failed = true;
    failure = error;
  }
  if (!renamed) {
    try {
      await unlink(tempPath);
    } catch (cleanupError) {
      if (
        !(
          cleanupError &&
          typeof cleanupError === "object" &&
          "code" in cleanupError &&
          cleanupError.code === "ENOENT"
        )
      ) {
        throw new AggregateError(
          failed ? [failure, cleanupError] : [cleanupError],
          `Failed to remove temporary Codex auth file ${tempPath}.`,
        );
      }
    }
  }
  if (failed) {
    throw failure;
  }
}
