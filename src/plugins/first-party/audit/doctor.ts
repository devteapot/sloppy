import { mkdir, open } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import type { RuntimeDoctorCheck, RuntimeDoctorContext } from "../../../runtime/doctor-types";
import { resolveAuditLogPath } from "./enable";

/**
 * Doctor check for the audit JSONL sink. Skips when no path is configured via
 * `--event-log`, `plugins.audit.logPath`, or `SLOPPY_EVENT_LOG`.
 */
export async function checkAuditLogPath({
  config,
  options,
}: RuntimeDoctorContext): Promise<RuntimeDoctorCheck> {
  const configuredPath = options.eventLogPath ?? resolveAuditLogPath(config);
  if (!configuredPath) {
    return {
      id: "audit-log",
      status: "skipped",
      summary: "No runtime audit log path configured.",
    };
  }

  const path = resolve(configuredPath);
  try {
    await mkdir(dirname(path), { recursive: true });
    const handle = await open(path, "a");
    await handle.close();
    return {
      id: "audit-log",
      status: "ok",
      summary: `Runtime audit log is writable at ${path}.`,
    };
  } catch (error) {
    return {
      id: "audit-log",
      status: "error",
      summary: `Runtime audit log is not writable at ${path}.`,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
