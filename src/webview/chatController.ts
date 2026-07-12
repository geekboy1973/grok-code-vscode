import * as path from "path";
import * as vscode from "vscode";
import { SessionManager } from "../session/manager";
import {
  HostToWebview,
  toSnapshot,
  VoiceConfigSavePayload,
  VoiceConfigSnapshot,
  WebviewSettings,
  WebviewToHost,
} from "./messages";
import { getConfig, resolveGrokBinary } from "../cli";
import { buildPromptBlocks, fuzzyFindFiles } from "../ide/context";
import {
  openOsMicrophoneSettings,
  showMicrophoneHelp,
} from "../ide/micPermissions";
import {
  getVoiceCoordinator,
  isWhisperConfigured,
} from "../ide/voice/coordinator";
import {
  analyzeWav,
  getLastCapturePath,
} from "../ide/voice/wavAnalyze";
import * as fs from "fs";
import { log, showLogs } from "../log";

/**
 * Shared host-side chat logic for a single session webview (editor tab).
 */
export class ChatController {
  private pendingInsert?: string;
  private hostVoiceWired = false;

  constructor(
    private readonly sessions: SessionManager,
    private readonly localId: string,
    private readonly post: (msg: HostToWebview) => void,
    private readonly onOpenSession?: (localId: string) => void | Promise<void>
  ) {}

  get sessionId(): string {
    return this.localId;
  }

  settings(): WebviewSettings {
    const cfg = getConfig();
    const engine = (cfg.get<string>("voice.engine") || "auto").toLowerCase();
    const whisperReady = isWhisperConfigured();
    return {
      useCtrlEnterToSend: cfg.get<boolean>("useCtrlEnterToSend") ?? false,
      showThinking: cfg.get<boolean>("showThinking") ?? false,
      includeActiveFileByDefault:
        cfg.get<boolean>("includeActiveFileByDefault") ?? true,
      voiceLanguage: cfg.get<string>("voice.language")?.trim() || "",
      voiceAutoSend: cfg.get<boolean>("voice.autoSend") ?? false,
      voiceUseHost: true,
      voiceEngine: engine,
      voiceHoldToTalk: cfg.get<boolean>("voice.holdToTalk") ?? true,
      voiceHoldWarmupMs: cfg.get<number>("voice.holdWarmupMs") ?? 200,
      whisperReady,
    };
  }

  /** Snapshot for the in-chat settings panel. */
  voiceConfigSnapshot(): VoiceConfigSnapshot {
    const cfg = getConfig();
    const engine = (cfg.get<string>("voice.engine") || "auto").toLowerCase();
    const baseUrl = (
      cfg.get<string>("voice.whisper.baseUrl") || "https://api.openai.com/v1"
    )
      .trim()
      .replace(/\/+$/, "");
    const model =
      cfg.get<string>("voice.whisper.model")?.trim() || "whisper-1";
    const settingsKey = cfg.get<string>("voice.whisper.apiKey")?.trim() || "";
    let hasApiKey = !!settingsKey;
    let apiKeyHint = "";
    if (settingsKey) {
      hasApiKey = true;
      apiKeyHint =
        settingsKey.length > 8
          ? `${settingsKey.slice(0, 4)}…${settingsKey.slice(-4)}`
          : "••••set";
    } else if (process.env.GROQ_API_KEY) {
      hasApiKey = true;
      apiKeyHint = "env:GROQ_API_KEY";
    } else if (process.env.OPENAI_API_KEY) {
      hasApiKey = true;
      apiKeyHint = "env:OPENAI_API_KEY";
    }

    let provider: VoiceConfigSnapshot["provider"] = "custom";
    if (baseUrl.includes("groq.com")) provider = "groq";
    else if (baseUrl.includes("api.openai.com")) provider = "openai";

    return {
      engine,
      holdToTalk: cfg.get<boolean>("voice.holdToTalk") ?? true,
      autoSend: cfg.get<boolean>("voice.autoSend") ?? false,
      language: cfg.get<string>("voice.language")?.trim() || "",
      whisperBaseUrl: baseUrl,
      whisperModel: model,
      hasApiKey,
      apiKeyHint,
      provider,
    };
  }

