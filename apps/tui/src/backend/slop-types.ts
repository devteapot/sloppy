import type { Affordance, ResultMessage, SlopNode } from "@slop-ai/consumer";

export type ConnectionStatus =
  | "idle"
  | "connecting"
  | "reconnecting"
  | "connected"
  | "disconnected"
  | "error";

export type TuiRoute =
  | "chat"
  | "setup"
  | "approvals"
  | "tasks"
  | "apps"
  | "inspect"
  | "help"
  | "runtime"
  | "settings";

export type InspectorMode = "activity" | "approvals" | "tasks" | "apps" | "state";

export type SessionMeta = {
  sessionId: string | null;
  status: string;
  title?: string;
  workspaceRoot?: string;
  workspaceId?: string;
  projectId?: string;
  launchScopeKey?: string;
  launchRoot?: string;
  modelProvider?: string;
  model?: string;
  startedAt?: string;
  updatedAt?: string;
  clientCount?: number;
  lastError?: string;
};

export type LlmProfile = {
  id: string;
  label?: string;
  kind: string;
  endpointId?: string;
  protocol?: string;
  engine?: string;
  dialect?: string;
  transport?: {
    type: string;
    path?: string;
    url?: string;
  };
  model: string;
  reasoningEffort?: string;
  thinkingEnabled?: boolean;
  thinkingDisplay?: "visible" | "hidden";
  thinkingEffectiveEnabled?: boolean;
  thinkingEffectiveReason?: string;
  thinkingEffort?: string;
  adapterId?: string;
  origin: string;
  isDefault: boolean;
  hasKey: boolean;
  keySource: string;
  ready: boolean;
  managed: boolean;
  baseUrl?: string;
  authEnv?: string;
  contextWindowTokens?: number;
  canDeleteProfile: boolean;
  canDeleteApiKey: boolean;
};

export type UsageState = {
  lastTurnId?: string;
  lastModelCallInputTokens?: number;
  lastModelCallOutputTokens?: number;
  lastModelCallThinkingTokens?: number;
  lastModelCallInputSource: string;
  lastModelCallOutputSource: string;
  lastModelCallThinkingSource: string;
  currentTurnInputTokens?: number;
  currentTurnOutputTokens?: number;
  currentTurnThinkingTokens?: number;
  currentTurnModelCalls: number;
  totalInputTokens?: number;
  totalOutputTokens?: number;
  totalThinkingTokens?: number;
  totalTokens?: number;
  lastStateContextTokens?: number;
  lastStateContextTokenSource: string;
  modelContextWindowTokens?: number;
  availableContextTokens?: number;
  updatedAt?: string;
};

export type LlmState = {
  status: "ready" | "needs_credentials" | "unknown";
  message: string;
  activeProfileId?: string;
  selectedEndpointId?: string;
  selectedProtocol?: string;
  selectedModel?: string;
  selectedContextWindowTokens?: number;
  secureStoreKind?: string;
  secureStoreStatus?: string;
  profiles: LlmProfile[];
  actions: string[];
};

export type TurnState = {
  turnId: string | null;
  state: "idle" | "running" | "waiting_approval" | "error" | "unknown";
  phase: string;
  iteration: number;
  message: string;
  waitingOn: string | null;
  startedAt?: string | null;
  updatedAt?: string;
  lastError?: string;
  canCancel: boolean;
};

export type GoalState = {
  exists: boolean;
  goalId?: string;
  objective?: string;
  status: string;
  createdAt?: string;
  updatedAt?: string;
  completedAt?: string;
  tokenBudget?: number;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  elapsedMs: number;
  continuationCount: number;
  lastTurnId?: string;
  message?: string;
  evidence: string[];
  updateSource?: string;
  completionSource?: string;
  canCreate: boolean;
  canPause: boolean;
  canResume: boolean;
  canComplete: boolean;
  canClear: boolean;
};

export type ComposerState = {
  ready: boolean;
  acceptsAttachments: boolean;
  maxAttachments: number;
  disabledReason?: string;
  canSend: boolean;
};

export type TranscriptBlock = {
  id: string;
  seq?: number;
  type: "text" | "media" | "thinking";
  mime?: string;
  text?: string;
  format?: "raw" | "summary";
  display?: "visible" | "hidden";
  provider?: string;
  model?: string;
  startedAt?: string;
  completedAt?: string;
  elapsedMs?: number;
  tokenCount?: number;
  tokenCountSource?: string;
  name?: string;
  uri?: string;
  summary?: string;
  preview?: string;
};

export type TranscriptMessage = {
  id: string;
  seq: number;
  role: "user" | "assistant" | "system" | "unknown";
  state: string;
  turnId: string | null;
  author?: string;
  createdAt?: string;
  error?: string;
  blocks: TranscriptBlock[];
};

