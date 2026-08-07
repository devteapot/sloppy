import { readFileSync } from "node:fs";
import { join } from "node:path";

import { action, type NodeDescriptor } from "@slop-ai/server";

import type {
  ActivePluginTurn,
  LocalRuntimeTool,
  PluginRuntimeContext,
  PluginTurnCompleteEvent,
  PluginTurnFailureEvent,
  SessionRuntimePlugin,
} from "../../../session/plugins";
import { SKILLS_SERVICE } from "../service-keys";
import { GOAL_EXTENSION_NAMESPACE, selectGoalSnapshot } from "./goal-schema";
import {
  accountGoalTurnState,
  buildGoalContinuationPrompt,
  buildGoalStartPrompt,
  clearGoalState,
  compactEvidence,
  createGoalState,
  goalTurnRequest,
  PERSISTENT_GOAL_PLUGIN_ID,
  PERSISTENT_GOAL_SKILL_NAME,
  recoverGoalSnapshot,
  updateGoalStatusState,
} from "./state";

function currentGoal(ctx: PluginRuntimeContext) {
  return selectGoalSnapshot(ctx.snapshot());
}

function buildGoalDescriptor(
  ctx: PluginRuntimeContext,
  controls: {
    createGoal(
      ctx: PluginRuntimeContext,
      params: Record<string, unknown>,
    ): Promise<{
      status: "started" | "queued";
      goalId: string;
      turnId?: string;
      queuedMessageId?: string;
      position?: number;
    }>;
    pauseGoal(ctx: PluginRuntimeContext, message?: string): { status: string };
    resumeGoal(ctx: PluginRuntimeContext, message?: string): { status: string };
    completeGoal(ctx: PluginRuntimeContext, message?: string): { status: string };
    clearGoal(ctx: PluginRuntimeContext): { status: string };
  },
): NodeDescriptor {
  const goal = currentGoal(ctx);
  const baseActions = {
    create_goal: action(
      {
        objective: "string",
        token_budget: {
          type: "number",
          optional: true,
          description: "Optional total token budget for this goal.",
        },
      },
      async (params) => controls.createGoal(ctx, params),
      {
        label: "Create Goal",
        description:
          "Create or replace the persistent session goal and start or queue the first goal turn.",
        estimate: "instant",
      },
    ),
  };

  if (!goal) {
    return {
      type: "control",
      props: {
        exists: false,
        status: "none",
        message: "No active goal.",
      },
      summary: "Persistent session goal state.",
      actions: baseActions,
    };
  }

  return {
    type: "control",
    props: {
      exists: true,
      goal_id: goal.goalId,
      objective: goal.objective,
      status: goal.status,
      created_at: goal.createdAt,
      updated_at: goal.updatedAt,
      completed_at: goal.completedAt,
      token_budget: goal.tokenBudget,
      input_tokens: goal.inputTokens,
      output_tokens: goal.outputTokens,
      thinking_tokens: goal.thinkingTokens,
      total_tokens: goal.totalTokens,
      elapsed_ms: goal.elapsedMs,
      continuation_count: goal.continuationCount,
      last_turn_id: goal.lastTurnId,
      message: goal.message,
      evidence: goal.evidence ?? [],
      update_source: goal.updateSource,
      completion_source: goal.completionSource,
    },
    summary: goal.objective,
    actions: {
      ...baseActions,
      ...(goal.status === "active"
        ? {
            pause_goal: action(
              {
                message: {
                  type: "string",
                  description: "Optional pause reason.",
                },
              },
              async ({ message }) =>
                controls.pauseGoal(ctx, typeof message === "string" ? message : undefined),
              {
                label: "Pause Goal",
                description: "Pause automatic goal continuation.",
                estimate: "instant",
              },
            ),
          }
        : {}),
      ...(goal.status === "paused" || goal.status === "budget_limited"
        ? {
            resume_goal: action(
              {
                message: {
                  type: "string",
                  description: "Optional resume note.",
                },
              },
              async ({ message }) =>
                controls.resumeGoal(ctx, typeof message === "string" ? message : undefined),
              {
                label: "Resume Goal",
                description: "Resume automatic goal continuation.",
                estimate: "instant",
              },
            ),
          }
        : {}),
      ...(goal.status !== "complete"
        ? {
            complete_goal: action(
              {
                message: {
                  type: "string",
                  description: "Optional completion note.",
                },
              },
              async ({ message }) =>
                controls.completeGoal(ctx, typeof message === "string" ? message : undefined),
              {
                label: "Complete Goal",
                description: "Mark the persistent session goal complete.",
                estimate: "instant",
              },
            ),
          }
        : {}),
      clear_goal: action(async () => controls.clearGoal(ctx), {
        label: "Clear Goal",
        description: "Remove the persistent session goal state.",
        dangerous: true,
        estimate: "instant",
      }),
    },
  };
}

