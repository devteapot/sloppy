import { existsSync } from "node:fs";

import { loadScopedConfig } from "../config/load";
import type { SloppyConfig } from "../config/schema";
import { LlmProfileBindingRegistry } from "../llm/profile-manager";
import { listenSupervisorClientProtocol } from "./client-protocol/supervisor-server";
import type { SupervisorClientSnapshot } from "./client-protocol/types";
import type { LaunchScope } from "./launch-scope";
import {
  loadSessionRegistry,
  persistSessionRegistry,
  recordFromSnapshot,
  sessionRegistryPath,
  snapshotPathForSession,
} from "./registry";
import { SessionService } from "./service";
import { loadPersistedSessionSnapshot } from "./store/persistence";
import {
  type ClientLease,
  type ClientLeaseInput,
  defaultTitle,
  now,
  type PublicSessionRecord,
  recordFromRegistry,
  registryRecordFromSession,
  type ScopeRecord,
  type SessionRecord,
  type SessionScopeInput,
  scopesFromConfig,
  sessionSocketPath,
} from "./supervisor-model";
import type { ApprovalMode } from "./types";

export type { SessionRecord, SessionScopeInput } from "./supervisor-model";

function throwCleanupErrors(errors: readonly unknown[], message: string): void {
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, message);
  }
}

export class SessionSupervisor {
  private readonly records = new Map<string, SessionRecord>();
  private readonly clientLeases = new Map<object, ClientLease>();
  private readonly lifecycleListeners = new Set<() => void>();
  private readonly llmProfileBindingRegistry = new LlmProfileBindingRegistry();
  private resumeSessionId: string | null = null;
  private cachedConfig: SloppyConfig | null = null;
  private registryPath: string | null = null;
  private initialized = false;
  private initializePromise: Promise<void>;
  private scopeError: string | null = null;
  private shutdownRequested = false;
  private shutdownImmediateErrors: unknown[] = [];
  private shutdownCompletion: Promise<void> = Promise.resolve();

  constructor(
    private readonly options: {
      cwd?: string;
      homeConfigPath?: string;
      workspaceConfigPath?: string;
      launchScope?: LaunchScope;
      autoCloseEnabled?: boolean;
    } = {},
  ) {
    this.initializePromise = this.initialize();
  }

  async startInitialSession(input: SessionScopeInput = {}): Promise<SessionRecord> {
    await this.ensureInitialized();
    this.assertRunning();
    if (this.resumeSessionId) {
      const record = this.records.get(this.resumeSessionId);
      if (record?.runtimeStatus === "live") {
        return record;
      }
    }
    return this.createSession(input);
  }

  onLifecycleChange(listener: () => void): () => void {
    this.lifecycleListeners.add(listener);
    return () => {
      this.lifecycleListeners.delete(listener);
    };
  }

  async getClientSnapshot(): Promise<SupervisorClientSnapshot> {
    await this.ensureInitialized();
    let scopes: ScopeRecord[] = [];
    try {
      scopes = scopesFromConfig(await this.baseConfig());
    } catch {
      // baseConfig records scopeError for client diagnostics.
    }
    return {
      supervisor: {
        resumeSessionId: this.resumeSessionId,
        launchScopeKey: this.options.launchScope?.key,
        launchRoot: this.options.launchScope?.root,
        clientLeaseCount: this.clientLeases.size,
        autoCloseEnabled: this.options.autoCloseEnabled === true,
        ...(this.scopeError && { scopeError: this.scopeError }),
      },
      sessions: [...this.records.values()]
        .filter((record) => !record.archived)
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
        .map((record) => this.publicSessionRecord(record)),
      scopes,
    };
  }

  stop(): void {
    if (this.shutdownRequested) {
      return;
    }
    this.shutdownRequested = true;
    const completions: Promise<void>[] = [];
    for (const record of this.records.values()) {
      const stopping = this.beginStoppingRecord(record);
      for (const error of stopping.errors) {
        if (!this.shutdownImmediateErrors.includes(error)) {
          this.shutdownImmediateErrors.push(error);
        }
      }
      const completion = this.completeGlobalRecordStop(record, stopping);
      completions.push(completion);
      if (record.service?.isStopped() ?? true) {
        this.finalizeGlobalRecordStop(record, false);
      }
    }
    this.clientLeases.clear();
    this.resumeSessionId = null;
    this.shutdownCompletion = this.collectShutdownCompletions(completions);
    void this.shutdownCompletion.catch(() => undefined);
    try {
      this.notifyLifecycle();
    } catch (error) {
      if (!this.shutdownImmediateErrors.includes(error)) {
        this.shutdownImmediateErrors.push(error);
      }
    }
    throwCleanupErrors(this.shutdownImmediateErrors, "Session supervisor shutdown failed.");
  }

