import type { SloppyConfig } from "../../../config/schema";
import {
  type AgentEventActor,
  type AgentEventBus,
  createAgentEventBus,
  type ToolEventEnricher,
} from "../../../session/event-bus";
import { isAuditPluginEnabled, resolveAuditLogPath } from "./enable";

export type CreateAuditEventBusOptions = {
  actor: AgentEventActor;
  toolEventEnrichers?: readonly ToolEventEnricher[];
  /** Explicit path override (e.g. doctor/smoke `--event-log`). */
  logPath?: string;
};

/**
 * Create the JSONL audit event bus when audit is enabled and a log path resolves.
 * Core session assembly should call this instead of always-on createAgentEventBus.
 */
export function createAuditEventBus(
  config: SloppyConfig,
  options: CreateAuditEventBusOptions,
): AgentEventBus | null {
  if (!isAuditPluginEnabled(config) && !options.logPath) {
    return null;
  }
  const logPath = options.logPath?.trim() || resolveAuditLogPath(config);
  if (!logPath) {
    return null;
  }
  return createAgentEventBus({
    logPath,
    actor: options.actor,
    toolEventEnrichers: options.toolEventEnrichers,
  });
}

export type {
  AgentEventActor,
  AgentEventBus,
  ToolEventEnricher,
} from "../../../session/event-bus";
export { createAgentEventBus } from "../../../session/event-bus";
export { isAuditPluginEnabled, resolveAuditLogPath } from "./enable";
