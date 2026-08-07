import type { LlmProfile, SessionViewSnapshot } from "../backend/slop-types";
import type { PaletteCommand } from "./palette-items";

function profileRoute(profile: LlmProfile): string {
  if (profile.kind === "engine") {
    return `engine:${profile.engine ?? "local"}`;
  }
  return profile.endpointId ?? profile.adapterId ?? profile.kind;
}

function profileSummary(profile: LlmProfile): string {
  const route = profileRoute(profile);
  const status = profile.ready ? "ready" : "not ready";
  const key =
    profile.keySource === "external_auth"
      ? "external auth"
      : profile.hasKey
        ? `key=${profile.keySource}`
        : "no key";
  return `${route}/${profile.model} · ${status} · ${key}`;
}

/**
 * Interactive `/setup` actions projected from the live LLM snapshot.
 * Keeps management in a SelectList (same chrome as Ctrl+K), not a static dump.
 */
export function buildSetupPaletteCommands(snapshot: SessionViewSnapshot): PaletteCommand[] {
  const commands: PaletteCommand[] = [];
  const profiles = snapshot.llm.profiles;

  if (profiles.length === 0) {
    commands.push({
      id: "setup:hint:add",
      label: "No profiles configured",
      description: "Add one with /profile <provider> <model>",
      command: {
        type: "rejected",
        reason: "No profiles yet. Use /profile <provider> <model> (env-keyed) to add one.",
      },
    });
    return commands;
  }

  for (const profile of profiles) {
    const summary = profileSummary(profile);
    if (!profile.isDefault) {
      commands.push({
        id: `setup:${profile.id}:default`,
        label: `Use ${profile.id}`,
        description: summary,
        command: { type: "profile_set_default", profileId: profile.id },
      });
    } else {
      commands.push({
        id: `setup:${profile.id}:active`,
        label: `Active ${profile.id}`,
        description: summary,
        command: {
          type: "rejected",
          reason: `${profile.id} is already the default profile.`,
        },
      });
    }

    if (profile.canDeleteProfile) {
      commands.push({
        id: `setup:${profile.id}:delete`,
        label: `Delete profile ${profile.id}`,
        description: summary,
        command: { type: "profile_delete", profileId: profile.id },
      });
    }

    if (profile.canDeleteApiKey) {
      commands.push({
        id: `setup:${profile.id}:delete-key`,
        label: `Delete API key ${profile.id}`,
        description: `Stored key source: ${profile.keySource}`,
        command: { type: "profile_delete_key", profileId: profile.id },
      });
    }
  }

  if (snapshot.llm.status === "needs_credentials") {
    commands.push({
      id: "setup:hint:credentials",
      label: "Credentials required",
      description: snapshot.llm.message || "Set an API key or Codex auth, then reload config.",
      command: {
        type: "rejected",
        reason:
          snapshot.llm.message ||
          "This profile needs credentials. Use env keys, secure store, or Codex CLI auth (~/.codex/auth.json).",
      },
    });
  }

  commands.push({
    id: "setup:hint:add-profile",
    label: "Add profile (env-keyed)",
    description: "/profile <provider> <model>",
    command: {
      type: "rejected",
      reason: "Usage: /profile <provider> <model> [--reasoning-effort high] [--no-default]",
    },
  });

  commands.push({
    id: "setup:reload",
    label: "Reload session config",
    description: "Pick up ~/.sloppy/config.yaml and workspace layer changes",
    command: { type: "config_reload", target: "session" },
  });

  return commands;
}