  async stopAndWait(): Promise<void> {
    const cleanupErrors: unknown[] = [];
    try {
      this.stop();
    } catch {}
    cleanupErrors.push(...this.shutdownImmediateErrors);
    try {
      await this.shutdownCompletion;
    } catch (error) {
      if (!cleanupErrors.includes(error)) {
        cleanupErrors.push(error);
      }
    }
    throwCleanupErrors(cleanupErrors, "Session supervisor shutdown failed.");
  }

  async waitForShutdown(): Promise<void> {
    await this.shutdownCompletion;
  }

  canAutoClose(): boolean {
    if (this.clientLeases.size > 0) {
      return false;
    }
    for (const record of this.records.values()) {
      if (record.runtimeStatus === "stopping") {
        return false;
      }
      if (
        record.runtimeStatus === "live" &&
        record.service?.runtime.buildAutoCloseBlockers().length
      ) {
        return false;
      }
    }
    return true;
  }

  registerClientLease(owner: object, input: ClientLeaseInput = {}): { leaseId: string } {
    this.assertRunning();
    const lease = {
      leaseId: crypto.randomUUID(),
      selectedSessionId: input.selectedSessionId,
      label: input.label,
      connectedAt: now(),
    };
    this.clientLeases.set(owner, lease);
    this.notifyLifecycle();
    return { leaseId: lease.leaseId };
  }

  updateClientLease(owner: object, input: ClientLeaseInput = {}): { leaseId: string } {
    this.assertRunning();
    const existing = this.clientLeases.get(owner);
    const lease =
      existing ??
      ({
        leaseId: crypto.randomUUID(),
        connectedAt: now(),
      } satisfies ClientLease);
    lease.selectedSessionId = input.selectedSessionId;
    lease.label = input.label ?? lease.label;
    this.clientLeases.set(owner, lease);
    this.notifyLifecycle();
    return { leaseId: lease.leaseId };
  }

  unregisterClientLease(owner: object): { leaseId?: string } {
    const leaseId = this.clientLeases.get(owner)?.leaseId;
    this.clientLeases.delete(owner);
    this.notifyLifecycle();
    return { leaseId };
  }

  removeConnection(owner: object): void {
    if (this.clientLeases.delete(owner)) {
      this.notifyLifecycle();
    }
  }

  async createSession(input: SessionScopeInput = {}, owner?: object): Promise<SessionRecord> {
    await this.ensureInitialized();
    this.assertRunning();
    const { config, revision: llmProfileRevision } =
      await this.resolveConfigAtStableLlmRevision(input);
    const sessionId = input.sessionId ?? crypto.randomUUID();
    if (this.records.has(sessionId)) {
      throw new Error(`Session already exists: ${sessionId}`);
    }
    const title = defaultTitle({
      workspaceId: config.workspaces?.activeWorkspaceId,
      projectId: config.workspaces?.activeProjectId,
      fallback: input.title,
    });
    const reloadScope = {
      workspaceId: config.workspaces?.activeWorkspaceId,
      projectId: config.workspaces?.activeProjectId,
    };
    const service = new SessionService({
      config,
      sessionId,
      title,
      socketPath: sessionSocketPath(sessionId),
      approvalMode: input.approvalMode ?? this.inheritedApprovalMode(owner),
      configReloader: () => this.resolveConfig(reloadScope),
      llmProfileBindingRegistry: this.llmProfileBindingRegistry,
      llmProfileRevision,
      launchScope: this.options.launchScope,
    });
    await service.start();
    const record = this.attachService(service, {
      createdAt: now(),
      snapshotPath: service.runtime.store.getSnapshot().session.persistencePath,
    });
    this.resumeSessionId = sessionId;
    if (owner) {
      this.updateClientLease(owner, { selectedSessionId: sessionId });
    }
    this.persistRegistry();
    this.notifyLifecycle();
    return record;
  }

  async reloadConfig(): Promise<{
    status: "ok";
    scopeCount: number;
    registryPath: string | null;
  }> {
    await this.ensureInitialized();
    this.assertRunning();
    this.cachedConfig = null;
    const config = await this.baseConfig();
    this.notifyLifecycle();
    return {
      status: "ok",
      scopeCount: scopesFromConfig(config).length,
      registryPath: this.registryPath,
    };
  }

