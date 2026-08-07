import { action, type NodeDescriptor } from "@slop-ai/server";

import type {
  PluginRuntimeContext,
  PluginTurnRequest,
  SessionRuntimePlugin,
} from "../../../session/plugins";
import {
  HARNESS_EXTENSION_NAMESPACE,
  HARNESS_PLUGIN_ID,
  HARNESS_SKILL_NAME,
  type HarnessEntryKind,
  selectHarnessSnapshot,
} from "./schema";
import {
  addHarnessEntry,
  applyHarnessRefinement,
  clearHarnessState,
  deleteHarnessEntry,
  ensureHarnessState,
  readHarnessState,
  recoverHarnessSnapshot,
  rollbackHarnessRefinement,
  updateHarnessEntry,
} from "./state";

function kindValue(value: unknown): HarnessEntryKind {
  if (value === "prompt_note" || value === "memory" || value === "subagent_spec") {
    return value;
  }
  throw new Error("kind must be prompt_note, memory, or subagent_spec.");
}

function maxEntries(ctx: PluginRuntimeContext): number {
  const configured = ctx.config().plugins.harness?.maxEntries;
  return typeof configured === "number" && configured > 0 ? configured : 200;
}

function evidenceValue(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .slice(0, 12);
}

function buildHarnessDescriptor(ctx: PluginRuntimeContext): NodeDescriptor {
  const state = readHarnessState(ctx);
  return {
    type: "control",
    props: {
      entry_count: state.entries.length,
      refinement_count: state.refinements.length,
      updated_at: state.updatedAt,
      last_refine_at: state.lastRefineAt ?? null,
      message: state.message ?? null,
      entries: state.entries.map((entry) => ({
        id: entry.id,
        kind: entry.kind,
        content_preview: entry.content.slice(0, 160),
        weight: entry.weight,
        evidence_count: entry.evidence?.length ?? 0,
        updated_at: entry.updatedAt,
      })),
      refinements: state.refinements.slice(0, 10).map((refinement) => ({
        id: refinement.id,
        summary: refinement.summary,
        created_at: refinement.createdAt,
        before_count: refinement.before.length,
        after_count: refinement.after.length,
      })),
    },
    summary:
      state.entries.length === 0
        ? "Continual harness ledger is empty."
        : `Continual harness: ${state.entries.length} entries, ${state.refinements.length} refinements.`,
    actions: {
      add_entry: action(
        {
          kind: "string",
          content: "string",
          weight: {
            type: "number",
            optional: true,
          },
          evidence: {
            type: "array",
            optional: true,
            description: "Optional evidence strings supporting this entry.",
          },
        },
        async (params) => {
          const entry = addHarnessEntry(ctx, {
            kind: kindValue(params.kind),
            content: String(params.content ?? ""),
            weight: typeof params.weight === "number" ? params.weight : undefined,
            evidence: evidenceValue(params.evidence),
            maxEntries: maxEntries(ctx),
          });
          ctx.audit({ kind: "harness_add", entryId: entry.id, entryKind: entry.kind });
          return entry;
        },
        {
          label: "Add Entry",
          description: "Add a prompt note, memory, or subagent spec to the harness ledger.",
          estimate: "instant",
        },
      ),
      update_entry: action(
        {
          id: "string",
          content: {
            type: "string",
            optional: true,
          },
          weight: {
            type: "number",
            optional: true,
          },
          evidence: {
            type: "array",
            optional: true,
          },
        },
        async (params) => {
          const entry = updateHarnessEntry(ctx, {
            id: String(params.id ?? ""),
            content: typeof params.content === "string" ? params.content : undefined,
            weight: typeof params.weight === "number" ? params.weight : undefined,
            evidence: evidenceValue(params.evidence),
          });
          ctx.audit({ kind: "harness_update", entryId: entry.id });
          return entry;
        },
        {
          label: "Update Entry",
          description: "Update an existing harness ledger entry.",
          estimate: "instant",
        },
      ),
      delete_entry: action(
        {
          id: "string",
        },
        async ({ id }) => {
          const result = deleteHarnessEntry(ctx, String(id ?? ""));
          ctx.audit({ kind: "harness_delete", entryId: id });
          return result;
        },
        {
          label: "Delete Entry",
          description: "Remove one harness ledger entry.",
          dangerous: true,
          estimate: "instant",
        },
      ),
      apply_refinement: action(
        {
          summary: "string",
          entries: {
            type: "array",
            description: "Full replacement entry list after the refine review.",
          },
        },
        async (params) => {
          const entries = Array.isArray(params.entries) ? params.entries : [];
          const normalized = entries.flatMap((item) => {
            if (!item || typeof item !== "object") return [];
            const record = item as Record<string, unknown>;
            try {
              return [
                {
                  id: typeof record.id === "string" ? record.id : buildTempId(),
                  kind: kindValue(record.kind),
                  content: String(record.content ?? "").trim(),
                  weight: typeof record.weight === "number" ? record.weight : 0.5,
                  evidence: evidenceValue(record.evidence),
                  createdAt:
                    typeof record.createdAt === "string"
                      ? record.createdAt
                      : new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                },
              ];
            } catch {
              return [];
            }
          });
          const refinement = applyHarnessRefinement(ctx, {
            summary: String(params.summary ?? ""),
            entries: normalized.filter((entry) => entry.content.length > 0),
            maxEntries: maxEntries(ctx),
          });
          ctx.audit({
            kind: "harness_refine",
            refinementId: refinement.id,
            before: refinement.before.length,
            after: refinement.after.length,
          });
          return refinement;
        },
        {
          label: "Apply Refinement",
          description:
            "Replace the harness ledger with a reviewed entry set and record a before/after snapshot.",
          estimate: "instant",
        },
      ),
      rollback: action(
        {
          refinement_id: {
            type: "string",
            optional: true,
            description: "Optional refinement id. Defaults to the most recent refinement.",
          },
        },
        async ({ refinement_id }) => {
          const refinement = rollbackHarnessRefinement(
            ctx,
            typeof refinement_id === "string" ? refinement_id : undefined,
          );
          ctx.audit({ kind: "harness_rollback", refinementId: refinement.id });
          return {
            status: "rolled_back",
            refinement_id: refinement.id,
            entry_count: refinement.before.length,
          };
        },
        {
          label: "Rollback Refinement",
          description: "Restore harness entries from a recorded refinement snapshot.",
          dangerous: true,
          estimate: "instant",
        },
      ),
      clear: action(
        async () => {
          const result = clearHarnessState(ctx);
          ctx.audit({ kind: "harness_cleared" });
          return result;
        },
        {
          label: "Clear Harness",
          description: "Remove the harness extension ledger from this session.",
          dangerous: true,
          estimate: "instant",
        },
      ),
    },
  };
}

