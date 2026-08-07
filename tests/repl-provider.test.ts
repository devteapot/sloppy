import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SlopConsumer } from "@slop-ai/consumer/browser";

import type { SloppyConfig } from "../src/config/schema";
import { ConsumerHub } from "../src/core/consumer";
import { dispatchHostRequest } from "../src/plugins/first-party/repl/host-bridge";
import { ReplProvider } from "../src/plugins/first-party/repl/provider";
import { SKILLS_SERVICE } from "../src/plugins/first-party/service-keys";
import { SkillsProvider } from "../src/plugins/first-party/skills/provider";
import { InProcessTransport } from "../src/providers/in-process";
import { RuntimeServiceRegistry } from "../src/runtime/services";
import { createTestConfig } from "./helpers/config";

const HUB_CONFIG: SloppyConfig = createTestConfig({
  plugins: { repl: { enabled: true, hostBridge: true } },
});

const tempPaths: string[] = [];

afterEach(async () => {
  while (tempPaths.length > 0) {
    const path = tempPaths.pop();
    if (!path) continue;
    await rm(path, { recursive: true, force: true });
  }
});

async function connectProvider(provider: ReplProvider): Promise<SlopConsumer> {
  const consumer = new SlopConsumer(new InProcessTransport(provider.server));
  await consumer.connect();
  await consumer.subscribe("/", 4);
  return consumer;
}

