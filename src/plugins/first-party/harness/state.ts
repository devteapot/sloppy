import {
  buildId,
  createExtensionRecord,
  now,
  type PluginRuntimeContext,
  type SessionSnapshotRecoveryContext,
} from "../../../session/plugins";
import type { AgentSessionSnapshot, JsonObject } from "../../../session/types";
import {
  emptyHarnessState,
  HARNESS_EXTENSION_NAMESPACE,
  HARNESS_EXTENSION_OWNER,
  HARNESS_EXTENSION_SCHEMA_VERSION,
  type HarnessEntry,
  type HarnessEntryKind,
  type HarnessRefinement,
  type HarnessState,
  harnessFromExtension,
  selectHarnessSnapshot,
} from "./schema";

export function recoverHarnessSnapshot(
  snapshot: AgentSessionSnapshot,
  context: SessionSnapshotRecoveryContext,
): AgentSessionSnapshot {
  const recovered = {
    ...snapshot,
    extensions: { ...(snapshot.extensions ?? {}) },
  };
  if (!context.hadInFlightTurn) {
    return recovered;
  }
  const extension = recovered.extensions[HARNESS_EXTENSION_NAMESPACE];
  if (!extension) {
    return recovered;
  }
  const state = harnessFromExtension(extension);
  if (!state) {
    return recovered;
  }
  extension.revision += 1;
  extension.updatedAt = context.restoredAt;
  extension.lastUsedAt = context.restoredAt;
  extension.state = {
    ...toJsonState(state),
    message: "Harness refine paused after process restart; review pending edits before continuing.",
    updatedAt: context.restoredAt,
  };
  return recovered;
}

export function ensureHarnessState(ctx: PluginRuntimeContext): HarnessState {
  const existing = selectHarnessSnapshot(ctx.snapshot());
  if (existing) return existing;
  const state = emptyHarnessState(now());
  ctx.store.upsertExtension(
    createExtensionRecord({
      namespace: HARNESS_EXTENSION_NAMESPACE,
      schemaVersion: HARNESS_EXTENSION_SCHEMA_VERSION,
      owner: HARNESS_EXTENSION_OWNER,
      state: toJsonState(state),
    }),
  );
  return state;
}

export function readHarnessState(ctx: PluginRuntimeContext): HarnessState {
  return selectHarnessSnapshot(ctx.snapshot()) ?? emptyHarnessState();
}

