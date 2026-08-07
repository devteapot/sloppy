/// <reference lib="webworker" />

/**
 * Persistent TypeScript/JavaScript REPL worker.
 *
 * One shared node:vm context survives across cells. Host operations go through
 * the frozen `host` binding when the host bridge is enabled.
 */

import vm from "node:vm";

type HostRequestMessage = {
  kind: "host_request";
  requestId: string;
  type: string;
  payload: Record<string, unknown>;
};

type WorkerInbound =
  | { id: string; kind: "execute"; code: string }
  | { id: string; kind: "reset" }
  | { id: string; kind: "inspect"; maxPreviewChars?: number }
  | { id: string; kind: "drop"; name: string }
  | { id: string; kind: "install_module"; name: string; source: string }
  | { id: string; kind: "configure"; hostBridge: boolean }
  | {
      id: string;
      kind: "host_response";
      requestId: string;
      ok: boolean;
      data?: unknown;
      error?: string;
    };

type NamespaceEntry = {
  name: string;
  type: string;
  preview: string;
};

type WorkerOutbound =
  | {
      id: string;
      kind: "execute_result";
      ok: boolean;
      valuePreview?: string;
      stdout: string;
      stderr: string;
      error?: string;
      namespace: NamespaceEntry[];
    }
  | { id: string; kind: "ok"; namespace?: NamespaceEntry[] }
  | { id: string; kind: "error"; error: string }
  | { id: string; kind: "inspect_result"; namespace: NamespaceEntry[]; value?: unknown }
  | HostRequestMessage;

const BUILTIN_KEYS = new Set([
  "console",
  "host",
  "globalThis",
  "global",
  "Buffer",
  "process",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "queueMicrotask",
  "URL",
  "URLSearchParams",
  "TextEncoder",
  "TextDecoder",
  "AbortController",
  "AbortSignal",
  "structuredClone",
  "atob",
  "btoa",
  "performance",
  "crypto",
  "Bun",
  "__modules",
]);

const DEFAULT_PREVIEW_CHARS = 240;

let hostBridgeEnabled = false;
let stdoutBuffer = "";
let stderrBuffer = "";
const pendingHost = new Map<
  string,
  { resolve: (value: unknown) => void; reject: (error: Error) => void }
>();
const installedModules = new Map<string, unknown>();

function post(message: WorkerOutbound): void {
  self.postMessage(message);
}

