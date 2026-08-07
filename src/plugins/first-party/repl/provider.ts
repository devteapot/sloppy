import { action, createSlopServer, type ItemDescriptor, type SlopServer } from "@slop-ai/server";

import type { ProviderRuntimeHub } from "../../../core/hub";
import { createApprovalRequiredError, ProviderApprovalManager } from "../../../providers/approvals";
import type { RuntimeServiceRegistry } from "../../../runtime/services";
import { SKILLS_SERVICE } from "../service-keys";
import type { SkillsService } from "../skills/service";
import { ReplRuntime } from "./runtime";

export type ReplProviderOptions = {
  historyLimit?: number;
  defaultTimeoutMs?: number;
  maxOutputChars?: number;
  maxNamespacePreviews?: number;
  hostBridge?: boolean;
};

type InstalledSkillModule = {
  name: string;
  skillName: string;
  scope: string;
  installedAt: string;
};

/**
 * SLOP provider projecting a persistent Bun/node:vm REPL as observable state.
 * Large working context lives in `/namespace`; cells appear under `/history`.
 */
export class ReplProvider {
  readonly server: SlopServer;
  readonly approvals: ProviderApprovalManager;
  private readonly runtime: ReplRuntime;
  private readonly hostBridgeEnabled: boolean;
  private skillsService: SkillsService | null = null;
  private installedSkills = new Map<string, InstalledSkillModule>();

  constructor(options: ReplProviderOptions = {}) {
    this.hostBridgeEnabled = options.hostBridge ?? false;
    this.runtime = new ReplRuntime({
      historyLimit: options.historyLimit ?? 20,
      defaultTimeoutMs: options.defaultTimeoutMs ?? 30_000,
      maxOutputChars: options.maxOutputChars ?? 8000,
      maxNamespacePreviews: options.maxNamespacePreviews ?? 50,
      hostBridge: this.hostBridgeEnabled,
      onChange: () => this.server.refresh(),
    });

    this.server = createSlopServer({
      id: "repl",
      name: "REPL",
    });
    this.approvals = new ProviderApprovalManager(this.server);

    this.server.register("session", () => this.buildSessionDescriptor());
    this.server.register("namespace", () => this.buildNamespaceDescriptor());
    this.server.register("history", () => this.buildHistoryDescriptor());
    this.server.register("skills", () => this.buildSkillsDescriptor());
    this.server.register("approvals", () => this.approvals.buildDescriptor());
  }

  attachRuntime(hub: ProviderRuntimeHub, services: RuntimeServiceRegistry): { stop(): void } {
    this.skillsService = services.get(SKILLS_SERVICE) ?? null;
    this.runtime.setHostBridgeDeps({
      hub,
      services,
      enabled: this.hostBridgeEnabled,
    });
    return {
      stop: () => {
        this.runtime.setHostBridgeDeps(null);
        this.skillsService = null;
      },
    };
  }

  stop(): void {
    this.runtime.stop();
    this.server.stop();
  }

  private buildSessionDescriptor() {
    const status = this.runtime.getStatus();
    return {
      type: "context" as const,
      props: {
        worker_status: status.workerStatus,
        execution_count: status.executionCount,
        namespace_count: status.namespaceCount,
        running_tasks: status.runningTasks,
        host_bridge: status.hostBridge,
        installed_skills: this.installedSkills.size,
      },
      summary: "Persistent TypeScript/JavaScript REPL session and cell affordances.",
      actions: {
        execute: action(
          {
            code: "string",
            timeout_ms: {
              type: "number",
              optional: true,
              description: "Optional per-cell timeout in milliseconds.",
            },
          },
          async ({ code, timeout_ms }) => {
            const record = await this.runtime.execute(
              code,
              typeof timeout_ms === "number" ? timeout_ms : undefined,
            );
            this.server.refresh();
            return {
              cell_id: record.id,
              status: record.status,
              duration_ms: record.durationMs,
              stdout: record.stdout,
              stderr: record.stderr,
              value_preview: record.valuePreview,
              error: record.error,
              namespace_count: this.runtime.getNamespace().length,
            };
          },
          {
            label: "Execute Cell",
            description:
              "Run TypeScript/JavaScript in the persistent REPL. Variables survive across cells.",
            estimate: "slow",
            resultKind: "repl",
          },
        ),
        interrupt: action(async () => this.runtime.interrupt(), {
          label: "Interrupt",
          description: "Terminate the current cell. Resets the worker namespace.",
          estimate: "instant",
        }),
        reset: action(
          async () => {
            const approvalId = this.approvals.request({
              path: "/session",
              action: "reset",
              reason: "Resetting the REPL clears the persistent namespace and history.",
              dangerous: true,
              execute: async () => {
                const result = await this.runtime.reset();
                this.installedSkills.clear();
                this.server.refresh();
                return result;
              },
            });
            throw createApprovalRequiredError(
              `Resetting the REPL requires approval via /approvals/${approvalId}.`,
            );
          },
          {
            label: "Reset REPL",
            description: "Clear namespace and history. Requires approval.",
            dangerous: true,
            estimate: "instant",
          },
        ),
        install_skill: action(
          {
            name: {
              type: "string",
              description: "Skill name that declares metadata.sloppy.executable.",
            },
          },
          async ({ name }) => this.installSkillModule(name),
          {
            label: "Install Skill Module",
            description:
              "Load an executable skill module into the REPL namespace (approval-gated for non-session scopes).",
            estimate: "fast",
          },
        ),
        inspect_namespace: action(
          {
            name: {
              type: "string",
              optional: true,
              description: "Optional binding name. Omitting returns the full namespace summary.",
            },
            max_chars: {
              type: "number",
              optional: true,
            },
          },
          async ({ name, max_chars }) =>
            this.runtime.inspect(
              typeof name === "string" ? name : undefined,
              typeof max_chars === "number" ? max_chars : undefined,
            ),
          {
            label: "Inspect Namespace",
            description: "Inspect one binding or list the live namespace.",
            idempotent: true,
            estimate: "instant",
          },
        ),
      },
    };
  }

