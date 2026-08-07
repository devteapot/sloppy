import { errorMessage, now, prefixedId } from "../shared/runtime-helpers";
import { dispatchHostRequest, type HostBridgeDeps } from "./host-bridge";

export type NamespaceEntry = {
  name: string;
  type: string;
  preview: string;
};

export type CellRecord = {
  id: string;
  code: string;
  status: "ok" | "error" | "timeout" | "cancelled";
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  stdout: string;
  stderr: string;
  valuePreview?: string;
  error?: string;
};

export type ExecutionTask = {
  id: string;
  cellId: string;
  status: "running" | "done" | "failed" | "cancelled" | "timeout";
  startedAt: string;
  finishedAt?: string;
  message: string;
};

type PendingRequest = {
  resolve: (value: WorkerResponse) => void;
  reject: (error: Error) => void;
};

type WorkerResponse =
  | {
      id: string;
      kind: "execute_result";
      ok: boolean;
      valuePreview?: string;
      stdout: string;
      stderr: string;
      error?: string;
      namespace: NamespaceEntry[];
    }
  | { id: string; kind: "ok"; namespace?: NamespaceEntry[] }
  | { id: string; kind: "error"; error: string }
  | { id: string; kind: "inspect_result"; namespace: NamespaceEntry[]; value?: unknown }
  | {
      kind: "host_request";
      requestId: string;
      type: string;
      payload: Record<string, unknown>;
    };

export type ReplRuntimeOptions = {
  historyLimit: number;
  defaultTimeoutMs: number;
  maxOutputChars: number;
  maxNamespacePreviews: number;
  hostBridge: boolean;
  workerUrl?: URL;
  onChange?: () => void;
};

/**
 * Host-side REPL runtime: owns the Bun worker, serializes cell execution, and
 * mirrors namespace/history state for the SLOP provider projection.
 */
export class ReplRuntime {
  private worker: Worker | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private queue: Promise<void> = Promise.resolve();
  private namespace: NamespaceEntry[] = [];
  private history: CellRecord[] = [];
  private tasks = new Map<string, ExecutionTask>();
  private workerStatus: "idle" | "ready" | "busy" | "restarting" | "stopped" = "idle";
  private generation = 0;
  private hostBridgeDeps: HostBridgeDeps | null = null;
  private readonly options: ReplRuntimeOptions;

  constructor(options: ReplRuntimeOptions) {
    this.options = options;
  }

  setHostBridgeDeps(deps: HostBridgeDeps | null): void {
    this.hostBridgeDeps = deps;
    if (this.worker && deps) {
      void this.send({ kind: "configure", hostBridge: deps.enabled });
    }
  }

  getStatus(): {
    workerStatus: "idle" | "ready" | "busy" | "restarting" | "stopped";
    executionCount: number;
    namespaceCount: number;
    runningTasks: number;
    hostBridge: boolean;
  } {
    return {
      workerStatus: this.workerStatus,
      executionCount: this.history.length,
      namespaceCount: this.namespace.length,
      runningTasks: [...this.tasks.values()].filter((task) => task.status === "running").length,
      hostBridge: this.options.hostBridge,
    };
  }

  getNamespace(): NamespaceEntry[] {
    return this.namespace.slice(0, this.options.maxNamespacePreviews);
  }

  getHistory(): CellRecord[] {
    return [...this.history];
  }

  getTasks(): ExecutionTask[] {
    return [...this.tasks.values()];
  }

  async ensureStarted(): Promise<void> {
    if (this.worker) return;
    await this.spawnWorker();
  }