  private inheritedApprovalMode(owner?: object): ApprovalMode | undefined {
    const selectedSessionId = owner ? this.clientLeases.get(owner)?.selectedSessionId : undefined;
    const selectedMode = selectedSessionId
      ? this.approvalModeForSession(selectedSessionId)
      : undefined;
    if (selectedMode) {
      return selectedMode;
    }
    return this.resumeSessionId ? this.approvalModeForSession(this.resumeSessionId) : undefined;
  }

  private approvalModeForSession(sessionId: string): ApprovalMode | undefined {
    const record = this.records.get(sessionId);
    if (!record) {
      return undefined;
    }
    if (record.approvalMode) {
      return record.approvalMode;
    }
    const liveMode =
      record.runtimeStatus === "live"
        ? record.service?.runtime.store.getSnapshot().approvalPolicy.mode
        : undefined;
    if (liveMode === "normal" || liveMode === "auto") {
      return liveMode;
    }
    if (!record.snapshotPath || !existsSync(record.snapshotPath)) {
      return undefined;
    }
    try {
      const persistedMode = loadPersistedSessionSnapshot(record.snapshotPath)?.approvalPolicy?.mode;
      return persistedMode === "normal" || persistedMode === "auto" ? persistedMode : undefined;
    } catch {
      return undefined;
    }
  }

  async selectSession(sessionId: string, owner?: object): Promise<SessionRecord> {
    await this.ensureInitialized();
    this.assertRunning();
    let record = this.records.get(sessionId);
    if (!record) {
      throw new Error(`Unknown session: ${sessionId}`);
    }
    if (record.runtimeStatus === "stopping") {
      throw new Error(`Session is stopping and cannot be selected: ${sessionId}`);
    }
    if (record.runtimeStatus === "dormant") {
      record = await this.restoreSession(record);
    }
    this.resumeSessionId = sessionId;
    if (owner) {
      this.updateClientLease(owner, { selectedSessionId: sessionId });
    }
    this.persistRegistry();
    this.notifyLifecycle();
    return record;
  }

  async stopSession(
    sessionId: string,
    owner?: object,
  ): Promise<{ stopped: true; sessionId: string }> {
    await this.ensureInitialized();
    this.assertRunning();
    const record = this.records.get(sessionId);
    if (!record) {
      throw new Error(`Unknown session: ${sessionId}`);
    }
    if (record.runtimeStatus === "dormant") {
      return { stopped: true, sessionId };
    }
    if (record.runtimeStatus === "live") {
      const ownerLease = owner ? this.clientLeases.get(owner) : undefined;
      if (ownerLease?.selectedSessionId === sessionId) {
        throw new Error("Use New Session or switch away before stopping the selected session.");
      }
      const otherClientCount = [...this.clientLeases.entries()].filter(
        ([leaseOwner, lease]) => leaseOwner !== owner && lease.selectedSessionId === sessionId,
      ).length;
      if (otherClientCount > 0) {
        throw new Error(`Cannot stop session: selected by ${otherClientCount} other clients.`);
      }
    }

    const stopping = this.beginStoppingRecord(record);
    this.persistRegistry();
    this.notifyLifecycle();
    const cleanupErrors = [...stopping.errors];
    try {
      await stopping.completion;
    } catch (error) {
      if (!cleanupErrors.includes(error)) {
        cleanupErrors.push(error);
      }
    } finally {
      for (const error of this.finalizeDormantRecordStop(record)) {
        if (!cleanupErrors.includes(error)) {
          cleanupErrors.push(error);
        }
      }
    }
    throwCleanupErrors(cleanupErrors, `Failed to stop Session '${record.sessionId}'.`);
    return { stopped: true, sessionId };
  }

