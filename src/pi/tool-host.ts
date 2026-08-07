import type { SloppyConfig } from "../config/schema";
import type { ProviderRuntimeHub } from "../core/hub";
import type { ImageRegistry } from "../core/images";
import type { AgentToolEvent, LocalRuntimeTool, RunLoopHooks } from "../core/loop/contracts";
import type { RuntimeToolSet } from "../core/tools";

/**
 * Shared host context for projecting Sloppy tools into pi AgentTools.
 */
export type SloppyPiToolHost = {
  hub: ProviderRuntimeHub;
  config: SloppyConfig;
  toolSet: RuntimeToolSet;
  localTools: LocalRuntimeTool[];
  iteration: number;
  onToolCall?: (summary: string) => void;
  onToolResult?: (summary: string) => void;
  onToolEvent?: (event: AgentToolEvent) => void;
  toolPolicy?: RunLoopHooks["toolPolicy"];
  transformInvoke?: RunLoopHooks["transformInvoke"];
  roleId?: string;
  signal?: AbortSignal;
  imageRegistry?: ImageRegistry;
};