  async execute(code: string, timeoutMs?: number): Promise<CellRecord> {
    const trimmed = code.trim();
    if (!trimmed) {
      throw new Error("code must be a non-empty string.");
    }
    return this.enqueue(async () => {
      await this.ensureStarted();
      const cellId = prefixedId("cell");
      const taskId = prefixedId("exec");
      const startedAt = now();
      const startedMs = Date.now();
      const limit = timeoutMs ?? this.options.defaultTimeoutMs;
      this.workerStatus = "busy";
      this.tasks.set(taskId, {
        id: taskId,
        cellId,
        status: "running",
        startedAt,
        message: "Executing cell.",
      });
      this.emitChange();

      let response: WorkerResponse;
      try {
        response = await this.sendWithTimeout(
          { kind: "execute", code: trimmed },
          limit,
          cellId,
          taskId,
        );
      } catch (error) {
        const finishedAt = now();
        const record: CellRecord = {
          id: cellId,
          code: this.truncate(trimmed),
          status: errorMessage(error).includes("timed out") ? "timeout" : "error",
          startedAt,
          finishedAt,
          durationMs: Date.now() - startedMs,
          stdout: "",
          stderr: "",
          error: errorMessage(error),
        };
        this.pushHistory(record);
        this.tasks.set(taskId, {
          id: taskId,
          cellId,
          status: record.status === "timeout" ? "timeout" : "failed",
          startedAt,
          finishedAt,
          message: record.error ?? "Execution failed.",
        });
        this.workerStatus = "ready";
        this.emitChange();
        return record;
      }

      const finishedAt = now();
      if (response.kind !== "execute_result") {
        throw new Error(`Unexpected worker response '${response.kind}'.`);
      }
      if (response.namespace) {
        this.namespace = response.namespace.slice(0, this.options.maxNamespacePreviews);
      }
      const record: CellRecord = {
        id: cellId,
        code: this.truncate(trimmed),
        status: response.ok ? "ok" : "error",
        startedAt,
        finishedAt,
        durationMs: Date.now() - startedMs,
        stdout: this.truncate(response.stdout ?? ""),
        stderr: this.truncate(response.stderr ?? ""),
        valuePreview: response.valuePreview
          ? this.truncate(response.valuePreview, Math.min(500, this.options.maxOutputChars))
          : undefined,
        error: response.error,
      };
      this.pushHistory(record);
      this.tasks.set(taskId, {
        id: taskId,
        cellId,
        status: response.ok ? "done" : "failed",
        startedAt,
        finishedAt,
        message: response.ok ? "Cell completed." : (response.error ?? "Cell failed."),
      });
      this.workerStatus = "ready";
      this.emitChange();
      return record;
    });
  }

  async interrupt(): Promise<{ status: string; message: string }> {
    if (!this.worker || this.workerStatus !== "busy") {
      return { status: "idle", message: "No running cell to interrupt." };
    }
    await this.restartWorker("interrupted");
    return { status: "interrupted", message: "Worker terminated; namespace was reset." };
  }

  async reset(): Promise<{ status: string; namespace_count: number }> {
    return this.enqueue(async () => {
      await this.ensureStarted();
      const response = await this.send({ kind: "reset" });
      if (response.kind === "error") {
        throw new Error(response.error);
      }
      this.namespace = response.kind === "ok" ? (response.namespace ?? []) : [];
      this.history = [];
      this.tasks.clear();
      this.workerStatus = "ready";
      this.emitChange();
      return { status: "reset", namespace_count: this.namespace.length };
    });
  }

  async drop(name: string): Promise<{ status: string; name: string }> {
    return this.enqueue(async () => {
      await this.ensureStarted();
      const response = await this.send({ kind: "drop", name });
      if (response.kind === "error") {
        throw new Error(response.error);
      }
      if (response.kind === "ok" && response.namespace) {
        this.namespace = response.namespace.slice(0, this.options.maxNamespacePreviews);
      }
      this.emitChange();
      return { status: "dropped", name };
    });
  }

  async inspect(name?: string, maxChars?: number): Promise<Record<string, unknown>> {
    await this.ensureStarted();
    const response = await this.send({
      kind: "inspect",
      maxPreviewChars: maxChars ?? 500,
    });
    if (response.kind === "error") {
      throw new Error(response.error);
    }
    if (response.kind !== "inspect_result") {
      throw new Error("Unexpected inspect response.");
    }
    this.namespace = response.namespace.slice(0, this.options.maxNamespacePreviews);
    this.emitChange();
    if (!name) {
      return { namespace: this.namespace };
    }
    const entry = this.namespace.find((item) => item.name === name);
    if (!entry) {
      throw new Error(`Namespace binding '${name}' not found.`);
    }
    return entry;
  }

