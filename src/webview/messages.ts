import { ChatItem, PermissionMode, SessionState, UsageState } from "../acp/types";

/** Extension → Webview */
export type HostToWebview =
  | { type: "ready"; session: SessionSnapshot | null; settings: WebviewSettings }
  | { type: "session"; session: SessionSnapshot }
  | { type: "sessions"; sessions: SessionListEntry[] }
  | { type: "status"; ready: boolean; error?: string; cliPath?: string }
  | { type: "fileSuggestions"; query: string; files: string[] }
  | { type: "slashCommands"; commands: SlashCommand[] }
  | { type: "focusComposer" }
  | { type: "insertText"; text: string }
  | { type: "persistState"; localId: string }
  | { type: "voiceHoldStart" }
  | { type: "voiceHoldStop" }
  | { type: "voiceDiag" }
  | {
      type: "voiceState";
      listening: boolean;
      status?: string;
      error?: string;
      /** whisper = record+API/CLI; windows = SAPI; web = use webview Web Speech */
      engine?: "whisper" | "windows" | "web" | "host";
    }
  | { type: "voiceFinal"; text: string }
  | { type: "voiceConfig"; config: VoiceConfigSnapshot };

/** Webview → Extension */
export type WebviewToHost =
  | { type: "ready" }
  | { type: "send"; text: string; extraPaths?: string[] }
  | { type: "cancel" }
  | { type: "newSession" }
  | { type: "selectSession"; localId: string }
  | { type: "setMode"; mode: PermissionMode }
  | { type: "permission"; requestId: string; action: "allow" | "allowAlways" | "reject" }
  | { type: "openDiff"; requestId: string }
  | { type: "approvePlan"; approved: boolean }
  | { type: "searchFiles"; query: string }
  | { type: "restart" }
  | { type: "showLogs" }
  | { type: "compact" }
  | { type: "pickModel" }
  | { type: "pickEffort" }
  | { type: "attachFile" }
  | { type: "mentionFile" }
  | { type: "clearSession" }
  | { type: "openHistory" }
  | { type: "renameSession" }
  | { type: "resumeSession" }
  | { type: "toggleThinking" }
  | { type: "openMicSettings" }
  | { type: "micHelp" }
  | { type: "voiceStart" }
  | { type: "voiceStop" }
  | { type: "voiceCancel" }
  | { type: "voiceSessionEnded" }
  | { type: "getVoiceConfig" }
  | { type: "saveVoiceConfig"; config: VoiceConfigSavePayload };

/** Safe snapshot for the in-chat settings panel (no raw key). */
export interface VoiceConfigSnapshot {
  engine: string;
  holdToTalk: boolean;
  autoSend: boolean;
  language: string;
  whisperBaseUrl: string;
  whisperModel: string;
  /** True if an API key is stored (env or settings). */
  hasApiKey: boolean;
  /** Hint only, e.g. "gsk_…abc" or "env:GROQ_API_KEY" */
  apiKeyHint: string;
  /** Which provider preset is closest */
  provider: "groq" | "openai" | "custom";
}

export interface VoiceConfigSavePayload {
  engine: string;
  holdToTalk: boolean;
  autoSend: boolean;
  language: string;
  whisperBaseUrl: string;
  whisperModel: string;
  /** New API key; empty = leave unchanged; "__clear__" = remove from settings */
  apiKey?: string;
  provider?: "groq" | "openai" | "custom";
}

export interface WebviewSettings {
  useCtrlEnterToSend: boolean;
  showThinking: boolean;
  includeActiveFileByDefault: boolean;
  /** BCP-47 language for Web Speech API (empty = browser default). */
  voiceLanguage: string;
  /** When true, auto-send the composer after a final voice phrase. */
  voiceAutoSend: boolean;
  /**
   * Prefer extension-host speech over webview Web Speech.
   * Avoids webview mic permission blocks.
   */
  voiceUseHost: boolean;
  /** auto | whisper | windows | web — see package.json */
  voiceEngine: string;
  /** Hold Space (empty prompt) or Ctrl+Space to talk */
  voiceHoldToTalk: boolean;
  /** ms to wait before recording starts (avoids eating a single Space tap) */
  voiceHoldWarmupMs: number;
  /** True when Whisper API key or CLI is configured — voice only works then. */
  whisperReady: boolean;
}

export interface SessionSnapshot {
  id: string;
  title: string;
  items: ChatItem[];
  status: SessionState["status"];
  mode: PermissionMode;
  model?: string;
  effort?: string;
  usage?: UsageState;
  planApproved: boolean;
}

export interface SessionListEntry {
  id: string;
  title: string;
  status: SessionState["status"];
  unread: boolean;
  updatedAt: number;
}

export interface SlashCommand {
  name: string;
  description?: string;
}

export function toSnapshot(s: SessionState): SessionSnapshot {
  return {
    id: s.id,
    title: s.title,
    items: s.items,
    status: s.status,
    mode: s.mode,
    model: s.model,
    effort: s.effort,
    usage: s.usage,
    planApproved: s.planApproved,
  };
}

export function toListEntry(s: SessionState): SessionListEntry {
  return {
    id: s.id,
    title: s.title,
    status: s.status,
    unread: s.unread,
    updatedAt: s.updatedAt,
  };
}
