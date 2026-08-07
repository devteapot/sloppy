import { action, type NodeDescriptor } from "@slop-ai/server";

import type { PluginRuntimeContext, SessionRuntimePlugin } from "../../../session/plugins";
import { createExtensionRecord } from "../../../session/plugins";
import {
  PLAN_EXTENSION_NAMESPACE,
  PLAN_EXTENSION_OWNER,
  PLAN_EXTENSION_SCHEMA_VERSION,
  PLAN_MODE_PLUGIN_ID,
  type PlanModeState,
  planFromExtension,
} from "./schema";

function currentPlan(ctx: PluginRuntimeContext): PlanModeState | null {
  return planFromExtension(ctx.snapshot().extensions[PLAN_EXTENSION_NAMESPACE]);
}

function enterPlan(ctx: PluginRuntimeContext, note?: string): { status: string } {
  const now = new Date().toISOString();
  const existing = ctx.snapshot().extensions[PLAN_EXTENSION_NAMESPACE];
  const previous = planFromExtension(existing);
  const enteredAt = previous?.status === "active" ? (previous.enteredAt ?? now) : now;
  const state = {
    status: "active" as const,
    updatedAt: now,
    enteredAt,
    ...(note ? { note } : {}),
  };

  if (existing) {
    ctx.store.patchExtension(PLAN_EXTENSION_NAMESPACE, (record) => ({
      ...record,
      state,
      lifecycle: "active",
      retainUntil: undefined,
    }));
  } else {
    ctx.store.upsertExtension(
      createExtensionRecord({
        namespace: PLAN_EXTENSION_NAMESPACE,
        schemaVersion: PLAN_EXTENSION_SCHEMA_VERSION,
        owner: PLAN_EXTENSION_OWNER,
        state,
      }),
    );
  }
  ctx.audit({ kind: "plan_mode", status: "active", note: note ?? null });
  return { status: "active" };
}

function exitPlan(ctx: PluginRuntimeContext): { status: string } {
  const existing = ctx.snapshot().extensions[PLAN_EXTENSION_NAMESPACE];
  if (!existing) {
    return { status: "idle" };
  }
  ctx.store.patchExtension(PLAN_EXTENSION_NAMESPACE, (record) => ({
    ...record,
    state: {
      status: "idle",
      updatedAt: new Date().toISOString(),
    },
    lifecycle: "active",
  }));
  ctx.audit({ kind: "plan_mode", status: "idle" });
  return { status: "idle" };
}

function clearPlan(ctx: PluginRuntimeContext): { status: string } {
  ctx.store.clearExtension(PLAN_EXTENSION_NAMESPACE);
  ctx.audit({ kind: "plan_mode", status: "cleared" });
  return { status: "cleared" };
}

function buildPlanDescriptor(ctx: PluginRuntimeContext): NodeDescriptor {
  const plan = currentPlan(ctx);
  const active = plan?.status === "active";
  return {
    type: "control",
    props: {
      status: plan?.status ?? "idle",
      note: plan?.note ?? null,
      entered_at: plan?.enteredAt ?? null,
      updated_at: plan?.updatedAt ?? null,
      guidance: active
        ? "Plan mode is active. Prefer proposing a plan over mutating provider state until the user exits plan mode."
        : "Plan mode is idle.",
    },
    summary: active ? `Plan mode active${plan?.note ? `: ${plan.note}` : ""}.` : "Plan mode idle.",
    actions: {
      ...(active
        ? {
            exit_plan: action(async () => exitPlan(ctx), {
              label: "Exit Plan Mode",
              description: "Leave planning-first mode and return to normal execution posture.",
              estimate: "instant",
            }),
          }
        : {
            enter_plan: action(
              {
                note: {
                  type: "string",
                  optional: true,
                  description: "Optional planning focus or constraint for this session.",
                },
              },
              async ({ note }) => enterPlan(ctx, typeof note === "string" ? note : undefined),
              {
                label: "Enter Plan Mode",
                description:
                  "Mark this session as planning-first. Does not hard-block mutations; prefer read/plan over writes.",
                estimate: "instant",
              },
            ),
          }),
      clear_plan: action(async () => clearPlan(ctx), {
        label: "Clear Plan Mode",
        description: "Remove plan-mode extension state from this session.",
        estimate: "instant",
      }),
    },
  };
}

export function createPlanModePlugin(): SessionRuntimePlugin {
  return {
    id: PLAN_MODE_PLUGIN_ID,
    version: "1.0.0",
    description:
      "Opt-in planning-first session mode. Extension-backed; disabled by default. Soft guidance only — not a mutation hard-block.",
    defaultEnabled: false,
    extensionNamespaces: [PLAN_EXTENSION_NAMESPACE],
    sessionNodes: (ctx) => [
      {
        path: "/plan",
        build: () => buildPlanDescriptor(ctx),
      },
    ],
    sessionSummary: (ctx) => {
      const plan = currentPlan(ctx);
      if (plan?.status !== "active") {
        return null;
      }
      return {
        props: {
          planMode: "active",
          planNote: plan.note ?? null,
        },
        summary: plan.note ? `plan: ${plan.note}` : "plan mode",
      };
    },
    clientCommands: (ctx) => [
      {
        id: "enter",
        available: (snapshot) =>
          planFromExtension(snapshot.extensions[PLAN_EXTENSION_NAMESPACE])?.status !== "active",
        execute: (_commandCtx, params) =>
          enterPlan(ctx, typeof params.note === "string" ? params.note : undefined),
      },
      {
        id: "exit",
        available: (snapshot) =>
          planFromExtension(snapshot.extensions[PLAN_EXTENSION_NAMESPACE])?.status === "active",
        execute: () => exitPlan(ctx),
      },
      {
        id: "clear",
        available: (snapshot) => snapshot.extensions[PLAN_EXTENSION_NAMESPACE] !== undefined,
        execute: () => clearPlan(ctx),
      },
    ],
    client: {
      actions: [
        {
          id: "plan:enter",
          label: "Enter Plan Mode",
          description: "Mark the session as planning-first",
          command: "enter",
          argument: {
            name: "note",
            description: "Optional planning focus",
            required: false,
            param: "note",
          },
          presentation: {
            tui: {
              slash: {
                name: "plan",
                signature: "[note]|exit|clear",
              },
            },
          },
        },
        {
          id: "plan:exit",
          label: "Exit Plan Mode",
          description: "Leave planning-first mode",
          command: "exit",
        },
        {
          id: "plan:clear",
          label: "Clear Plan Mode",
          description: "Remove plan-mode state",
          command: "clear",
        },
      ],
      indicators: [
        {
          id: "plan-status",
          source: "session.extensions.plan.state",
          template: "plan {note}",
          fields: {
            note: { format: "text" },
          },
          visibleWhen: { field: "status", equals: "active" },
          severity: {
            field: "status",
            map: {
              active: "info",
            },
          },
        },
      ],
      notifications: [
        {
          id: "plan-entered",
          source: "session.extensions.plan.state",
          field: "status",
          to: "active",
          message: "Plan mode on",
        },
        {
          id: "plan-exited",
          source: "session.extensions.plan.state",
          field: "status",
          to: "idle",
          message: "Plan mode off",
        },
      ],
    },
  };
}