function buildGoalUpdateTool(
  ctx: PluginRuntimeContext,
  activeTurn: ActivePluginTurn,
): LocalRuntimeTool[] {
  const goal = currentGoal(ctx);
  const goalExtension = ctx.snapshot().extensions[GOAL_EXTENSION_NAMESPACE];
  if (!goal || goal.status === "complete" || goal.goalId !== activeTurn.runId) {
    return [];
  }

  return [
    {
      providerId: "session",
      path: "/goal",
      tool: {
        type: "function",
        function: {
          name: "slop_goal_update",
          description:
            "Report progress for the active persistent session goal. Use status=progress for evidence of forward movement, status=blocked when work cannot continue, and status=complete only when the objective is genuinely achieved.",
          parameters: {
            type: "object",
            properties: {
              status: {
                type: "string",
                enum: ["progress", "blocked", "complete"],
                description: "Goal report status.",
              },
              message: {
                type: "string",
                description: "Concise progress, blocker, or completion message.",
              },
              evidence: {
                type: "array",
                items: { type: "string" },
                description:
                  "Optional concrete evidence such as file paths changed, tests run, audit logs, or blockers observed.",
              },
            },
            required: ["status", "message"],
            additionalProperties: false,
          },
        },
      },
      execute: (params) => reportGoalUpdate(ctx, params, activeTurn.runId, goalExtension?.revision),
    },
  ];
}

function reportGoalUpdate(
  ctx: PluginRuntimeContext,
  params: Record<string, unknown>,
  expectedGoalId: string,
  expectedRevision: number | undefined,
): {
  status: "ok" | "error";
  summary: string;
  content: unknown;
  isError?: boolean;
} {
  const goal = currentGoal(ctx);
  if (!goal || goal.goalId !== expectedGoalId) {
    return {
      status: "error",
      summary: "Goal update no longer matches the active goal turn.",
      content: {
        status: "error",
        error: {
          code: "goal_mismatch",
          message:
            "The goal update was produced by a stale goal turn and was not applied to the current goal.",
        },
      },
      isError: true,
    };
  }

  const reportStatus = typeof params.status === "string" ? params.status : "";
  if (reportStatus !== "progress" && reportStatus !== "blocked" && reportStatus !== "complete") {
    return {
      status: "error",
      summary: "Goal update status must be progress, blocked, or complete.",
      content: {
        status: "error",
        error: {
          code: "invalid_goal_status",
          message: "Goal update status must be progress, blocked, or complete.",
        },
      },
      isError: true,
    };
  }

  const message = typeof params.message === "string" ? params.message.trim() : "";
  if (!message) {
    return {
      status: "error",
      summary: "Goal update message cannot be empty.",
      content: {
        status: "error",
        error: {
          code: "invalid_goal_message",
          message: "Goal update message cannot be empty.",
        },
      },
      isError: true,
    };
  }

  const evidence = compactEvidence(params.evidence);
  try {
    if (reportStatus === "progress") {
      updateGoalStatusState(
        ctx,
        "active",
        {
          message,
          evidence,
          source: "model",
        },
        { expectedGoalId, expectedRevision },
      );
    } else if (reportStatus === "blocked") {
      updateGoalStatusState(
        ctx,
        "paused",
        {
          message: `Blocked: ${message}`,
          evidence,
          source: "model",
        },
        { expectedGoalId, expectedRevision },
      );
    } else {
      updateGoalStatusState(
        ctx,
        "complete",
        {
          message,
          evidence,
          source: "model",
        },
        { expectedGoalId, expectedRevision },
      );
    }
  } catch {
    return {
      status: "error",
      summary: "Goal update no longer matches the active goal turn.",
      content: {
        status: "error",
        error: {
          code: "goal_mismatch",
          message:
            "The goal update was produced by a stale goal turn and was not applied to the current goal.",
        },
      },
      isError: true,
    };
  }

  const updated = currentGoal(ctx);
  return {
    status: "ok",
    summary: `Goal ${reportStatus}: ${message}`,
    content: {
      status: "ok",
      data: {
        goal_id: updated?.goalId,
        status: updated?.status,
        message: updated?.message,
        evidence_count: updated?.evidence?.length ?? 0,
        update_source: updated?.updateSource,
        completion_source: updated?.completionSource,
      },
    },
  };
}

