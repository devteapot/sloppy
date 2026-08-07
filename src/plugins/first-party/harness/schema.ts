import type { JsonValue, SessionExtensionRecord } from "../../../session/types";

export const HARNESS_EXTENSION_NAMESPACE = "harness";
export const HARNESS_EXTENSION_SCHEMA_VERSION = 1;
export const HARNESS_EXTENSION_OWNER = {
  kind: "skill" as const,
  id: "harness",
  version: "1.0.0",
};
export const HARNESS_PLUGIN_ID = "harness";
export const HARNESS_SKILL_NAME = "harness";

export type HarnessEntryKind = "prompt_note" | "memory" | "subagent_spec";

export type HarnessEntry = {
  id: string;
  kind: HarnessEntryKind;
  content: string;
  weight: number;
  evidence?: string[];
  createdAt: string;
  updatedAt: string;
};

export type HarnessRefinement = {
  id: string;
  createdAt: string;
  summary: string;
  before: HarnessEntry[];
  after: HarnessEntry[];
};

export type HarnessState = {
  entries: HarnessEntry[];
  refinements: HarnessRefinement[];
  updatedAt: string;
  lastRefineAt?: string;
  message?: string;
};

export function emptyHarnessState(updatedAt = new Date().toISOString()): HarnessState {
  return {
    entries: [],
    refinements: [],
    updatedAt,
  };
}

export function selectHarnessSnapshot(snapshot: {
  extensions?: Record<string, SessionExtensionRecord>;
}): HarnessState | null {
  const extension = snapshot.extensions?.[HARNESS_EXTENSION_NAMESPACE] ?? null;
  return extension ? harnessFromExtension(extension) : null;
}

export function harnessFromExtension(record: SessionExtensionRecord | null): HarnessState | null {
  if (!record || record.namespace !== HARNESS_EXTENSION_NAMESPACE) {
    return null;
  }
  return normalizeHarnessState(record.state);
}

export function normalizeHarnessState(value: Record<string, JsonValue | undefined>): HarnessState {
  const updatedAt = stringValue(value.updatedAt) ?? new Date().toISOString();
  const entries = Array.isArray(value.entries)
    ? value.entries.flatMap((item) => {
        const entry = normalizeEntry(item);
        return entry ? [entry] : [];
      })
    : [];
  const refinements = Array.isArray(value.refinements)
    ? value.refinements.flatMap((item) => {
        const refinement = normalizeRefinement(item);
        return refinement ? [refinement] : [];
      })
    : [];
  const state: HarnessState = {
    entries,
    refinements,
    updatedAt,
  };
  const lastRefineAt = stringValue(value.lastRefineAt);
  if (lastRefineAt) state.lastRefineAt = lastRefineAt;
  const message = stringValue(value.message);
  if (message) state.message = message;
  return state;
}

function normalizeEntry(value: unknown): HarnessEntry | null {
  if (!isRecord(value)) return null;
  const id = stringValue(value.id);
  const kind = kindValue(value.kind);
  const content = stringValue(value.content);
  const createdAt = stringValue(value.createdAt);
  const updatedAt = stringValue(value.updatedAt);
  if (!id || !kind || !content || !createdAt || !updatedAt) return null;
  const weight =
    typeof value.weight === "number" && Number.isFinite(value.weight)
      ? Math.min(1, Math.max(0, value.weight))
      : 0.5;
  const entry: HarnessEntry = { id, kind, content, weight, createdAt, updatedAt };
  if (Array.isArray(value.evidence)) {
    entry.evidence = value.evidence
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .slice(0, 12);
  }
  return entry;
}

function normalizeRefinement(value: unknown): HarnessRefinement | null {
  if (!isRecord(value)) return null;
  const id = stringValue(value.id);
  const createdAt = stringValue(value.createdAt);
  const summary = stringValue(value.summary);
  if (!id || !createdAt || !summary) return null;
  const before = Array.isArray(value.before)
    ? value.before.flatMap((item) => {
        const entry = normalizeEntry(item);
        return entry ? [entry] : [];
      })
    : [];
  const after = Array.isArray(value.after)
    ? value.after.flatMap((item) => {
        const entry = normalizeEntry(item);
        return entry ? [entry] : [];
      })
    : [];
  return { id, createdAt, summary, before, after };
}

function kindValue(value: unknown): HarnessEntryKind | undefined {
  return value === "prompt_note" || value === "memory" || value === "subagent_spec"
    ? value
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
