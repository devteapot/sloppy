import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { SlopConsumer } from "@slop-ai/consumer/browser";

import { InProcessTransport } from "../src/providers/in-process";
import { AcpSessionAgent } from "../src/runtime/acp";
import { AgentSessionProvider } from "../src/session/provider";
import { SessionRuntime } from "../src/session/runtime";
import { createTestConfig } from "./helpers/config";

const TEST_CONFIG = createTestConfig();

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeAcpAgent(): string {
  const dir = mkdtempSync(join(tmpdir(), "sloppy-acp-test-"));
  tempDirs.push(dir);
  const scriptPath = join(dir, "fake-agent.mjs");
  const sdkUrl = pathToFileURL(
    join(process.cwd(), "node_modules", "@agentclientprotocol", "sdk", "dist", "acp.js"),
  ).href;
  writeFileSync(
    scriptPath,
    `
import * as acp from ${JSON.stringify(sdkUrl)};
import { Readable, Writable } from "node:stream";

class FakeAgent {
  constructor(connection) {
    this.connection = connection;
    this.controllers = new Map();
  }

  async initialize() {
    await this.connection.extNotification("_x.ai/mcp/servers_updated", { servers: [] });
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: false,
      },
    };
  }

  async newSession() {
    const sessionId = "fake-session";
    return { sessionId };
  }

  async prompt(params) {
    const text = params.prompt.find((block) => block.type === "text")?.text ?? "";
    const controller = new AbortController();
    this.controllers.set(params.sessionId, controller);
    try {
      if (text.includes("approval")) {
        await this.connection.sessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "before approval " },
          },
        });
        const toolCall = {
          toolCallId: "tool-1",
          title: "Write demo file",
          kind: "edit",
          status: "pending",
          rawInput: { path: "demo.txt" },
        };
        await this.connection.sessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            ...toolCall,
          },
        });
        const permission = await this.connection.requestPermission({
          sessionId: params.sessionId,
          toolCall,
          options: [
            { kind: "allow_once", name: "Allow once", optionId: "allow" },
            { kind: "reject_once", name: "Reject once", optionId: "reject" },
          ],
        });
        if (permission.outcome.outcome === "cancelled") {
          return { stopReason: "cancelled" };
        }
        await this.connection.sessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-1",
            status: permission.outcome.optionId === "allow" ? "completed" : "failed",
            rawOutput: { optionId: permission.outcome.optionId },
          },
        });
        await this.connection.sessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: permission.outcome.optionId === "allow" ? "approved" : "rejected",
            },
          },
        });
        return { stopReason: "end_turn" };
      }

      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "hello from acp" },
        },
      });
      return { stopReason: "end_turn" };
    } finally {
      this.controllers.delete(params.sessionId);
    }
  }

  async cancel(params) {
    this.controllers.get(params.sessionId)?.abort();
  }
}

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);
new acp.AgentSideConnection((connection) => new FakeAgent(connection), stream);
`,
  );
  return scriptPath;
}

function createHangingAcpAgent(): string {
  const dir = mkdtempSync(join(tmpdir(), "sloppy-acp-hang-test-"));
  tempDirs.push(dir);
  const scriptPath = join(dir, "hanging-agent.mjs");
  writeFileSync(
    scriptPath,
    `
setInterval(() => {}, 1000);
`,
  );
  return scriptPath;
}

function createPromptHangingAcpAgent(): string {
  const dir = mkdtempSync(join(tmpdir(), "sloppy-acp-prompt-hang-test-"));
  tempDirs.push(dir);
  const scriptPath = join(dir, "prompt-hanging-agent.mjs");
  const sdkUrl = pathToFileURL(
    join(process.cwd(), "node_modules", "@agentclientprotocol", "sdk", "dist", "acp.js"),
  ).href;
  writeFileSync(
    scriptPath,
    `
import * as acp from ${JSON.stringify(sdkUrl)};
import { Readable, Writable } from "node:stream";

class PromptHangingAgent {
  async initialize() {
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: { loadSession: false },
    };
  }

  async newSession() {
    return { sessionId: "prompt-hang-session" };
  }

  async prompt() {
    await new Promise(() => {});
  }

  async cancel() {
    // Intentionally ignore cancellation to verify Sloppy's timeout is a real bound.
  }
}

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);
new acp.AgentSideConnection(() => new PromptHangingAgent(), stream);
`,
  );
  return scriptPath;
}

