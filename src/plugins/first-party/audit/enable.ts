import type { SloppyConfig } from "../../../config/schema";

/**
 * Resolve the JSONL audit log path.
 * Preference: plugins.audit.logPath, then SLOPPY_EVENT_LOG.
 */
export function resolveAuditLogPath(config: SloppyConfig): string | undefined {
  const configured = config.plugins.audit?.logPath?.trim();
  if (configured) {
    return configured;
  }
  const fromEnv = process.env.SLOPPY_EVENT_LOG?.trim();
  return fromEnv || undefined;
}

/**
 * Audit is opt-in (default disabled). Env/CLI convenience paths also enable it:
 * SLOPPY_EVENT_LOG or an explicit plugins.audit.logPath enables the plugin even
 * when `enabled` is left at its default false.
 */
export function isAuditPluginEnabled(config: SloppyConfig): boolean {
  if (config.plugins.audit?.enabled === true) {
    return true;
  }
  return Boolean(resolveAuditLogPath(config));
}