function previewValue(value: unknown, maxChars = DEFAULT_PREVIEW_CHARS): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value === "string") {
    return value.length <= maxChars
      ? JSON.stringify(value)
      : `${JSON.stringify(value.slice(0, maxChars))}…`;
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (typeof value === "function") {
    return `[Function ${value.name || "anonymous"}]`;
  }
  try {
    const text = JSON.stringify(value, (_key, item) => {
      if (typeof item === "function") return `[Function ${item.name || "anonymous"}]`;
      if (typeof item === "bigint") return item.toString();
      return item;
    });
    if (text === undefined) return Object.prototype.toString.call(value);
    return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`;
  } catch {
    return Object.prototype.toString.call(value);
  }
}

function valueType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "function") return "function";
  return typeof value;
}

function createConsole() {
  const write = (target: "stdout" | "stderr", args: unknown[]) => {
    const line = args
      .map((arg) => (typeof arg === "string" ? arg : previewValue(arg, 1000)))
      .join(" ");
    if (target === "stdout") {
      stdoutBuffer += `${line}\n`;
    } else {
      stderrBuffer += `${line}\n`;
    }
  };
  return {
    log: (...args: unknown[]) => write("stdout", args),
    info: (...args: unknown[]) => write("stdout", args),
    debug: (...args: unknown[]) => write("stdout", args),
    warn: (...args: unknown[]) => write("stderr", args),
    error: (...args: unknown[]) => write("stderr", args),
  };
}

function hostRequest(type: string, payload: Record<string, unknown> = {}): Promise<unknown> {
  if (!hostBridgeEnabled) {
    return Promise.reject(new Error("Host bridge is disabled. Enable plugins.repl.hostBridge."));
  }
  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    pendingHost.set(requestId, { resolve, reject });
    post({ kind: "host_request", requestId, type, payload });
  });
}

function createHostBinding() {
  return Object.freeze({
    query: (path: string, options?: { providerId?: string; depth?: number }) =>
      hostRequest("query", {
        path,
        providerId: options?.providerId,
        depth: options?.depth,
      }),
    spawnAgent: (params: { goal: string; name: string }) =>
      hostRequest("spawnAgent", {
        goal: params.goal,
        name: params.name,
      }),
    sendMessage: (params: { channelId: string; message: string }) =>
      hostRequest("sendMessage", {
        channelId: params.channelId,
        message: params.message,
      }),
  });
}

/**
 * Rewrite top-level declarations so they persist on the shared vm context when
 * cells run inside an async IIFE (needed for top-level await).
 */
function persistDeclarations(code: string): string {
  return code
    .replace(/^(const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/gm, "globalThis.$2 =")
    .replace(/^async\s+function\s+([A-Za-z_$][\w$]*)\s*\(/gm, "globalThis.$1 = async function $1(")
    .replace(/^function\s+([A-Za-z_$][\w$]*)\s*\(/gm, "globalThis.$1 = function $1(")
    .replace(/^class\s+([A-Za-z_$][\w$]*)/gm, "globalThis.$1 = class $1");
}

/** Capture the last expression as the cell completion value (REPL-style). */
function ensureCompletionValue(code: string): string {
  const trimmed = code.trim();
  if (!trimmed) return code;

  const statementPrefix =
    /^(return|throw|const|let|var|if|for|while|switch|try|class|function|async\s+function|import|export|do|debugger|with)\b/;

  const lastSemi = trimmed.lastIndexOf(";");
  const lastNewline = trimmed.lastIndexOf("\n");
  const splitAt = Math.max(lastSemi, lastNewline);

  if (splitAt === -1) {
    if (statementPrefix.test(trimmed) || trimmed.startsWith("{")) {
      return trimmed;
    }
    return `return (${trimmed});`;
  }

  const head = trimmed.slice(0, splitAt + 1);
  const tail = trimmed.slice(splitAt + 1).trim();
  if (!tail) {
    return trimmed;
  }
  if (statementPrefix.test(tail) || tail.startsWith("{")) {
    return trimmed;
  }
  const expression = tail.endsWith(";") ? tail.slice(0, -1) : tail;
  return `${head}\nreturn (${expression});`;
}

function listNamespace(
  context: vm.Context,
  maxPreviewChars = DEFAULT_PREVIEW_CHARS,
): NamespaceEntry[] {
  const entries: NamespaceEntry[] = [];
  for (const name of Object.keys(context as object).sort()) {
    if (BUILTIN_KEYS.has(name) || name.startsWith("__")) continue;
    const value = (context as Record<string, unknown>)[name];
    entries.push({
      name,
      type: valueType(value),
      preview: previewValue(value, maxPreviewChars),
    });
  }
  for (const name of installedModules.keys()) {
    if (entries.some((entry) => entry.name === name)) continue;
    entries.push({
      name,
      type: "module",
      preview: `[skill module ${name}]`,
    });
  }
  return entries;
}

function createContext(): vm.Context {
  const contextObject: Record<string, unknown> = {
    console: createConsole(),
    host: createHostBinding(),
    __modules: installedModules,
  };
  // Expose a few safe globals commonly expected in TS/JS cells.
  contextObject.globalThis = contextObject;
  contextObject.global = contextObject;
  contextObject.URL = URL;
  contextObject.URLSearchParams = URLSearchParams;
  contextObject.TextEncoder = TextEncoder;
  contextObject.TextDecoder = TextDecoder;
  contextObject.AbortController = AbortController;
  contextObject.structuredClone = structuredClone;
  contextObject.setTimeout = setTimeout;
  contextObject.clearTimeout = clearTimeout;
  contextObject.queueMicrotask = queueMicrotask;
  if (typeof Buffer !== "undefined") {
    contextObject.Buffer = Buffer;
  }
  return vm.createContext(contextObject);
}

let context = createContext();

async function executeCell(code: string): Promise<unknown> {
  const transformed = ensureCompletionValue(persistDeclarations(code));
  const wrapped = `(async () => {\n${transformed}\n})()`;
  return await vm.runInContext(wrapped, context, {
    displayErrors: true,
  });
}

async function installModule(name: string, source: string): Promise<void> {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`Invalid module name '${name}'. Use a JS identifier.`);
  }
  const moduleContext = vm.createContext({
    module: { exports: {} as Record<string, unknown> },
    exports: {} as Record<string, unknown>,
    console: createConsole(),
  });
  (moduleContext as { exports: Record<string, unknown> }).exports = (
    moduleContext as { module: { exports: Record<string, unknown> } }
  ).module.exports;
  vm.runInContext(source, moduleContext, { displayErrors: true });
  const exported = (moduleContext as { module: { exports: unknown } }).module.exports;
  installedModules.set(name, exported);
  (context as Record<string, unknown>)[name] = exported;
}

self.onmessage = async (event: MessageEvent<WorkerInbound>) => {
  const message = event.data;
  try {
    switch (message.kind) {
      case "configure": {
        hostBridgeEnabled = message.hostBridge;
        post({ id: message.id, kind: "ok" });
        return;
      }
      case "host_response": {
        const pending = pendingHost.get(message.requestId);
        if (!pending) return;
        pendingHost.delete(message.requestId);
        if (message.ok) {
          pending.resolve(message.data);
        } else {
          pending.reject(new Error(message.error ?? "Host request failed."));
        }
        return;
      }
      case "reset": {
        for (const pending of pendingHost.values()) {
          pending.reject(new Error("REPL reset."));
        }
        pendingHost.clear();
        installedModules.clear();
        stdoutBuffer = "";
        stderrBuffer = "";
        context = createContext();
        post({ id: message.id, kind: "ok", namespace: [] });
        return;
      }
      case "inspect": {
        post({
          id: message.id,
          kind: "inspect_result",
          namespace: listNamespace(context, message.maxPreviewChars),
        });
        return;
      }
      case "drop": {
        if (BUILTIN_KEYS.has(message.name)) {
          throw new Error(`Cannot drop builtin binding '${message.name}'.`);
        }
        delete (context as Record<string, unknown>)[message.name];
        installedModules.delete(message.name);
        post({
          id: message.id,
          kind: "ok",
          namespace: listNamespace(context),
        });
        return;
      }
      case "install_module": {
        await installModule(message.name, message.source);
        post({
          id: message.id,
          kind: "ok",
          namespace: listNamespace(context),
        });
        return;
      }
      case "execute": {
        stdoutBuffer = "";
        stderrBuffer = "";
        try {
          const value = await executeCell(message.code);
          post({
            id: message.id,
            kind: "execute_result",
            ok: true,
            valuePreview: previewValue(value),
            stdout: stdoutBuffer,
            stderr: stderrBuffer,
            namespace: listNamespace(context),
          });
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error));
          post({
            id: message.id,
            kind: "execute_result",
            ok: false,
            stdout: stdoutBuffer,
            stderr: stderrBuffer,
            error: err.message,
            namespace: listNamespace(context),
          });
        }
        return;
      }
      default: {
        const unknown = message as { id: string };
        post({ id: unknown.id, kind: "error", error: "Unknown worker message." });
      }
    }
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    post({ id: message.id, kind: "error", error: err.message });
  }
};