export type ToolCallResult = {
  kind?: string;
  data?: unknown;
  truncated?: boolean;
};

export type ActivityItem = {
  id: string;
  seq: number;
  kind: string;
  status: string;
  summary: string;
  provider?: string;
  path?: string;
  action?: string;
  label?: string;
  turnId?: string;
  taskId?: string;
  approvalId?: string;
  toolUseId?: string;
  paramsPreview?: string;
  errorMessage?: string;
  errorCode?: string;
  retryable?: boolean;
  requestId?: string;
  retryAfterMs?: number;
  httpStatus?: number;
  partialOutput?: boolean;
  result?: ToolCallResult;
  startedAt?: string;
  updatedAt?: string;
  completedAt?: string;
};

export type ApprovalItem = {
  id: string;
  status: string;
  provider: string;
  path: string;
  action: string;
  reason: string;
  paramsPreview?: string;
  dangerous: boolean;
  canApprove: boolean;
  canReject: boolean;
  createdAt?: string;
  resolvedAt?: string;
};

export type ApprovalMode = "normal" | "auto";

export type TaskItem = {
  id: string;
  status: string;
  provider: string;
  providerTaskId: string;
  message: string;
  progress?: number;
  linkedActivityId?: string;
  error?: string;
  canCancel: boolean;
  startedAt?: string;
  updatedAt?: string;
};

export type QueuedItem = {
  id: string;
  text: string;
  status: string;
  position: number;
  summary: string;
  author?: string;
  createdAt?: string;
  canCancel: boolean;
};

export type AppItem = {
  id: string;
  name: string;
  providerId?: string;
  transport: string;
  status: string;
  lastError?: string;
};

export type PluginNotificationContribution = {
  id: string;
  source: string;
  field?: string;
  to: unknown;
  message: string;
};

export type PluginActionContribution = {
  id: string;
  label: string;
  description: string;
  command: string;
  available: boolean;
  params?: Record<string, unknown>;
  argument?: {
    name: string;
    description?: string;
    required?: boolean;
    param?: string;
  };
  presentation?: Record<string, unknown>;
};

export type PluginIndicatorContribution = {
  id: string;
  source: string;
  template: string;
  fields?: Record<string, { format: "text" | "number" | "duration" | "percent" | "bytes" }>;
  visibleWhen?: {
    field: string;
    equals?: unknown;
  };
  severity?: {
    field: string;
    map: Record<string, string>;
  };
};

export type PluginUiManifest = {
  actions: PluginActionContribution[];
  notifications: PluginNotificationContribution[];
  indicators: PluginIndicatorContribution[];
};

export type PluginItem = {
  id: string;
  version: string;
  status: string;
  description?: string;
  ui: PluginUiManifest;
};

export type InspectState = {
  targetId: string;
  targetName: string;
  targetTransport?: string;
  path: string;
  depth: number;
  window?: [number, number];
  maxNodes?: number;
  tree: SlopNode | null;
  result: ResultMessage | null;
  error?: string;
};

export type InspectQueryOptions = {
  window?: [number, number];
  maxNodes?: number;
};

export type ExtensionView = {
  namespace: string;
  instanceId: string;
  lifecycle: string;
  revision: number;
  updatedAt: string;
  state: Record<string, unknown>;
};

export type SessionViewSnapshot = {
  connection: {
    status: ConnectionStatus;
    socketPath?: string;
    providerId?: string;
    providerName?: string;
    error?: string;
    reconnectAttempt?: number;
  };
  session: SessionMeta;
  llm: LlmState;
  usage: UsageState;
  turn: TurnState;
  goal: GoalState;
  extensions: Record<string, ExtensionView>;
  composer: ComposerState;
  approvalMode: ApprovalMode;
  transcript: TranscriptMessage[];
  activity: ActivityItem[];
  approvals: ApprovalItem[];
  tasks: TaskItem[];
  apps: AppItem[];
  plugins: PluginItem[];
  queue: QueuedItem[];
  inspect: InspectState;
};

export type SaveProfileInput = {
  profileId?: string;
  label?: string;
  kind?: "native" | "session-agent" | "engine";
  endpointId?: string;
  engine?: string;
  dialect?: string;
  transport?: {
    type: "unix";
    path: string;
  };
  model?: string;
  reasoningEffort?: string;
  thinkingEnabled?: boolean;
  thinkingDisplay?: "visible" | "hidden";
  adapterId?: string;
  contextWindowTokens?: number;
  apiKey?: string;
  makeDefault?: boolean;
};

export type SessionClientEvent =
  | { type: "snapshot"; snapshot: SessionViewSnapshot }
  | { type: "result"; result: ResultMessage }
  | { type: "error"; message: string };

export type SessionClientListener = (event: SessionClientEvent) => void;

export type NodeWithAffordances = SlopNode & {
  affordances?: Affordance[];
};