  async saveVoiceConfig(payload: VoiceConfigSavePayload): Promise<void> {
    const cfg = getConfig();
    const target = vscode.ConfigurationTarget.Global;

    let baseUrl = (payload.whisperBaseUrl || "").trim().replace(/\/+$/, "");
    let model = (payload.whisperModel || "").trim();
    if (payload.provider === "groq") {
      baseUrl = "https://api.groq.com/openai/v1";
      if (!model || model === "whisper-1") model = "whisper-large-v3";
    } else if (payload.provider === "openai") {
      baseUrl = "https://api.openai.com/v1";
      if (!model || model.includes("large")) model = "whisper-1";
    }

    await cfg.update(
      "voice.engine",
      payload.engine === "whisper" || !payload.engine
        ? "whisper"
        : payload.engine,
      target
    );
    await cfg.update("voice.holdToTalk", !!payload.holdToTalk, target);
    await cfg.update("voice.autoSend", !!payload.autoSend, target);
    await cfg.update(
      "voice.language",
      payload.language?.trim() || "",
      target
    );
    await cfg.update("voice.whisper.baseUrl", baseUrl, target);
    await cfg.update(
      "voice.whisper.model",
      model || "whisper-1",
      target
    );

    if (payload.apiKey === "__clear__") {
      await cfg.update("voice.whisper.apiKey", "", target);
    } else if (payload.apiKey && payload.apiKey.trim()) {
      await cfg.update(
        "voice.whisper.apiKey",
        payload.apiKey.trim(),
        target
      );
    }

    this.post({
      type: "voiceConfig",
      config: this.voiceConfigSnapshot(),
    });
    // Refresh general settings too (engine etc.)
    const s = this.sessions.getSession(this.localId);
    this.post({
      type: "ready",
      session: s ? toSnapshot(s) : null,
      settings: this.settings(),
    });
  }

  private ensureHostVoiceWired(): void {
    if (this.hostVoiceWired) return;
    this.hostVoiceWired = true;
    const vc = getVoiceCoordinator();
    const engineOf = () =>
      (vc.currentEngine as "whisper" | "windows" | "web") || "host";

    vc.on("final", (text: string) => {
      this.post({ type: "voiceFinal", text });
    });
    // Recording only
    vc.on("status", (status: string) => {
      this.post({
        type: "voiceState",
        listening: true,
        status,
        engine: engineOf(),
      });
    });
    // After release: mic is free; show progress without locking the button
    vc.on("processing", (status: string) => {
      this.post({
        type: "voiceState",
        listening: false,
        status,
        engine: engineOf(),
      });
      void vscode.commands.executeCommand(
        "setContext",
        "grokCode.voiceHolding",
        false
      );
    });
    vc.on("error", (error: string) => {
      this.post({
        type: "voiceState",
        listening: false,
        error,
        engine: engineOf(),
      });
      void vscode.commands.executeCommand(
        "setContext",
        "grokCode.voiceHolding",
        false
      );
    });
    vc.on("ended", () => {
      // Do not send an empty status — webview treats that as "clear" and
      // used to flash away "Done · heard …" before the user could read it.
      this.post({
        type: "voiceState",
        listening: false,
        status: undefined,
        engine: "host",
      });
      void vscode.commands.executeCommand(
        "setContext",
        "grokCode.voiceHolding",
        false
      );
    });
    vc.on("engine", (engine: string) => {
      log("Voice engine selected:", engine);
    });
    vc.on("needsConfig", () => {
      this.post({
        type: "voiceState",
        listening: false,
        status: "Configure Whisper to use voice",
        engine: "host",
      });
    });
  }