function createEnvEchoAcpAgent(): string {
  const dir = mkdtempSync(join(tmpdir(), "sloppy-acp-env-test-"));
  tempDirs.push(dir);
  const scriptPath = join(dir, "env-agent.mjs");
  const sdkUrl = pathToFileURL(
    join(process.cwd(), "node_modules", "@agentclientprotocol", "sdk", "dist", "acp.js"),
  ).href;
  writeFileSync(
    scriptPath,
    `
import * as acp from ${JSON.stringify(sdkUrl)};
import { Readable, Writable } from "node:stream";

class EnvAgent {
  async initialize() {
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: { loadSession: false },
    };
  }

  async newSession() {
    return { sessionId: "env-session" };
  }

  async prompt(params) {
    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: JSON.stringify({
            leaked: process.env.SLOPPY_ACP_SHOULD_NOT_LEAK ?? null,
            explicit: process.env.SLOPPY_ACP_EXPLICIT ?? null,
            hasHome: Boolean(process.env.HOME),
            hasPath: Boolean(process.env.PATH),
          }),
        },
      },
    });
    return { stopReason: "end_turn" };
  }

  async cancel() {}

  constructor(connection) {
    this.connection = connection;
  }
}

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);
new acp.AgentSideConnection((connection) => new EnvAgent(connection), stream);
`,
  );
  return scriptPath;
}

function createAuthenticatedModelAcpAgent(): string {
  const dir = mkdtempSync(join(tmpdir(), "sloppy-acp-auth-model-test-"));
  tempDirs.push(dir);
  const scriptPath = join(dir, "auth-model-agent.mjs");
  const sdkUrl = pathToFileURL(
    join(process.cwd(), "node_modules", "@agentclientprotocol", "sdk", "dist", "acp.js"),
  ).href;
  writeFileSync(
    scriptPath,
    `
import * as acp from ${JSON.stringify(sdkUrl)};
import { Readable, Writable } from "node:stream";

class AuthModelAgent {
  constructor(connection) {
    this.connection = connection;
    this.authMethodId = null;
    this.modelId = "base-model";
  }

  async initialize() {
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: { loadSession: false },
      authMethods: [
        { id: "api-key", name: "API key" },
        { id: "cached-token", name: "Cached token" },
      ],
      _meta: { defaultAuthMethodId: "cached-token" },
    };
  }

  async authenticate(params) {
    if (params.methodId === "api-key" && !process.env.SLOPPY_ACP_AUTH_TOKEN) {
      throw new Error("Missing SLOPPY_ACP_AUTH_TOKEN");
    }
    this.authMethodId = params.methodId;
  }

  async newSession() {
    if (!this.authMethodId) {
      throw new Error("Authentication required");
    }
    return {
      sessionId: "auth-model-session",
      models: {
        currentModelId: this.modelId,
        availableModels: [
          { modelId: "base-model", name: "Base" },
          { modelId: "grok-4.5", name: "Grok 4.5" },
        ],
      },
    };
  }

  async unstable_setSessionModel(params) {
    this.modelId = params.modelId;
  }

  async prompt(params) {
    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: JSON.stringify({ authMethodId: this.authMethodId, modelId: this.modelId }),
        },
      },
    });
    return { stopReason: "end_turn" };
  }

  async cancel() {}
}

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);
new acp.AgentSideConnection((connection) => new AuthModelAgent(connection), stream);
`,
  );
  return scriptPath;
}

function createRuntime(scriptPath: string): SessionRuntime {
  return new SessionRuntime({
    config: TEST_CONFIG,
    sessionId: "acp-session",
    title: "ACP session",
    requiresLlmProfile: false,
    externalAgentState: {
      provider: "acp",
      model: "fake",
      profileId: "acp-fake",
      label: "ACP fake",
    },
    agentFactory: (callbacks) =>
      new AcpSessionAgent({
        adapterId: "fake",
        adapter: {
          command: ["node", scriptPath],
        },
        callbacks,
        workspaceRoot: process.cwd(),
      }),
  });
}

async function connect(runtime: SessionRuntime): Promise<{
  provider: AgentSessionProvider;
  consumer: SlopConsumer;
}> {
  const provider = new AgentSessionProvider(runtime, {
    providerId: "sloppy-acp-session",
  });
  const consumer = new SlopConsumer(new InProcessTransport(provider.server));
  await runtime.start();
  await consumer.connect();
  await consumer.subscribe("/", 5);
  return { provider, consumer };
}

