import type { ProviderRuntimeHub } from "../../../core/hub";
import type { RuntimeServiceRegistry } from "../../../runtime/services";
import { DELEGATION_SERVICE, MESSAGING_SERVICE } from "../service-keys";

export type HostBridgeRequest = {
  type: string;
  payload: Record<string, unknown>;
};

export type HostBridgeResult = { ok: true; data: unknown } | { ok: false; error: string };

export type HostBridgeDeps = {
  hub: ProviderRuntimeHub;
  services: RuntimeServiceRegistry;
  enabled: boolean;
};

function asString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Host request requires non-empty string '${field}'.`);
  }
  return value;
}

/**
 * Validates and dispatches REPL host_request calls. Mutating operations go
 * through typed runtime services / hub so InvokePolicy and approvals apply.
 */
export async function dispatchHostRequest(
  deps: HostBridgeDeps,
  request: HostBridgeRequest,
): Promise<HostBridgeResult> {
  if (!deps.enabled) {
    return { ok: false, error: "Host bridge is disabled." };
  }

  try {
    switch (request.type) {
      case "query": {
        const path = asString(request.payload.path, "path");
        const providerId =
          typeof request.payload.providerId === "string" && request.payload.providerId.length > 0
            ? request.payload.providerId
            : undefined;
        const depth =
          typeof request.payload.depth === "number" && Number.isFinite(request.payload.depth)
            ? Math.max(0, Math.floor(request.payload.depth))
            : 2;
        if (!providerId) {
          throw new Error("Host query requires payload.providerId.");
        }
        const node = await deps.hub.queryState({ providerId, path, depth });
        return { ok: true, data: node };
      }
      case "spawnAgent": {
        const delegation = deps.services.get(DELEGATION_SERVICE);
        if (!delegation) {
          throw new Error("Delegation service is unavailable. Enable the delegation plugin.");
        }
        const result = delegation.spawnAgent({
          name: asString(request.payload.name, "name"),
          goal: asString(request.payload.goal, "goal"),
        });
        return { ok: true, data: result };
      }
      case "sendMessage": {
        const messaging = deps.services.get(MESSAGING_SERVICE);
        if (!messaging) {
          throw new Error("Messaging service is unavailable. Enable the messaging plugin.");
        }
        const result = messaging.sendMessage(
          asString(request.payload.channelId, "channelId"),
          asString(request.payload.message, "message"),
        );
        return { ok: true, data: result };
      }
      default:
        return { ok: false, error: `Unknown host request type '${request.type}'.` };
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