  async bootstrap(): Promise<void> {
    try {
      await this.sessions.ensureStarted();
      // Ensure persisted sessions get a live ACP binding
      await this.sessions.ensureLiveSession(this.localId);
      let s = this.sessions.getSession(this.localId);
      if (!s) {
        this.post({
          type: "status",
          ready: false,
          error: "Session not found",
          cliPath: resolveGrokBinary(),
        });
        return;
      }
      await this.sessions.setActive(this.localId);
      this.post({
        type: "ready",
        session: toSnapshot(s),
        settings: this.settings(),
      });
      this.post({
        type: "status",
        ready: this.sessions.isReady,
        cliPath: resolveGrokBinary(),
      });
      this.post({
        type: "slashCommands",
        commands: [
          { name: "compact", description: "Compact conversation context" },
          { name: "clear", description: "Start a new conversation" },
          { name: "resume", description: "Resume a past session" },
          { name: "model", description: "Pick model" },
          { name: "mode", description: "Pick permission mode" },
          { name: "rename", description: "Rename this session" },
          { name: "cost", description: "Show usage if available" },
          { name: "help", description: "Show help" },
        ],
      });
      if (this.pendingInsert) {
        this.post({ type: "insertText", text: this.pendingInsert });
        this.pendingInsert = undefined;
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log("bootstrap failed", msg);
      this.post({
        type: "status",
        ready: false,
        error: msg,
        cliPath: resolveGrokBinary(),
      });
    }
  }

  pushSession(): void {
    const s = this.sessions.getSession(this.localId);
    if (s) this.post({ type: "session", session: toSnapshot(s) });
  }

  insertText(text: string): void {
    this.pendingInsert = text;
    this.post({ type: "insertText", text });
  }

  focusComposer(): void {
    this.post({ type: "focusComposer" });
  }

  async handle(msg: WebviewToHost): Promise<void> {
    try {
      switch (msg.type) {
        case "ready":
          await this.bootstrap();
          break;
        case "send": {
          await this.sessions.setActive(this.localId);
          const text = msg.text;
          if (text.trim().startsWith("/")) {
            const handled = await this.handleSlash(text.trim());
            if (handled) break;
          }
          const blocks = buildPromptBlocks(text, {
            extraPaths: msg.extraPaths,
          });
          await this.sessions.sendPrompt(this.localId, text, blocks);
          break;
        }
        case "cancel":
          this.sessions.cancel(this.localId);
          break;
        case "newSession":
          // Open another editor tab — never a right-side panel
          if (this.onOpenSession) {
            const s = await this.sessions.createSession();
            await this.onOpenSession(s.id);
          }
          break;
        case "setMode":
          this.sessions.setMode(this.localId, msg.mode);
          break;
        case "permission":
          await this.sessions.resolvePermission(msg.requestId, msg.action);
          break;
        case "openDiff":
          await this.sessions.openDiffForPermission(msg.requestId);
          break;
        case "approvePlan":
          this.sessions.approvePlan(this.localId, msg.approved);
          break;
        case "searchFiles": {
          const files = await fuzzyFindFiles(msg.query);
          this.post({ type: "fileSuggestions", query: msg.query, files });
          break;
        }
        case "restart":
          await this.sessions.restart();
          break;
        case "showLogs":
          showLogs();
          break;
        case "compact":
          await this.sessions.sendPrompt(this.localId, "/compact", [
            { type: "text", text: "/compact" },
          ]);
          break;
        case "pickModel":
          await vscode.commands.executeCommand("grokCode.pickModel");
          break;
        case "pickEffort":
          await vscode.commands.executeCommand("grokCode.pickEffort");
          break;
        case "attachFile":
        case "mentionFile": {
          const uris = await vscode.window.showOpenDialog({
            canSelectMany: true,
            openLabel: "Add to Grok",
            defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
          });
          if (!uris?.length) break;
          const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          const paths = uris.map((u) => {
            if (!root) return u.fsPath;
            return path.relative(root, u.fsPath).replace(/\\/g, "/");
          });
          const mention = paths.map((p) => `@${p}`).join(" ") + " ";
          this.insertText(mention);
          break;
        }
        case "clearSession": {
          // New empty session tab (Claude-style clear → fresh conversation)
          if (this.onOpenSession) {
            const s = await this.sessions.createSession();
            await this.onOpenSession(s.id);
          }
          break;
        }
        case "renameSession":
          await this.promptRename();
          break;
        case "resumeSession":
          await vscode.commands.executeCommand("grokCode.resumeSession");
          break;
        case "toggleThinking": {
          const cfg = getConfig();
          const cur = cfg.get<boolean>("showThinking") ?? false;
          await cfg.update(
            "showThinking",
            !cur,
            vscode.ConfigurationTarget.Global
          );
          this.pushSession();
          this.post({
            type: "ready",
            session: this.sessions.getSession(this.localId)
              ? toSnapshot(this.sessions.getSession(this.localId)!)
              : null,
            settings: this.settings(),
          });
          break;
        }
        case "openMicSettings":
          await openOsMicrophoneSettings();
          break;
        case "micHelp":
          await showMicrophoneHelp();
          break;
        case "voiceStart": {
          this.ensureHostVoiceWired();
          const vc = getVoiceCoordinator();
          const lang = this.settings().voiceLanguage || undefined;
          if (!isWhisperConfigured()) {
            this.post({
              type: "voiceState",
              listening: false,
              status: "Configure Whisper to use voice",
              engine: "host",
            });
            break;
          }
          this.post({
            type: "voiceState",
            listening: true,
            status: "Starting Whisper…",
            engine: "whisper",
          });
          try {
            const engine = await vc.start(lang);
            if (engine === "needs_config") {
              this.post({
                type: "voiceState",
                listening: false,
                status: "Configure Whisper to use voice",
                engine: "host",
              });
            } else if (engine === "whisper") {
              this.post({
                type: "voiceState",
                listening: true,
                status:
                  "Recording… (release / click mic to transcribe with Whisper)",
                engine: "whisper",
              });
            }
          } catch (e) {
            this.post({
              type: "voiceState",
              listening: false,
              error: e instanceof Error ? e.message : String(e),
              engine: "host",
            });
          }
          break;
        }
        case "voiceStop": {
          const vc = getVoiceCoordinator();
          // Unlock mic immediately; transcription continues in background
          this.post({
            type: "voiceState",
            listening: false,
            status: "Processing audio…",
            engine: (vc.currentEngine as "whisper" | "windows") || "host",
          });
          void vscode.commands.executeCommand(
            "setContext",
            "grokCode.voiceHolding",
            false
          );
          // Don't await forever — stop has internal timeouts
          void vc.stop().catch((e) => {
            log("voiceStop failed", e);
            this.post({
              type: "voiceState",
              listening: false,
              error: e instanceof Error ? e.message : String(e),
              engine: "host",
            });
          });
          break;
        }
        case "voiceCancel": {
          await getVoiceCoordinator().cancel();
          this.post({
            type: "voiceState",
            listening: false,
            status: undefined,
            engine: "host",
          });
          void vscode.commands.executeCommand(
            "setContext",
            "grokCode.voiceHolding",
            false
          );
          break;
        }
        case "voiceDiag": {
          const p = getLastCapturePath();
          if (!fs.existsSync(p)) {
            void vscode.window.showInformationMessage(
              "No voice capture yet. Hold Space, speak, release — then try diagnostics again."
            );
            break;
          }
          const stats = analyzeWav(p);
          const pick = await vscode.window.showInformationMessage(
            `Last capture: ${stats.summary}\n${p}`,
            "Open WAV folder",
            "Show Grok logs"
          );
          if (pick === "Open WAV folder") {
            void vscode.commands.executeCommand(
              "revealFileInOS",
              vscode.Uri.file(p)
            );
          } else if (pick === "Show Grok logs") {
            showLogs();
          }
          this.post({
            type: "voiceState",
            listening: false,
            status: `Last capture: ${stats.summary}`,
            engine: "host",
          });
          break;
        }
        case "voiceSessionEnded":
          void vscode.commands.executeCommand(
            "setContext",
            "grokCode.voiceHolding",
            false
          );
          break;
        case "getVoiceConfig":
          this.post({
            type: "voiceConfig",
            config: this.voiceConfigSnapshot(),
          });
          break;
        case "saveVoiceConfig":
          await this.saveVoiceConfig(msg.config);
          void vscode.window.showInformationMessage(
            "Grok Code voice settings saved."
          );
          break;
        default:
          break;
      }
    } catch (e) {
      log("chat message error", e);
      void vscode.window.showErrorMessage(
        `Grok Code: ${e instanceof Error ? e.message : String(e)}`
      );
    }
  }

  private async promptRename(): Promise<void> {
    const s = this.sessions.getSession(this.localId);
    if (!s) return;
    const title = await vscode.window.showInputBox({
      prompt: "Rename session",
      value: s.title,
      placeHolder: "Session title",
    });
    if (title !== undefined && title.trim()) {
      this.sessions.renameSession(this.localId, title.trim());
    }
  }

  private async handleSlash(text: string): Promise<boolean> {
    const [cmd] = text.slice(1).split(/\s+/);
    switch (cmd.toLowerCase()) {
      case "clear":
        if (this.onOpenSession) {
          const s = await this.sessions.createSession();
          await this.onOpenSession(s.id);
        }
        return true;
      case "compact":
        await this.sessions.sendPrompt(this.localId, "/compact", [
          { type: "text", text: "/compact" },
        ]);
        return true;
      case "model":
        await vscode.commands.executeCommand("grokCode.pickModel");
        return true;
      case "mode":
        await vscode.commands.executeCommand("grokCode.pickMode");
        return true;
      case "rename":
        await this.promptRename();
        return true;
      case "resume":
        await vscode.commands.executeCommand("grokCode.resumeSession");
        return true;
      case "help": {
        const s = this.sessions.getSession(this.localId);
        if (s) {
          s.items.push({
            id: `help_${Date.now()}`,
            kind: "system",
            text: "Commands: /clear /compact /model /mode /rename — plus Grok CLI slash commands.",
          });
          this.sessions.emit("sessionChanged", s);
        }
        return true;
      }
      case "cost": {
        const s = this.sessions.getSession(this.localId);
        const u = s?.usage;
        const msg = u
          ? `Context ${Math.round(u.used / 1000)}k / ${Math.round(u.size / 1000)}k` +
            (u.cost ? ` · ${u.cost.currency} ${u.cost.amount}` : "")
          : "No usage data yet.";
        void vscode.window.showInformationMessage(msg);
        return true;
      }
      default:
        return false;
    }
  }
}