  async installModule(name: string, source: string): Promise<{ status: string; name: string }> {
    return this.enqueue(async () => {
      await this.ensureStarted();
      const response = await this.send({ kind: "install_module", name, source });
      if (response.kind === "error") {
        throw new Error(response.error);
      }
      if (response.kind === "ok" && response.namespace) {
        this.namespace = response.namespace.slice(0, this.options.maxNamespacePreviews);
      }
      this.emitChange();
      return { status: "installed", name };
    });
  }

  stop(): void {
    this.workerStatus = "stopped";
    for (const pending of this.pending.values()) {
      pending.reject(new Error("REPL runtime stopped."));
    }
    this.pending.clear();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async spawnWorker(): Promise<void> {
    this.workerStatus = "restarting";
    const url = this.options.workerUrl ?? new URL("./worker.ts", import.meta.url);
    const worker = new Worker(url);
    this.worker = worker;
    const generation = ++this.generation;

    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      if (generation !== this.generation) return;
      void this.handleWorkerMessage(event.data);
    };
    worker.onerror = (event: ErrorEvent) => {
      if (generation !== this.generation) return;
      for (const pending of this.pending.values()) {
        pending.reject(new Error(event.message || "REPL worker error."));
      }
      this.pending.clear();
    };

    await this.send({ kind: "configure", hostBridge: this.options.hostBridge });
    this.workerStatus = "ready";
    this.emitChange();
  }

  private async restartWorker(reason: string): Promise<void> {
    this.workerStatus = "restarting";
    for (const pending of this.pending.values()) {
      pending.reject(new Error(`REPL worker ${reason}; namespace reset.`));
    }
    this.pending.clear();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.namespace = [];
    for (const task of this.tasks.values()) {
      if (task.status === "running") {
        task.status = "cancelled";
        task.finishedAt = now();
        task.message = `Worker ${reason}.`;
      }
    }
    await this.spawnWorker();
  }

  private async handleWorkerMessage(message: WorkerResponse): Promise<void> {
    if (message.kind === "host_request") {
      const deps = this.hostBridgeDeps ?? {
        hub: null as unknown as HostBridgeDeps["hub"],
        services: null as unknown as HostBridgeDeps["services"],
        enabled: false,
      };
      const result =
        this.hostBridgeDeps === null
          ? { ok: false as const, error: "Host bridge is not attached." }
          : await dispatchHostRequest(deps, {
              type: message.type,
              payload: message.payload,
            });
      this.worker?.postMessage({
        id: crypto.randomUUID(),
        kind: "host_response",
        requestId: message.requestId,
        ok: result.ok,
        data: result.ok ? result.data : undefined,
        error: result.ok ? undefined : result.error,
      });
      return;
    }

    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    pending.resolve(message);
  }

  private send(message: Record<string, unknown> & { kind: string }): Promise<WorkerResponse> {
    if (!this.worker) {
      return Promise.reject(new Error("REPL worker is not running."));
    }
    const id = prefixedId("req");
    return new Promise<WorkerResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker?.postMessage({ ...message, id });
    });
  }

  private async sendWithTimeout(
    message: Record<string, unknown> & { kind: string },
    timeoutMs: number,
    cellId: string,
    taskId: string,
  ): Promise<WorkerResponse> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.send(message),
        new Promise<WorkerResponse>((_resolve, reject) => {
          timer = setTimeout(() => {
            void this.restartWorker("timed out").finally(() => {
              reject(new Error(`Cell execution timed out after ${timeoutMs}ms.`));
            });
            const task = this.tasks.get(taskId);
            if (task) {
              task.status = "timeout";
              task.finishedAt = now();
              task.message = `Timed out after ${timeoutMs}ms.`;
            }
            void cellId;
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private pushHistory(record: CellRecord): void {
    this.history.unshift(record);
    if (this.history.length > this.options.historyLimit) {
      this.history.length = this.options.historyLimit;
    }
  }

  private truncate(text: string, max = this.options.maxOutputChars): string {
    if (text.length <= max) return text;
    return `${text.slice(0, Math.max(0, max - 16))}\n...[truncated]`;
  }

  private emitChange(): void {
    this.options.onChange?.();
  }
}
