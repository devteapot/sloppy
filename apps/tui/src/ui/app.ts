import {
  matchesKey,
  type OverlayHandle,
  ProcessTerminal,
  Text,
  type TUI,
  TuiMainScreen,
} from "@earendil-works/pi-tui";

import type { SessionClient } from "../backend/session-client";
import type { ApprovalMode, SessionViewSnapshot, TuiRoute } from "../backend/slop-types";
import {
  endpointForSession,
  type SessionSupervisorClient,
  type SupervisorSnapshot,
} from "../backend/supervisor-client";
import { parseLocalCommand, parsePluginSlashCommand } from "../projections/command-parser";
import type { LocalCommand, Verbosity } from "../projections/command-types";
import { buildCommandPaletteCommands, type PaletteCommand } from "../projections/palette-items";
import { evaluatePluginNotifications } from "../projections/plugin-notifications";
import { buildSetupPaletteCommands } from "../projections/setup-palette";
import { buildSlashEntries } from "../projections/slash-catalog";
import { ChatLog } from "./chat-log";
import { ChatShell } from "./chat-shell";
import { CommandPalette } from "./command-palette";
import { CustomEditor } from "./custom-editor";
import { sanitizeTerminalText } from "./render-safety";
import { RouteOverlay, routeOverlayText } from "./route-overlay";
import { StatusLine, turnStatusLabel } from "./status-line";
import { dim } from "./theme";

export type AppUiOptions = {
  supervisor?: SessionSupervisorClient;
  onSwitchSocket?: (socketPath: string) => Promise<void>;
};

export class AppUi {
  readonly tui: TUI;
  private readonly header = new Text("sloppy");
  private readonly chatLog = new ChatLog();
  private readonly statusLine = new StatusLine();
  private readonly notice = new Text("");
  private readonly turnStatus = new Text("", 1, 0);
  private readonly editor: CustomEditor;
  private readonly shell: ChatShell;
  private snapshot: SessionViewSnapshot | null = null;
  private supervisorSnapshot: SupervisorSnapshot | null = null;
  private route: TuiRoute = "chat";
  private verbosity: Verbosity = "compact";
  private thinkingExpandedOverride: boolean | null = null;
  private notificationValues = new Map<string, string | undefined>();
  private routeOverlay: OverlayHandle | null = null;
  private routeOverlayComponent: RouteOverlay | null = null;
  private paletteOverlay: OverlayHandle | null = null;

  constructor(
    private readonly client: SessionClient,
    private readonly options: AppUiOptions = {},
  ) {
    this.tui = new TuiMainScreen(new ProcessTerminal());
    this.editor = new CustomEditor(this.tui);
    this.editor.onSubmit = (text) => {
      this.editor.setText("");
      this.submit(text).catch((error: unknown) => {
        this.setNotice(error instanceof Error ? error.message : String(error));
      });
    };

    // Dock composer/status at the bottom so bottom-anchored overlays (setup,
    // palette, routes) do not reflow short transcripts into a top-heavy canyon.
    this.shell = new ChatShell(
      [this.header, this.chatLog],
      [this.notice, this.turnStatus, this.editor, this.statusLine],
      () => this.tui.terminal.rows,
    );
    this.tui.addChild(this.shell);
    this.tui.setFocus(this.editor);
    this.tui.addInputListener((data) => {
      if (matchesKey(data, "ctrl+c")) {
        this.client.disconnect();
        this.options.supervisor?.disconnect();
        this.stop();
        process.exit(0);
      }
      if (matchesKey(data, "ctrl+k")) {
        this.showPalette();
        return { consume: true };
      }
      if (matchesKey(data, "shift+tab")) {
        this.setApprovalMode("toggle").catch((error: unknown) => {
          this.setNotice(error instanceof Error ? error.message : String(error));
        });
        return { consume: true };
      }
      if (matchesKey(data, "ctrl+o")) {
        this.toggleThinkingOutput();
        return { consume: true };
      }
      if (matchesKey(data, "escape")) {
        if (this.paletteOverlay) {
          this.hidePalette();
          return { consume: true };
        }
        if (this.routeOverlay) {
          this.hideRoute();
          return { consume: true };
        }
        if (this.editor.clearSigilDraft()) {
          return { consume: true };
        }
        if (!this.snapshot?.turn.canCancel) {
          return { consume: true };
        }
        this.client.cancelTurn().catch((error: unknown) => {
          this.setNotice(error instanceof Error ? error.message : String(error));
        });
        return { consume: true };
      }
      return undefined;
    });
  }

