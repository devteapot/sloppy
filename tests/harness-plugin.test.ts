import { describe, expect, test } from "bun:test";
import {
  HARNESS_EXTENSION_NAMESPACE,
  selectHarnessSnapshot,
} from "../src/plugins/first-party/harness/schema";
import { createHarnessPlugin } from "../src/plugins/first-party/harness/session";
import {
  addHarnessEntry,
  applyHarnessRefinement,
  rollbackHarnessRefinement,
} from "../src/plugins/first-party/harness/state";
import { createFirstPartySessionPlugins } from "../src/plugins/first-party/session-facets";
import type { PluginRuntimeContext } from "../src/session/plugins";
import { SessionStore } from "../src/session/store";
import { createTestConfig } from "./helpers/config";

function createStore(): SessionStore {
  return new SessionStore({
    sessionId: "harness-test",
    modelProvider: "test",
    model: "test-model",
  });
}

function createContext(store: SessionStore): PluginRuntimeContext {
  return {
    config: () => createTestConfig({ plugins: { harness: { enabled: true, maxEntries: 50 } } }),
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
    startTurn: () => ({ status: "started", turnId: "turn-1" }),
    queueTurn: () => ({ status: "queued", queuedMessageId: "q-1", position: 1 }),
    drainQueue: () => undefined,
    setApprovalMode: (mode) => {
      store.setApprovalMode(mode);
      return { mode };
    },
    audit: () => undefined,
  };
}

describe("harness plugin", () => {
  test("is registered when enabled and declares /harness extension namespace", () => {
    const config = createTestConfig({ plugins: { harness: { enabled: true } } });
    const plugins = createFirstPartySessionPlugins(config);
    const harness = plugins.find((plugin) => plugin.id === "harness");
    expect(harness).toBeDefined();
    expect(harness?.extensionNamespaces).toEqual([HARNESS_EXTENSION_NAMESPACE]);

    const store = createStore();
    const ctx = createContext(store);
    const nodes = harness?.sessionNodes?.(ctx) ?? [];
    expect(nodes.map((node) => node.path)).toContain("/harness");
  });

  test("persists ledger entries in session extensions", () => {
    const store = createStore();
    const ctx = createContext(store);
    const entry = addHarnessEntry(ctx, {
      kind: "prompt_note",
      content: "Prefer compact diffs.",
      evidence: ["user asked for smaller patches"],
      maxEntries: 50,
    });
    expect(entry.id).toStartWith("harness-");

    const snapshot = selectHarnessSnapshot(store.getSnapshot());
    expect(snapshot?.entries).toHaveLength(1);
    expect(snapshot?.entries[0]?.content).toBe("Prefer compact diffs.");
    expect(store.getSnapshot().extensions[HARNESS_EXTENSION_NAMESPACE]).toBeDefined();
  });

  test("refine records before/after snapshots and rollback restores them", () => {
    const store = createStore();
    const ctx = createContext(store);
    addHarnessEntry(ctx, {
      kind: "memory",
      content: "original",
      maxEntries: 50,
    });
    const before = selectHarnessSnapshot(store.getSnapshot())!.entries;

    const refinement = applyHarnessRefinement(ctx, {
      summary: "Keep only high-signal notes.",
      entries: [
        {
          id: "harness-new",
          kind: "prompt_note",
          content: "refined note",
          weight: 0.8,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
      maxEntries: 50,
    });
    expect(refinement.before).toHaveLength(1);
    expect(selectHarnessSnapshot(store.getSnapshot())?.entries[0]?.content).toBe("refined note");

    rollbackHarnessRefinement(ctx, refinement.id);
    const restored = selectHarnessSnapshot(store.getSnapshot());
    expect(restored?.entries).toEqual(before);
  });

  test("client refine command starts or queues a review turn", () => {
    const plugin = createHarnessPlugin();
    const store = createStore();
    const ctx = createContext(store);
    const refine = plugin.clientCommands?.(ctx).find((command) => command.id === "refine");
    expect(refine).toBeDefined();
    expect(refine?.execute(ctx, {})).toEqual({ status: "started", turnId: "turn-1" });

    store.beginTurn("busy turn");
    expect(store.getSnapshot().turn.turnId).toBeTruthy();
    expect(refine?.execute(ctx, {})).toEqual({
      status: "queued",
      queuedMessageId: "q-1",
      position: 1,
    });
  });

  test("descriptor exposes ledger affordances", () => {
    const plugin = createHarnessPlugin();
    const store = createStore();
    const ctx = createContext(store);
    addHarnessEntry(ctx, {
      kind: "subagent_spec",
      content: "Use a focused reviewer child for API diffs.",
      maxEntries: 50,
    });
    const node = plugin.sessionNodes?.(ctx)[0]?.build(ctx);
    expect(node?.props).toMatchObject({ entry_count: 1 });
    expect(Object.keys(node?.actions ?? {}).sort()).toEqual([
      "add_entry",
      "apply_refinement",
      "clear",
      "delete_entry",
      "rollback",
      "update_entry",
    ]);
  });
});
