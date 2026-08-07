import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { LlmTool } from "@slop-ai/consumer/browser";
import { Type } from "typebox";

import type { SloppyConfig } from "../config/schema";
import type { ProviderRuntimeHub } from "../core/hub";
import type {
  AgentToolEvent,
  AgentToolInvocation,
  LocalRuntimeTool,
  PendingApprovalContinuation,
  RunLoopHooks,
} from "../core/loop/contracts";
import { executeToolCall } from "../core/loop/tool-executor";
import type { RuntimeToolSet } from "../core/tools";
import type { ToolUseContentBlock } from "../llm/types";

export type SloppyPiToolHost = {
  hub: ProviderRuntimeHub;
  config: SloppyConfig;
  toolSet: RuntimeToolSet;
  localTools: LocalRuntimeTool[];
  iteration: number;
  toolCalls: ToolUseContentBlock[];
  completedResults: Array<{ toolCallId: string; block: import("../llm/types").ToolResultContentBlock }>;
  pendingApproval: PendingApprovalContinuation | null;
  onToolCall?: (summary: string) => void;
  onToolResult?: (summary: string) => void;
  onToolEvent?: (event: AgentToolEvent) => void;
  toolPolicy?: RunLoopHooks["toolPolicy"];
  transformInvoke?: RunLoopHooks["transformInvoke"];
  roleId?: string;
  signal?: AbortSignal;
};

function jsonSchemaToLooseTypeBox(schema: LlmTool["input_schema"]): AgentTool["parameters"] {
  // Affordance schemas are already JSON Schema objects. TypeBox accepts them at
  // runtime for validation when cast; keep additionalProperties permissive.
  if (schema && typeof schema === "object") {
    return schema as AgentTool["parameters"];
  }
  return Type.Object({}, { additionalProperties: true });
}

function resolutionExecutionMode(
  toolSet: RuntimeToolSet,
  toolName: string,
): "parallel" | "sequential" {
  const resolution = toolSet.resolve(toolName);
  if (!resolution) {
    return "sequential";
  }
  if (resolution.kind === "observation") {
    return resolution.action === "query_state" ? "parallel" : "sequential";
  }
  return resolution.idempotent && !resolution.dangerous ? "parallel" : "sequential";
}

/**
 * Project Sloppy runtime tools (observation + affordance + local) as pi AgentTools.
 * Execution stays routed through Sloppy's tool executor so approvals and policy apply.
 */
export function buildSloppyAgentTools(host: Omit<SloppyPiToolHost, "toolCalls" | "completedResults" | "pendingApproval"> & {
  box: {
    toolCalls: ToolUseContentBlock[];
    completedResults: SloppyPiToolHost["completedResults"];
    pendingApproval: PendingApprovalContinuation | null;
  };
}): AgentTool[] {
  const tools: AgentTool[] = [];

  for (const tool of host.toolSet.tools) {
    tools.push({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: jsonSchemaToLooseTypeBox(tool.input_schema),
      executionMode: resolutionExecutionMode(host.toolSet, tool.name),
      execute: async (toolCallId, args, signal) =>
        executeViaSloppy(host, toolCallId, tool.name, args as Record<string, unknown>, signal),
    });
  }

  for (const local of host.localTools) {
    tools.push({
      name: local.tool.name,
      label: local.tool.name,
      description: local.tool.description,
      parameters: jsonSchemaToLooseTypeBox(local.tool.input_schema),
      executionMode: "sequential",
      execute: async (toolCallId, args, signal) =>
        executeViaSloppy(host, toolCallId, local.tool.name, args as Record<string, unknown>, signal),
    });
  }

  return tools;
}

async function executeViaSloppy(
  host: Omit<SloppyPiToolHost, "toolCalls" | "completedResults" | "pendingApproval"> & {
    box: {
      toolCalls: ToolUseContentBlock[];
      completedResults: SloppyPiToolHost["completedResults"];
      pendingApproval: PendingApprovalContinuation | null;
    };
  },
  toolCallId: string,
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<AgentToolResult<unknown>> {
  if (host.box.pendingApproval) {
    return {
      content: [{ type: "text", text: "Skipped because a prior tool is awaiting approval." }],
      details: { skippedForApproval: true },
      terminate: true,
    };
  }

  const toolUse: ToolUseContentBlock = {
    type: "tool_use",
    id: toolCallId,
    name: toolName,
    input: args,
  };
  if (!host.box.toolCalls.some((call) => call.id === toolCallId)) {
    host.box.toolCalls.push(toolUse);
  }

  const result = await executeToolCall({
    toolUse,
    toolSet: host.toolSet,
    localTools: host.localTools,
    hub: host.hub,
    config: host.config,
    onToolCall: host.onToolCall,
    onToolResult: host.onToolResult,
    onToolEvent: host.onToolEvent,
    toolPolicy: host.toolPolicy,
    transformInvoke: host.transformInvoke,
    roleId: host.roleId,
    signal: signal ?? host.signal,
  });

  if (result.kind === "approval_requested") {
    const nextIndex = host.box.toolCalls.findIndex((call) => call.id === toolCallId);
    host.box.pendingApproval = {
      blockedInvocation: result.invocation,
      iteration: host.iteration,
      toolCalls: [...host.box.toolCalls],
      nextToolCallIndex: nextIndex >= 0 ? nextIndex + 1 : host.box.toolCalls.length,
      toolResults: host.box.completedResults.map((item) => item.block),
    };
    return {
      content: [
        {
          type: "text",
          text: `Awaiting user approval (${result.approvalId}): ${result.summary}`,
        },
      ],
      details: {
        sloppyApproval: true,
        approvalId: result.approvalId,
        invocation: result.invocation,
      },
      terminate: true,
    };
  }

  if (result.kind === "cancelled") {
    throw new Error("Tool execution cancelled.");
  }

  host.box.completedResults.push({ toolCallId, block: result.result.block });
  if (result.result.block.isError) {
    throw new Error(result.result.block.content);
  }

  return {
    content: [{ type: "text", text: result.result.block.content }],
    details: {
      summary: result.result.summary,
      status: result.status,
      taskId: result.taskId,
      invocation: result.invocation,
    },
  };
}

export type { AgentToolInvocation };