  update(snapshot: SessionViewSnapshot): void {
    this.snapshot = snapshot;
    this.header.setText(this.headerText(snapshot));
    this.chatLog.update(snapshot, {
      verbosity: this.verbosity,
      thinking: this.thinkingRenderMode(),
    });
    this.statusLine.update(snapshot);
    this.turnStatus.setText(dim(turnStatusLabel(snapshot)));
    this.editor.setApprovalMode(snapshot.approvalMode);
    this.editor.setWorkspaceRoot(snapshot.session.workspaceRoot);
    this.editor.setSlashEntries(buildSlashEntries(snapshot.plugins));
    for (const notification of evaluatePluginNotifications(snapshot, this.notificationValues)) {
      this.setNotice(notification.message);
    }
    this.editor.disableSubmit = !snapshot.composer.canSend;
    this.refreshRouteOverlay();
    this.tui.requestRender();
  }

  updateSupervisor(snapshot: SupervisorSnapshot): void {
    this.supervisorSnapshot = snapshot;
    if (this.snapshot) {
      this.header.setText(this.headerText(this.snapshot));
      this.refreshRouteOverlay();
    }
    this.tui.requestRender();
  }

  setNotice(message: string): void {
    this.notice.setText(sanitizeTerminalText(message));
    this.tui.requestRender();
  }

  start(): void {
    this.tui.start();
  }

  stop(): void {
    this.tui.stop();
  }

  private headerText(snapshot: SessionViewSnapshot): string {
    const sessionCount = this.supervisorSnapshot?.sessions.length;
    const suffix = sessionCount ? ` | ${sessionCount} sessions` : "";
    const attempt = snapshot.connection.reconnectAttempt;
    return `sloppy ${snapshot.connection.status}${attempt ? ` (${attempt})` : ""}${suffix}`;
  }

  private async submit(text: string): Promise<void> {
    const localCommand = parseLocalCommand(text);
    const command =
      localCommand?.type === "unknown" && this.snapshot
        ? (parsePluginSlashCommand(text, this.snapshot) ?? localCommand)
        : localCommand;
    if (command) {
      await this.executeCommand(command);
      return;
    }
    const prepared = this.editor.prepareSubmission(text).trim();
    if (prepared) {
      await this.client.sendMessage(prepared);
    }
  }

