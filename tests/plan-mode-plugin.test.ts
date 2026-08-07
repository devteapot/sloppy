import { describe, expect, test } from "bun:test";
import { PLAN_EXTENSION_NAMESPACE } from "../src/plugins/first-party/plan-mode/schema";
import { createPlanModePlugin } from "../src/plugins/first-party/plan-mode/session";
import type { PluginRuntimeContext } from "../src/session/plugins";
import { SessionStore } from "../src/session/store";

function createContext(): { ctx: PluginRuntimeContext; store: SessionStore } {
  const store = new SessionStore({
    sessionId: "sess-plan-mode",
    modelProvider: "test",
    model: "test-model",
    workspaceRoot: "/tmp/sloppy-plan-mode",
  });
  const ctx: PluginRuntimeContext = {
    config: () => {
      throw new Error("config unused");
    },
    store,
    snapshot: () => store.getSnapshot(),
    ensureReady: async () => {},
    getRuntimeService: () => undefined,
    invokeProvider: async () => {
      throw new Error("invoke unused");
    },
    queryProvider: async () => {
      throw new Error("query unused");
    },
    transientState: {
      read: () => undefined,
      replace: () => undefined,
      update: () => undefined,
      clear: () => undefined,
    },
    approvals: {
      request: () => {
        throw new Error("approvals unused");
      },
      cancel: () => false,
    },
    turns: {
      submit: () => {
        throw new Error("turns unused");
      },
      drainQueue: () => {},
    },
    startTurn: () => {
      throw new Error("startTurn unused");
    },
    queueTurn: () => {
      throw new Error("queueTurn unused");
    },
    drainQueue: () => {},
    setApprovalMode: (mode) => {
      store.setApprovalMode(mode);
      return { mode };
    },
    audit: () => {},
  };
  return { ctx, store };
}

describe("plan-mode session plugin", () => {
  test("is disabled by default and owns the plan extension namespace", () => {
    const plugin = createPlanModePlugin();
    expect(plugin.id).toBe("plan-mode");
    expect(plugin.defaultEnabled).toBe(false);
    expect(plugin.extensionNamespaces).toEqual([PLAN_EXTENSION_NAMESPACE]);
  });

  test("enter/exit/clear lifecycle updates extension state and /plan descriptor", () => {
    const plugin = createPlanModePlugin();
    const { ctx, store } = createContext();
    const commands = Object.fromEntries(
      (plugin.clientCommands?.(ctx) ?? []).map((command) => [command.id, command]),
    );

    expect(commands.enter?.available?.(store.getSnapshot())).toBe(true);
    expect(commands.enter?.execute(ctx, { note: "sketch the API" })).toEqual({ status: "active" });
    expect(store.getSnapshot().extensions.plan?.state).toMatchObject({
      status: "active",
      note: "sketch the API",
    });

    const activeNode = plugin.sessionNodes?.(ctx)?.[0]?.build(ctx);
    expect(activeNode?.props).toMatchObject({
      status: "active",
      note: "sketch the API",
    });
    expect(activeNode?.actions).toHaveProperty("exit_plan");
    expect(activeNode?.actions).not.toHaveProperty("enter_plan");

    expect(commands.exit?.available?.(store.getSnapshot())).toBe(true);
    expect(commands.exit?.execute(ctx, {})).toEqual({ status: "idle" });
    expect(store.getSnapshot().extensions.plan?.state.status).toBe("idle");

    expect(commands.clear?.execute(ctx, {})).toEqual({ status: "cleared" });
    expect(store.getSnapshot().extensions.plan).toBeUndefined();
  });
});
