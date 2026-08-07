import type { ApprovalMode } from "../../../session/types";
import type { PluginRuntimeContext, SessionRuntimePlugin } from "../../../session/plugins";

export const AUTONOMY_PLUGIN_ID = "autonomy";

const AUTONOMY_DISABLED_MESSAGE =
  "Approval mode 'auto' requires plugins.autonomy (enabled by default). Set plugins.autonomy.enabled: true.";

function currentMode(ctx: PluginRuntimeContext): ApprovalMode {
  return ctx.snapshot().approvalPolicy.mode;
}

function resolveMode(
  current: ApprovalMode,
  requested: string | undefined,
): ApprovalMode | "show" | null {
  if (!requested || requested === "show") {
    return "show";
  }
  if (requested === "toggle") {
    return current === "auto" ? "normal" : "auto";
  }
  if (requested === "normal" || requested === "auto") {
    return requested;
  }
  return null;
}

function showMode(ctx: PluginRuntimeContext): { mode: ApprovalMode } {
  return { mode: currentMode(ctx) };
}

function setMode(
  ctx: PluginRuntimeContext,
  requested: string | undefined,
): { mode: ApprovalMode } | { error: string } {
  const resolved = resolveMode(currentMode(ctx), requested);
  if (resolved === null) {
    return { error: "Usage: /approval [normal|auto|toggle]" };
  }
  if (resolved === "show") {
    return showMode(ctx);
  }
  return ctx.setApprovalMode(resolved);
}

/**
 * Product policy plugin for Session approval mode UX (ADR 0008).
 * Core keeps ApprovalQueue, approvalPolicy persistence, setApprovalMode,
 * scheduleAutoApprovals, and RPC approval.setMode. This plugin owns the
 * client slash/indicator surface and gates auto mode when disabled.
 */
export function createAutonomyPlugin(): SessionRuntimePlugin {
  return {
    id: AUTONOMY_PLUGIN_ID,
    version: "1.0.0",
    description:
      "Session approval-mode product surface (normal/auto). Enabled by default per ADR 0008; disable to clamp auto mode off.",
    defaultEnabled: true,
    sessionSummary: (ctx) => {
      const mode = currentMode(ctx);
      return {
        props: {
          approvalMode: mode,
        },
        summary: mode === "auto" ? "approval=auto" : undefined,
      };
    },
    clientCommands: (ctx) => [
      {
        id: "show",
        execute: () => showMode(ctx),
      },
      {
        id: "set_mode",
        execute: (_commandCtx, params) => {
          const raw =
            typeof params.mode === "string"
              ? params.mode
              : typeof params.argument === "string"
                ? params.argument
                : undefined;
          const result = setMode(ctx, raw?.trim().toLowerCase());
          if ("error" in result) {
            throw new Error(result.error);
          }
          return result;
        },
      },
      {
        id: "toggle",
        execute: () => {
          const result = setMode(ctx, "toggle");
          if ("error" in result) {
            throw new Error(result.error);
          }
          return result;
        },
      },
    ],
    client: {
      actions: [
        {
          id: "approval:show",
          label: "Show Approval Mode",
          description: "Show the session approval mode",
          command: "show",
        },
        {
          id: "approval:set_mode",
          label: "Set Approval Mode",
          description: "Set the session approval mode to normal or auto",
          command: "set_mode",
          argument: {
            name: "mode",
            description: "normal, auto, or toggle",
            required: false,
            param: "mode",
          },
          presentation: {
            tui: {
              slash: {
                name: "approval",
                signature: "[normal|auto|toggle]",
                aliases: ["approval-mode"],
              },
            },
          },
        },
        {
          id: "approval:toggle",
          label: "Toggle Approval Mode",
          description: "Switch the session between normal and auto approvals",
          command: "toggle",
        },
      ],
      indicators: [
        {
          id: "approval-auto",
          source: "",
          template: "auto",
          visibleWhen: { field: "approvalMode", equals: "auto" },
          severity: {
            field: "approvalMode",
            map: {
              auto: "warning",
            },
          },
        },
      ],
      notifications: [
        {
          id: "approval-auto-on",
          source: "",
          field: "approvalMode",
          to: "auto",
          message: "Approval mode: auto",
        },
        {
          id: "approval-auto-off",
          source: "",
          field: "approvalMode",
          to: "normal",
          message: "Approval mode: normal",
        },
      ],
    },
  };
}

export { AUTONOMY_DISABLED_MESSAGE };