  private async executeCommand(command: LocalCommand): Promise<void> {
    if (command.type === "quit") {
      this.client.disconnect();
      this.options.supervisor?.disconnect();
      this.stop();
      process.exit(0);
    }
    if (command.type === "clear") {
      this.editor.setText("");
      this.setNotice("Composer cleared.");
      return;
    }
    if (command.type === "queue_clear") {
      const result = await this.client.clearQueuedMessages();
      const cancelled =
        result.data &&
        typeof result.data === "object" &&
        Array.isArray((result.data as { cancelled?: unknown }).cancelled)
          ? ((result.data as { cancelled: string[] }).cancelled?.length ?? 0)
          : 0;
      this.setNotice(
        cancelled > 0
          ? `Discarded ${cancelled} queued message${cancelled === 1 ? "" : "s"}.`
          : "Queue is empty.",
      );
      return;
    }
    if (command.type === "help") {
      this.showRoute("help");
      return;
    }
    if (command.type === "verbosity") {
      this.setVerbosity(command.mode);
      return;
    }
    if (command.type === "approval_mode") {
      await this.setApprovalMode(command.mode);
      return;
    }
    if (command.type === "config_reload") {
      await this.reloadConfig(command.target);
      return;
    }
    if (command.type === "route") {
      if (command.route === "setup") {
        this.showSetupManager();
        return;
      }
      this.showRoute(command.route);
      return;
    }
    if (command.type === "inspect_open") {
      this.showRoute("inspect");
      return;
    }
    if (command.type === "query") {
      await this.client.queryInspect(command.path, command.depth, command.targetId, {
        window: command.window,
        maxNodes: command.maxNodes,
      });
      this.showRoute("inspect");
      return;
    }
    if (command.type === "invoke" || command.type === "plugin_action") {
      if (command.type === "plugin_action") {
        const result = await this.client.invokePlugin(
          command.pluginId,
          command.command,
          command.params,
        );
        this.setNotice(
          result.status === "ok"
            ? `${command.label} ok`
            : `${command.label} failed${result.error?.message ? `: ${result.error.message}` : ""}`,
        );
      } else {
        const result = await this.client.invokeInspect(
          command.path,
          command.action,
          command.params,
          command.targetId,
        );
        this.showRoute("inspect");
        this.setNotice(
          result.status === "ok"
            ? `Invoked ${command.action} on ${command.path}`
            : `Invoke failed${result.error?.message ? `: ${result.error.message}` : ""}`,
        );
      }
      return;
    }
    if (command.type === "queue_cancel") {
      const target =
        typeof command.target === "number"
          ? this.snapshot?.queue.find((item) => item.position === command.target)?.id
          : command.target;
      if (target) {
        await this.client.cancelQueuedMessage(target);
      }
      return;
    }
    if (command.type === "approval_resolve") {
      if (command.resolution === "approve") {
        await this.client.approveApproval(command.approvalId);
      } else {
        await this.client.rejectApproval(command.approvalId);
      }
      return;
    }
    if (command.type === "task_cancel") {
      await this.client.cancelTask(command.taskId);
      return;
    }
    if (command.type === "session_switch") {
      await this.switchSession(command.sessionId);
      return;
    }
    if (command.type === "session_stop") {
      await this.options.supervisor?.stopSession(command.sessionId);
      return;
    }
    if (command.type === "session_new") {
      const session = await this.options.supervisor?.createSession(command);
      if (session) {
        await this.options.onSwitchSocket?.(this.endpointForSession(session));
      }
      return;
    }
    if (command.type === "runtime") {
      await this.executeRuntimeCommand(command);
      return;
    }
    if (command.type === "profile") {
      await this.client.saveProfile(command);
      this.setNotice(`Saved profile ${command.profileId ?? command.endpointId}.`);
      this.showSetupManager();
      return;
    }
    if (command.type === "profile_set_default") {
      await this.client.setDefaultProfile(command.profileId);
      this.setNotice(`Default profile: ${command.profileId}`);
      this.showSetupManager();
      return;
    }
    if (command.type === "profile_delete") {
      await this.client.deleteProfile(command.profileId);
      this.setNotice(`Deleted profile ${command.profileId}`);
      this.showSetupManager();
      return;
    }
    if (command.type === "profile_delete_key") {
      await this.client.deleteApiKey(command.profileId);
      this.setNotice(`Deleted API key for ${command.profileId}`);
      this.showSetupManager();
      return;
    }
    if (command.type === "profile_secret") {
      this.setNotice(
        "Masked profile-secret entry is deferred; use managed profile config or env keys for now.",
      );
      this.showSetupManager();
      return;
    }
    if (command.type === "rejected" || command.type === "unknown") {
      this.setNotice(
        command.type === "rejected" ? command.reason : `Unknown command: ${command.name}`,
      );
    }
  }

