import type { QueuedSessionMessage } from "../types";
import { buildId, now } from "./helpers";
import type { SessionStoreState } from "./state";

export function enqueueMessage(
  state: SessionStoreState,
  text: string,
  options?: {
    author?: string;
    source?: "user" | "plugin";
    pluginId?: string;
    pluginRunId?: string;
    goalId?: string;
    continuation?: boolean;
  },
): QueuedSessionMessage {
  const time = now();
  const message: QueuedSessionMessage = {
    id: buildId("queued"),
    status: "queued",
    text,
    createdAt: time,
    author: options?.author ?? "user",
    ...(options?.source && { source: options.source }),
    ...(options?.pluginId && { pluginId: options.pluginId }),
    ...(options?.pluginRunId && { pluginRunId: options.pluginRunId }),
    ...(options?.goalId && { goalId: options.goalId }),
    ...(options?.continuation !== undefined && { continuation: options.continuation }),
  };
  state.snapshot.queue.push(message);
  state.snapshot.session.lastActivityAt = time;
  state.queueChanged = true;
  state.sessionChanged = true;
  return { ...message };
}

export function dequeueMessage(state: SessionStoreState): QueuedSessionMessage | undefined {
  const message = state.snapshot.queue.shift();
  if (!message) {
    return undefined;
  }
  const time = now();
  state.snapshot.session.lastActivityAt = time;
  state.queueChanged = true;
  state.sessionChanged = true;
  return { ...message };
}

export function removeQueuedMessage(
  state: SessionStoreState,
  queuedMessageId: string,
): QueuedSessionMessage {
  const index = state.snapshot.queue.findIndex((message) => message.id === queuedMessageId);
  if (index === -1) {
    throw new Error(`Unknown queued message: ${queuedMessageId}`);
  }
  const [message] = state.snapshot.queue.splice(index, 1);
  if (!message) {
    throw new Error(`Unknown queued message: ${queuedMessageId}`);
  }
  const time = now();
  state.snapshot.session.lastActivityAt = time;
  state.queueChanged = true;
  state.sessionChanged = true;
  return { ...message };
}

export function clearQueuedMessages(state: SessionStoreState): string[] {
  const ids = state.snapshot.queue.map((message) => message.id);
  if (ids.length === 0) {
    return [];
  }
  state.snapshot.queue = [];
  state.snapshot.session.lastActivityAt = now();
  state.queueChanged = true;
  state.sessionChanged = true;
  return ids;
}