  publicSessionRecord(record: SessionRecord): PublicSessionRecord {
    if (record.runtimeStatus === "live" && record.service) {
      this.syncRecordFromService(record);
      const snapshot = record.service.runtime.store.getSnapshot();
      const pluginSummary = record.service.runtime.buildPluginSessionSummary();
      const pendingApprovalCount = snapshot.approvals.filter(
        (approval) => approval.status === "pending",
      ).length;
      const runningTaskCount = snapshot.tasks.filter((task) => task.status === "running").length;
      return {
        sessionId: record.sessionId,
        socketPath: record.runtimeStatus === "live" ? record.socketPath : undefined,
        runtimeStatus: record.runtimeStatus,
        workspaceRoot: snapshot.session.workspaceRoot,
        workspaceId: snapshot.session.workspaceId,
        projectId: snapshot.session.projectId,
        launchScopeKey: snapshot.session.launchScope?.key,
        launchRoot: snapshot.session.launchScope?.root,
        title: snapshot.session.title,
        createdAt: record.createdAt,
        lastActivityAt: snapshot.session.lastActivityAt,
        isResumeSession: record.sessionId === this.resumeSessionId,
        turnState: snapshot.turn.state,
        turnMessage: snapshot.turn.message,
        queuedCount: snapshot.queue.length,
        pendingApprovalCount,
        runningTaskCount,
        approvalMode: snapshot.approvalPolicy.mode,
        ...pluginSummary.props,
      };
    }

    const approvalMode =
      record.approvalMode ?? this.approvalModeForSession(record.sessionId) ?? "normal";
    return {
      sessionId: record.sessionId,
      runtimeStatus: record.runtimeStatus,
      workspaceRoot: record.workspaceRoot,
      workspaceId: record.workspaceId,
      projectId: record.projectId,
      launchScopeKey: record.launchScopeKey,
      launchRoot: record.launchRoot,
      title: record.title,
      createdAt: record.createdAt,
      lastActivityAt: record.lastActivityAt,
      isResumeSession: record.sessionId === this.resumeSessionId,
      approvalMode,
    };
  }

  private async initialize(): Promise<void> {
    try {
      const config = await this.baseConfig();
      if (this.options.launchScope) {
        const loaded = loadSessionRegistry({
          config,
          launchScopeKey: this.options.launchScope.key,
          launchRoot: this.options.launchScope.root,
        });
        if (loaded) {
          this.registryPath = loaded.path;
          this.resumeSessionId = loaded.registry.resumeSessionId ?? null;
          for (const record of loaded.registry.sessions) {
            if (!record.archived) {
              this.records.set(record.sessionId, recordFromRegistry(record));
            }
          }
          this.persistRegistry();
        }
      }
      this.initialized = true;
    } finally {
      this.notifyLifecycle();
    }
  }

  private async ensureInitialized(): Promise<void> {
    if (!this.initialized) {
      await this.initializePromise;
    }
  }

  private async baseConfig(): Promise<SloppyConfig> {
    if (!this.cachedConfig) {
      try {
        this.cachedConfig = await loadScopedConfig({
          cwd: this.options.cwd,
          homeConfigPath: this.options.homeConfigPath,
          workspaceConfigPath: this.options.workspaceConfigPath,
        });
        if (this.options.launchScope) {
          this.registryPath = sessionRegistryPath(this.cachedConfig, this.options.launchScope.key);
        }
        this.scopeError = null;
      } catch (error) {
        this.scopeError = error instanceof Error ? error.message : String(error);
        throw error;
      }
    }
    return this.cachedConfig;
  }

  private async resolveConfig(input: SessionScopeInput): Promise<SloppyConfig> {
    return loadScopedConfig({
      cwd: this.options.cwd,
      homeConfigPath: this.options.homeConfigPath,
      workspaceConfigPath: this.options.workspaceConfigPath,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
    });
  }