  private async executeRuntimeCommand(
    command: Extract<LocalCommand, { type: "runtime" }>,
  ): Promise<void> {
    if (command.action === "refresh") {
      await this.client.queryInspect("/session", 1, "session-proxy:meta-runtime");
      this.showRoute("inspect");
      this.setNotice("Queried meta-runtime /session.");
      return;
    }
    if (command.action === "export") {
      const result = await this.client.invokeInspect(
        "/session",
        "export_bundle",
        {},
        "session-proxy:meta-runtime",
      );
      this.showRoute("inspect");
      this.setNotice(
        result.status === "ok"
          ? "Exported meta-runtime bundle."
          : `Export failed${result.error?.message ? `: ${result.error.message}` : ""}`,
      );
      return;
    }
    if (command.action === "inspect") {
      const path = command.proposalId ? `/proposals/${command.proposalId}` : "/proposals";
      await this.client.queryInspect(path, 2, "session-proxy:meta-runtime");
      this.showRoute("inspect");
      this.setNotice(`Queried meta-runtime ${path}.`);
      return;
    }
    if (command.proposalId) {
      const path = `/proposals/${command.proposalId}`;
      const action = `${command.action}_proposal`;
      const result = await this.client.invokeInspect(
        path,
        action,
        {},
        "session-proxy:meta-runtime",
      );
      this.showRoute("inspect");
      this.setNotice(
        result.status === "ok"
          ? `${command.action} ${command.proposalId}`
          : `${command.action} failed${result.error?.message ? `: ${result.error.message}` : ""}`,
      );
      return;
    }
    this.showRoute("runtime");
  }

  private async switchSession(sessionId: string): Promise<void> {
    const session = await this.options.supervisor?.switchSession(sessionId);
    if (session) {
      await this.options.onSwitchSocket?.(this.endpointForSession(session));
    }
  }

  private endpointForSession(session: { id: string; socketPath: string }): string {
    return endpointForSession(session, this.supervisorSnapshot?.connection.socketPath);
  }

  private showPalette(): void {
    if (!this.snapshot) {
      return;
    }
    this.hidePalette();
    const commands = buildCommandPaletteCommands(this.snapshot, this.supervisorSnapshot);
    const palette = new CommandPalette(
      this.tui,
      commands,
      (command: PaletteCommand) => {
        this.hidePalette();
        this.executeCommand(command.command).catch((error: unknown) => {
          this.setNotice(error instanceof Error ? error.message : String(error));
        });
      },
      () => this.hidePalette(),
    );
    this.paletteOverlay = this.tui.showOverlay(palette, {
      anchor: "bottom-center",
      width: "80%",
      // Cap to the picker itself; the docked chat shell keeps composer chrome stable.
      maxHeight: Math.min(16, commands.length + 2),
      margin: { bottom: 1 },
    });
  }

  /** Interactive LLM profile manager opened by `/setup`. */
  private showSetupManager(): void {
    if (!this.snapshot) {
      return;
    }
    // One surface only: the picker. Stacking the setup route overlay underneath
    // paints both at bottom-center and garbles the SelectList rows.
    this.hideRoute();
    this.hidePalette();
    const status = [
      `LLM: ${this.snapshot.llm.status}`,
      this.snapshot.llm.message,
      this.snapshot.llm.secureStoreStatus
        ? `Secure store: ${this.snapshot.llm.secureStoreKind ?? "unknown"} (${this.snapshot.llm.secureStoreStatus})`
        : undefined,
    ]
      .filter((part): part is string => Boolean(part?.trim()))
      .join(" — ");
    this.setNotice(status);
    const commands = buildSetupPaletteCommands(this.snapshot);
    const palette = new CommandPalette(
      this.tui,
      commands,
      (command: PaletteCommand) => {
        this.hidePalette();
        this.executeCommand(command.command).catch((error: unknown) => {
          this.setNotice(error instanceof Error ? error.message : String(error));
        });
      },
      () => this.hidePalette(),
    );
    this.paletteOverlay = this.tui.showOverlay(palette, {
      anchor: "bottom-center",
      width: "80%",
      maxHeight: Math.min(16, commands.length + 2),
      margin: { bottom: 1 },
    });
  }

  private hidePalette(): void {
    this.paletteOverlay?.hide();
    this.paletteOverlay = null;
  }

  private showRoute(route: TuiRoute): void {
    this.route = route;
    this.refreshRouteOverlay();
  }

  private hideRoute(): void {
    this.routeOverlay?.hide();
    this.routeOverlay = null;
    this.routeOverlayComponent = null;
    this.route = "chat";
  }