async function waitFor<T>(check: () => T | null, timeoutMs = 5000, intervalMs = 25): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = check();
    if (value !== null) {
      return value;
    }
    await Bun.sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

describe("AcpSessionAgent", () => {
  test("fails startup when an adapter process never completes the ACP handshake", async () => {
    const agent = new AcpSessionAgent({
      adapterId: "hanging",
      adapter: {
        command: ["node", createHangingAcpAgent()],
        timeoutMs: 100,
      },
      callbacks: {},
      workspaceRoot: process.cwd(),
    });

    try {
      await expect(agent.start()).rejects.toThrow(
        "ACP adapter 'hanging' did not complete startup within 100ms.",
      );
    } finally {
      agent.shutdown();
    }
  });

  test("fails a prompt when an adapter ignores cancellation past the timeout", async () => {
    const agent = new AcpSessionAgent({
      adapterId: "prompt-hanging",
      adapter: {
        command: ["node", createPromptHangingAcpAgent()],
        // Shared with startup; keep enough headroom for cold Node ACP boot in CI,
        // then verify the prompt path still hard-bounds a cancel-ignoring adapter.
        timeoutMs: 1000,
      },
      callbacks: {},
      workspaceRoot: process.cwd(),
    });

    try {
      await agent.start();
      await expect(agent.chat("hang forever")).rejects.toThrow(
        "ACP adapter 'prompt-hanging' prompt timed out after 1000ms.",
      );
    } finally {
      agent.shutdown();
    }
  });

  test("starts ACP adapters with explicit env and without inheriting ambient secrets", async () => {
    const previousSecret = process.env.SLOPPY_ACP_SHOULD_NOT_LEAK;
    const previousExplicit = process.env.SLOPPY_ACP_EXPLICIT;
    process.env.SLOPPY_ACP_SHOULD_NOT_LEAK = "secret";
    delete process.env.SLOPPY_ACP_EXPLICIT;
    const agent = new AcpSessionAgent({
      adapterId: "env",
      adapter: {
        command: ["node", createEnvEchoAcpAgent()],
        env: {
          SLOPPY_ACP_EXPLICIT: "visible",
        },
      },
      callbacks: {},
      workspaceRoot: process.cwd(),
    });

    try {
      const result = await agent.chat("env");
      if (result.status !== "completed") {
        throw new Error(`Expected completed ACP result, got ${result.status}`);
      }
      expect(result.response).toBe(
        JSON.stringify({ leaked: null, explicit: "visible", hasHome: true, hasPath: true }),
      );
    } finally {
      if (previousSecret === undefined) {
        delete process.env.SLOPPY_ACP_SHOULD_NOT_LEAK;
      } else {
        process.env.SLOPPY_ACP_SHOULD_NOT_LEAK = previousSecret;
      }
      if (previousExplicit === undefined) {
        delete process.env.SLOPPY_ACP_EXPLICIT;
      } else {
        process.env.SLOPPY_ACP_EXPLICIT = previousExplicit;
      }
      agent.shutdown();
    }
  });

  test("authenticates with an environment-matched method and selects the requested model", async () => {
    const previousToken = process.env.SLOPPY_ACP_AUTH_TOKEN;
    process.env.SLOPPY_ACP_AUTH_TOKEN = "test-token";
    const agent = new AcpSessionAgent({
      adapterId: "auth-model",
      adapter: {
        command: ["node", createAuthenticatedModelAcpAgent()],
        envAllowlist: ["SLOPPY_ACP_AUTH_TOKEN"],
        authMethodPreferences: [
          { id: "api-key", whenEnv: "SLOPPY_ACP_AUTH_TOKEN" },
          { id: "cached-token" },
        ],
      },
      modelOverride: "grok-4.5",
      callbacks: {},
      workspaceRoot: process.cwd(),
    });

    try {
      const result = await agent.chat("identify runtime");
      expect(result).toEqual({
        status: "completed",
        response: JSON.stringify({ authMethodId: "api-key", modelId: "grok-4.5" }),
      });
    } finally {
      if (previousToken === undefined) {
        delete process.env.SLOPPY_ACP_AUTH_TOKEN;
      } else {
        process.env.SLOPPY_ACP_AUTH_TOKEN = previousToken;
      }
      agent.shutdown();
    }
  });

  test("falls back to the next configured ACP authentication preference", async () => {
    const previousToken = process.env.SLOPPY_ACP_AUTH_TOKEN;
    delete process.env.SLOPPY_ACP_AUTH_TOKEN;
    const agent = new AcpSessionAgent({
      adapterId: "auth-fallback",
      adapter: {
        command: ["node", createAuthenticatedModelAcpAgent()],
        authMethodPreferences: [
          { id: "api-key", whenEnv: "SLOPPY_ACP_AUTH_TOKEN" },
          { id: "cached-token" },
        ],
      },
      callbacks: {},
      workspaceRoot: process.cwd(),
    });

    try {
      const result = await agent.chat("identify auth");
      expect(result).toEqual({
        status: "completed",
        response: JSON.stringify({ authMethodId: "cached-token", modelId: "base-model" }),
      });
    } finally {
      if (previousToken !== undefined) {
        process.env.SLOPPY_ACP_AUTH_TOKEN = previousToken;
      }
      agent.shutdown();
    }
  });

  test("rejects ACP model overrides outside the advertised model inventory", async () => {
    const agent = new AcpSessionAgent({
      adapterId: "unknown-model",
      adapter: {
        command: ["node", createAuthenticatedModelAcpAgent()],
        authMethodPreferences: [{ id: "cached-token" }],
      },
      modelOverride: "missing-model",
      callbacks: {},
      workspaceRoot: process.cwd(),
    });

    try {
      await expect(agent.start()).rejects.toThrow(
        "does not advertise requested model 'missing-model'",
      );
    } finally {
      agent.shutdown();
    }
  });

  test("rejects adapter cwd outside the workspace unless explicitly allowed", async () => {
    const outsideWorkspace = mkdtempSync(join(tmpdir(), "sloppy-acp-outside-cwd-"));
    tempDirs.push(outsideWorkspace);
    const agent = new AcpSessionAgent({
      adapterId: "outside-cwd",
      adapter: {
        command: ["node", createFakeAcpAgent()],
        cwd: outsideWorkspace,
      },
      callbacks: {},
      workspaceRoot: process.cwd(),
    });

    try {
      await expect(agent.start()).rejects.toThrow("is outside workspace root");
    } finally {
      agent.shutdown();
    }
  });

  test("streams ACP text through the session provider without LLM credentials", async () => {
    const runtime = createRuntime(createFakeAcpAgent());
    const { provider, consumer } = await connect(runtime);

    try {
      const llm = await consumer.query("/llm", 2);
      expect(llm.properties?.status).toBe("ready");
      expect(llm.properties?.selected_protocol).toBe("session-agent");
      expect(llm.properties?.selected_owns_tool_loop).toBe(true);
      expect(llm.children?.[0]?.properties?.owns_tool_loop).toBe(true);

      const sendResult = await consumer.invoke("/composer", "send_message", {
        text: "hello",
      });
      expect(sendResult.status).toBe("ok");

      await runtime.waitForIdle();
      const assistant = runtime.store
        .getSnapshot()
        .transcript.find((message) => message.role === "assistant");
      expect(assistant?.content[0]?.type).toBe("text");
      expect(assistant?.content[0]?.type === "text" ? assistant.content[0].text : "").toBe(
        "hello from acp",
      );
    } finally {
      provider.stop();
      runtime.shutdown();
    }
  });

  test("surfaces ACP permission requests as session approvals and resumes on approve", async () => {
    const runtime = createRuntime(createFakeAcpAgent());
    const { provider, consumer } = await connect(runtime);

    try {
      const sendResult = await consumer.invoke("/composer", "send_message", {
        text: "needs approval",
      });
      expect(sendResult.status).toBe("ok");

      const approval = await waitFor(() => {
        return (
          runtime.store
            .getSnapshot()
            .approvals.find((item) => item.status === "pending" && item.provider === "acp:fake") ??
          null
        );
      });
      expect(approval.action).toBe("edit");
      expect(approval.canApprove).toBe(true);
      expect(approval.canReject).toBe(true);

      const approveResult = await consumer.invoke(`/approvals/${approval.id}`, "approve", {});
      expect(approveResult.status).toBe("ok");

      await runtime.waitForIdle();
      const snapshot = runtime.store.getSnapshot();
      const resolved = snapshot.approvals.find((item) => item.id === approval.id);
      expect(resolved?.status).toBe("approved");
      const assistant = snapshot.transcript.find((message) => message.role === "assistant");
      const assistantText =
        assistant?.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("") ?? "";
      expect(assistantText).toContain("approved");
    } finally {
      provider.stop();
      runtime.shutdown();
    }
  });
});