describe("ReplProvider", () => {
  test("persists variables across cells and records history", async () => {
    const provider = new ReplProvider({ historyLimit: 10, defaultTimeoutMs: 10_000 });
    const consumer = await connectProvider(provider);
    try {
      const first = await consumer.invoke("/session", "execute", {
        code: "const numbers = [1, 2, 3, 4]; numbers.length",
      });
      expect(first.status).toBe("ok");
      expect((first.data as { status: string }).status).toBe("ok");
      expect((first.data as { value_preview?: string }).value_preview).toContain("4");

      const second = await consumer.invoke("/session", "execute", {
        code: "numbers.filter((n) => n % 2 === 0)",
      });
      expect(second.status).toBe("ok");
      expect((second.data as { status: string }).status).toBe("ok");
      expect((second.data as { value_preview?: string }).value_preview).toContain("2");

      const namespace = await consumer.query("/namespace", 2);
      expect((namespace.properties as { count?: number }).count).toBeGreaterThan(0);
      expect(namespace.children?.some((child) => child.id === "numbers")).toBe(true);

      const history = await consumer.query("/history", 2);
      expect((history.properties as { count?: number }).count).toBe(2);

      const session = await consumer.query("/session", 1);
      const executeAffordance = session.affordances?.find((item) => item.action === "execute") as
        | { resultKind?: string }
        | undefined;
      expect(executeAffordance?.resultKind).toBe("repl");
    } finally {
      provider.stop();
    }
  });

  test("captures console output and surfaces cell errors", async () => {
    const provider = new ReplProvider();
    const consumer = await connectProvider(provider);
    try {
      const logged = await consumer.invoke("/session", "execute", {
        code: "console.log('hello-repl'); 42",
      });
      expect(logged.status).toBe("ok");
      expect((logged.data as { stdout: string }).stdout).toContain("hello-repl");
      expect((logged.data as { value_preview?: string }).value_preview).toContain("42");

      const failed = await consumer.invoke("/session", "execute", {
        code: "throw new Error('boom')",
      });
      expect(failed.status).toBe("ok");
      expect((failed.data as { status: string }).status).toBe("error");
      expect((failed.data as { error?: string }).error).toContain("boom");
    } finally {
      provider.stop();
    }
  });

  test("supports top-level await", async () => {
    const provider = new ReplProvider();
    const consumer = await connectProvider(provider);
    try {
      const result = await consumer.invoke("/session", "execute", {
        code: "const value = await Promise.resolve('async-ok'); value",
      });
      expect(result.status).toBe("ok");
      expect((result.data as { status: string }).status).toBe("ok");
      expect((result.data as { value_preview?: string }).value_preview).toContain("async-ok");
    } finally {
      provider.stop();
    }
  });

  test("times out runaway cells and respawns the worker", async () => {
    const provider = new ReplProvider({ defaultTimeoutMs: 200 });
    const consumer = await connectProvider(provider);
    try {
      const timedOut = await consumer.invoke("/session", "execute", {
        code: "await new Promise(() => {})",
        timeout_ms: 200,
      });
      expect(timedOut.status).toBe("ok");
      expect((timedOut.data as { status: string }).status).toBe("timeout");

      const recovered = await consumer.invoke("/session", "execute", {
        code: "1 + 1",
      });
      expect(recovered.status).toBe("ok");
      expect((recovered.data as { status: string }).status).toBe("ok");
    } finally {
      provider.stop();
    }
  });

  test("reset requires approval through the hub", async () => {
    const provider = new ReplProvider();
    const hub = new ConsumerHub([], HUB_CONFIG);
    await hub.connect();
    await hub.addProvider({
      id: "repl",
      name: "REPL",
      kind: "first-party",
      transport: new InProcessTransport(provider.server),
      transportLabel: "in-process",
      stop: () => provider.stop(),
      approvals: provider.approvals,
    });
    const consumer = await connectProvider(provider);
    try {
      await consumer.invoke("/session", "execute", { code: "const keep = 1" });
      const reset = await hub.invoke("repl", "/session", "reset", {});
      expect(reset.status).toBe("error");
      expect(reset.error?.code).toBe("approval_required");

      const approvals = await consumer.query("/approvals", 2);
      const approvalId = approvals.children?.[0]?.id;
      expect(typeof approvalId).toBe("string");
      const approved = await consumer.invoke(`/approvals/${approvalId}`, "approve", {});
      expect(approved.status).toBe("ok");

      const namespace = await consumer.query("/namespace", 2);
      expect((namespace.properties as { count?: number }).count ?? 0).toBe(0);
    } finally {
      provider.stop();
      await hub.shutdown();
    }
  });

  test("installs executable skill modules with approval for non-session scopes", async () => {
    const skillsDir = await mkdtemp(join(tmpdir(), "sloppy-repl-skills-"));
    tempPaths.push(skillsDir);
    const skillDir = join(skillsDir, "demo-skill");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      [
        "---",
        "name: demo-skill",
        "description: Demo executable skill",
        "version: 1.0.0",
        "metadata:",
        "  sloppy:",
        "    tags: [demo]",
        "    category: runtime",
        "    executable:",
        "      module: main.js",
        "      importName: demoSkill",
        "      exports: [greet]",
        "---",
        "# Demo",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(skillDir, "main.js"),
      "module.exports = { greet(name) { return 'hi:' + name; } };\n",
      "utf8",
    );

    const skills = new SkillsProvider({
      builtinSkillsDir: join(skillsDir, "missing-builtin"),
      skillsDir,
      globalSkillsDir: join(skillsDir, "missing-global"),
      workspaceSkillsDir: join(skillsDir, "missing-workspace"),
    });
    const services = new RuntimeServiceRegistry();
    services.bind(SKILLS_SERVICE, skills);

    const provider = new ReplProvider({ hostBridge: false });
    const hub = new ConsumerHub([], createTestConfig({ plugins: { skills: { enabled: true } } }));
    await hub.connect();
    provider.attachRuntime(hub, services);
    await hub.addProvider({
      id: "repl",
      name: "REPL",
      kind: "first-party",
      transport: new InProcessTransport(provider.server),
      transportLabel: "in-process",
      stop: () => provider.stop(),
      approvals: provider.approvals,
    });
    const consumer = await connectProvider(provider);
    try {
      const pending = await hub.invoke("repl", "/session", "install_skill", { name: "demo-skill" });
      expect(pending.status).toBe("error");
      expect(pending.error?.code).toBe("approval_required");
      const approvals = await consumer.query("/approvals", 2);
      const approvalId = approvals.children?.[0]?.id;
      expect(typeof approvalId).toBe("string");
      const approved = await consumer.invoke(`/approvals/${approvalId}`, "approve", {});
      expect(approved.status).toBe("ok");

      const called = await consumer.invoke("/session", "execute", {
        code: "demoSkill.greet('sloppy')",
      });
      expect(called.status).toBe("ok");
      expect((called.data as { value_preview?: string }).value_preview).toContain("hi:sloppy");
    } finally {
      provider.stop();
      skills.stop();
      await hub.shutdown();
    }
  });

  test("host bridge fails closed when disabled and dispatches when enabled", async () => {
    const disabled = await dispatchHostRequest(
      {
        hub: {
          queryState: async () => ({ path: "/", type: "context" }),
        } as never,
        services: new RuntimeServiceRegistry(),
        enabled: false,
      },
      { type: "query", payload: { providerId: "filesystem", path: "/" } },
    );
    expect(disabled.ok).toBe(false);

    const registry = new RuntimeServiceRegistry();
    let spawned = false;
    registry.bind(SKILLS_SERVICE, {
      viewSkill: async () => {
        throw new Error("unused");
      },
      manageSkill: async () => ({}),
      activateSkillProposal: async () => {
        throw new Error("unused");
      },
      getSkillProposal: async () => undefined,
      listSkills: async () => [],
      getSkillModule: async () => null,
    });
    // Use a fake delegation service via dynamic import key path through dispatchHostRequest.
    const { DELEGATION_SERVICE } = await import("../src/plugins/first-party/service-keys");
    registry.bind(DELEGATION_SERVICE, {
      spawnAgent: () => {
        spawned = true;
        return {
          id: "agent-1",
          status: "running",
          created_at: new Date().toISOString(),
          execution_mode: "background",
        };
      },
    });

    const enabled = await dispatchHostRequest(
      {
        hub: {
          queryState: async () => ({ path: "/", type: "context", props: { ok: true } }),
        } as never,
        services: registry,
        enabled: true,
      },
      { type: "spawnAgent", payload: { name: "reviewer", goal: "review auth" } },
    );
    expect(enabled.ok).toBe(true);
    expect(spawned).toBe(true);

    const unknown = await dispatchHostRequest(
      {
        hub: {} as never,
        services: registry,
        enabled: true,
      },
      { type: "nope", payload: {} },
    );
    expect(unknown.ok).toBe(false);
  });
});
