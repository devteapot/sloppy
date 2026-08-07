import type { JsonValue, SessionExtensionRecord } from "../../../session/types";

export const PLAN_MODE_PLUGIN_ID = "plan-mode";
export const PLAN_EXTENSION_NAMESPACE = "plan";
export const PLAN_EXTENSION_SCHEMA_VERSION = 1;
export const PLAN_EXTENSION_OWNER = {
  kind: "runtime" as const,
  id: PLAN_MODE_PLUGIN_ID,
  version: "1.0.0",
};

export type PlanModeStatus = "active" | "idle";

export type PlanModeState = {
  status: PlanModeStatus;
  note?: string;
  enteredAt?: string;
  updatedAt: string;
};

export function planFromExtension(
  record: SessionExtensionRecord | null | undefined,
): PlanModeState | null {
  if (!record || record.namespace !== PLAN_EXTENSION_NAMESPACE) {
    return null;
  }
  const status = statusValue(record.state.status);
  const updatedAt = stringValue(record.state.updatedAt) ?? record.updatedAt;
  if (!status) {
    return null;
  }
  const plan: PlanModeState = { status, updatedAt };
  const note = stringValue(record.state.note);
  if (note) {
    plan.note = note;
  }
  const enteredAt = stringValue(record.state.enteredAt);
  if (enteredAt) {
    plan.enteredAt = enteredAt;
  }
  return plan;
}

function statusValue(value: JsonValue | undefined): PlanModeStatus | undefined {
  return value === "active" || value === "idle" ? value : undefined;
}

function stringValue(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}
