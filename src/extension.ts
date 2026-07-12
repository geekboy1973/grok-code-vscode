import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { SessionManager } from "./session/manager";
import { SessionTabs } from "./webview/SessionTabs";
import { SessionsSidebar } from "./webview/SessionsSidebar";
import { openDemoDiff, ProposedEditProvider } from "./ide/diffBridge";
import { formatMention, getEditorContext } from "./ide/context";
import { getConfig, resolveGrokBinary } from "./cli";
import { ensureGrokCliReady, installOrRepairCli, prependGrokBinToPath } from "./cliBootstrap";
import { log, showLogs } from "./log";
import { PermissionMode } from "./acp/types";
import { prepareMainEditorForGrok, showSessionsSidebar } from "./ide/layout";
import {
  openOsMicrophoneSettings,
  showMicrophoneHelp,
} from "./ide/micPermissions";

let sessions: SessionManager;
let tabs: SessionTabs;
let statusBar: vscode.StatusBarItem;
let focused = false;

function refreshStatusBar(): void {
  if (!statusBar) return;
  prependGrokBinToPath();
  const bin = resolveGrokBinary();
  if (bin) {
    statusBar.text = "$(hubot) Grok Code";
    statusBar.tooltip = `Grok Code · ${bin}`;
    statusBar.command = "grokCode.open";
  } else {
    statusBar.text = "$(warning) Grok Code";
    statusBar.tooltip = "Grok CLI not found — click to install";
    statusBar.command = "grokCode.installCli";
  }
}