  private async setApprovalMode(mode: ApprovalMode | "show" | "toggle"): Promise<void> {
    const autonomy = this.snapshot?.plugins.find((plugin) => plugin.id === "autonomy");
    if (!autonomy) {
      this.setNotice("enable plugins.autonomy");
      return;
    }

    const current = this.snapshot?.approvalMode ?? "normal";
    try {
      if (mode === "show") {
        const result = await this.client.invokePlugin("autonomy", "show");
        const data =
          result.data && typeof result.data === "object"
            ? (result.data as { mode?: string })
            : undefined;
        this.setNotice(`Approval mode: ${data?.mode ?? current}`);
        return;
      }

      const next = mode === "toggle" ? (current === "auto" ? "normal" : "auto") : mode;
      const command = mode === "toggle" ? "toggle" : "set_mode";
      const params = mode === "toggle" ? undefined : { mode: next };
      const result = await this.client.invokePlugin("autonomy", command, params);
      const data =
        result.data && typeof result.data === "object"
          ? (result.data as { mode?: ApprovalMode })
          : undefined;
      const applied = data?.mode ?? next;
      this.setNotice(`Approval mode: ${applied}`);
      this.editor.setApprovalMode(applied);
    } catch (error) {
      this.setNotice(error instanceof Error ? error.message : String(error));
    }
  }

  private async reloadConfig(target: "session" | "supervisor"): Promise<void> {
    if (target === "supervisor") {
      if (!this.options.supervisor) {
        this.setNotice("No supervisor is connected.");
        return;
      }
      await this.options.supervisor.reloadConfig();
      this.setNotice("Supervisor config reloaded.");
      return;
    }
    const result = await this.client.reloadConfig();
    if (result.status !== "ok") {
      return;
    }
    const data =
      result.data && typeof result.data === "object"
        ? (result.data as Record<string, unknown>)
        : {};
    this.setNotice(
      data.configRequiresRestart === true
        ? "Session config reloaded; restart required for runtime wiring changes."
        : "Session config reloaded.",
    );
  }

  private setVerbosity(mode: Verbosity | "show"): void {
    if (mode === "show") {
      this.setNotice(`Verbosity: ${this.verbosity}`);
      return;
    }
    this.verbosity = mode;
    if (this.snapshot) {
      this.chatLog.update(this.snapshot, {
        verbosity: this.verbosity,
        thinking: this.thinkingRenderMode(),
      });
    }
    this.setNotice(`Verbosity: ${this.verbosity}`);
  }

  private toggleThinkingOutput(): void {
    const current = this.thinkingExpandedOverride ?? this.defaultThinkingExpanded();
    this.thinkingExpandedOverride = !current;
    if (this.snapshot) {
      this.chatLog.update(this.snapshot, {
        verbosity: this.verbosity,
        thinking: this.thinkingRenderMode(),
      });
    }
    this.setNotice(
      this.thinkingExpandedOverride ? "Thinking output expanded." : "Thinking output collapsed.",
    );
  }

  private thinkingRenderMode(): "default" | "expanded" | "collapsed" {
    if (this.thinkingExpandedOverride === true) return "expanded";
    if (this.thinkingExpandedOverride === false) return "collapsed";
    return "default";
  }

  private defaultThinkingExpanded(): boolean {
    return (
      this.snapshot?.transcript.some((message) =>
        message.blocks.some((block) => block.type === "thinking" && block.display !== "hidden"),
      ) ?? false
    );
  }

  private refreshRouteOverlay(): void {
    if (!this.snapshot || this.route === "chat") {
      return;
    }
    const text = routeOverlayText(this.route, this.snapshot, this.supervisorSnapshot);
    if (this.routeOverlayComponent) {
      this.routeOverlayComponent.setText(text);
      return;
    }
    this.routeOverlayComponent = new RouteOverlay(text, 1, 1);
    this.routeOverlay = this.tui.showOverlay(this.routeOverlayComponent, {
      anchor: "bottom-center",
      width: "90%",
      maxHeight: "60%",
    });
  }
}