  private buildNamespaceDescriptor() {
    const items: ItemDescriptor[] = this.runtime.getNamespace().map((entry) => ({
      id: entry.name,
      props: {
        name: entry.name,
        type: entry.type,
        preview: entry.preview,
      },
      summary: `${entry.name}: ${entry.type}`,
      actions: {
        inspect: action(
          {
            max_chars: {
              type: "number",
              optional: true,
            },
          },
          async ({ max_chars }) =>
            this.runtime.inspect(entry.name, typeof max_chars === "number" ? max_chars : undefined),
          {
            label: "Inspect",
            description: "Inspect this binding.",
            idempotent: true,
            estimate: "instant",
          },
        ),
        drop: action(
          async () => {
            const approvalId = this.approvals.request({
              path: `/namespace/${entry.name}`,
              action: "drop",
              reason: `Drop namespace binding '${entry.name}'.`,
              dangerous: true,
              execute: async () => {
                const result = await this.runtime.drop(entry.name);
                this.installedSkills.delete(entry.name);
                this.server.refresh();
                return result;
              },
            });
            throw createApprovalRequiredError(
              `Dropping '${entry.name}' requires approval via /approvals/${approvalId}.`,
            );
          },
          {
            label: "Drop",
            description: "Remove this binding from the namespace.",
            dangerous: true,
            estimate: "instant",
          },
        ),
      },
    }));
    return {
      type: "collection" as const,
      props: {
        count: items.length,
      },
      summary: "Live REPL namespace bindings.",
      items,
    };
  }

  private buildHistoryDescriptor() {
    const items: ItemDescriptor[] = this.runtime.getHistory().map((cell) => ({
      id: cell.id,
      props: {
        id: cell.id,
        status: cell.status,
        started_at: cell.startedAt,
        finished_at: cell.finishedAt,
        duration_ms: cell.durationMs,
        code_preview: cell.code.slice(0, 160),
        stdout_preview: cell.stdout.slice(0, 240),
        stderr_preview: cell.stderr.slice(0, 240),
        value_preview: cell.valuePreview,
        error: cell.error,
      },
      summary: `${cell.status} · ${cell.durationMs}ms`,
      meta: {
        urgency: cell.status === "error" || cell.status === "timeout" ? "high" : "low",
      },
    }));
    return {
      type: "collection" as const,
      props: {
        count: items.length,
      },
      summary: "Recent REPL cells.",
      items,
    };
  }

  private buildSkillsDescriptor() {
    const items: ItemDescriptor[] = [...this.installedSkills.values()].map((skill) => ({
      id: skill.name,
      props: {
        name: skill.name,
        skill_name: skill.skillName,
        scope: skill.scope,
        installed_at: skill.installedAt,
      },
      summary: `Installed skill module ${skill.skillName}`,
    }));
    return {
      type: "collection" as const,
      props: {
        count: items.length,
      },
      summary: "Executable skill modules installed into the REPL.",
      items,
    };
  }

  private async installSkillModule(skillName: string): Promise<Record<string, unknown>> {
    if (!this.skillsService) {
      throw new Error("Skills service is unavailable. Enable the skills plugin.");
    }
    const module = await this.skillsService.getSkillModule(skillName);
    if (!module) {
      throw new Error(
        `Skill '${skillName}' does not declare metadata.sloppy.executable or its module is missing.`,
      );
    }

    const install = async () => {
      await this.runtime.installModule(module.importName, module.source);
      this.installedSkills.set(module.importName, {
        name: module.importName,
        skillName: module.skillName,
        scope: module.scope,
        installedAt: new Date().toISOString(),
      });
      this.server.refresh();
      return {
        status: "installed",
        name: module.importName,
        skill_name: module.skillName,
        scope: module.scope,
        exports: module.exports,
      };
    };

    if (module.scope === "session") {
      return install();
    }

    const approvalId = this.approvals.request({
      path: "/session",
      action: "install_skill",
      reason: `Install executable skill '${skillName}' (${module.scope}) into the REPL namespace.`,
      paramsPreview: skillName,
      dangerous: true,
      execute: install,
    });
    throw createApprovalRequiredError(
      `Installing executable skill '${skillName}' requires approval via /approvals/${approvalId}.`,
    );
  }
}

export function replSystemPromptFragment(): string {
  return [
    "A persistent TypeScript/JavaScript REPL is available via the repl provider.",
    "Load large working context into REPL variables with execute, then chunk/search/transform that data programmatically instead of stuffing it into the prompt.",
    "Inspect /namespace and /history; use inspect_namespace for details. Variables persist across cells until reset.",
    "When plugins.repl.hostBridge is enabled, code may call host.query, host.spawnAgent, and host.sendMessage for validated host operations.",
  ].join("\n");
}