export function createPersistentGoalPlugin(): SessionRuntimePlugin {
  let goalSkillContent: string | null = null;

  async function loadSkillContent(ctx: PluginRuntimeContext): Promise<string> {
    if (goalSkillContent) {
      return goalSkillContent;
    }

    try {
      const skills = ctx.getRuntimeService(SKILLS_SERVICE);
      const viewed = await skills?.viewSkill(PERSISTENT_GOAL_SKILL_NAME);
      if (viewed?.content.trim()) {
        goalSkillContent = viewed.content;
        return viewed.content;
      }
    } catch {
      // Fall back to bundled skill below.
    }

    const builtinSkillsDir = ctx.config().plugins.skills.builtinSkillsDir ?? "skills";
    const path = join(builtinSkillsDir, "runtime", PERSISTENT_GOAL_SKILL_NAME, "SKILL.md");
    try {
      const content = readFileSync(path, "utf8");
      if (content.trim().length > 0) {
        goalSkillContent = content;
        return content;
      }
    } catch {
      // handled below
    }

    throw new Error(
      "Cannot create a persistent goal because the persistent-goal skill could not be resolved.",
    );
  }

  function skillContentForContinuation(ctx: PluginRuntimeContext): string | null {
    if (goalSkillContent) {
      return goalSkillContent;
    }
    const builtinSkillsDir = ctx.config().plugins.skills.builtinSkillsDir ?? "skills";
    const path = join(builtinSkillsDir, "runtime", PERSISTENT_GOAL_SKILL_NAME, "SKILL.md");
    try {
      const content = readFileSync(path, "utf8");
      if (content.trim().length > 0) {
        goalSkillContent = content;
        return content;
      }
    } catch {
      return null;
    }
    return null;
  }

  async function createGoal(
    ctx: PluginRuntimeContext,
    params: Record<string, unknown>,
  ): Promise<{
    status: "started" | "queued";
    goalId: string;
    turnId?: string;
    queuedMessageId?: string;
    position?: number;
  }> {
    const objective = typeof params.objective === "string" ? params.objective.trim() : "";
    if (!objective) {
      throw new Error("Goal objective cannot be empty.");
    }

    const tokenBudget =
      typeof params.token_budget === "number" && Number.isFinite(params.token_budget)
        ? Math.max(1, Math.floor(params.token_budget))
        : undefined;

    await ctx.ensureReady();
    const skillContent = await loadSkillContent(ctx);
    const goalId = createGoalState(ctx, {
      objective,
      tokenBudget,
      message: "Goal active.",
    });
    ctx.audit({
      kind: "goal_created",
      goalId,
      tokenBudget,
    });

    const request = goalTurnRequest({
      goalId,
      text: buildGoalStartPrompt(objective, skillContent),
      continuation: false,
    });

    if (ctx.snapshot().turn.turnId) {
      const queued = ctx.queueTurn(request);
      ctx.audit({
        kind: "turn_queued",
        queuedMessageId: queued.queuedMessageId,
        position: queued.position,
        source: "goal",
        goalId,
        continuation: false,
      });
      return {
        status: "queued",
        goalId,
        queuedMessageId: queued.queuedMessageId,
        position: queued.position,
      };
    }

    const started = ctx.startTurn(request);
    return {
      status: "started",
      goalId,
      turnId: started.turnId,
    };
  }

  function pauseGoal(ctx: PluginRuntimeContext, message?: string): { status: string } {
    const goalId = currentGoal(ctx)?.goalId;
    updateGoalStatusState(ctx, "paused", { message, source: "user" });
    ctx.audit({ kind: "goal_status", goalId, status: "paused", source: "user" });
    return { status: "paused" };
  }

  function resumeGoal(ctx: PluginRuntimeContext, message?: string): { status: string } {
    const goalId = currentGoal(ctx)?.goalId;
    updateGoalStatusState(ctx, "active", { message, source: "user" });
    ctx.audit({ kind: "goal_status", goalId, status: "active", source: "user" });
    ctx.drainQueue();
    return { status: "active" };
  }

  function completeGoal(ctx: PluginRuntimeContext, message?: string): { status: string } {
    const goalId = currentGoal(ctx)?.goalId;
    updateGoalStatusState(ctx, "complete", { message, source: "user" });
    ctx.audit({ kind: "goal_status", goalId, status: "complete", source: "user" });
    return { status: "complete" };
  }

  function clearGoal(ctx: PluginRuntimeContext): { status: string } {
    const goalId = currentGoal(ctx)?.goalId;
    clearGoalState(ctx);
    ctx.audit({ kind: "goal_cleared", goalId });
    return { status: "cleared" };
  }

  function pauseActiveGoal(
    ctx: PluginRuntimeContext,
    pluginTurn: ActivePluginTurn,
    message: string,
  ): void {
    const goal = currentGoal(ctx);
    if (goal?.status === "active" && goal.goalId === pluginTurn.runId) {
      updateGoalStatusState(ctx, "paused", { message, source: "runtime" });
      ctx.audit({
        kind: "goal_status",
        goalId: goal.goalId,
        status: "paused",
        source: "runtime",
      });
    }
  }

  const goalControls = {
    createGoal,
    pauseGoal,
    resumeGoal,
    completeGoal,
    clearGoal,
  };

  return {
    id: PERSISTENT_GOAL_PLUGIN_ID,
    version: "1.0.0",
    description: "Persistent long-running session objective controls.",
    recoverSnapshot: recoverGoalSnapshot,
    sessionNodes: () => [
      {
        path: "/goal",
        build: (nodeCtx) => buildGoalDescriptor(nodeCtx, goalControls),
      },
    ],
    localTools: (ctx, activeTurn) =>
      activeTurn?.pluginId === PERSISTENT_GOAL_PLUGIN_ID
        ? buildGoalUpdateTool(ctx, activeTurn)
        : [],
    acceptQueuedTurn: (message, ctx) => {
      const goalId = message.pluginRunId;
      if (!goalId) {
        return null;
      }
      const goal = currentGoal(ctx);
      if (!goal || goal.status !== "active" || goal.goalId !== goalId) {
        return null;
      }
      return goalTurnRequest({
        goalId,
        text: message.text,
        continuation: message.continuation === true,
      });
    },
    nextTurn: (ctx) => {
      const goal = currentGoal(ctx);
      if (!goal || goal.status !== "active") {
        return null;
      }
      const skillContent = skillContentForContinuation(ctx);
      if (!skillContent) {
        updateGoalStatusState(ctx, "paused", {
          message: "Goal paused because the persistent-goal skill could not be resolved.",
          source: "runtime",
        });
        ctx.audit({
          kind: "goal_status",
          goalId: goal.goalId,
          status: "paused",
          source: "runtime",
        });
        return null;
      }
      return goalTurnRequest({
        goalId: goal.goalId,
        text: buildGoalContinuationPrompt(goal, skillContent),
        continuation: true,
      });
    },
    onTurnComplete: (event: PluginTurnCompleteEvent, ctx) => {
      const goal = currentGoal(ctx);
      if (!goal || goal.goalId !== event.pluginTurn.runId) {
        return;
      }
      accountGoalTurnState(ctx, {
        turnId: event.turnId,
        inputTokens: event.result.usage?.inputTokens,
        outputTokens: event.result.usage?.outputTokens,
        thinkingTokens: event.result.usage?.thinkingTokens,
        elapsedMs: event.elapsedMs,
        continuation: event.pluginTurn.continuation,
        usedTools: event.usedTools,
      });
    },
    onTurnFailure: (event: PluginTurnFailureEvent, ctx) => {
      pauseActiveGoal(
        ctx,
        event.pluginTurn,
        event.cancelled
          ? "Goal paused after turn cancellation."
          : `Goal paused after turn failure: ${event.message}`,
      );
    },
    sessionSummary: (ctx) => {
      const goal = currentGoal(ctx);
      return {
        props: {
          goalStatus: goal?.status ?? "none",
          goalObjective: goal?.objective ?? null,
          goalTotalTokens: goal?.totalTokens ?? 0,
        },
        summary: `goal=${goal?.status ?? "none"}`,
      };
    },
    autoCloseBlockers: (ctx) => {
      const goal = currentGoal(ctx);
      return goal?.status === "active"
        ? [{ id: `goal:${goal.goalId}`, label: "Persistent goal active" }]
        : [];
    },
    clientCommands: (ctx) => [
      {
        id: "create",
        available: (snapshot) => selectGoalSnapshot(snapshot) === null,
        execute: (_commandCtx, params) => goalControls.createGoal(ctx, params),
      },
      {
        id: "pause",
        available: (snapshot) => selectGoalSnapshot(snapshot)?.status === "active",
        execute: (_commandCtx, params) =>
          goalControls.pauseGoal(
            ctx,
            typeof params.message === "string" ? params.message : undefined,
          ),
      },
      {
        id: "resume",
        available: (snapshot) => {
          const status = selectGoalSnapshot(snapshot)?.status;
          return status === "paused" || status === "budget_limited";
        },
        execute: (_commandCtx, params) =>
          goalControls.resumeGoal(
            ctx,
            typeof params.message === "string" ? params.message : undefined,
          ),
      },
      {
        id: "complete",
        available: (snapshot) => {
          const goal = selectGoalSnapshot(snapshot);
          return goal !== null && goal.status !== "complete";
        },
        execute: (_commandCtx, params) =>
          goalControls.completeGoal(
            ctx,
            typeof params.message === "string" ? params.message : undefined,
          ),
      },
      {
        id: "clear",
        available: (snapshot) => selectGoalSnapshot(snapshot) !== null,
        execute: () => goalControls.clearGoal(ctx),
      },
    ],
    client: {
      actions: [
        {
          id: "goal:create",
          label: "Create Goal",
          description: "Create a persistent session goal",
          command: "create",
          argument: {
            name: "objective",
            description: "Goal objective",
            required: true,
            param: "objective",
          },
          presentation: {
            tui: {
              slash: {
                name: "goal",
                signature: "<objective>|pause|resume|complete|clear",
              },
            },
          },
        },
        {
          id: "goal:pause",
          label: "Pause Goal",
          description: "Pause automatic goal continuation",
          command: "pause",
        },
        {
          id: "goal:resume",
          label: "Resume Goal",
          description: "Resume automatic goal continuation",
          command: "resume",
        },
        {
          id: "goal:complete",
          label: "Complete Goal",
          description: "Mark the active goal complete",
          command: "complete",
        },
        {
          id: "goal:clear",
          label: "Clear Goal",
          description: "Clear the active goal state",
          command: "clear",
        },
      ],
      indicators: [
        {
          id: "goal-status",
          source: "session.extensions.goal.state",
          template: "goal {status} · {totalTokens} tokens",
          fields: {
            status: { format: "text" },
            totalTokens: { format: "number" },
          },
          visibleWhen: { field: "status" },
          severity: {
            field: "status",
            map: {
              active: "info",
              paused: "warning",
              complete: "success",
            },
          },
        },
      ],
      notifications: [
        {
          id: "goal-complete",
          source: "session.extensions.goal.state",
          field: "status",
          to: "complete",
          message: "Goal complete: {objective}",
        },
      ],
    },
  };
}
