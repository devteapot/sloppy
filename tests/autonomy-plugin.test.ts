import { describe, expect, test } from "bun:test";

import { createAutonomyPlugin } from "../src/plugins/first-party/autonomy/session";
import { createFirstPartySessionPlugins } from "../src/plugins/first-party/session-facets";
import type { PluginRuntimeContext } from "../src/session/plugins";
import { SessionPluginManager } from "../src/session/plugins";
import { SessionStore } from "../src/session/store";
import { TurnCoordinator } from "../src/session/turn-coordinator";
import { createTestConfig } from "./helpers/config";

function createStore(): SessionStore {
  return new SessionStore({
    sessionId: "autonomy-test",
    modelProvider: "test",
    model: "test-model",
  });
}

function createContext(store: SessionStore): PluginRuntimeContext {
  return {
    config: () => createTestConfig(),
    store,
    snapshot: () => store.getSnapshot(),
    ensureReady: async () => undefined,
    getRuntimeService: () => undefined,
    invokeProvider: async () => {
      throw new Error("unused");
    },
    queryProvider: async () => {
      throw new Error("unused");
    },
    transientState: {
      read: () => undefined,
      replace: () => undefined,
      update: () => undefined,
      clear: () => undefined,
    },
    approvals: {
      request: () => ({ status: "approval_required", approvalId: "approval-test" }),
      cancel: () => true,
    },
    turns: {
      submit: () => ({ status: "started", turnId: "turn" }),
      drainQueue: () => undefined,
    },
    startTurn: () => ({ status: "started", turnId: "turn" }),
    queueTurn: () => ({ status: "queued", queuedMessageId: "q", position: 1 }),
    drainQueue: () => undefined,
    setApprovalMode: (mode) => {
      store.setApprovalMode(mode);
      return { mode };
    },
    audit: () => undefined,
  };
}

describe("autonomy plugin", () => {
  test("is enabled by default and contributes approval client surface", () => {
    const plugin = createAutonomyPlugin();
    expect(plugin.id).toBe("autonomy");
    expect(plugin.defaultEnabled).toBe(true);

    const config = createTestConfig();
    expect(config.plugins.autonomy.enabled).toBe(true);
    expect(createFirstPartySessionPlugins(config).some((item) => item.id === "autonomy")).toBe(
      true,
    );

    const store = createStore();
    const ctx = createContext(store);
    const commands = plugin.clientCommands?.(ctx) ?? [];
    expect(commands.map((command) => command.id).sort()).toEqual(["set_mode", "show", "toggle"]);
    expect(plugin.client?.actions?.some((action) => action.command === "set_mode")).toBe(true);
  });

  test("set_mode and toggle update session approval mode", () => {
    const plugin = createAutonomyPlugin();
    const store = createStore();
    const ctx = createContext(store);
    const setMode = plugin.clientCommands?.(ctx).find((command) => command.id === "set_mode");
    const toggle = plugin.clientCommands?.(ctx).find((command) => command.id === "toggle");
    expect(setMode).toBeDefined();
    expect(toggle).toBeDefined();

    expect(setMode?.execute(ctx, { mode: "auto" })).toEqual({ mode: "auto" });
    expect(store.getSnapshot().approvalPolicy.mode).toBe("auto");
    expect(toggle?.execute(ctx, {})).toEqual({ mode: "normal" });
    expect(store.getSnapshot().approvalPolicy.mode).toBe("normal");
  });

  test("when autonomy is disabled, setApprovalMode(auto) is rejected and auto drain is skipped", async () => {
    const store = createStore();
    store.setApprovalMode("normal");
    const plugins = new SessionPluginManager([], () => createContext(store));
    const turns = new TurnCoordinator({
      store,
      plugins,
      agent: () => ({
        chat: async () => ({ status: "completed", response: "ok" }),
        resumeWithToolResult: async () => ({ status: "completed", response: "ok" }),
        invokeProvider: async () => {
          throw new Error("unused");
        },
        resolveApprovalDirect: async () => {
          throw new Error("unused");
        },
        rejectApprovalDirect: () => undefined,
        cancelActiveTurn: () => false,
        clearPendingApproval: () => undefined,
      }),
      audit: () => undefined,
      previewToolParams: () => undefined,
      boundToolResult: () => undefined,
      buildToolResultBlock: (toolUseId, result) => ({
        type: "tool_result",
        toolUseId,
        content: JSON.stringify(result.data ?? null),
        isError: result.status === "error",
      }),
      isAbortError: () => false,
    });

    expect(() => turns.setApprovalMode("auto")).toThrow(/plugins\.autonomy/);
    expect(store.getSnapshot().approvalPolicy.mode).toBe("normal");

    // Force store into auto without going through the gate, then ensure drain no-ops.
    store.setApprovalMode("auto");
    turns.scheduleAutoApprovals();
    await turns.waitForIdle();
    expect(store.getSnapshot().approvalPolicy.mode).toBe("auto");
  });

  test("plugins.autonomy.enabled false removes the session plugin", () => {
    const config = createTestConfig({
      plugins: {
        autonomy: { enabled: false },
      },
    });
    expect(config.plugins.autonomy.enabled).toBe(false);
    expect(createFirstPartySessionPlugins(config).some((item) => item.id === "autonomy")).toBe(
      false,
    );
  });
});