function buildTempId(): string {
  return `harness-${crypto.randomUUID()}`;
}

function refineTurnRequest(text: string): PluginTurnRequest {
  return {
    pluginId: HARNESS_PLUGIN_ID,
    runId: buildTempId(),
    text,
    author: "harness",
    role: "user",
    continuation: false,
    metadata: { kind: "harness_refine" },
  };
}

function buildRefinePrompt(ctx: PluginRuntimeContext): string {
  const state = ensureHarnessState(ctx);
  const entryLines =
    state.entries.length === 0
      ? "- (empty ledger)"
      : state.entries
          .map(
            (entry, index) =>
              `${index + 1}. [${entry.kind}] ${entry.content}${
                entry.evidence?.length ? ` (evidence: ${entry.evidence.join("; ")})` : ""
              }`,
          )
          .join("\n");
  return [
    "Run a continual-harness refine review over the current session trajectory.",
    "",
    "Rules:",
    "- The base system prompt is immutable. Only edit the /harness ledger.",
    "- Prefer small, evidence-backed create/update/delete edits.",
    "- Use /harness add_entry, update_entry, delete_entry, or apply_refinement.",
    "- Record concrete evidence for each change.",
    "- Load the harness skill with skill_view if available for the scoring rubric.",
    "",
    "Current harness entries:",
    entryLines,
  ].join("\n");
}