export function activate(context: vscode.ExtensionContext): void {
  // Keep activate synchronous & non-blocking — race Claude on the UI paint.
  log("Grok Code activating");
  prependGrokBinToPath();
  sessions = new SessionManager(context);
  tabs = new SessionTabs(context.extensionUri, sessions);

  // FIRST: serializer so restored tabs can appear with the workbench
  tabs.registerSerializer(context);

  // CLI bootstrap (prompt → install or uninstall extension), then warm agent
  void (async () => {
    const cliOk = await ensureGrokCliReady(context);
    refreshStatusBar();
    if (!cliOk) {
      log("CLI not ready after bootstrap — skipping agent start");
      return;
    }
    try {
      await sessions.ensureStarted();
    } catch (e) {
      log("Background start failed", e instanceof Error ? e.message : e);
    }
  })();

  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(
      ProposedEditProvider.scheme,
      sessions.proposedEdits
    )
  );

  const sessionsView = new SessionsSidebar(context.extensionUri, sessions, tabs);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(SessionsSidebar.viewType, sessionsView, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );

  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.text = "$(hubot) Grok Code";
  statusBar.tooltip = "Open Grok Code";
  statusBar.command = "grokCode.open";
  statusBar.show();
  context.subscriptions.push(statusBar);

  const setFocused = (v: boolean) => {
    focused = v;
    void vscode.commands.executeCommand("setContext", "grokCode.focused", v);
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("grokCode.open", async () => {
      setFocused(true);
      // Toolbar / open: always a new Grok session tab (Claude-style "new window")
      await prepareMainEditorForGrok();
      await tabs.newSessionAndOpen();
      tabs.focusComposer();
    }),
    vscode.commands.registerCommand("grokCode.showSessions", async () => {
      // Left activity-bar sessions list — only when the user asks
      await showSessionsSidebar();
    }),
    vscode.commands.registerCommand("grokCode.focusComposer", async () => {
      if (focused) {
        setFocused(false);
        await vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup");
      } else {
        setFocused(true);
        await prepareMainEditorForGrok();
        await tabs.openOrCreate();
        tabs.focusComposer();
      }
    }),
    vscode.commands.registerCommand("grokCode.newConversation", async () => {
      try {
        setFocused(true);
        await prepareMainEditorForGrok();
        await tabs.newSessionAndOpen();
        tabs.focusComposer();
      } catch (e) {
        void vscode.window.showErrorMessage(
          `Grok Code: ${e instanceof Error ? e.message : String(e)}`
        );
      }
    }),
    vscode.commands.registerCommand("grokCode.openInNewTab", async () => {
      await prepareMainEditorForGrok();
      await tabs.newSessionAndOpen();
    }),
    vscode.commands.registerCommand("grokCode.resumeSession", async () => {
      try {
        await prepareMainEditorForGrok();
        await sessions.ensureStarted();
        // Local (extension) history + optional CLI session list
        const local = sessions.listLocalSessions();
        let remote: Array<{
          sessionId: string;
          title?: string;
          updatedAt?: string | number;
        }> = [];
        try {
          remote = await sessions.client.listSessions();
        } catch {
          /* list not supported */
        }

        type PickItem = vscode.QuickPickItem & {
          localId?: string;
          agentSessionId?: string;
        };
        const items: PickItem[] = [];

        if (local.length) {
          items.push({
            label: "Local sessions",
            kind: vscode.QuickPickItemKind.Separator,
          } as PickItem);
          for (const s of local) {
            items.push({
              label: s.title || "Untitled",
              description: s.status,
              detail: new Date(s.updatedAt).toLocaleString(),
              localId: s.id,
            });
          }
        }

        const localAgentIds = new Set(
          local.map((s) => s.sessionId).filter(Boolean) as string[]
        );
        const remoteOnly = remote.filter(
          (r) => r.sessionId && !localAgentIds.has(r.sessionId)
        );
        if (remoteOnly.length) {
          items.push({
            label: "CLI sessions",
            kind: vscode.QuickPickItemKind.Separator,
          } as PickItem);
          for (const r of remoteOnly) {
            const when = r.updatedAt
              ? new Date(
                  typeof r.updatedAt === "number"
                    ? r.updatedAt
                    : Date.parse(String(r.updatedAt))
                ).toLocaleString()
              : undefined;
            items.push({
              label: r.title || r.sessionId.slice(0, 12),
              description: "from CLI",
              detail: when,
              agentSessionId: r.sessionId,
            });
          }
        }

        if (!items.some((i) => i.localId || i.agentSessionId)) {
          void vscode.window.showInformationMessage(
            "No sessions to resume yet. Start a new one first."
          );
          return;
        }

        const pick = await vscode.window.showQuickPick(items, {
          placeHolder: "Resume a session",
          matchOnDescription: true,
          matchOnDetail: true,
        });
        if (!pick) return;

        if (pick.localId) {
          // Restore disk scrollback before paint when items were wiped (restart)
          const st = sessions.getSession(pick.localId);
          if (st?.sessionId) {
            sessions.hydrateTranscript(st, st.sessionId);
          }
          await tabs.openSession(pick.localId);
          tabs.focusComposer();
          return;
        }
        if (pick.agentSessionId) {
          // Local shell + disk transcript first; ensureLiveSession loads agent
          const created = sessions.prepareResumeFromAgent(
            pick.agentSessionId,
            pick.label || "Resumed session"
          );
          await tabs.openSession(created.id);
          tabs.focusComposer();
        }
      } catch (e) {
        void vscode.window.showErrorMessage(
          `Grok Code: ${e instanceof Error ? e.message : String(e)}`
        );
      }
    }),
    vscode.commands.registerCommand("grokCode.renameSession", async () => {
      const id = tabs.focusedLocalId || sessions.getActiveLocalId();
      if (!id) {
        void vscode.window.showInformationMessage("No active session to rename.");
        return;
      }
      const s = sessions.getSession(id);
      if (!s) return;
      const title = await vscode.window.showInputBox({
        prompt: "Rename session",
        value: s.title,
      });
      if (title !== undefined && title.trim()) {
        sessions.renameSession(id, title.trim());
      }
    }),
    vscode.commands.registerCommand("grokCode.insertMention", async () => {
      const mention = formatMention(getEditorContext());
      if (!mention) {
        void vscode.window.showInformationMessage("No active file to mention.");
        return;
      }
      setFocused(true);
      await prepareMainEditorForGrok();
      await tabs.openOrCreate();
      tabs.insertText(mention + " ");
    }),
    vscode.commands.registerCommand("grokCode.sendSelection", async () => {
      const ctx = getEditorContext();
      if (!ctx.selectionText) {
        void vscode.window.showInformationMessage("No selection.");
        return;
      }
      setFocused(true);
      await prepareMainEditorForGrok();
      await tabs.openOrCreate();
      tabs.insertText(
        `Regarding ${formatMention(ctx)}:\n\n\`\`\`\n${ctx.selectionText}\n\`\`\`\n\n`
      );
    }),
    vscode.commands.registerCommand("grokCode.sendFile", async (uri?: vscode.Uri) => {
      const target = uri || vscode.window.activeTextEditor?.document.uri;
      if (!target || target.scheme !== "file") return;
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const rel = root
        ? path.relative(root, target.fsPath).replace(/\\/g, "/")
        : target.fsPath;
      setFocused(true);
      await prepareMainEditorForGrok();
      await tabs.openOrCreate();
      tabs.insertText(`@${rel} `);
    }),
    vscode.commands.registerCommand("grokCode.showLogs", () => showLogs()),
    vscode.commands.registerCommand("grokCode.openMicSettings", async () => {
      await openOsMicrophoneSettings();
    }),
    vscode.commands.registerCommand("grokCode.micHelp", async () => {
      await showMicrophoneHelp();
    }),
    vscode.commands.registerCommand("grokCode.voiceHoldStart", async () => {
      setFocused(true);
      await prepareMainEditorForGrok();
      tabs.voiceHoldStart();
      void vscode.commands.executeCommand(
        "setContext",
        "grokCode.voiceHolding",
        true
      );
    }),
    vscode.commands.registerCommand("grokCode.voiceHoldStop", async () => {
      tabs.voiceHoldStop();
      void vscode.commands.executeCommand(
        "setContext",
        "grokCode.voiceHolding",
        false
      );
    }),
    vscode.commands.registerCommand("grokCode.configureWhisper", async () => {
      try {
        const { configureWhisperInteractive } = await import(
          "./ide/voice/whisper"
        );
        await configureWhisperInteractive();
      } catch (e) {
        void vscode.window.showErrorMessage(
          `Configure Whisper: ${e instanceof Error ? e.message : String(e)}`
        );
      }
    }),
    vscode.commands.registerCommand("grokCode.voiceDiagnostics", async () => {
      try {
        const { analyzeWav, getLastCapturePath } = await import(
          "./ide/voice/wavAnalyze"
        );
        const p = getLastCapturePath();
        if (!fs.existsSync(p)) {
          void vscode.window.showInformationMessage(
            "No voice capture yet. Hold Space in Grok, speak, release — then run this again."
          );
          return;
        }
        const stats = analyzeWav(p);
        const pick = await vscode.window.showInformationMessage(
          `Last voice capture:\n${stats.summary}\n\n${p}`,
          { modal: false },
          "Open file location",
          "Show logs"
        );
        if (pick === "Open file location") {
          void vscode.commands.executeCommand(
            "revealFileInOS",
            vscode.Uri.file(p)
          );
        } else if (pick === "Show logs") {
          showLogs();
        }
      } catch (e) {
        void vscode.window.showErrorMessage(
          `Voice diagnostics: ${e instanceof Error ? e.message : String(e)}`
        );
      }
    }),
    vscode.commands.registerCommand("grokCode.installCli", async () => {
      try {
        const ok = await installOrRepairCli(context);
        refreshStatusBar();
        if (ok) {
          statusBar.command = "grokCode.open";
          try {
            await sessions.restart();
          } catch {
            try {
              await sessions.ensureStarted();
            } catch (e) {
              log("Start after CLI install failed", e);
            }
          }
        }
      } catch (e) {
        void vscode.window.showErrorMessage(
          `Grok Code: ${e instanceof Error ? e.message : String(e)}`
        );
      }
    }),
    vscode.commands.registerCommand("grokCode.previewDiffLayout", async () => {
      try {
        // Prefer Claude-style inline full-width diff in the chat panel
        await prepareMainEditorForGrok();
        await tabs.openOrCreate();
        const id = tabs.focusedLocalId || sessions.getActiveLocalId();
        if (!id) {
          await tabs.newSessionAndOpen();
        }
        const target = tabs.focusedLocalId || sessions.getActiveLocalId();
        if (target) sessions.injectDemoPermission(target);
        // Optional native editor demo if enabled
        if (getConfig().get<boolean>("diff.openNativeEditor")) {
          await openDemoDiff(sessions.proposedEdits);
        }
      } catch (e) {
        void vscode.window.showErrorMessage(
          `Grok Code: ${e instanceof Error ? e.message : String(e)}`
        );
      }
    }),
    vscode.commands.registerCommand("grokCode.restart", async () => {
      try {
        await sessions.restart();
        void vscode.window.showInformationMessage("Grok agent restarted.");
      } catch (e) {
        void vscode.window.showErrorMessage(
          `Restart failed: ${e instanceof Error ? e.message : String(e)}`
        );
      }
    }),
    vscode.commands.registerCommand("grokCode.compact", async () => {
      const id = tabs.focusedLocalId || sessions.getActiveLocalId();
      if (!id) return;
      await sessions.sendPrompt(id, "/compact", [{ type: "text", text: "/compact" }]);
    }),
    vscode.commands.registerCommand("grokCode.pickModel", async () => {
      const models = ["grok-build", "grok-4", "grok-3", "grok-code-fast-1"];
      const pick = await vscode.window.showQuickPick(
        [
          { label: "$(settings) Use CLI default", description: "Clear override", id: "" },
          ...models.map((m) => ({ label: m, id: m })),
        ],
        { placeHolder: "Model for new sessions" }
      );
      if (pick === undefined) return;
      await getConfig().update(
        "defaultModel",
        pick.id,
        vscode.ConfigurationTarget.Global
      );
      void vscode.window.showInformationMessage(
        pick.id
          ? `Default model set to ${pick.id}. New conversations will use it.`
          : "Using CLI default model."
      );
    }),
    vscode.commands.registerCommand("grokCode.pickMode", async () => {
      const pick = await vscode.window.showQuickPick(
        [
          {
            label: "Manual",
            description: "Ask before edits and shell",
            id: "manual" as PermissionMode,
          },
          {
            label: "Plan",
            description: "Plan first; block writes until approved",
            id: "plan" as PermissionMode,
          },
          {
            label: "Edit automatically",
            description: "Auto-accept file edits",
            id: "autoEdit" as PermissionMode,
          },
          {
            label: "Bypass permissions",
            description: "Auto-approve everything",
            id: "bypass" as PermissionMode,
          },
        ],
        { placeHolder: "Permission mode" }
      );
      if (!pick) return;
      const id = tabs.focusedLocalId || sessions.getActiveLocalId();
      if (id) sessions.setMode(id, pick.id);
      await getConfig().update(
        "initialPermissionMode",
        pick.id,
        vscode.ConfigurationTarget.Global
      );
    }),
    vscode.commands.registerCommand("grokCode.pickEffort", async () => {
      const pick = await vscode.window.showQuickPick(
        [
          { label: "none", id: "none" },
          { label: "minimal", id: "minimal" },
          { label: "low", id: "low" },
          { label: "medium", id: "medium" },
          { label: "high", id: "high" },
          { label: "xhigh", id: "xhigh" },
        ],
        { placeHolder: "Reasoning effort (applies to new agent restarts)" }
      );
      if (!pick) return;
      await getConfig().update(
        "defaultEffort",
        pick.id,
        vscode.ConfigurationTarget.Global
      );
      const id = tabs.focusedLocalId || sessions.getActiveLocalId();
      if (id) {
        sessions.setEffort(id, pick.id);
      }
      void vscode.window.showInformationMessage(
        `Default effort set to ${pick.id}. Restart agent for a live session change.`
      );
    })
  );

  context.subscriptions.push(
    vscode.window.registerUriHandler({
      handleUri: async (uri: vscode.Uri) => {
        if (uri.path === "/open" || uri.path === "open") {
          const params = new URLSearchParams(uri.query);
          const prompt = params.get("prompt");
          setFocused(true);
          await prepareMainEditorForGrok();
          await tabs.openOrCreate();
          if (prompt) tabs.insertText(decodeURIComponent(prompt));
          tabs.focusComposer();
        }
      },
    })
  );

  context.subscriptions.push({
    dispose: () => tabs.dispose(),
  });

  refreshStatusBar();

  // Only auto-open a tab if VS Code did NOT restore any Grok panels.
  // Serializer runs during/after activate; wait long enough to avoid N+1 tabs.
  // Wait for CLI bootstrap first so we don't open empty error tabs when missing.
  const openOnStartup = getConfig().get<boolean>("openOnStartup") ?? true;
  if (openOnStartup && vscode.workspace.workspaceFolders?.length) {
    void (async () => {
      const cliOk = await ensureGrokCliReady(context);
      if (!cliOk) {
        log("Startup open skipped — CLI not available");
        return;
      }
      const tryStartupOpen = (attempt: number) => {
        if (tabs.openTabCount > 0) {
          log("Startup open skipped after restore", tabs.openTabCount, "tabs");
          setFocused(true);
          tabs.focusComposer();
          return;
        }
        if (attempt < 5) {
          setTimeout(() => tryStartupOpen(attempt + 1), 50);
          return;
        }
        try {
          tabs.openLastOrNewOnStartup();
          setFocused(true);
          setTimeout(() => tabs.focusComposer(), 0);
        } catch (e) {
          log("Startup open failed", e instanceof Error ? e.message : e);
        }
      };
      tryStartupOpen(0);
    })();
  }

  log("Grok Code activated (UI race path)");
}

export async function deactivate(): Promise<void> {
  if (tabs) tabs.dispose();
  if (sessions) await sessions.dispose();
}
