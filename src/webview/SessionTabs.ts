import * as vscode from "vscode";
import { SessionManager } from "../session/manager";
import { ChatController } from "./chatController";
import { buildChatHtml } from "./html";
import { HostToWebview, WebviewToHost, toSnapshot } from "./messages";
import { getConfig, resolveGrokBinary } from "../cli";
import { log } from "../log";
import { prepareMainEditorForGrok } from "../ide/layout";

export const SESSION_PANEL_TYPE = "grokCode.session";

interface TabEntry {
  panel: vscode.WebviewPanel;
  controller: ChatController;
  localId: string;
}

interface PanelState {
  localId: string;
}

/**
 * Claude Code–style session tabs.
 * Race strategy: paint UI first, restore panels via serializer, connect agent later.
 */
export class SessionTabs {
  private tabs = new Map<string, TabEntry>();
  private lastFocused: string | null = null;
  /** True once any panel is attached (created or restored) this activation. */
  private panelsAttached = 0;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly sessions: SessionManager
  ) {
    sessions.on("sessionChanged", (s) => {
      const tab = this.tabs.get(s.id);
      if (tab) {
        let title = s.title || "Grok Code";
        if (s.status === "needs_you") title = "● " + title;
        else if (s.status === "working" || s.status === "starting")
          title = "… " + title;
        tab.panel.title = title;
        tab.controller.pushSession();
        this.persistPanelState(tab);
      }
    });
    sessions.on("status", (st: { ready: boolean }) => {
      for (const tab of this.tabs.values()) {
        tab.panel.webview.postMessage({
          type: "status",
          ready: st.ready,
          cliPath: resolveGrokBinary(),
        } satisfies HostToWebview);
      }
    });
    sessions.on("sessionDeleted", (localId: string) => {
      const tab = this.tabs.get(localId);
      if (tab) {
        tab.panel.dispose();
        this.tabs.delete(localId);
      }
    });
  }

  /** Call once at the very start of activate() — enables instant tab restore. */
  registerSerializer(context: vscode.ExtensionContext): void {
    context.subscriptions.push(
      vscode.window.registerWebviewPanelSerializer(SESSION_PANEL_TYPE, {
        deserializeWebviewPanel: async (panel, state) => {
          const st = state as PanelState | undefined;
          let localId = st?.localId;
          // Prefer matching an existing persisted session — never create a brand-new
          // local session per restored panel (that caused extras + wrong titles).
          if (!localId || !this.sessions.getSession(localId)) {
            const last = this.sessions.getLastSessionId();
            const list = this.sessions.listLocalSessions();
            // Try to reuse a session not already bound to a tab
            const free = list.find((s) => !this.tabs.has(s.id));
            localId = free?.id || last || undefined;
            if (!localId || !this.sessions.getSession(localId)) {
              localId = this.sessions.createLocalSession().id;
            }
          }
          // Already attached this localId (duplicate restore) — dispose extra panel
          if (this.tabs.has(localId)) {
            log("Duplicate restore for", localId, "— disposing extra panel");
            panel.dispose();
            return;
          }
          log("Restoring Grok panel", localId);
          this.attachExistingPanel(panel, localId);
          const entry = this.tabs.get(localId);
          if (entry) void this.connectAgent(localId, entry.controller);
        },
      })
    );
  }

  get focusedLocalId(): string | null {
    return this.lastFocused;
  }

  hasOpenTab(localId: string): boolean {
    return this.tabs.has(localId);
  }

  private quickColumn(column?: vscode.ViewColumn): vscode.ViewColumn {
    if (column !== undefined) return column;
    const active = vscode.window.tabGroups.activeTabGroup?.viewColumn;
    if (typeof active === "number" && active >= 1) return active;
    return vscode.ViewColumn.One;
  }

  private persistPanelState(tab: TabEntry): void {
    // Host cannot setState; webview does. Ask webview to remember localId.
    tab.panel.webview.postMessage({
      type: "persistState",
      localId: tab.localId,
    } as HostToWebview & { type: string; localId: string });
  }

  private wirePanel(
    panel: vscode.WebviewPanel,
    localId: string
  ): ChatController {
    const post = (msg: HostToWebview) => {
      void panel.webview.postMessage(msg);
    };

    const controller = new ChatController(
      this.sessions,
      localId,
      post,
      async (id) => {
        await this.openSession(id);
      }
    );

    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.extensionUri, "dist"),
        vscode.Uri.joinPath(this.extensionUri, "media"),
      ],
    };

    panel.webview.onDidReceiveMessage((msg: WebviewToHost) => {
      void controller.handle(msg);
    });

    panel.onDidChangeViewState((e) => {
      if (e.webviewPanel.active) {
        this.lastFocused = localId;
        void this.sessions.setActive(localId);
        void vscode.commands.executeCommand(
          "setContext",
          "grokCode.focused",
          true
        );
      }
    });

    panel.onDidDispose(() => {
      this.tabs.delete(localId);
      this.panelsAttached = Math.max(0, this.panelsAttached - 1);
      if (this.lastFocused === localId) {
        this.lastFocused = null;
        void vscode.commands.executeCommand(
          "setContext",
          "grokCode.focused",
          false
        );
      }
    });

    try {
      panel.iconPath = {
        light: vscode.Uri.joinPath(
          this.extensionUri,
          "media",
          "icon-tab-light.png"
        ),
        dark: vscode.Uri.joinPath(this.extensionUri, "media", "icon-tab.png"),
      };
    } catch {
      /* ignore */
    }

    this.tabs.set(localId, { panel, controller, localId });
    this.panelsAttached++;
    this.lastFocused = localId;
    return controller;
  }

  private paintConnecting(controller: ChatController, localId: string): void {
    const snap = this.sessions.getSession(localId);
    const post = (msg: HostToWebview) => {
      // controller has private post — use panel
      const tab = this.tabs.get(localId);
      if (tab) void tab.panel.webview.postMessage(msg);
    };
    if (!snap) return;
    post({
      type: "ready",
      session: toSnapshot(snap),
      settings: {
        useCtrlEnterToSend:
          getConfig().get<boolean>("useCtrlEnterToSend") ?? false,
        showThinking: getConfig().get<boolean>("showThinking") ?? false,
        includeActiveFileByDefault:
          getConfig().get<boolean>("includeActiveFileByDefault") ?? true,
        voiceLanguage: getConfig().get<string>("voice.language")?.trim() || "",
        voiceAutoSend: getConfig().get<boolean>("voice.autoSend") ?? false,
        voiceUseHost: true,
        voiceEngine: getConfig().get<string>("voice.engine") || "auto",
        voiceHoldToTalk: getConfig().get<boolean>("voice.holdToTalk") ?? true,
        voiceHoldWarmupMs: getConfig().get<number>("voice.holdWarmupMs") ?? 200,
        whisperReady: !!(
          getConfig().get<string>("voice.whisper.apiKey")?.trim() ||
          process.env.OPENAI_API_KEY ||
          process.env.GROQ_API_KEY
        ),
      },
    });
    post({
      type: "status",
      ready: this.sessions.isReady,
      cliPath: resolveGrokBinary(),
    });
    // Nudge webview to setState for restore
    post({ type: "persistState", localId } as unknown as HostToWebview);
    void controller;
  }

  /** Attach a restored panel (serializer path). */
  attachExistingPanel(panel: vscode.WebviewPanel, localId: string): void {
    if (!this.sessions.getSession(localId)) {
      localId = this.sessions.createLocalSession().id;
    }
    // Restore scrollback before first paint so resume looks like the TUI
    const snap = this.sessions.getSession(localId);
    if (snap?.sessionId) {
      this.sessions.hydrateTranscript(snap, snap.sessionId);
    }
    panel.webview.html = buildChatHtml(panel.webview, this.extensionUri, {
      layout: "editor",
    });
    const controller = this.wirePanel(panel, localId);
    void this.sessions.setActive(localId);
    this.paintConnecting(controller, localId);
  }

  /**
   * Open session tab ASAP — no agent wait, no layout wait before createWebviewPanel.
   */
  async openSession(
    localId: string,
    column?: vscode.ViewColumn
  ): Promise<void> {
    const targetColumn = this.quickColumn(column);

    const existing = this.tabs.get(localId);
    if (existing) {
      existing.panel.reveal(targetColumn, false);
      void this.sessions.setActive(localId);
      this.lastFocused = localId;
      existing.controller.focusComposer();
      void this.connectAgent(localId, existing.controller);
      return;
    }

    const session = this.sessions.getSession(localId);
    if (!session) {
      throw new Error("Session not found");
    }

    // Disk scrollback before paint (empty items after VS Code restart / CLI resume)
    if (session.sessionId) {
      this.sessions.hydrateTranscript(session, session.sessionId);
    }

    const panel = vscode.window.createWebviewPanel(
      SESSION_PANEL_TYPE,
      session.title || "Grok Code",
      { viewColumn: targetColumn, preserveFocus: false },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(this.extensionUri, "dist"),
          vscode.Uri.joinPath(this.extensionUri, "media"),
        ],
      }
    );

    panel.webview.html = buildChatHtml(panel.webview, this.extensionUri, {
      layout: "editor",
    });

    const controller = this.wirePanel(panel, localId);
    void this.sessions.setActive(localId);
    this.paintConnecting(controller, localId);

    // Layout tweaks after paint (never block tab creation)
    void prepareMainEditorForGrok();

    void this.connectAgent(localId, controller);
    log("Opened session tab (race path)", localId);
  }

  private async connectAgent(
    localId: string,
    controller: ChatController
  ): Promise<void> {
    try {
      await this.sessions.ensureLiveSession(localId);
      await controller.bootstrap();
      const tab = this.tabs.get(localId);
      if (tab) this.persistPanelState(tab);
    } catch (e) {
      log("Background agent connect failed", e);
      const s = this.sessions.getSession(localId);
      if (s) {
        s.status = "error";
        this.sessions.emit("sessionChanged", s);
      }
    }
  }

  async newSessionAndOpen(): Promise<string> {
    const s = this.sessions.createLocalSession();
    await this.openSession(s.id);
    return s.id;
  }

  async openOrCreate(): Promise<void> {
    if (this.lastFocused && this.tabs.has(this.lastFocused)) {
      await this.openSession(this.lastFocused);
      return;
    }
    const last = this.sessions.getLastSessionId();
    if (last && this.sessions.getSession(last)) {
      await this.openSession(last);
      return;
    }
    const list = this.sessions.listLocalSessions();
    if (list.length) {
      await this.openSession(list[0].id);
      return;
    }
    await this.newSessionAndOpen();
  }

  get openTabCount(): number {
    return this.tabs.size;
  }

  /**
   * Only when nothing was restored and no tabs exist.
   * Called after a short delay so WebviewPanelSerializer can finish first.
   */
  openLastOrNewOnStartup(): void {
    if (this.tabs.size > 0 || this.panelsAttached > 0) {
      log("Startup open skipped — panels already present", this.tabs.size);
      return;
    }
    const last = this.sessions.getLastSessionId();
    if (last && this.sessions.getSession(last)) {
      void this.openSession(last);
      return;
    }
    const list = this.sessions.listLocalSessions();
    if (list.length) {
      void this.openSession(list[0].id);
      return;
    }
    void this.newSessionAndOpen();
  }

  insertText(text: string): void {
    const id = this.lastFocused;
    if (id && this.tabs.has(id)) {
      this.tabs.get(id)!.controller.insertText(text);
      this.tabs.get(id)!.panel.reveal();
      this.tabs.get(id)!.controller.focusComposer();
      return;
    }
    void this.openOrCreate().then(() => {
      if (this.lastFocused && this.tabs.has(this.lastFocused)) {
        this.tabs.get(this.lastFocused)!.controller.insertText(text);
        this.tabs.get(this.lastFocused)!.controller.focusComposer();
      }
    });
  }

  focusComposer(): void {
    if (this.lastFocused && this.tabs.has(this.lastFocused)) {
      this.tabs.get(this.lastFocused)!.panel.reveal();
      this.tabs.get(this.lastFocused)!.controller.focusComposer();
    }
  }

  /** Push-to-talk start/stop from host keybindings. */
  voiceHoldStart(): void {
    const id = this.lastFocused;
    const tab = id ? this.tabs.get(id) : undefined;
    if (tab) {
      tab.panel.reveal(undefined, false);
      tab.controller.focusComposer();
      void tab.panel.webview.postMessage({ type: "voiceHoldStart" });
      return;
    }
    void this.openOrCreate().then(() => {
      const t = this.lastFocused && this.tabs.get(this.lastFocused);
      if (t) {
        t.controller.focusComposer();
        void t.panel.webview.postMessage({ type: "voiceHoldStart" });
      }
    });
  }

  voiceHoldStop(): void {
    const id = this.lastFocused;
    const tab = id ? this.tabs.get(id) : undefined;
    if (tab) {
      void tab.panel.webview.postMessage({ type: "voiceHoldStop" });
    }
  }

  dispose(): void {
    for (const tab of this.tabs.values()) {
      tab.panel.dispose();
    }
    this.tabs.clear();
  }
}