export function createHarnessPlugin(): SessionRuntimePlugin {
  return {
    id: HARNESS_PLUGIN_ID,
    version: "1.0.0",
    description:
      "Continual harness ledger of supplemental prompt notes, memories, and subagent specs with refine/rollback.",
    defaultEnabled: false,
    extensionNamespaces: [HARNESS_EXTENSION_NAMESPACE],
    recoverSnapshot: recoverHarnessSnapshot,
    sessionNodes: () => [
      {
        path: "/harness",
        build: (nodeCtx) => buildHarnessDescriptor(nodeCtx),
      },
    ],
    sessionSummary: (ctx) => {
      const state = selectHarnessSnapshot(ctx.snapshot());
      if (!state || state.entries.length === 0) {
        return null;
      }
      return {
        props: {
          harnessEntries: state.entries.length,
          harnessRefinements: state.refinements.length,
        },
        summary: `harness: ${state.entries.length}`,
      };
    },
    clientCommands: () => [
      {
        id: "refine",
        execute: (ctx) => {
          const request = refineTurnRequest(buildRefinePrompt(ctx));
          if (ctx.snapshot().turn.turnId) {
            const queued = ctx.queueTurn(request);
            ctx.audit({
              kind: "harness_refine_queued",
              queuedMessageId: queued.queuedMessageId,
              position: queued.position,
            });
            return {
              status: "queued",
              queuedMessageId: queued.queuedMessageId,
              position: queued.position,
            };
          }
          const started = ctx.startTurn(request);
          ctx.audit({ kind: "harness_refine_started", turnId: started.turnId });
          return { status: "started", turnId: started.turnId };
        },
      },
      {
        id: "rollback",
        available: (snapshot) => (selectHarnessSnapshot(snapshot)?.refinements.length ?? 0) > 0,
        execute: (ctx, params) => {
          const refinement = rollbackHarnessRefinement(
            ctx,
            typeof params.refinement_id === "string" ? params.refinement_id : undefined,
          );
          ctx.audit({ kind: "harness_rollback", refinementId: refinement.id, source: "client" });
          return {
            status: "rolled_back",
            refinement_id: refinement.id,
            entry_count: refinement.before.length,
          };
        },
      },
      {
        id: "clear",
        execute: (ctx) => {
          const result = clearHarnessState(ctx);
          ctx.audit({ kind: "harness_cleared", source: "client" });
          return result;
        },
      },
    ],
    client: {
      actions: [
        {
          id: "refine",
          label: "Refine harness",
          description:
            "Review the current trajectory and apply small evidence-backed harness ledger edits.",
          command: "refine",
          presentation: {
            tui: {
              slash: {
                name: "refine",
                signature: "refine",
                description: "Refine the continual harness ledger from the current trajectory.",
              },
            },
          },
        },
        {
          id: "rollback",
          label: "Rollback harness",
          description:
            "Restore harness entries from the latest (or specified) refinement snapshot.",
          command: "rollback",
          argument: {
            name: "refinement_id",
            description: "Optional refinement id",
            required: false,
            param: "refinement_id",
          },
          presentation: {
            tui: {
              slash: {
                name: "rollback",
                signature: "rollback [refinement_id]",
                description: "Roll back a harness refinement.",
              },
            },
          },
        },
        {
          id: "clear",
          label: "Clear harness",
          description: "Clear the continual harness ledger for this session.",
          command: "clear",
          presentation: {
            tui: {
              slash: {
                name: "clear",
                signature: "clear",
                description: "Clear the harness ledger.",
              },
            },
          },
        },
      ],
    },
  };
}

export { HARNESS_SKILL_NAME };