  private async resolveConfigAtStableLlmRevision(
    input: SessionScopeInput,
  ): Promise<{ config: SloppyConfig; revision: number }> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const revision = this.llmProfileBindingRegistry.getRevision();
      const config = await this.resolveConfig(input);
      if (this.llmProfileBindingRegistry.isStableRevision(revision)) {
        return { config, revision };
      }
    }
    throw new Error(
      "LLM profile configuration kept changing while the Session config was loading. Retry Session creation.",
    );
  }

  private async restoreSession(record: SessionRecord): Promise<SessionRecord> {
    const { config, revision: llmProfileRevision } = await this.resolveConfigAtStableLlmRevision({
      workspaceId: record.workspaceId,
      projectId: record.projectId,
    });
    const snapshotPath = record.snapshotPath ?? snapshotPathForSession(config, record.sessionId);
    if (!snapshotPath || !existsSync(snapshotPath)) {
      throw new Error(
        `Previous session could not be restored: missing snapshot for ${record.sessionId}.`,
      );
    }
    const service = new SessionService({
      config,
      sessionId: record.sessionId,
      title: record.title,
      socketPath: sessionSocketPath(record.sessionId),
      sessionPersistencePath: snapshotPath,
      configReloader: () =>
        this.resolveConfig({
          workspaceId: record.workspaceId,
          projectId: record.projectId,
        }),
      llmProfileBindingRegistry: this.llmProfileBindingRegistry,
      llmProfileRevision,
      launchScope: this.options.launchScope,
    });
    await service.start();
    return this.attachService(service, {
      record,
      createdAt: record.createdAt,
      snapshotPath,
    });
  }

  private attachService(
    service: SessionService,
    options: {
      record?: SessionRecord;
      createdAt: string;
      snapshotPath?: string;
    },
  ): SessionRecord {
    const snapshot = service.runtime.store.getSnapshot();
    const record =
      options.record ??
      ({
        sessionId: snapshot.session.sessionId,
        socketPath: service.socketPath,
        runtimeStatus: "live",
        createdAt: options.createdAt,
        lastActivityAt: snapshot.session.lastActivityAt,
      } satisfies SessionRecord);
    record.socketPath = service.socketPath;
    record.runtimeStatus = "live";
    record.service = service;
    record.stopErrors = undefined;
    record.stopCompletion = undefined;
    record.snapshotPath =
      options.snapshotPath ?? snapshot.session.persistencePath ?? record.snapshotPath;
    this.syncRecordFromService(record);
    const refresh = () => {
      this.syncRecordFromService(record);
      this.persistRegistry();
      this.notifyLifecycle();
    };
    const unsubscribers = [
      service.runtime.store.onSessionChange(refresh),
      service.runtime.store.onTurnChange(refresh),
      service.runtime.store.onExtensionsChange(refresh),
      service.runtime.store.onQueueChange(refresh),
      service.runtime.store.onApprovalsChange(refresh),
      service.runtime.store.onTasksChange(refresh),
      service.runtime.onTransientStateChange(refresh),
    ];
    record.unsubscribe = () => {
      for (const unsubscribe of unsubscribers) {
        unsubscribe();
      }
    };
    this.records.set(record.sessionId, record);
    return record;
  }

  private syncRecordFromService(record: SessionRecord): void {
    if (!record.service) {
      return;
    }
    const snapshot = record.service.runtime.store.getSnapshot();
    const registryRecord = recordFromSnapshot(snapshot, record.snapshotPath);
    record.title = registryRecord.title;
    record.workspaceRoot = registryRecord.workspaceRoot;
    record.workspaceId = registryRecord.workspaceId;
    record.projectId = registryRecord.projectId;
    record.launchScopeKey = registryRecord.launchScopeKey;
    record.launchRoot = registryRecord.launchRoot;
    record.lastActivityAt = registryRecord.lastActivityAt;
    record.snapshotPath = registryRecord.snapshotPath;
    record.approvalMode = snapshot.approvalPolicy.mode;
  }

  private beginStoppingRecord(record: SessionRecord): {
    errors: readonly unknown[];
    completion: Promise<void>;
  } {
    if (record.runtimeStatus === "stopping") {
      return {
        errors: record.stopErrors ?? [],
        completion: record.stopCompletion ?? Promise.resolve(),
      };
    }
    if (record.runtimeStatus === "dormant") {
      return { errors: [], completion: Promise.resolve() };
    }

    record.runtimeStatus = "stopping";
    record.socketPath = "";
    const errors: unknown[] = [];
    try {
      record.unsubscribe?.();
    } catch (error) {
      errors.push(error);
    }
    record.unsubscribe = undefined;
    try {
      record.service?.stop();
    } catch (error) {
      errors.push(error);
    }
    const serviceCompletion = record.service?.waitForStopCompletion() ?? Promise.resolve();
    const completion = serviceCompletion.catch((error: unknown) => {
      if (!errors.includes(error)) {
        throw error;
      }
    });
    record.stopErrors = errors;
    record.stopCompletion = completion;
    return { errors, completion };
  }

  private finalizeDormantRecordStop(record: SessionRecord): unknown[] {
    record.runtimeStatus = "dormant";
    record.socketPath = "";
    record.service = undefined;
    record.unsubscribe = undefined;
    record.stopErrors = undefined;
    record.stopCompletion = undefined;
    const errors: unknown[] = [];
    try {
      this.persistRegistry();
    } catch (error) {
      errors.push(error);
    }
    try {
      this.notifyLifecycle();
    } catch (error) {
      errors.push(error);
    }
    return errors;
  }

  private async completeGlobalRecordStop(
    record: SessionRecord,
    stopping: { errors: readonly unknown[]; completion: Promise<void> },
  ): Promise<void> {
    const errors: unknown[] = [];
    try {
      await stopping.completion;
    } catch (error) {
      errors.push(error);
    } finally {
      for (const error of this.finalizeGlobalRecordStop(record, true)) {
        if (!errors.includes(error)) {
          errors.push(error);
        }
      }
    }
    throwCleanupErrors(errors, `Failed to finish stopping Session '${record.sessionId}'.`);
  }

  private finalizeGlobalRecordStop(record: SessionRecord, notify: boolean): unknown[] {
    record.runtimeStatus = "dormant";
    record.socketPath = "";
    record.service = undefined;
    record.unsubscribe = undefined;
    record.stopErrors = undefined;
    record.stopCompletion = undefined;
    if (this.records.get(record.sessionId) !== record) {
      return [];
    }
    this.records.delete(record.sessionId);
    if (!notify) {
      return [];
    }
    try {
      this.notifyLifecycle();
      return [];
    } catch (error) {
      return [error];
    }
  }

  private async collectShutdownCompletions(completions: Promise<void>[]): Promise<void> {
    const errors = (
      await Promise.all(
        completions.map((completion) =>
          completion.then(
            () => undefined,
            (error: unknown) => error,
          ),
        ),
      )
    ).filter((error) => error !== undefined);
    throwCleanupErrors(errors, "Session supervisor asynchronous shutdown failed.");
  }

  private persistRegistry(): void {
    if (!this.registryPath || !this.options.launchScope) {
      return;
    }
    persistSessionRegistry(this.registryPath, {
      kind: "sloppy.session.registry",
      schemaVersion: 1,
      launchScopeKey: this.options.launchScope.key,
      launchRoot: this.options.launchScope.root,
      resumeSessionId: this.resumeSessionId ?? undefined,
      sessions: [...this.records.values()]
        .filter((record) => !record.archived)
        .map(registryRecordFromSession),
    });
  }

  private notifyLifecycle(): void {
    for (const listener of this.lifecycleListeners) {
      listener();
    }
  }

  private assertRunning(): void {
    if (this.shutdownRequested) {
      throw new Error("Session supervisor has been shut down.");
    }
  }
}

