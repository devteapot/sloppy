import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createAuditEventBus,
  isAuditPluginEnabled,
  resolveAuditLogPath,
} from "../src/plugins/first-party/audit/bus";
import { createAuditPlugin } from "../src/plugins/first-party/audit/session";
import { isFirstPartyPluginEnabled } from "../src/plugins/first-party/manifest";
import { createFirstPartySessionPlugins } from "../src/plugins/first-party/session-facets";
import { createSessionEventBus } from "../src/session/runtime-assembly";
import { createTestConfig } from "./helpers/config";

const originalEventLog = process.env.SLOPPY_EVENT_LOG;

afterEach(() => {
  if (originalEventLog == null) {
    delete process.env.SLOPPY_EVENT_LOG;
  } else {
    process.env.SLOPPY_EVENT_LOG = originalEventLog;
  }
});

describe("audit plugin", () => {
  test("is disabled by default and owns session metadata", () => {
    delete process.env.SLOPPY_EVENT_LOG;
    const plugin = createAuditPlugin();
    expect(plugin.id).toBe("audit");
    expect(plugin.defaultEnabled).toBe(false);

    const config = createTestConfig();
    expect(config.plugins.audit.enabled).toBe(false);
    expect(isAuditPluginEnabled(config)).toBe(false);
    expect(createFirstPartySessionPlugins(config).some((item) => item.id === "audit")).toBe(false);
  });

  test("env SLOPPY_EVENT_LOG alone enables audit and creates a session event bus", async () => {
    const root = await mkdtemp(join(tmpdir(), "sloppy-audit-env-"));
    const logPath = join(root, "events.jsonl");
    process.env.SLOPPY_EVENT_LOG = logPath;
    try {
      const config = createTestConfig();
      expect(isAuditPluginEnabled(config)).toBe(true);
      expect(resolveAuditLogPath(config)).toBe(logPath);
      expect(
        isFirstPartyPluginEnabled(config, {
          id: "audit",
          version: "1.0.0",
          defaultEnabled: false,
        }),
      ).toBe(true);
      expect(createFirstPartySessionPlugins(config).some((item) => item.id === "audit")).toBe(true);

      const bus = createSessionEventBus({}, config);
      expect(bus).not.toBeNull();
      bus?.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("plugins.audit.enabled with logPath creates a bus without env", async () => {
    delete process.env.SLOPPY_EVENT_LOG;
    const root = await mkdtemp(join(tmpdir(), "sloppy-audit-cfg-"));
    const logPath = join(root, "audit.jsonl");
    try {
      const config = createTestConfig({
        plugins: {
          audit: { enabled: true, logPath },
        },
      });
      expect(isAuditPluginEnabled(config)).toBe(true);
      expect(resolveAuditLogPath(config)).toBe(logPath);

      const bus = createAuditEventBus(config, {
        actor: { id: "test", kind: "agent" },
      });
      expect(bus).not.toBeNull();
      bus?.publish({ kind: "test_event", ok: true });
      bus?.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("createSessionEventBus returns null when audit is disabled and no path is set", () => {
    delete process.env.SLOPPY_EVENT_LOG;
    const config = createTestConfig();
    expect(createSessionEventBus({}, config)).toBeNull();
  });
});
