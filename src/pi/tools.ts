import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";

import type { PendingApprovalContinuation } from "../core/loop/contracts";
import { executeToolCall } from "../core/loop/tool-executor";
import {
  isLlmAbortError,
  type ToolResultContentBlock,
  type ToolUseContentBlock,
} from "../llm/types";

import type { SloppyPiToolHost } from "./tool-host";

export type { AgentToolInvocation } from "../core/loop/contracts";
export type { SloppyPiToolHost } from "./tool-host";

function resolutionExecutionMode(
  toolSet: SloppyPiToolHost["toolSet"],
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

export type SloppyToolBox = {
  toolCalls: ToolUseContentBlock[];
  completedResults: Array<{ toolCallId: string; block: ToolResultContentBlock }>;
  pendingApproval: PendingApprovalContinuation | null;
};

/**
 * After pi finishes a parallel tool batch, rebuild approval continuation so
 * pre-barrier results and post-barrier deferred results match tool-scheduler.
 */
export function finalizePendingApproval(box: SloppyToolBox): PendingApprovalContinuation | null {
  const pending = box.pendingApproval;
  if (!pending) {
    return null;
  }

  const blockedId = pending.blockedInvocation.toolUseId;
  const blockedIndex = box.toolCalls.findIndex((call) => call.id === blockedId);
  const completedById = new Map(
    box.completedResults.map((item) => [item.toolCallId, item.block] as const),
  );

  const toolResults: ToolResultContentBlock[] = [];
  const deferredToolResults: NonNullable<PendingApprovalContinuation["deferredToolResults"]> = [];

  for (let index = 0; index < box.toolCalls.length; index += 1) {
    const call = box.toolCalls[index];
    if (!call || call.id === blockedId) {
      continue;
    }
    const block = completedById.get(call.id);
    if (!block) {
      continue;
    }
    if (blockedIndex >= 0 && index < blockedIndex) {
      toolResults.push(block);
    } else if (blockedIndex >= 0 && index > blockedIndex) {
      deferredToolResults.push({ toolCallIndex: index, result: block });
    } else {
      toolResults.push(block);
    }
  }

  return {
    blockedInvocation: pending.blockedInvocation,
    iteration: pending.iteration,
    toolCalls: [...box.toolCalls],
    nextToolCallIndex: blockedIndex >= 0 ? blockedIndex + 1 : box.toolCalls.length,
    toolResults,
    ...(deferredToolResults.length > 0 ? { deferredToolResults } : {}),
  };
}

/**
 * Project Sloppy runtime tools (observation + affordance + local) as pi AgentTools.
 * Execution stays routed through Sloppy's tool executor so approvals and policy apply.
 */
export function buildSloppyAgentTools(
  host: SloppyPiToolHost & {
    box: SloppyToolBox;
  },
): AgentTool[] {
  const tools: AgentTool[] = [];

  for (const tool of host.toolSet.tools) {
    const name = tool.function.name;
    tools.push({
      name,
      label: name,
      description: tool.function.description,
      // Keep schemas permissive; Sloppy's executor owns validation, including
      // malformed JSON `inputError` markers from the model adapter bridge.
      parameters: Type.Object({}, { additionalProperties: true }),
      executionMode: resolutionExecutionMode(host.toolSet, name),
      execute: async (toolCallId, args, signal) =>
        executeViaSloppy(host, toolCallId, name, args as Record<string, unknown>, signal),
    });
  }

  for (const local of host.localTools) {
    const name = local.tool.function.name;
    tools.push({
      name,
      label: name,
      description: local.tool.function.description,
      parameters: Type.Object({}, { additionalProperties: true }),
      executionMode: "sequential",
      execute: async (toolCallId, args, signal) =>
        executeViaSloppy(host, toolCallId, name, args as Record<string, unknown>, signal),
    });
  }

  return tools;
}

async function executeViaSloppy(
  host: SloppyPiToolHost & { box: SloppyToolBox },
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
  if (
    args &&
    typeof args === "object" &&
    "__sloppyInputError" in args &&
    args.__sloppyInputError &&
    typeof args.__sloppyInputError === "object"
  ) {
    const { __sloppyInputError, ...rest } = args as Record<string, unknown> & {
      __sloppyInputError: ToolUseContentBlock["inputError"];
    };
    toolUse.input = rest;
    toolUse.inputError = __sloppyInputError;
  }
  if (!host.box.toolCalls.some((call) => call.id === toolCallId)) {
    host.box.toolCalls.push(toolUse);
  } else {
    // Refresh args/inputError for the pre-captured assistant tool-call entry.
    const index = host.box.toolCalls.findIndex((call) => call.id === toolCallId);
    if (index >= 0) {
      host.box.toolCalls[index] = toolUse;
    }
  }

  const effectiveSignal = signal ?? host.signal;
  let result: Awaited<ReturnType<typeof executeToolCall>>;
  try {
    result = await executeToolCall(
      toolUse,
      host.toolSet,
      host.localTools,
      host.hub,
      host.config,
      host.onToolEvent,
      host.toolPolicy,
      host.transformInvoke,
      host.roleId,
      effectiveSignal,
      host.imageRegistry,
    );
  } catch (error) {
    // pi-agent-core swallows tool exceptions as error results and would otherwise
    // continue the tool loop. Abort must terminate the batch so runPiLoop can throw.
    if (isLlmAbortError(error) || effectiveSignal?.aborted) {
      return {
        content: [{ type: "text", text: "Operation aborted" }],
        details: { aborted: true },
        terminate: true,
      };
    }
    throw error;
  }

  if (effectiveSignal?.aborted) {
    return {
      content: [{ type: "text", text: "Operation aborted" }],
      details: { aborted: true },
      terminate: true,
    };
  }

  if (result.kind === "approval_requested") {
    const nextIndex = host.box.toolCalls.findIndex((call) => call.id === toolCallId);
    host.box.pendingApproval = {
      blockedInvocation: result.invocation,
      iteration: host.iteration,
      toolCalls: [...host.box.toolCalls],
      nextToolCallIndex: nextIndex >= 0 ? nextIndex + 1 : host.box.toolCalls.length,
      toolResults: host.box.completedResults.map((item) => item.block),
    };
    host.onToolCall?.(result.summary);
    host.onToolEvent?.({
      kind: "approval_requested",
      invocation: result.invocation,
      summary: result.summary,
      errorCode: result.errorCode,
      errorMessage: result.errorMessage,
      approvalId: result.approvalId,
    });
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

  host.box.completedResults.push({ toolCallId, block: result.result.block });
  host.onToolResult?.(result.result.summary);
  if (result.invocation) {
    host.onToolEvent?.({
      kind: "completed",
      invocation: result.invocation,
      summary: result.result.summary,
      status: result.status,
      taskId: result.taskId,
      errorCode: result.errorCode,
      errorMessage: result.errorMessage,
      result: result.activityResult,
    });
  }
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