export async function startSessionSupervisor(options: {
  socketPath: string;
  initial?: SessionScopeInput | false;
  cwd?: string;
  launchScope?: LaunchScope;
  autoClose?: {
    enabled: boolean;
    idleTimeoutMs?: number;
    onClose?: () => void;
  };
}): Promise<{
  supervisor: SessionSupervisor;
  listener: { close(): void };
  initialSession?: SessionRecord;
}> {
  const supervisor = new SessionSupervisor({
    cwd: options.cwd,
    launchScope: options.launchScope,
    autoCloseEnabled: options.autoClose?.enabled === true,
  });
  let autoCloseTimer: Timer | null = null;
  const clearAutoCloseTimer = () => {
    if (autoCloseTimer) {
      clearTimeout(autoCloseTimer);
      autoCloseTimer = null;
    }
  };
  const closeForIdle = async () => {
    clearAutoCloseTimer();
    if (!supervisor.canAutoClose()) {
      return;
    }
    listener.close();
    await supervisor.stopAndWait();
    options.autoClose?.onClose?.();
  };
  const scheduleAutoClose = () => {
    if (options.autoClose?.enabled !== true) {
      return;
    }
    if (!supervisor.canAutoClose()) {
      clearAutoCloseTimer();
      return;
    }
    if (!autoCloseTimer) {
      autoCloseTimer = setTimeout(
        () => void closeForIdle(),
        options.autoClose.idleTimeoutMs ?? 5000,
      );
    }
  };
  let initialSession: SessionRecord | undefined;
  try {
    if (options.initial !== false) {
      initialSession = await supervisor.startInitialSession(options.initial ?? {});
    }
  } catch (error) {
    await supervisor.stopAndWait();
    throw error;
  }
  const clientListener = listenSupervisorClientProtocol(supervisor, options.socketPath);
  const listener = {
    close: () => {
      clearAutoCloseTimer();
      clientListener.close();
    },
  };
  supervisor.onLifecycleChange(scheduleAutoClose);
  scheduleAutoClose();
  return {
    supervisor,
    listener,
    initialSession,
  };
}
