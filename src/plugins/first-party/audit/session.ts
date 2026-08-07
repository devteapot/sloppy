import type { SessionRuntimePlugin } from "../../../session/plugins";

export const AUDIT_PLUGIN_ID = "audit";

/**
 * Product ownership for the JSONL event-log sink. Enable decision and bus
 * creation live in `enable.ts` / `bus.ts`; doctor check in `doctor.ts`.
 * Runtime assembly gates `createSessionEventBus` on audit enablement.
 */
export function createAuditPlugin(): SessionRuntimePlugin {
  return {
    id: AUDIT_PLUGIN_ID,
    version: "1.0.0",
    description:
      "Opt-in JSONL audit event log. Enable via plugins.audit.enabled or SLOPPY_EVENT_LOG / --event-log.",
    defaultEnabled: false,
    sessionSummary: (ctx) => {
      const logPath = ctx.config().plugins.audit?.logPath ?? process.env.SLOPPY_EVENT_LOG;
      if (!logPath) {
        return null;
      }
      return {
        props: {
          auditLogPath: logPath,
        },
        summary: `audit=${logPath}`,
      };
    },
  };
}
