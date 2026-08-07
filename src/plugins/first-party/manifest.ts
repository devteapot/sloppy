import type { SloppyConfig } from "../../config/schema";
import { isAuditPluginEnabled } from "./audit/enable";

export type FirstPartyPluginMetadata = {
  id: keyof SloppyConfig["plugins"] & string;
  version: string;
  description?: string;
  defaultEnabled: boolean;
  providerIds?: string[];
  extensionNamespaces?: string[];
};

export const FIRST_PARTY_PLUGIN_MANIFEST = [
  {
    id: "persistent-goal",
    version: "1.0.0",
    defaultEnabled: false,
    description: "Persistent long-running session objective controls.",
    extensionNamespaces: ["goal"],
  },
  {
    id: "plan-mode",
    version: "1.0.0",
    defaultEnabled: false,
    description:
      "Opt-in planning-first session mode (soft guidance over /plan; not a mutation hard-block).",
    extensionNamespaces: ["plan"],
  },
  {
    id: "audit",
    version: "1.0.0",
    defaultEnabled: false,
    description: "Opt-in JSONL audit event log (plugins.audit or SLOPPY_EVENT_LOG / --event-log).",
  },
  {
    id: "autonomy",
    version: "1.0.0",
    defaultEnabled: true,
    description:
      "Session approval-mode product surface (normal/auto). Enabled by default per ADR 0008.",
  },
  {
    id: "apps",
    version: "1.0.0",
    defaultEnabled: true,
    description: "External app discovery and load/unload controls.",
    providerIds: ["apps"],
  },
  {
    id: "terminal",
    version: "1.0.0",
    defaultEnabled: true,
    description: "Terminal command execution provider.",
    providerIds: ["terminal"],
  },
  {
    id: "filesystem",
    version: "1.0.0",
    defaultEnabled: true,
    description: "Workspace filesystem state and file editing provider.",
    providerIds: ["filesystem"],
  },
  {
    id: "memory",
    version: "1.0.0",
    defaultEnabled: false,
    description: "Session memory provider.",
    providerIds: ["memory"],
  },
  {
    id: "repl",
    version: "1.0.0",
    defaultEnabled: false,
    description:
      "Persistent TypeScript/JavaScript REPL provider (Bun worker + node:vm) for RLM-style prompt-as-variable workflows.",
    providerIds: ["repl"],
  },
  {
    id: "harness",
    version: "1.0.0",
    defaultEnabled: false,
    description:
      "Continual harness ledger of supplemental prompt notes, memories, and subagent specs with refine/rollback.",
    extensionNamespaces: ["harness"],
  },
  {
    id: "skills",
    version: "1.0.0",
    defaultEnabled: false,
    description: "Hermes-style skill discovery and management provider.",
    providerIds: ["skills"],
  },
  {
    id: "meta-runtime",
    version: "1.0.0",
    defaultEnabled: false,
    description: "Optional topology and self-evolution provider.",
    providerIds: ["meta-runtime"],
  },
  {
    id: "web",
    version: "1.0.0",
    defaultEnabled: false,
    description: "Web search and read provider.",
    providerIds: ["web"],
  },
  {
    id: "browser",
    version: "1.0.0",
    defaultEnabled: false,
    description: "SIMULATED: fake browser navigate/screenshot state for demos (no real browser).",
    providerIds: ["browser"],
  },
  {
    id: "cron",
    version: "1.0.0",
    defaultEnabled: false,
    description: "Scheduled job provider.",
    providerIds: ["cron"],
  },
  {
    id: "messaging",
    version: "1.0.0",
    defaultEnabled: false,
    description: "Internal typed messaging provider.",
    providerIds: ["messaging"],
  },
  {
    id: "delegation",
    version: "1.0.0",
    defaultEnabled: false,
    description: "Delegated child-agent provider and wait tool.",
    providerIds: ["delegation"],
  },
  {
    id: "spec",
    version: "1.0.0",
    defaultEnabled: false,
    description: "Workspace specification provider.",
    providerIds: ["spec"],
  },
  {
    id: "vision",
    version: "1.0.0",
    defaultEnabled: false,
    description:
      "SIMULATED: fake camera capture/analyze state for demos (no real camera/vision model).",
    providerIds: ["vision"],
  },
  {
    id: "workspaces",
    version: "1.0.0",
    defaultEnabled: false,
    description: "Workspace and scoped config provider.",
    providerIds: ["workspaces"],
  },
  {
    id: "a2a",
    version: "1.0.0",
    defaultEnabled: false,
    description: "A2A interoperability provider.",
    providerIds: ["a2a"],
  },
  {
    id: "mcp",
    version: "1.0.0",
    defaultEnabled: false,
    description: "MCP compatibility provider.",
    providerIds: ["mcp"],
  },
] as const satisfies readonly FirstPartyPluginMetadata[];

export const FIRST_PARTY_PLUGIN_BY_ID = new Map(
  FIRST_PARTY_PLUGIN_MANIFEST.map((plugin) => [plugin.id, plugin]),
);

export function firstPartyPluginMetadata(
  id: FirstPartyPluginMetadata["id"],
): FirstPartyPluginMetadata {
  const plugin = FIRST_PARTY_PLUGIN_BY_ID.get(id);
  if (!plugin) {
    throw new Error(`Unknown first-party plugin metadata: ${id}`);
  }
  return plugin;
}

export function isFirstPartyPluginEnabled(
  config: SloppyConfig,
  plugin: FirstPartyPluginMetadata,
): boolean {
  if (plugin.id === "audit") {
    return isAuditPluginEnabled(config);
  }
  return config.plugins[plugin.id]?.enabled ?? plugin.defaultEnabled;
}

export function activeFirstPartyPluginMetadata(config: SloppyConfig): FirstPartyPluginMetadata[] {
  return FIRST_PARTY_PLUGIN_MANIFEST.filter((plugin) => isFirstPartyPluginEnabled(config, plugin));
}