export function addHarnessEntry(
  ctx: PluginRuntimeContext,
  options: {
    kind: HarnessEntryKind;
    content: string;
    weight?: number;
    evidence?: string[];
    maxEntries: number;
  },
): HarnessEntry {
  const content = options.content.trim();
  if (!content) {
    throw new Error("Harness entry content cannot be empty.");
  }
  const state = ensureHarnessState(ctx);
  const timestamp = now();
  const entry: HarnessEntry = {
    id: buildId("harness"),
    kind: options.kind,
    content,
    weight:
      options.weight !== undefined && Number.isFinite(options.weight)
        ? Math.min(1, Math.max(0, options.weight))
        : 0.5,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  if (options.evidence?.length) {
    entry.evidence = options.evidence.slice(0, 12);
  }
  const entries = [entry, ...state.entries].slice(0, options.maxEntries);
  writeHarnessState(ctx, {
    ...state,
    entries,
    updatedAt: timestamp,
    message: `Added ${entry.kind}.`,
  });
  return entry;
}

export function updateHarnessEntry(
  ctx: PluginRuntimeContext,
  options: {
    id: string;
    content?: string;
    weight?: number;
    evidence?: string[];
  },
): HarnessEntry {
  const state = ensureHarnessState(ctx);
  const index = state.entries.findIndex((entry) => entry.id === options.id);
  const current = index >= 0 ? state.entries[index] : undefined;
  if (!current) {
    throw new Error(`Unknown harness entry '${options.id}'.`);
  }
  const timestamp = now();
  const updated: HarnessEntry = {
    ...current,
    content: options.content?.trim() || current.content,
    weight:
      options.weight !== undefined && Number.isFinite(options.weight)
        ? Math.min(1, Math.max(0, options.weight))
        : current.weight,
    updatedAt: timestamp,
  };
  if (options.evidence) {
    updated.evidence = options.evidence.slice(0, 12);
  }
  const entries = [...state.entries];
  entries[index] = updated;
  writeHarnessState(ctx, {
    ...state,
    entries,
    updatedAt: timestamp,
    message: `Updated ${updated.kind}.`,
  });
  return updated;
}

export function deleteHarnessEntry(ctx: PluginRuntimeContext, id: string): { status: string } {
  const state = ensureHarnessState(ctx);
  const entries = state.entries.filter((entry) => entry.id !== id);
  if (entries.length === state.entries.length) {
    throw new Error(`Unknown harness entry '${id}'.`);
  }
  writeHarnessState(ctx, {
    ...state,
    entries,
    updatedAt: now(),
    message: `Deleted entry ${id}.`,
  });
  return { status: "deleted" };
}

export function applyHarnessRefinement(
  ctx: PluginRuntimeContext,
  options: {
    summary: string;
    entries: HarnessEntry[];
    maxEntries: number;
  },
): HarnessRefinement {
  const state = ensureHarnessState(ctx);
  const timestamp = now();
  const after = options.entries.slice(0, options.maxEntries);
  const refinement: HarnessRefinement = {
    id: buildId("refine"),
    createdAt: timestamp,
    summary: options.summary.trim() || "Harness refined.",
    before: state.entries.map((entry) => ({ ...entry })),
    after: after.map((entry) => ({ ...entry })),
  };
  writeHarnessState(ctx, {
    entries: after,
    refinements: [refinement, ...state.refinements].slice(0, 50),
    updatedAt: timestamp,
    lastRefineAt: timestamp,
    message: refinement.summary,
  });
  return refinement;
}

export function rollbackHarnessRefinement(
  ctx: PluginRuntimeContext,
  refinementId?: string,
): HarnessRefinement {
  const state = ensureHarnessState(ctx);
  const refinement = refinementId
    ? state.refinements.find((item) => item.id === refinementId)
    : state.refinements[0];
  if (!refinement) {
    throw new Error(
      refinementId
        ? `Unknown refinement '${refinementId}'.`
        : "No harness refinements available to roll back.",
    );
  }
  writeHarnessState(ctx, {
    ...state,
    entries: refinement.before.map((entry) => ({ ...entry })),
    updatedAt: now(),
    message: `Rolled back refinement ${refinement.id}.`,
  });
  return refinement;
}

export function clearHarnessState(ctx: PluginRuntimeContext): { status: string } {
  ctx.store.clearExtension(HARNESS_EXTENSION_NAMESPACE);
  return { status: "cleared" };
}

function writeHarnessState(ctx: PluginRuntimeContext, state: HarnessState): void {
  const existing = ctx.snapshot().extensions[HARNESS_EXTENSION_NAMESPACE];
  const json = toJsonState(state);
  if (existing) {
    ctx.store.patchExtension(HARNESS_EXTENSION_NAMESPACE, (record) => ({
      ...record,
      state: json,
      lifecycle: "active",
    }));
    return;
  }
  ctx.store.upsertExtension(
    createExtensionRecord({
      namespace: HARNESS_EXTENSION_NAMESPACE,
      schemaVersion: HARNESS_EXTENSION_SCHEMA_VERSION,
      owner: HARNESS_EXTENSION_OWNER,
      state: json,
    }),
  );
}

function toJsonState(state: HarnessState): JsonObject {
  return {
    entries: state.entries.map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      content: entry.content,
      weight: entry.weight,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      ...(entry.evidence ? { evidence: entry.evidence } : {}),
    })),
    refinements: state.refinements.map((refinement) => ({
      id: refinement.id,
      createdAt: refinement.createdAt,
      summary: refinement.summary,
      before: refinement.before.map((entry) => ({ ...entry })),
      after: refinement.after.map((entry) => ({ ...entry })),
    })),
    updatedAt: state.updatedAt,
    ...(state.lastRefineAt ? { lastRefineAt: state.lastRefineAt } : {}),
    ...(state.message ? { message: state.message } : {}),
  };
}
