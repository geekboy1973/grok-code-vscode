/* Grok Code webview — Claude Code–inspired chat UI */

declare function acquireVsCodeApi(): {
  postMessage(msg: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
};

type PermissionMode = "manual" | "plan" | "autoEdit" | "bypass";

interface ChatItem {
  id: string;
  kind: string;
  text?: string;
  streaming?: boolean;
  collapsed?: boolean;
  toolCallId?: string;
  title?: string;
  toolKind?: string;
  status?: string;
  detail?: string;
  requestId?: string;
  path?: string;
  summary?: string;
  newText?: string;
  oldText?: string;
  resolved?: string;
  entries?: Array<{ content: string; status?: string; priority?: string }>;
  approved?: boolean | null;
}

interface SessionSnapshot {
  id: string;
  title: string;
  items: ChatItem[];
  status: string;
  mode: PermissionMode;
  model?: string;
  effort?: string;
  usage?: { used: number; size: number; cost?: { amount: number; currency: string } };
  planApproved: boolean;
}

interface WebviewSettings {
  useCtrlEnterToSend: boolean;
  showThinking: boolean;
  includeActiveFileByDefault: boolean;
  voiceLanguage?: string;
  voiceAutoSend?: boolean;
  voiceUseHost?: boolean;
  voiceEngine?: string;
  voiceHoldToTalk?: boolean;
  voiceHoldWarmupMs?: number;
  whisperReady?: boolean;
}

interface VoiceConfigSnapshot {
  engine: string;
  holdToTalk: boolean;
  autoSend: boolean;
  language: string;
  whisperBaseUrl: string;
  whisperModel: string;
  hasApiKey: boolean;
  apiKeyHint: string;
  provider: "groq" | "openai" | "custom";
}

/** Chromium SpeechRecognition (available in VS Code webviews). */
interface SpeechRecognitionLike extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: {
    length: number;
    [i: number]: {
      isFinal: boolean;
      length: number;
      [j: number]: { transcript: string };
    };
  };
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

interface SlashAction {
  id: string;
  section: string;
  label: string;
  description?: string;
  /** Optional right-side status text */
  trailing?: string;
  toggleOn?: boolean;
}

const vscode = acquireVsCodeApi();

const state = {
  session: null as SessionSnapshot | null,
  settings: {
    useCtrlEnterToSend: false,
    showThinking: false,
    includeActiveFileByDefault: true,
    voiceLanguage: "",
    voiceAutoSend: false,
    voiceUseHost: false,
    voiceEngine: "auto",
    voiceHoldToTalk: true,
    voiceHoldWarmupMs: 200,
    whisperReady: false,
  } as WebviewSettings,
  ready: false,
  error: null as string | null,
  cliPath: null as string | null,
  chips: [] as string[],
  suggestions: [] as string[],
  slashCommands: [] as Array<{ name: string; description?: string }>,
  suggestMode: null as null | "file" | "slash" | "actions",
  suggestIndex: 0,
  slashFilter: "",
  menuOpen: false,
  stickToBottom: true,
  /**
   * While > 0, ignore scroll events for stickToBottom (programmatic scrolls).
   * Multi-frame: browsers often fire scroll AFTER a single rAF.
   */
  ignoreScrollUntil: 0,
  layout: (document.getElementById("app")?.dataset.layout ||
    document.documentElement.dataset.layout ||
    "editor") as "editor" | "sidebar",
  iconUrl: document.getElementById("app")?.dataset.icon || "",
  /**
   * idle | recording | processing
   * processing = released mic, waiting for STT (mic must stay unlockable/cancelable)
   */
  voicePhase: "idle" as "idle" | "recording" | "processing",
  voiceSupported: false,
  voiceStatus: null as string | null,
  /** Show Open settings / How to fix under the status line */
  voiceDenied: false,
  /** @deprecated use voicePhase === 'recording' */
  get voiceListening() {
    return this.voicePhase === "recording";
  },
  set voiceListening(v: boolean) {
    if (v) this.voicePhase = "recording";
    else if (this.voicePhase === "recording") this.voicePhase = "idle";
  },
  /** In-chat settings panel open */
  settingsOpen: false,
  voiceConfig: null as VoiceConfigSnapshot | null,
  settingsNote: null as string | null,
};

const app = document.getElementById("app")!;
if (app.dataset.layout) state.layout = app.dataset.layout as "editor" | "sidebar";
if (app.dataset.icon) state.iconUrl = app.dataset.icon;

let savedInput = "";

// ── Voice input (Web Speech API; lives outside re-render) ────────────
let recognition: SpeechRecognitionLike | null = null;
/** Composer text when the current mic session started. */
let voiceBaseText = "";
/** Avoid restarting after intentional stop. */
let voiceWantListen = false;
/** Host session is active (recording or processing on extension host). */
let hostVoiceActive = false;
/** Auto-clear stuck processing UI */
let processingWatchdog: ReturnType<typeof setTimeout> | null = null;
/** Keep final capture/result status readable before auto-hide */
let resultHoldTimer: ReturnType<typeof setTimeout> | null = null;

// ── Hold-to-talk (Space / Ctrl+Space in composer) ───────────────────
let holdWarmupTimer: ReturnType<typeof setTimeout> | null = null;
/** Key is physically held (warmup or recording). */
let spaceHoldActive = false;
/** Voice session was started by this hold. */
let spaceHoldStartedVoice = false;
/** Strip spurious space chars typed during hold warmup. */
let holdWarmupInputSnapshot: string | null = null;
/** Physical Space key state — survives full DOM re-renders that drop keyup. */
let spaceKeyPhysicallyDown = false;
/** Poll backup when keyup is lost after re-render. */
let holdKeyPoll: ReturnType<typeof setInterval> | null = null;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

function initVoiceSupport(): void {
  // Mic always shown: web speech and/or host speech (Windows)
  state.voiceSupported = true;
}

function clearProcessingWatchdog(): void {
  if (processingWatchdog) {
    clearTimeout(processingWatchdog);
    processingWatchdog = null;
  }
}

function clearResultHoldTimer(): void {
  if (resultHoldTimer) {
    clearTimeout(resultHoldTimer);
    resultHoldTimer = null;
  }
}

/**
 * Show a result/diagnostic line long enough to read (not a flash).
 * Auto-hides after `ms` unless user already dismissed.
 */
function showVoiceResult(message: string, ms = 12_000): void {
  clearResultHoldTimer();
  clearProcessingWatchdog();
  state.voicePhase = "idle";
  state.voiceDenied = false;
  state.voiceStatus = message;
  hostVoiceActive = false;
  voiceWantListen = false;
  render({ preserveFocus: true });
  resultHoldTimer = setTimeout(() => {
    resultHoldTimer = null;
    // Only clear if still showing this result
    if (state.voiceStatus === message && state.voicePhase === "idle") {
      state.voiceStatus = null;
      render({ preserveFocus: true });
    }
  }, ms);
}

function armProcessingWatchdog(): void {
  clearProcessingWatchdog();
  processingWatchdog = setTimeout(() => {
    processingWatchdog = null;
    if (state.voicePhase === "processing") {
      logVoice("processing watchdog — force cancel");
      cancelVoice("Timed out processing audio. Try again or set a Whisper API key.");
    }
  }, 25_000);
}

function setVoiceIdle(status: string | null = null): void {
  clearProcessingWatchdog();
  // Don't wipe a sticky result when host sends empty "ended"
  if (status == null && state.voiceStatus && isStickyVoiceResult(state.voiceStatus)) {
    state.voicePhase = "idle";
    hostVoiceActive = false;
    voiceWantListen = false;
    spaceHoldActive = false;
    spaceHoldStartedVoice = false;
    return;
  }
  state.voicePhase = "idle";
  state.voiceStatus = status;
  hostVoiceActive = false;
  voiceWantListen = false;
  spaceHoldActive = false;
  spaceHoldStartedVoice = false;
  holdWarmupInputSnapshot = null;
  if (holdWarmupTimer) {
    clearTimeout(holdWarmupTimer);
    holdWarmupTimer = null;
  }
}

function isStickyVoiceResult(s: string): boolean {
  return /Captured:|Done|heard|peak|SILENT|Last capture|recognized|Audio was|near-silence|too short|failed|No speech|Timed out/i.test(
    s
  );
}

function setVoiceRecording(status: string): void {
  clearProcessingWatchdog();
  state.voicePhase = "recording";
  state.voiceStatus = status;
  state.voiceDenied = false;
  hostVoiceActive = true;
  voiceWantListen = true;
}

function setVoiceProcessing(status: string): void {
  state.voicePhase = "processing";
  state.voiceStatus = status;
  state.voiceDenied = false;
  hostVoiceActive = true; // host still working; cancel can abort
  voiceWantListen = false;
  armProcessingWatchdog();
}

/** Stop recording → host processes (or cancel completely). */
function stopVoice(opts?: { silent?: boolean; cancel?: boolean }): void {
  voiceWantListen = false;
  stopHoldKeyPoll();
  spaceKeyPhysicallyDown = false;
  try {
    recognition?.stop();
  } catch {
    /* ignore */
  }
  try {
    recognition?.abort();
  } catch {
    /* ignore */
  }
  recognition = null;

  spaceHoldActive = false;
  spaceHoldStartedVoice = false;
  holdWarmupInputSnapshot = null;
  if (holdWarmupTimer) {
    clearTimeout(holdWarmupTimer);
    holdWarmupTimer = null;
  }

  if (opts?.cancel) {
    setVoiceIdle(null);
    state.voiceDenied = false;
    post({ type: "voiceCancel" });
    post({ type: "voiceSessionEnded" });
    if (!opts?.silent) {
      render({ preserveFocus: true });
      focusInput();
    }
    return;
  }

  // Always tell host to stop — don't gate on hostVoiceActive (was a stuck-mic bug)
  setVoiceProcessing("Processing audio…");
  post({ type: "voiceStop" });
  post({ type: "voiceSessionEnded" });
  if (!opts?.silent) {
    render({ preserveFocus: true });
    focusInput();
  }
}

function cancelVoice(message?: string): void {
  stopVoice({ cancel: true, silent: true });
  if (message) {
    state.voiceDenied = true;
    state.voiceStatus = message;
  }
  render({ preserveFocus: true });
  focusInput();
}

function clearHoldWarmupSpaces(input: HTMLTextAreaElement): void {
  if (holdWarmupInputSnapshot == null) return;
  // Restore text from before hold (drops spaces typed during key-repeat warmup)
  input.value = holdWarmupInputSnapshot;
  savedInput = holdWarmupInputSnapshot;
  const len = input.value.length;
  input.selectionStart = input.selectionEnd = len;
  holdWarmupInputSnapshot = null;
  autoSize(input);
}

/** Update status text without full re-render (preserves keyup tracking). */
function patchVoiceStatusDom(text: string): void {
  state.voiceStatus = text;
  const el = document.getElementById("voice-status-text");
  if (el) {
    el.textContent = text;
    return;
  }
  // Status node missing — lightweight inject above composer if possible
  const wrap = document.querySelector(".composer-wrap");
  if (!wrap) return;
  let bar = document.getElementById("voice-status");
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "voice-status";
    bar.className = "voice-status live";
    bar.innerHTML = `<div class="voice-status-text" id="voice-status-text"></div>`;
    const stack = wrap.querySelector(".composer-stack");
    if (stack) wrap.insertBefore(bar, stack);
    else wrap.prepend(bar);
  }
  const t = document.getElementById("voice-status-text");
  if (t) t.textContent = text;
}

function startHoldKeyPoll(): void {
  if (holdKeyPoll) return;
  holdKeyPoll = setInterval(() => {
    // If we think Space is held for PTT but the key is up → stop (keyup was lost)
    if (
      (spaceHoldActive || spaceHoldStartedVoice || state.voicePhase === "recording") &&
      spaceKeyPhysicallyDown === false &&
      (spaceHoldStartedVoice || state.voicePhase === "recording")
    ) {
      logVoice("hold poll: Space released (keyup was lost) — stopping");
      endSpaceHold();
    }
  }, 50);
}

function stopHoldKeyPoll(): void {
  if (holdKeyPoll) {
    clearInterval(holdKeyPoll);
    holdKeyPoll = null;
  }
}

/** End push-to-talk from keyup or poll. */
function endSpaceHold(): void {
  stopHoldKeyPoll();
  spaceKeyPhysicallyDown = false;

  // Released during warmup → single space tap
  if (holdWarmupTimer) {
    clearTimeout(holdWarmupTimer);
    holdWarmupTimer = null;
    spaceHoldActive = false;
    spaceHoldStartedVoice = false;
    const input = document.getElementById("input") as HTMLTextAreaElement | null;
    if (input && holdWarmupInputSnapshot != null) {
      const base = holdWarmupInputSnapshot;
      const pos = input.selectionStart ?? base.length;
      if (base.trim() === "") {
        input.value = base.slice(0, pos) + " " + base.slice(pos);
        savedInput = input.value;
        input.selectionStart = input.selectionEnd = pos + 1;
        autoSize(input);
      } else {
        input.value = base;
        savedInput = base;
      }
      holdWarmupInputSnapshot = null;
    }
    state.voiceStatus = null;
    // Safe to full-render after release
    render({ preserveFocus: true });
    focusInput();
    return;
  }

  if (spaceHoldStartedVoice || state.voicePhase === "recording") {
    spaceHoldActive = false;
    spaceHoldStartedVoice = false;
    holdWarmupInputSnapshot = null;
    stopVoice();
  } else {
    spaceHoldActive = false;
    spaceHoldStartedVoice = false;
  }
}

function whisperReady(): boolean {
  return !!(
    state.settings.whisperReady ||
    state.voiceConfig?.hasApiKey
  );
}

/** Open settings and focus voice/Whisper section. */
function openVoiceSettings(note?: string): void {
  state.settingsOpen = true;
  state.settingsNote =
    note || "Add a Whisper API key (Groq or OpenAI) to enable voice.";
  state.suggestMode = null;
  post({ type: "getVoiceConfig" });
  render({ preserveFocus: true });
}

function onHoldToTalkKeyDown(e: KeyboardEvent): void {
  if (e.code === "Space") {
    spaceKeyPhysicallyDown = true;
  }
  if (state.settings.voiceHoldToTalk === false) return;
  if (e.code !== "Space") return;
  if (state.suggestMode || state.menuOpen) return;
  // Don't start PTT while already processing
  if (state.voicePhase === "processing") return;
  // No Whisper → Space does nothing (normal typing still works when prompt has text)
  if (!whisperReady()) {
    // If empty prompt would have started PTT, swallow nothing — just don't start voice
    // (allow normal space typing when there's already text; when empty, do nothing special)
    return;
  }

  const input = document.getElementById("input") as HTMLTextAreaElement | null;
  if (!input) return;
  const active = document.activeElement as HTMLElement | null;
  const inComposer =
    active === input ||
    !!active?.closest?.(".composer") ||
    !!active?.closest?.(".composer-wrap");
  if (!inComposer) return;

  const forceHold = e.ctrlKey || e.metaKey;
  // Normal typing: Space inserts a space when the prompt already has text
  if (
    !forceHold &&
    input.value.trim() !== "" &&
    state.voicePhase !== "recording" &&
    !spaceHoldActive
  ) {
    return;
  }

  // Already in a hold/voice session — swallow repeats
  if (e.repeat) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }

  e.preventDefault();
  e.stopPropagation();

  if (spaceHoldActive || state.voicePhase === "recording") return;

  spaceHoldActive = true;
  spaceHoldStartedVoice = false;
  holdWarmupInputSnapshot = input.value;
  startHoldKeyPoll();

  const warmup = Math.max(0, state.settings.voiceHoldWarmupMs ?? 200);

  if (warmup === 0) {
    spaceHoldStartedVoice = true;
    clearHoldWarmupSpaces(input);
    // Avoid full re-render while key is down
    setVoiceRecording("Release to stop…");
    patchVoiceStatusDom("Release to stop…");
    void startVoice({ skipRender: true });
    return;
  }

  // Keep holding… — patch only, do NOT full-render (that drops keyup)
  patchVoiceStatusDom("Keep holding…");

  holdWarmupTimer = setTimeout(() => {
    holdWarmupTimer = null;
    if (!spaceHoldActive || !spaceKeyPhysicallyDown) {
      // Released during warmup
      if (!spaceKeyPhysicallyDown) endSpaceHold();
      return;
    }
    spaceHoldStartedVoice = true;
    const el = document.getElementById("input") as HTMLTextAreaElement | null;
    if (el) clearHoldWarmupSpaces(el);
    setVoiceRecording("Release to stop…");
    patchVoiceStatusDom("Release to stop…");
    void startVoice({ skipRender: true });
  }, warmup);
}

function onHoldToTalkKeyUp(e: KeyboardEvent): void {
  if (e.code === "Space") {
    spaceKeyPhysicallyDown = false;
  }
  if (e.code !== "Space") return;
  if (!spaceHoldActive && !spaceHoldStartedVoice && state.voicePhase !== "recording") {
    return;
  }

  e.preventDefault();
  e.stopPropagation();
  endSpaceHold();
}

function onHoldToTalkBlur(): void {
  // Window blur: treat as release if holding
  if (spaceHoldActive || spaceHoldStartedVoice || state.voicePhase === "recording") {
    spaceKeyPhysicallyDown = false;
    endSpaceHold();
  }
}

/** Ask the browser for mic access first (can surface an OS prompt). */
async function requestMicPermission(): Promise<"granted" | "denied" | "unknown"> {
  try {
    const md = navigator.mediaDevices;
    if (!md?.getUserMedia) return "unknown";
    const stream = await md.getUserMedia({ audio: true });
    for (const t of stream.getTracks()) t.stop();
    return "granted";
  } catch (e) {
    const name = e && typeof e === "object" && "name" in e ? String((e as { name: string }).name) : "";
    if (name === "NotAllowedError" || name === "PermissionDeniedError") {
      return "denied";
    }
    logVoice("getUserMedia failed", name || e);
    return "unknown";
  }
}

function appendVoiceText(finalChunk: string): void {
  const chunk = finalChunk.trim();
  if (!chunk) return;
  const base = voiceBaseText.trimEnd();
  voiceBaseText = base ? `${base} ${chunk}` : chunk;
  savedInput = voiceBaseText;
  const input = document.getElementById("input") as HTMLTextAreaElement | null;
  if (input) {
    input.value = savedInput;
    autoSize(input);
  }
}

function applyVoiceInterim(interim: string): void {
  const t = interim.trim();
  const base = voiceBaseText.trimEnd();
  const next = t ? (base ? `${base} ${t}` : t) : voiceBaseText;
  savedInput = next;
  const input = document.getElementById("input") as HTMLTextAreaElement | null;
  if (input) {
    input.value = savedInput;
    autoSize(input);
  }
}

function setVoiceDenied(message: string): void {
  clearProcessingWatchdog();
  state.voiceDenied = true;
  state.voiceStatus = message;
  state.voicePhase = "idle";
  voiceWantListen = false;
  hostVoiceActive = false;
  recognition = null;
  render({ preserveFocus: true });
}

function startVoiceRecognition(): void {
  const Ctor = getSpeechRecognitionCtor();
  if (!Ctor) {
    state.voiceSupported = false;
    state.voiceDenied = false;
    state.voiceStatus = "Voice input is not supported in this environment.";
    render({ preserveFocus: true });
    return;
  }

  stopVoice({ silent: true });
  state.voiceDenied = false;

  const input = document.getElementById("input") as HTMLTextAreaElement | null;
  voiceBaseText = (input?.value ?? savedInput ?? "").trimEnd();
  savedInput = voiceBaseText;

  const rec = new Ctor();
  recognition = rec;
  rec.continuous = true;
  rec.interimResults = true;
  const lang = state.settings.voiceLanguage?.trim();
  if (lang) rec.lang = lang;

  rec.onresult = (ev) => {
    state.voiceDenied = false;
    let interim = "";
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const res = ev.results[i];
      const piece = res[0]?.transcript || "";
      if (res.isFinal) {
        appendVoiceText(piece);
        if (state.settings.voiceAutoSend) {
          stopVoice({ silent: true });
          savedInput = voiceBaseText;
          render({ preserveFocus: true });
          send();
          return;
        }
      } else {
        interim += piece;
      }
    }
    if (interim) applyVoiceInterim(interim);
    else if (voiceBaseText !== undefined) {
      savedInput = voiceBaseText;
      const el = document.getElementById("input") as HTMLTextAreaElement | null;
      if (el) {
        el.value = savedInput;
        autoSize(el);
      }
    }
  };

  rec.onerror = (ev) => {
    const err = ev.error || "error";
    logVoice("speech error", err);
    if (err === "aborted" || err === "no-speech") {
      if (err === "no-speech" && voiceWantListen) return;
      if (err === "aborted") return;
    }
    if (err === "not-allowed" || err === "service-not-allowed") {
      setVoiceDenied(
        "Microphone permission denied. Allow mic access for VS Code, then reload the window."
      );
      return;
    }
    state.voiceDenied = false;
    if (err === "network") {
      state.voiceStatus =
        "Speech service network error (Web Speech may need network on some systems).";
    } else {
      state.voiceStatus = `Voice error: ${err}`;
    }
    voiceWantListen = false;
    state.voiceListening = false;
    recognition = null;
    render({ preserveFocus: true });
  };

  rec.onend = () => {
    if (voiceWantListen) {
      try {
        rec.start();
        return;
      } catch {
        /* fall through */
      }
    }
    state.voiceListening = false;
    recognition = null;
    if (!state.voiceDenied) {
      render({ preserveFocus: true });
    }
  };

  try {
    rec.start();
    voiceWantListen = true;
    state.voiceListening = true;
    state.voiceDenied = false;
    state.voiceStatus = "Listening…";
    render({ preserveFocus: true });
    focusInput();
  } catch (e) {
    setVoiceDenied(
      e instanceof Error ? e.message : "Could not start microphone."
    );
  }
}

function startHostVoice(opts?: { skipRender?: boolean }): void {
  try {
    recognition?.abort();
  } catch {
    /* ignore */
  }
  recognition = null;

  // Cancel any stuck processing first
  if (state.voicePhase === "processing") {
    post({ type: "voiceCancel" });
  }

  setVoiceRecording(
    spaceHoldActive || spaceHoldStartedVoice
      ? "Release to stop…"
      : "Recording… (click mic to stop)"
  );
  const input = document.getElementById("input") as HTMLTextAreaElement | null;
  voiceBaseText = (input?.value ?? savedInput ?? "").trimEnd();
  savedInput = voiceBaseText;
  // Full re-render while Space is held drops keyup — skip during PTT
  if (!opts?.skipRender) {
    render({ preserveFocus: true });
  } else {
    patchVoiceStatusDom(state.voiceStatus || "Release to stop…");
    // Mark mic button if present
    const mic = document.querySelector(".mic-btn");
    if (mic) mic.classList.add("listening");
    const composer = document.querySelector(".composer");
    if (composer) composer.classList.add("voice-active");
  }
  post({ type: "voiceStart" });
}

async function startVoice(opts?: { skipRender?: boolean }): Promise<void> {
  if (!whisperReady()) {
    openVoiceSettings();
    return;
  }
  startHostVoice(opts);
}

async function startWebVoice(): Promise<void> {
  const Ctor = getSpeechRecognitionCtor();
  if (!Ctor) {
    setVoiceDenied(
      "Browser speech is not available. Set voice.engine to auto/whisper/windows and configure Whisper if needed."
    );
    return;
  }

  state.voiceStatus = "Requesting microphone…";
  state.voiceDenied = false;
  state.voiceListening = false;
  render({ preserveFocus: true });

  const perm = await requestMicPermission();
  if (perm === "denied") {
    setVoiceDenied(
      "Webview microphone blocked. Prefer voice.engine=auto (Whisper or Windows speech) — VS Code often will not list under Microphone apps."
    );
    return;
  }

  startVoiceRecognition();
}

function toggleVoice(): void {
  if (state.voicePhase === "recording") {
    state.voiceDenied = false;
    stopVoice(); // → processing
    return;
  }
  if (state.voicePhase === "processing") {
    cancelVoice();
    state.voiceStatus = "Cancelled.";
    state.voiceDenied = false;
    render({ preserveFocus: true });
    return;
  }
  if (!whisperReady()) {
    openVoiceSettings(
      "Voice needs Whisper. Pick Groq or OpenAI, paste an API key, then Save."
    );
    return;
  }
  void startVoice();
}

function onHostVoiceFinal(text: string): void {
  appendVoiceText(text);
  // Prefer keeping host "Done · heard …" if present; otherwise confirm success
  const existing = state.voiceStatus;
  if (existing && /Done|heard|Captured:/i.test(existing)) {
    showVoiceResult(existing, 15_000);
  } else {
    showVoiceResult(
      `Transcribed (${text.trim().split(/\s+/).length} words). See status history in logs if needed.`,
      12_000
    );
  }
  if (state.settings.voiceAutoSend) {
    clearResultHoldTimer();
    setVoiceIdle(null);
    send();
    return;
  }
  focusInput();
}

/** Inline SVG mic / stop — more reliable than emoji fonts in webviews. */
function micIconSvg(listening: boolean): string {
  if (listening) {
    return `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><rect x="4" y="4" width="8" height="8" rx="1.5"/></svg>`;
  }
  return `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="M8 1.5a2.5 2.5 0 0 0-2.5 2.5v4a2.5 2.5 0 1 0 5 0v-4A2.5 2.5 0 0 0 8 1.5z"/><path d="M4 7.5a.75.75 0 0 0-1.5 0 5.5 5.5 0 0 0 5 5.48V14.5h-2a.75.75 0 0 0 0 1.5h5.5a.75.75 0 0 0 0-1.5h-2v-1.52A5.5 5.5 0 0 0 13.5 7.5a.75.75 0 0 0-1.5 0 4 4 0 1 1-8 0z"/></svg>`;
}

function logVoice(...args: unknown[]): void {
  // Lightweight — host may not care; console is fine for webview debug
  try {
    console.debug("[grok-voice]", ...args);
  } catch {
    /* ignore */
  }
}

function post(msg: unknown): void {
  vscode.postMessage(msg);
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const CODE_COLLAPSE_LINES = 8; // show ~this many lines when collapsed

function md(text: string): string {
  const blocks: string[] = [];
  // Extract fenced code first so paragraph splitting can't tear them apart
  let html = esc(text).replace(
    /```(\w*)\n([\s\S]*?)```/g,
    (_m, lang: string, code: string) => {
      const body = code.replace(/\n$/, "");
      const lines = body.length ? body.split("\n") : [];
      const lineCount = lines.length || 1;
      const collapsed = lineCount > CODE_COLLAPSE_LINES;
      const langLabel = lang || "code";
      const idx = blocks.length;
      blocks.push(
        `<div class="code-box${collapsed ? " is-collapsed" : ""}" data-code-box data-lines="${lineCount}">
          <div class="code-box-bar">
            <span class="code-box-lang">${esc(langLabel)}</span>
            <span class="code-box-meta">${lineCount} line${lineCount === 1 ? "" : "s"}</span>
            <div class="code-box-actions">
              ${
                collapsed
                  ? `<button type="button" class="code-box-btn" data-code-toggle>Expand</button>`
                  : lineCount > CODE_COLLAPSE_LINES
                    ? `<button type="button" class="code-box-btn" data-code-toggle>Collapse</button>`
                    : ""
              }
              <button type="button" class="code-box-btn" data-code-copy>Copy</button>
            </div>
          </div>
          <pre class="code-box-pre"><code>${body}</code></pre>
          ${
            collapsed
              ? `<button type="button" class="code-box-fade" data-code-toggle aria-label="Expand code">Show all ${lineCount} lines</button>`
              : ""
          }
        </div>`
      );
      return `\n\n%%CODEBLOCK${idx}%%\n\n`;
    }
  );

  html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
  html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  html = html.replace(
    /\[([^\]]+)\]\((https?:[^)]+)\)/g,
    '<a href="$2" rel="noreferrer">$1</a>'
  );
  html = html
    .split(/\n{2,}/)
    .map((p) => {
      const t = p.trim();
      if (!t) return "";
      const ph = t.match(/^%%CODEBLOCK(\d+)%%$/);
      if (ph) return blocks[Number(ph[1])] || "";
      return `<p>${p.replace(/\n/g, "<br/>")}</p>`;
    })
    .join("");
  return html;
}

function toolIcon(kind?: string): string {
  const k = (kind || "").toLowerCase();
  if (k.includes("read") || k.includes("search") || k.includes("grep")) return "◎";
  if (k.includes("edit") || k.includes("write")) return "✎";
  if (k.includes("execute") || k.includes("shell") || k.includes("terminal")) return "▸";
  if (k.includes("delete")) return "⌫";
  return "•";
}

function modeLabel(m: PermissionMode): string {
  // Keep labels similar length so chips don't optically jump
  switch (m) {
    case "manual":
      return "Manual";
    case "plan":
      return "Plan";
    case "autoEdit":
      return "Auto";
    case "bypass":
      return "Bypass";
  }
}

type SideCell = { text: string; line: number; kind: "same" | "change" | "empty" };
type SideRow = { left: SideCell; right: SideCell };

/**
 * Side-by-side alignment:
 * - equal lines share a row
 * - pure inserts/deletes leave the other side empty
 * - a run of deletes followed by adds is zipped so changed lines sit opposite each other
 */
function buildSideBySideDiff(oldText: string, newText: string): SideRow[] {
  const a = oldText.replace(/\r\n/g, "\n").split("\n");
  const b = newText.replace(/\r\n/g, "\n").split("\n");
  if (a.length && a[a.length - 1] === "") a.pop();
  if (b.length && b[b.length - 1] === "") b.pop();

  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () =>
    Array(m + 1).fill(0)
  );
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] =
        a[i] === b[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  // First pass: raw ops
  type Op =
    | { t: "eq"; a: string; b: string }
    | { t: "del"; a: string }
    | { t: "add"; b: string };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ t: "eq", a: a[i], b: b[j] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ t: "del", a: a[i++] });
    } else {
      ops.push({ t: "add", b: b[j++] });
    }
  }
  while (i < n) ops.push({ t: "del", a: a[i++] });
  while (j < m) ops.push({ t: "add", b: b[j++] });

  // Second pass: zip del-runs with following add-runs so edits sit on one row
  const rows: SideRow[] = [];
  let leftLine = 1;
  let rightLine = 1;
  let k = 0;
  while (k < ops.length) {
    const op = ops[k];
    if (op.t === "eq") {
      rows.push({
        left: { text: op.a, line: leftLine++, kind: "same" },
        right: { text: op.b, line: rightLine++, kind: "same" },
      });
      k++;
      continue;
    }

    const dels: string[] = [];
    const adds: string[] = [];
    while (k < ops.length && ops[k].t === "del") {
      dels.push((ops[k] as { t: "del"; a: string }).a);
      k++;
    }
    while (k < ops.length && ops[k].t === "add") {
      adds.push((ops[k] as { t: "add"; b: string }).b);
      k++;
    }

    const pair = Math.min(dels.length, adds.length);
    for (let p = 0; p < pair; p++) {
      rows.push({
        left: { text: dels[p], line: leftLine++, kind: "change" },
        right: { text: adds[p], line: rightLine++, kind: "change" },
      });
    }
    for (let p = pair; p < dels.length; p++) {
      rows.push({
        left: { text: dels[p], line: leftLine++, kind: "change" },
        right: { text: "", line: 0, kind: "empty" },
      });
    }
    for (let p = pair; p < adds.length; p++) {
      rows.push({
        left: { text: "", line: 0, kind: "empty" },
        right: { text: adds[p], line: rightLine++, kind: "change" },
      });
    }
  }
  return rows;
}

function renderInlineDiff(item: ChatItem): string {
  const newText = item.newText ?? item.summary;
  if (!newText && !item.oldText) return "";
  const oldText = item.oldText ?? "";
  const next = newText ?? "";
  const rows = buildSideBySideDiff(oldText, next);
  const adds = rows.filter((r) => r.right.kind === "change").length;
  const dels = rows.filter((r) => r.left.kind === "change").length;

  const body = rows
    .map((r) => {
      const leftCls =
        r.left.kind === "change"
          ? "sbs-del"
          : r.left.kind === "empty"
            ? "sbs-empty"
            : "";
      const rightCls =
        r.right.kind === "change"
          ? "sbs-add"
          : r.right.kind === "empty"
            ? "sbs-empty"
            : "";
      const leftLn = r.left.kind !== "empty" ? String(r.left.line) : "";
      const rightLn = r.right.kind !== "empty" ? String(r.right.line) : "";
      return `<tr>
        <td class="sbs-gutter sbs-left ${leftCls}">${esc(leftLn)}</td>
        <td class="sbs-code sbs-left ${leftCls}">${esc(r.left.text)}</td>
        <td class="sbs-gutter sbs-right ${rightCls}">${esc(rightLn)}</td>
        <td class="sbs-code sbs-right ${rightCls}">${esc(r.right.text)}</td>
      </tr>`;
    })
    .join("");

  return `<details class="inline-diff" open>
    <summary>
      <span>Diff${item.path ? ` · ${esc(item.path)}` : ""}</span>
      <span class="diff-meta">+${adds} −${dels} · side by side</span>
    </summary>
    <div class="diff-scroll">
      <div class="sbs-headers">
        <div class="sbs-h sbs-left">Current</div>
        <div class="sbs-h sbs-right">Proposed</div>
      </div>
      <table class="diff-table sbs-table"><tbody>${body}</tbody></table>
    </div>
  </details>`;
}

function cycleMode(m: PermissionMode): PermissionMode {
  const order: PermissionMode[] = ["manual", "plan", "autoEdit", "bypass"];
  return order[(order.indexOf(m) + 1) % order.length];
}

function buildSlashActions(): SlashAction[] {
  const s = state.session;
  const effort = s?.effort || "default";
  const model = s?.model || "grok-build";
  const actions: SlashAction[] = [
    {
      id: "attach",
      section: "Context",
      label: "Attach file…",
      description: "Add file path to the prompt",
    },
    {
      id: "mention",
      section: "Context",
      label: "Mention file from this project…",
      description: "Insert @path",
    },
    {
      id: "clear",
      section: "Context",
      label: "Clear conversation",
      description: "Start a new session tab",
    },
    {
      id: "rename",
      section: "Session",
      label: "Rename session",
    },
    {
      id: "resume",
      section: "Session",
      label: "Resume session…",
      description: "Pick a past conversation",
    },
    {
      id: "compact",
      section: "Session",
      label: "Compact conversation",
      description: "Free context",
    },
    {
      id: "model",
      section: "Model",
      label: "Switch model…",
      trailing: model,
    },
    {
      id: "effort",
      section: "Model",
      label: "Effort",
      trailing: effort,
    },
    {
      id: "thinking",
      section: "Model",
      label: "Thinking",
      toggleOn: state.settings.showThinking,
      trailing: state.settings.showThinking ? "On" : "Off",
    },
    {
      id: "mode-manual",
      section: "Mode",
      label: "Manual",
      description: "Ask before edits & shell",
      trailing: s?.mode === "manual" ? "●" : "",
    },
    {
      id: "mode-plan",
      section: "Mode",
      label: "Plan",
      description: "Plan first",
      trailing: s?.mode === "plan" ? "●" : "",
    },
    {
      id: "mode-auto",
      section: "Mode",
      label: "Edit automatically",
      description: "Auto-accept file edits",
      trailing: s?.mode === "autoEdit" ? "●" : "",
    },
    {
      id: "mode-bypass",
      section: "Mode",
      label: "Bypass permissions",
      description: "Auto-approve everything",
      trailing: s?.mode === "bypass" ? "●" : "",
    },
    {
      id: "logs",
      section: "Account & usage",
      label: "Show logs…",
    },
    {
      id: "restart",
      section: "Account & usage",
      label: "Restart agent",
    },
  ];

  // Live CLI slash commands (e.g. compact already listed; keep extras)
  for (const c of state.slashCommands) {
    if (actions.some((a) => a.id === `cmd-${c.name}` || a.label.toLowerCase().includes(c.name))) {
      continue;
    }
    actions.push({
      id: `cmd-${c.name}`,
      section: "Commands",
      label: `/${c.name}`,
      description: c.description,
    });
  }

  const q = state.slashFilter.toLowerCase().replace(/^\//, "");
  if (!q) return actions;
  return actions.filter(
    (a) =>
      a.label.toLowerCase().includes(q) ||
      (a.description || "").toLowerCase().includes(q) ||
      a.id.includes(q)
  );
}

function renderSlashMenu(): string {
  if (state.suggestMode !== "slash" && state.suggestMode !== "actions") return "";
  const actions = buildSlashActions();
  if (!actions.length) {
    return `<div class="slash-menu"><div class="slash-filter">No matching actions</div></div>`;
  }

  let html = `<div class="slash-menu" id="slash-menu">`;
  html += `<div class="slash-filter">Filter actions…${
    state.slashFilter ? ` · /${esc(state.slashFilter.replace(/^\//, ""))}` : " · type /"
  }</div>`;

  let lastSection = "";
  actions.forEach((a, i) => {
    if (a.section !== lastSection) {
      lastSection = a.section;
      html += `<div class="slash-section">${esc(a.section)}</div>`;
    }
    const active = i === state.suggestIndex ? " active" : "";
    const trailing = a.toggleOn !== undefined
      ? `<span class="slash-toggle ${a.toggleOn ? "on" : ""}">${a.toggleOn ? "On" : "Off"}</span>`
      : a.trailing
        ? `<span class="slash-desc">${esc(a.trailing)}</span>`
        : a.description
          ? `<span class="slash-desc">${esc(a.description)}</span>`
          : "";
    html += `<button type="button" class="slash-item${active}" data-slash-id="${esc(a.id)}">
      <span class="slash-label">${esc(a.label)}</span>
      ${trailing}
    </button>`;
  });
  html += `</div>`;
  return html;
}

function renderFileSuggest(): string {
  if (state.suggestMode !== "file" || !state.suggestions.length) return "";
  return `<div class="slash-menu" id="file-suggest">
    ${state.suggestions
      .map(
        (f, i) =>
          `<button type="button" class="slash-item${i === state.suggestIndex ? " active" : ""}" data-suggest="${esc(
            f
          )}"><span class="slash-label">${esc(f)}</span></button>`
      )
      .join("")}
  </div>`;
}

function renderSettingsPanel(): string {
  if (!state.settingsOpen) return "";
  const c = state.voiceConfig;
  const engine = c?.engine || state.settings.voiceEngine || "auto";
  const provider = c?.provider || "openai";
  const hold = c ? c.holdToTalk : state.settings.voiceHoldToTalk !== false;
  const autoSend = c ? c.autoSend : !!state.settings.voiceAutoSend;
  const lang = c?.language ?? state.settings.voiceLanguage ?? "";
  const baseUrl = c?.whisperBaseUrl || "https://api.openai.com/v1";
  const model = c?.whisperModel || "whisper-1";
  const keyHint = c?.hasApiKey
    ? c.apiKeyHint || "•••• configured"
    : "Not set — paste a key below";

  return `
  <div class="settings-panel" id="settings-panel" role="dialog" aria-label="Grok Code settings">
    <div class="settings-panel-head">
      <div class="settings-panel-title">Settings</div>
      <button type="button" class="tool-btn settings-close" data-act="close-settings" title="Close">×</button>
    </div>
    <div class="settings-section">
      <div class="settings-section-title">Voice (Whisper required)</div>
      <p class="settings-help">
        Voice dictation uses <strong>Whisper</strong> only. Without an API key, the mic opens this panel and Space hold does nothing.
      </p>
      <input type="hidden" id="cfg-engine" value="whisper" />
      <label class="settings-field">
        <span>Whisper provider</span>
        <select id="cfg-provider">
          <option value="groq" ${provider === "groq" ? "selected" : ""}>Groq (fast · free tier)</option>
          <option value="openai" ${provider === "openai" ? "selected" : ""}>OpenAI</option>
          <option value="custom" ${provider === "custom" ? "selected" : ""}>Custom URL</option>
        </select>
      </label>
      <label class="settings-field">
        <span>API key ${c?.hasApiKey ? `<em class="settings-hint">(${esc(keyHint)})</em>` : ""}</span>
        <input type="password" id="cfg-api-key" placeholder="${
          c?.hasApiKey ? "Leave blank to keep current key" : "gsk_… or sk_…"
        }" autocomplete="off" />
      </label>
      <label class="settings-field settings-check">
        <input type="checkbox" id="cfg-clear-key" />
        <span>Clear stored API key</span>
      </label>
      <label class="settings-field" id="cfg-base-wrap" style="${
        provider === "custom" ? "" : "display:none"
      }">
        <span>Base URL</span>
        <input type="text" id="cfg-base-url" value="${esc(baseUrl)}" spellcheck="false" />
      </label>
      <label class="settings-field">
        <span>Model</span>
        <input type="text" id="cfg-model" value="${esc(model)}" spellcheck="false" placeholder="whisper-large-v3 or whisper-1" />
      </label>
      <label class="settings-field">
        <span>Dictation language (optional)</span>
        <input type="text" id="cfg-lang" value="${esc(lang)}" placeholder="en-US" spellcheck="false" />
      </label>
      <label class="settings-field settings-check">
        <input type="checkbox" id="cfg-hold" ${hold ? "checked" : ""} />
        <span>Hold Space to talk (empty prompt)</span>
      </label>
      <label class="settings-field settings-check">
        <input type="checkbox" id="cfg-autosend" ${autoSend ? "checked" : ""} />
        <span>Auto-send after final transcript</span>
      </label>
    </div>
    ${
      state.settingsNote
        ? `<div class="settings-note">${esc(state.settingsNote)}</div>`
        : ""
    }
    <div class="settings-actions">
      <button type="button" class="btn btn-primary" data-act="save-settings">Save</button>
      <button type="button" class="btn btn-secondary" data-act="close-settings">Cancel</button>
    </div>
  </div>`;
}

/** Single row of voice status actions — no duplicates. */
function renderVoiceActions(): string {
  if (state.voicePhase === "processing") {
    return `<div class="voice-help-actions">
      <button type="button" class="voice-help-btn" data-act="voice-cancel">Cancel</button>
    </div>`;
  }
  if (state.voicePhase !== "idle" || !state.voiceStatus) return "";

  if (state.voiceDenied) {
    return `<div class="voice-help-actions">
      <button type="button" class="voice-help-btn" data-act="voice-diag">Audio details</button>
      <button type="button" class="voice-help-btn" data-act="open-mic-settings">Open mic settings</button>
      <button type="button" class="voice-help-btn" data-act="mic-help">How to fix</button>
      <button type="button" class="voice-help-btn secondary" data-act="dismiss-voice-status">Dismiss</button>
    </div>`;
  }

  // Success / info result
  return `<div class="voice-help-actions">
    <button type="button" class="voice-help-btn" data-act="voice-diag">Audio details</button>
    <button type="button" class="voice-help-btn secondary" data-act="dismiss-voice-status">Dismiss</button>
  </div>`;
}

/** Coalesce session stream paints to one per animation frame (kills flicker). */
let sessionPaintScheduled = false;
/** Last user-message count — detect new turns so we always jump to them. */
let lastUserMsgCount = 0;
let lastSessionId: string | null = null;
let transcriptResizeObserver: ResizeObserver | null = null;

/** Track session identity + user turns for follow-mode jumps. */
function noteSessionTurnState(s: SessionSnapshot | null): {
  newUserTurn: boolean;
  sessionSwitched: boolean;
} {
  const sid = s?.id ?? null;
  const userCount = countUserMessages(s);
  const sessionSwitched = sid !== lastSessionId;
  if (sessionSwitched) {
    lastSessionId = sid;
    // Don't treat full history hydrate as "new question" spam, but do follow tail
    lastUserMsgCount = userCount;
    return { newUserTurn: false, sessionSwitched: true };
  }
  const newUserTurn = userCount > lastUserMsgCount;
  lastUserMsgCount = userCount;
  return { newUserTurn, sessionSwitched: false };
}

function scheduleSessionPaint(): void {
  if (sessionPaintScheduled) return;
  sessionPaintScheduled = true;
  requestAnimationFrame(() => {
    sessionPaintScheduled = false;
    // Prefer patching transcript only — avoids rebuilding composer every token
    if (!tryPatchTranscript()) {
      render({ preserveFocus: true });
    }
  });
}

/** Suppress stick-to-bottom unstick for a few frames after programmatic scroll. */
function beginProgrammaticScroll(ms = 120): void {
  state.ignoreScrollUntil = Math.max(state.ignoreScrollUntil, Date.now() + ms);
}

function isIgnoringScroll(): boolean {
  return Date.now() < state.ignoreScrollUntil;
}

function countUserMessages(s: SessionSnapshot | null): number {
  if (!s?.items?.length) return 0;
  return s.items.filter((i) => i.kind === "user").length;
}

/** Keep the tail in view while stickToBottom is on. */
function scrollTranscriptToBottomIfSticky(): void {
  if (!state.stickToBottom) return;
  const el = document.getElementById("transcript");
  if (!el) return;
  beginProgrammaticScroll();
  el.scrollTop = el.scrollHeight;
}

/**
 * Force the transcript to the absolute bottom (new question / follow mode).
 * Uses double-rAF so layout after innerHTML has a real scrollHeight.
 */
function forceScrollTranscriptToBottom(el: HTMLElement): void {
  beginProgrammaticScroll(300);
  state.stickToBottom = true;
  el.scrollTop = el.scrollHeight;
  requestAnimationFrame(() => {
    beginProgrammaticScroll(200);
    el.scrollTop = el.scrollHeight;
    requestAnimationFrame(() => {
      if (!state.stickToBottom) return;
      beginProgrammaticScroll(150);
      el.scrollTop = el.scrollHeight;
    });
  });
}

function ensureTranscriptObserver(el: HTMLElement): void {
  if (transcriptResizeObserver) {
    transcriptResizeObserver.disconnect();
  }
  // Observe inner content height changes (streaming tokens, tools, md)
  const ro = new ResizeObserver(() => {
    if (!state.stickToBottom) return;
    beginProgrammaticScroll(80);
    el.scrollTop = el.scrollHeight;
  });
  // Watch the container itself and the latest turn (grows while streaming)
  ro.observe(el);
  const lastChild = el.lastElementChild;
  if (lastChild instanceof HTMLElement) {
    ro.observe(lastChild);
    const body = lastChild.querySelector(".turn-body");
    if (body instanceof HTMLElement) ro.observe(body);
  }
  transcriptResizeObserver = ro;
}

/**
 * Apply scroll after transcript DOM update.
 * @param forceBottom when a brand-new user message arrived — always jump to tail
 */
function applyTranscriptScroll(
  el: HTMLElement,
  opts: {
    wantStick: boolean;
    savedScrollTop: number;
    forceBottom?: boolean;
  }
): void {
  if (opts.wantStick || opts.forceBottom) {
    forceScrollTranscriptToBottom(el);
  } else {
    beginProgrammaticScroll(120);
    el.scrollTop = opts.savedScrollTop;
    state.stickToBottom = false;
  }
  ensureTranscriptObserver(el);
}

/**
 * Update transcript + send/stop without destroying the whole shell.
 * Returns false if a full render is required.
 */
function tryPatchTranscript(): boolean {
  if (state.settingsOpen || state.suggestMode || state.menuOpen) return false;
  // Banner states need full shell
  if (state.error || !state.ready) return false;

  const transcript = document.getElementById("transcript");
  const shell = app.querySelector(".shell");
  const wrap = document.querySelector(".composer-wrap");
  if (!transcript || !shell || !wrap || !document.getElementById("input"))
    return false;

  const s = state.session;
  const isEditor = state.layout === "editor";
  const hasMessages = !!(s && s.items.length > 0);
  transcript.className = `transcript${
    !hasMessages && isEditor ? " transcript-empty-center" : ""
  }`;

  const { newUserTurn, sessionSwitched } = noteSessionTurnState(s);

  // New question or session switch always re-engages follow
  if (newUserTurn || sessionSwitched) {
    state.stickToBottom = true;
  }

  const wantStick = state.stickToBottom;
  const savedScrollTop = transcript.scrollTop;
  beginProgrammaticScroll();
  transcript.innerHTML = renderTranscript(s);
  bindTranscriptInteractions(transcript);
  applyTranscriptScroll(transcript, {
    wantStick,
    savedScrollTop,
    forceBottom: newUserTurn || sessionSwitched,
  });

  // Keep permission dock in sync (above composer)
  patchPermissionDock(wrap, s);

  // Swap send ↔ stop without touching the rest of the composer
  patchComposerWorking(
    s?.status === "working" || s?.status === "needs_you"
  );
  patchUsageChip(s);
  return true;
}

function getPendingPermissions(s: SessionSnapshot | null): ChatItem[] {
  if (!s?.items?.length) return [];
  // Oldest first (stack top = first in document order)
  return s.items.filter(
    (i) => i.kind === "permission" && !i.resolved
  ) as ChatItem[];
}

function renderPermissionDock(s: SessionSnapshot | null): string {
  const pending = getPendingPermissions(s);
  if (!pending.length) return "";
  // Z-order stack: only the oldest card is visible; next appears after it resolves
  const top = pending[0];
  const more = pending.length - 1;
  return `<div class="permission-dock" id="permission-dock" data-queue="${more}" aria-label="Approvals required">
    <div class="permission-dock-label">
      Approval needed${
        more > 0
          ? ` · ${more} more after this`
          : ""
      }
    </div>
    ${renderItem(top)}
  </div>`;
}

function patchPermissionDock(
  wrap: Element,
  s: SessionSnapshot | null
): void {
  const html = renderPermissionDock(s);
  const existing = document.getElementById("permission-dock");
  if (!html) {
    existing?.remove();
    return;
  }
  if (existing) {
    existing.outerHTML = html;
  } else {
    wrap.insertAdjacentHTML("afterbegin", html);
  }
  const dock = document.getElementById("permission-dock");
  if (dock) bindTranscriptInteractions(dock);
}

function bindTranscriptInteractions(root: HTMLElement): void {
  root.querySelectorAll("[data-perm]").forEach((el) => {
    el.addEventListener("click", () => {
      post({
        type: "permission",
        requestId: (el as HTMLElement).dataset.perm!,
        action: (el as HTMLElement).dataset.action as
          | "allow"
          | "allowAlways"
          | "reject",
      });
    });
  });
  root.querySelectorAll("[data-diff]").forEach((el) => {
    el.addEventListener("click", () => {
      post({ type: "openDiff", requestId: (el as HTMLElement).dataset.diff! });
    });
  });
  root.querySelectorAll("[data-plan]").forEach((el) => {
    el.addEventListener("click", () => {
      post({
        type: "approvePlan",
        approved: (el as HTMLElement).dataset.plan === "yes",
      });
    });
  });
  root.querySelectorAll("[data-code-toggle]").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const box = (el as HTMLElement).closest(
        "[data-code-box]"
      ) as HTMLElement | null;
      if (!box) return;
      const collapsed = box.classList.toggle("is-collapsed");
      box.querySelectorAll("[data-code-toggle]").forEach((btn) => {
        if ((btn as HTMLElement).classList.contains("code-box-fade")) return;
        (btn as HTMLElement).textContent = collapsed ? "Expand" : "Collapse";
      });
      const fade = box.querySelector(".code-box-fade") as HTMLElement | null;
      if (fade) fade.style.display = collapsed ? "" : "none";
    });
  });
  root.querySelectorAll("[data-code-copy]").forEach((el) => {
    el.addEventListener("click", async (e) => {
      e.stopPropagation();
      const box = (el as HTMLElement).closest("[data-code-box]");
      const code = box?.querySelector("code");
      if (!code) return;
      try {
        await navigator.clipboard.writeText(code.textContent || "");
        (el as HTMLElement).textContent = "Copied";
        setTimeout(() => {
          (el as HTMLElement).textContent = "Copy";
        }, 1200);
      } catch {
        /* ignore */
      }
    });
  });
}

function patchComposerWorking(working: boolean): void {
  const side = document.querySelector(".composer-side-bottom");
  if (!side) return;
  const hasStop = !!side.querySelector(".stop-btn");
  const hasSend = !!side.querySelector(".send-btn");
  if (working && !hasStop) {
    side.innerHTML = `<button type="button" class="stop-btn" data-act="stop" title="Stop"><span class="glyph">■</span></button>`;
    side.querySelector("[data-act]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      handleAction("stop");
    });
  } else if (!working && !hasSend) {
    side.innerHTML = `<button type="button" class="send-btn" data-act="send" title="Send" id="send"><span class="glyph">↑</span></button>`;
    side.querySelector("[data-act]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      handleAction("send");
    });
  }
}

function patchUsageChip(s: SessionSnapshot | null): void {
  const footerRight = document.querySelector(".footer-right");
  if (!footerRight) return;
  let usageEl = footerRight.querySelector(".usage") as HTMLElement | null;
  if (s?.usage) {
    const label = `${Math.round(s.usage.used / 1000)}k/${Math.round(
      s.usage.size / 1000
    )}k`;
    if (!usageEl) {
      usageEl = document.createElement("span");
      usageEl.className = "usage";
      usageEl.title = "Context usage";
      footerRight.insertBefore(usageEl, footerRight.firstChild);
    }
    usageEl.textContent = label;
  } else if (usageEl) {
    usageEl.remove();
  }
}

function render(opts: { preserveFocus?: boolean } = {}): void {
  const s = state.session;
  const working = s?.status === "working";
  const active = document.activeElement as HTMLElement | null;
  const wasInput = active?.id === "input";
  const inputEl = document.getElementById("input") as HTMLTextAreaElement | null;
  const selStart = inputEl?.selectionStart ?? null;
  const selEnd = inputEl?.selectionEnd ?? null;

  // Capture scroll BEFORE wiping the DOM (full re-render resets scroll to 0)
  const prevTranscript = document.getElementById("transcript");
  const savedScrollTop = prevTranscript?.scrollTop ?? 0;
  const { newUserTurn, sessionSwitched } = noteSessionTurnState(s);
  if (newUserTurn || sessionSwitched) {
    state.stickToBottom = true;
  }
  const wantStick = state.stickToBottom;

  const isEditor = state.layout === "editor";
  const hasMessages = !!(s && s.items.length > 0);

  // Editor tabs already show title / + / rename — no in-panel session chrome
  app.innerHTML = `
    <div class="shell ${isEditor ? "shell-editor" : "shell-sidebar"}">
      ${
        state.error
          ? `<div class="banner error">
              <span>${esc(state.error)}</span>
              <div class="actions">
                <button class="btn btn-secondary" data-act="restart">Retry</button>
                <button class="btn btn-secondary" data-act="logs">Logs</button>
              </div>
            </div>`
          : !state.ready
            ? `<div class="banner">Connecting to Grok agent…</div>`
            : ""
      }
      <div class="transcript ${!hasMessages && isEditor ? "transcript-empty-center" : ""}" id="transcript">
        ${renderTranscript(s)}
      </div>
      <div class="composer-wrap ${isEditor ? "composer-float" : ""}">
        ${renderPermissionDock(s)}
        <div class="chips" id="chips">${state.chips
          .map(
            (c, i) =>
              `<span class="chip">@${esc(c)}<button data-chip="${i}" title="Remove">×</button></span>`
          )
          .join("")}</div>
        ${
          state.voiceStatus
            ? `<div class="voice-status${
                state.voicePhase === "recording" ? " live" : ""
              }${state.voicePhase === "processing" ? " processing" : ""}${
                state.voiceDenied ? " denied" : ""
              }" id="voice-status">
                <div class="voice-status-text">${esc(state.voiceStatus)}</div>
                ${renderVoiceActions()}
              </div>`
            : ""
        }
        <div class="composer-stack">
          ${renderSlashMenu()}
          ${renderFileSuggest()}
          ${renderSettingsPanel()}
          <div class="composer${
            state.voicePhase === "recording" ? " voice-active" : ""
          }${state.voicePhase === "processing" ? " voice-processing" : ""}">
            <div class="composer-main">
              <textarea id="input" rows="2" placeholder="${
                state.voicePhase === "recording"
                  ? "Listening… speak now"
                  : state.voicePhase === "processing"
                    ? "Processing audio… (Esc or Cancel to abort)"
                    : "Ask Grok to edit…"
              }"></textarea>
              <div class="composer-footer">
                <div class="footer-left">
                  <button type="button" class="tool-btn" data-act="open-actions" title="Actions"><span class="glyph">+</span></button>
                  <button type="button" class="tool-btn slash-btn" data-act="open-actions" title="Slash commands (/)"><span class="glyph">/</span></button>
                  <button type="button" class="tool-btn settings-btn${
                    state.settingsOpen ? " active" : ""
                  }" data-act="toggle-settings" title="Settings (voice &amp; Whisper)"><span class="glyph" aria-hidden="true">⚙</span></button>
                </div>
                <div class="footer-right">
                  ${
                    s?.usage
                      ? `<span class="usage" title="Context usage">${Math.round(
                          s.usage.used / 1000
                        )}k/${Math.round(s.usage.size / 1000)}k</span>`
                      : ""
                  }
                  <button type="button" class="pill mode-chip mode-${s?.mode || "manual"}" data-act="mode" title="Permission mode (click to cycle)"><span class="glyph">${modeLabel(
                    s?.mode || "manual"
                  )}</span></button>
                  <button type="button" class="pill meta-chip" data-act="pick-model" title="Model"><span class="glyph">${esc(
                    s?.model || "grok-build"
                  )}</span></button>
                </div>
              </div>
            </div>
            <div class="composer-side" aria-label="Voice and send">
              <div class="composer-side-top">
                <button type="button" class="tool-btn mic-btn${
                  state.voicePhase === "recording" ? " listening" : ""
                }${
                  state.voicePhase === "processing" ? " processing" : ""
                }${!state.voiceSupported ? " disabled" : ""}${
                  !whisperReady() && state.voicePhase === "idle"
                    ? " needs-setup"
                    : ""
                }" data-act="voice"${
                  !state.voiceSupported ? " disabled" : ""
                } title="${
                  !state.voiceSupported
                    ? "Voice input not supported in this environment"
                    : state.voicePhase === "recording"
                      ? "Stop recording"
                      : state.voicePhase === "processing"
                        ? "Cancel processing"
                        : whisperReady()
                          ? "Voice input (Whisper)"
                          : "Configure Whisper to enable voice"
                }" aria-label="${
                  state.voicePhase === "recording"
                    ? "Stop recording"
                    : state.voicePhase === "processing"
                      ? "Cancel processing"
                      : whisperReady()
                        ? "Voice input"
                        : "Configure Whisper"
                }" aria-pressed="${
                  state.voicePhase !== "idle" ? "true" : "false"
                }"><span class="glyph mic-glyph" aria-hidden="true">${micIconSvg(
                  state.voicePhase === "recording" ||
                    state.voicePhase === "processing"
                )}</span></button>
              </div>
              <div class="composer-side-bottom">
                ${
                  working
                    ? `<button type="button" class="stop-btn" data-act="stop" title="Stop"><span class="glyph">■</span></button>`
                    : `<button type="button" class="send-btn" data-act="send" title="Send" id="send"><span class="glyph">↑</span></button>`
                }
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;

  bind();
  restoreInput();
  if (opts.preserveFocus && wasInput) {
    const input = document.getElementById("input") as HTMLTextAreaElement | null;
    if (input) {
      input.focus();
      if (selStart != null && selEnd != null) {
        input.selectionStart = selStart;
        input.selectionEnd = selEnd;
      }
    }
  }
  restoreTranscriptScroll(savedScrollTop, wantStick, newUserTurn);
}

function restoreInput(): void {
  const input = document.getElementById("input") as HTMLTextAreaElement | null;
  if (!input) return;
  input.value = savedInput;
  autoSize(input);
}

function autoSize(el: HTMLTextAreaElement): void {
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 180) + "px";
}

function renderItem(item: ChatItem): string {
  switch (item.kind) {
    case "user":
      return `<div class="msg msg-user" data-user-msg>
        <div class="msg-user-pin">
          <div class="bubble">${esc(item.text || "")}</div>
        </div>
      </div>`;
    case "assistant":
      return `<div class="msg msg-assistant"><div class="body">${md(
        item.text || ""
      )}${item.streaming ? '<span class="cursor"></span>' : ""}</div></div>`;
    case "thinking": {
      if (!state.settings.showThinking && !item.streaming) return "";
      if (!state.settings.showThinking && item.streaming) {
        return `<details class="thinking streaming" open><summary><span class="label">Thinking…</span></summary></details>`;
      }
      const open = item.streaming ? " open" : "";
      return `<details class="thinking${item.streaming ? " streaming" : ""}"${open}>
        <summary><span class="label">${item.streaming ? "Thinking…" : "Thought"}</span></summary>
        <div class="think-body">${esc(item.text || "")}</div>
      </details>`;
    }
    case "tool": {
      const failed =
        (item.status || "").toLowerCase().includes("fail") ||
        (item.status || "").toLowerCase().includes("error");
      return `<div class="tool${failed ? " failed" : ""}">
        <div class="icon">${toolIcon(item.toolKind)}</div>
        <div class="meta">
          <div class="title">${esc(item.title || "Tool")}</div>
          ${item.detail ? `<div class="detail">${esc(item.detail)}</div>` : ""}
        </div>
        <div class="status">${esc(item.status || "")}</div>
      </div>`;
    }
    case "permission": {
      const resolved = item.resolved;
      const hasDiff = !!(item.newText || item.summary || item.oldText);
      return `<div class="perm${resolved ? " resolved" : ""}">
        <div class="perm-title">${esc(item.title || "Permission required")}</div>
        ${item.path ? `<div class="perm-path">${esc(item.path)}</div>` : ""}
        ${hasDiff ? renderInlineDiff(item) : ""}
        ${
          resolved
            ? `<div class="sys">Resolved: ${esc(resolved)}</div>`
            : `<div class="perm-actions">
                <button class="btn btn-primary" data-perm="${item.requestId}" data-action="allow">Allow once</button>
                <button class="btn btn-secondary" data-perm="${item.requestId}" data-action="allowAlways">Allow always</button>
                <button class="btn btn-danger" data-perm="${item.requestId}" data-action="reject">Reject</button>
                <button class="btn btn-link" data-diff="${item.requestId}">Open in VS Code</button>
              </div>`
        }
      </div>`;
    }
    case "plan":
      return `<div class="plan">
        <h3>Plan</h3>
        <ol>${(item.entries || [])
          .map((e) => `<li>${esc(e.content)}</li>`)
          .join("")}</ol>
        ${
          item.approved == null
            ? `<div class="perm-actions">
                <button class="btn btn-primary" data-plan="yes">Approve plan</button>
                <button class="btn btn-danger" data-plan="no">Reject</button>
              </div>`
            : `<div class="sys">${item.approved ? "Plan approved" : "Plan rejected"}</div>`
        }
      </div>`;
    case "error":
      return `<div class="err">${esc(item.text || "Error")}</div>`;
    case "system":
      return `<div class="sys">${esc(item.text || "")}</div>`;
    default:
      return "";
  }
}

/**
 * Group items into turns (user message + following agent output) so each
 * user prompt can position:sticky within a tall containing block — as you
 * scroll up, the previous user entry pins, then the one before it, etc.
 *
 * Pending permission cards are omitted here — they render in the dock above
 * the composer so they stay visible (oldest on top).
 */
function renderTranscript(s: SessionSnapshot | null): string {
  if (!s || s.items.length === 0) {
    const icon = state.iconUrl
      ? `<img class="empty-icon" src="${esc(state.iconUrl)}" alt="X" />`
      : `<div class="logo">X</div>`;
    return `<div class="empty">
      ${icon}
      <h2>Grok Code</h2>
      <p>What to do first? Ask about this codebase or we can start writing code.</p>
    </div>`;
  }

  type Turn = { user?: ChatItem; rest: ChatItem[] };
  const turns: Turn[] = [];
  let current: Turn = { rest: [] };

  for (const item of s.items) {
    // Active Allow/Reject cards live in the permission dock, not the stream
    if (item.kind === "permission" && !item.resolved) continue;
    if (item.kind === "user") {
      if (current.user || current.rest.length) turns.push(current);
      current = { user: item, rest: [] };
    } else {
      current.rest.push(item);
    }
  }
  if (current.user || current.rest.length) turns.push(current);

  return turns
    .map((turn, ti) => {
      const userHtml = turn.user ? renderItem(turn.user) : "";
      const bodyHtml = turn.rest.map(renderItem).join("");
      // Leading system/error before any user message
      if (!turn.user) {
        return `<div class="turn turn-preamble">${bodyHtml}</div>`;
      }
      return `<div class="turn" data-turn="${ti}">
        ${userHtml}
        <div class="turn-body">${bodyHtml}</div>
      </div>`;
    })
    .join("");
}

function bind(): void {
  const input = document.getElementById("input") as HTMLTextAreaElement | null;
  const transcript = document.getElementById("transcript");

  transcript?.addEventListener(
    "scroll",
    () => {
      if (!transcript || isIgnoringScroll()) return;
      // Only stick to bottom when the user is (nearly) at the bottom.
      // Scrolling up freezes follow until they scroll fully back down.
      const gap =
        transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight;
      state.stickToBottom = gap < 40;
    },
    { passive: true }
  );

  // Explicit user gestures unstick / re-stick more reliably than pure scroll events
  // (programmatic scrollTop changes sometimes fire late scroll events).
  const onUserScrollIntent = () => {
    if (!transcript || isIgnoringScroll()) return;
    // Let the scroll event settle, then recompute from position
    requestAnimationFrame(() => {
      if (!transcript || isIgnoringScroll()) return;
      const gap =
        transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight;
      state.stickToBottom = gap < 40;
    });
  };
  transcript?.addEventListener("wheel", onUserScrollIntent, { passive: true });
  transcript?.addEventListener("touchmove", onUserScrollIntent, {
    passive: true,
  });
  transcript?.addEventListener("pointerdown", (e) => {
    // Click-drag on scrollbar
    if (e.target === transcript) onUserScrollIntent();
  });

  app.querySelectorAll("[data-act]").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      handleAction((el as HTMLElement).dataset.act || "");
    });
  });

  app.querySelectorAll("[data-perm]").forEach((el) => {
    el.addEventListener("click", () => {
      post({
        type: "permission",
        requestId: (el as HTMLElement).dataset.perm!,
        action: (el as HTMLElement).dataset.action as "allow" | "allowAlways" | "reject",
      });
    });
  });

  app.querySelectorAll("[data-diff]").forEach((el) => {
    el.addEventListener("click", () => {
      post({ type: "openDiff", requestId: (el as HTMLElement).dataset.diff });
    });
  });

  app.querySelectorAll("[data-plan]").forEach((el) => {
    el.addEventListener("click", () => {
      post({
        type: "approvePlan",
        approved: (el as HTMLElement).dataset.plan === "yes",
      });
    });
  });

  app.querySelectorAll("[data-chip]").forEach((el) => {
    el.addEventListener("click", () => {
      const i = Number((el as HTMLElement).dataset.chip);
      state.chips.splice(i, 1);
      render();
      focusInput();
    });
  });

  app.querySelectorAll("[data-suggest]").forEach((el) => {
    el.addEventListener("click", () => {
      applyFileSuggestion((el as HTMLElement).dataset.suggest || "");
    });
  });

  app.querySelectorAll("[data-slash-id]").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      runSlashAction((el as HTMLElement).dataset.slashId || "");
    });
  });

  // Collapsible code boxes (expand / collapse / copy)
  app.querySelectorAll("[data-code-toggle]").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const box = (el as HTMLElement).closest("[data-code-box]") as HTMLElement | null;
      if (!box) return;
      const collapsed = box.classList.toggle("is-collapsed");
      box.querySelectorAll("[data-code-toggle]").forEach((btn) => {
        if ((btn as HTMLElement).classList.contains("code-box-fade")) return;
        (btn as HTMLElement).textContent = collapsed ? "Expand" : "Collapse";
      });
      const fade = box.querySelector(".code-box-fade") as HTMLElement | null;
      if (fade) {
        const n = box.dataset.lines || "";
        fade.style.display = collapsed ? "" : "none";
        fade.textContent = `Show all ${n} lines`;
      } else if (collapsed) {
        // re-add fade if missing after expand→collapse
      }
    });
  });

  app.querySelectorAll("[data-code-copy]").forEach((el) => {
    el.addEventListener("click", async (e) => {
      e.stopPropagation();
      const box = (el as HTMLElement).closest("[data-code-box]");
      const code = box?.querySelector("code")?.textContent ?? "";
      try {
        await navigator.clipboard.writeText(code);
        const btn = el as HTMLElement;
        const prev = btn.textContent;
        btn.textContent = "Copied";
        setTimeout(() => {
          btn.textContent = prev;
        }, 1200);
      } catch {
        /* ignore */
      }
    });
  });

  // Keep popup open when clicking inside it / the composer tools that open it
  document.getElementById("slash-menu")?.addEventListener("click", (e) => {
    e.stopPropagation();
  });
  document.getElementById("file-suggest")?.addEventListener("click", (e) => {
    e.stopPropagation();
  });

  if (input) {
    input.addEventListener("input", () => {
      savedInput = input.value;
      autoSize(input);
      onInputChange(input);
    });
    input.addEventListener("keydown", (e) => onKeyDown(e, input));
  }

  // Settings panel: provider toggle shows/hides base URL
  const providerEl = document.getElementById(
    "cfg-provider"
  ) as HTMLSelectElement | null;
  const baseWrap = document.getElementById("cfg-base-wrap");
  const modelEl = document.getElementById("cfg-model") as HTMLInputElement | null;
  providerEl?.addEventListener("change", () => {
    const p = providerEl.value;
    if (baseWrap) {
      baseWrap.style.display = p === "custom" ? "" : "none";
    }
    if (modelEl) {
      if (p === "groq" && (!modelEl.value || modelEl.value === "whisper-1")) {
        modelEl.value = "whisper-large-v3";
      } else if (
        p === "openai" &&
        (!modelEl.value || modelEl.value.includes("large"))
      ) {
        modelEl.value = "whisper-1";
      }
    }
  });

  document.getElementById("settings-panel")?.addEventListener("click", (e) => {
    e.stopPropagation();
  });
}

function saveSettingsFromPanel(): void {
  const engine =
    (document.getElementById("cfg-engine") as HTMLSelectElement | null)
      ?.value || "auto";
  const provider = ((
    document.getElementById("cfg-provider") as HTMLSelectElement | null
  )?.value || "openai") as "groq" | "openai" | "custom";
  const apiKey =
    (document.getElementById("cfg-api-key") as HTMLInputElement | null)
      ?.value || "";
  const clearKey = !!(
    document.getElementById("cfg-clear-key") as HTMLInputElement | null
  )?.checked;
  const baseUrl =
    (document.getElementById("cfg-base-url") as HTMLInputElement | null)
      ?.value || "";
  const model =
    (document.getElementById("cfg-model") as HTMLInputElement | null)?.value ||
    "";
  const language =
    (document.getElementById("cfg-lang") as HTMLInputElement | null)?.value ||
    "";
  const holdToTalk = !!(
    document.getElementById("cfg-hold") as HTMLInputElement | null
  )?.checked;
  const autoSend = !!(
    document.getElementById("cfg-autosend") as HTMLInputElement | null
  )?.checked;

  state.settingsNote = "Saving…";
  render({ preserveFocus: true });

  post({
    type: "saveVoiceConfig",
    config: {
      engine,
      provider,
      whisperBaseUrl: baseUrl,
      whisperModel: model,
      language,
      holdToTalk,
      autoSend,
      apiKey: clearKey ? "__clear__" : apiKey.trim() || undefined,
    },
  });
}

/** Close overflow menu + slash/file popups when clicking outside them. */
function onDocumentClick(e: MouseEvent): void {
  const t = e.target as HTMLElement | null;
  if (!t) return;

  let changed = false;

  if (state.menuOpen) {
    if (!t.closest(".menu") && t.dataset.act !== "menu") {
      state.menuOpen = false;
      changed = true;
    }
  }

  if (state.suggestMode) {
    const insidePopup =
      !!t.closest(".slash-menu") ||
      !!t.closest("#slash-menu") ||
      !!t.closest("#file-suggest");
    const opensPopup =
      t.dataset.act === "open-actions" ||
      t.closest('[data-act="open-actions"]');
    // Typing `/` focuses input — don't treat input itself as "outside" while filtering slash
    const inComposerInput = t.id === "input" && state.suggestMode === "slash";
    if (!insidePopup && !opensPopup && !inComposerInput) {
      state.suggestMode = null;
      state.suggestions = [];
      state.slashFilter = "";
      state.suggestIndex = 0;
      changed = true;
    }
  }

  if (changed) {
    render({ preserveFocus: true });
  }
}

// Single document listeners (bind() re-runs every render — do not re-register)
document.addEventListener("click", onDocumentClick, true);
document.addEventListener("keydown", onHoldToTalkKeyDown, true);
document.addEventListener("keyup", onHoldToTalkKeyUp, true);
window.addEventListener("blur", onHoldToTalkBlur);
document.addEventListener(
  "keydown",
  (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    // Escape closes settings first
    if (state.settingsOpen) {
      e.preventDefault();
      e.stopPropagation();
      state.settingsOpen = false;
      state.settingsNote = null;
      render({ preserveFocus: true });
      focusInput();
      return;
    }
    // Escape stops hold-to-talk / cancels processing
    if (
      spaceHoldActive ||
      spaceHoldStartedVoice ||
      state.voiceListening ||
      (state.voiceStatus && /process|transcrib/i.test(state.voiceStatus))
    ) {
      e.preventDefault();
      e.stopPropagation();
      stopVoice({ cancel: true });
      state.voiceStatus = null;
      render({ preserveFocus: true });
      return;
    }
    if (!state.suggestMode && !state.menuOpen) return;
    e.preventDefault();
    e.stopPropagation();
    dismissPopups();
    render({ preserveFocus: true });
    focusInput();
  },
  true
);

function openActionsMenu(): void {
  state.suggestMode = "actions";
  state.slashFilter = "";
  state.suggestIndex = 0;
  render({ preserveFocus: true });
  focusInput();
}

function handleAction(act: string): void {
  switch (act) {
    case "send":
      if (state.voiceListening) stopVoice({ silent: true });
      send();
      break;
    case "voice":
      toggleVoice();
      break;
    case "voice-cancel":
      cancelVoice();
      state.voiceStatus = "Cancelled.";
      state.voiceDenied = false;
      render({ preserveFocus: true });
      break;
    case "voice-diag":
      post({ type: "voiceDiag" });
      break;
    case "toggle-settings":
      state.settingsOpen = !state.settingsOpen;
      state.settingsNote = null;
      if (state.settingsOpen) {
        state.suggestMode = null;
        post({ type: "getVoiceConfig" });
      }
      render({ preserveFocus: true });
      break;
    case "close-settings":
      state.settingsOpen = false;
      state.settingsNote = null;
      render({ preserveFocus: true });
      focusInput();
      break;
    case "save-settings":
      saveSettingsFromPanel();
      break;
    case "open-mic-settings":
      post({ type: "openMicSettings" });
      break;
    case "mic-help":
      post({ type: "micHelp" });
      break;
    case "dismiss-voice-status":
      clearResultHoldTimer();
      state.voiceDenied = false;
      state.voiceStatus = null;
      state.voicePhase = "idle";
      render({ preserveFocus: true });
      break;
    case "stop":
      post({ type: "cancel" });
      break;
    case "new":
      post({ type: "newSession" });
      savedInput = "";
      break;
    case "rename":
      state.menuOpen = false;
      post({ type: "renameSession" });
      break;
    case "menu":
      state.menuOpen = !state.menuOpen;
      render({ preserveFocus: true });
      break;
    case "mode":
      if (state.session) {
        post({ type: "setMode", mode: cycleMode(state.session.mode) });
      }
      break;
    case "open-actions":
      openActionsMenu();
      break;
    case "restart":
      state.menuOpen = false;
      post({ type: "restart" });
      break;
    case "logs":
      state.menuOpen = false;
      post({ type: "showLogs" });
      break;
    case "compact":
      state.menuOpen = false;
      post({ type: "compact" });
      break;
    case "pick-model":
      state.menuOpen = false;
      post({ type: "pickModel" });
      break;
    case "toggle-thinking":
      state.menuOpen = false;
      post({ type: "toggleThinking" });
      break;
  }
}

function runSlashAction(id: string): void {
  // Strip trailing slash prefix from input if present
  const input = document.getElementById("input") as HTMLTextAreaElement | null;
  if (input) {
    const caret = input.selectionStart || 0;
    const before = input.value.slice(0, caret);
    const after = input.value.slice(caret);
    const stripped = before.replace(/(^|\s)\/[^\s]*$/, "$1");
    input.value = stripped + after;
    savedInput = input.value;
  }

  state.suggestMode = null;
  state.slashFilter = "";
  state.suggestions = [];

  switch (id) {
    case "attach":
    case "mention":
      post({ type: id === "attach" ? "attachFile" : "mentionFile" });
      break;
    case "clear":
      post({ type: "clearSession" });
      break;
    case "rename":
      post({ type: "renameSession" });
      break;
    case "resume":
      post({ type: "resumeSession" });
      break;
    case "compact":
      post({ type: "compact" });
      break;
    case "model":
      post({ type: "pickModel" });
      break;
    case "effort":
      post({ type: "pickEffort" });
      break;
    case "thinking":
      post({ type: "toggleThinking" });
      break;
    case "mode-manual":
      post({ type: "setMode", mode: "manual" });
      break;
    case "mode-plan":
      post({ type: "setMode", mode: "plan" });
      break;
    case "mode-auto":
      post({ type: "setMode", mode: "autoEdit" });
      break;
    case "mode-bypass":
      post({ type: "setMode", mode: "bypass" });
      break;
    case "logs":
      post({ type: "showLogs" });
      break;
    case "restart":
      post({ type: "restart" });
      break;
    default:
      if (id.startsWith("cmd-")) {
        const name = id.slice(4);
        savedInput = (savedInput || "") + `/${name} `;
      }
      break;
  }
  render();
  focusInput();
}

function send(): void {
  if (state.voiceListening) stopVoice({ silent: true });
  const input = document.getElementById("input") as HTMLTextAreaElement | null;
  if (!input) return;
  const text = input.value.trim();
  if (!text && state.chips.length === 0) return;
  // New user message always resumes follow mode (and stays sticky through stream)
  state.stickToBottom = true;
  beginProgrammaticScroll(400);
  post({
    type: "send",
    text: input.value,
    extraPaths: [...state.chips],
  });
  savedInput = "";
  voiceBaseText = "";
  input.value = "";
  state.chips = [];
  state.suggestions = [];
  state.suggestMode = null;
  autoSize(input);
  // Immediate scroll so we don't flash the previous turn while waiting for host
  scrollTranscriptToBottomIfSticky();
}

function dismissPopups(): boolean {
  let changed = false;
  if (state.suggestMode) {
    state.suggestMode = null;
    state.suggestions = [];
    state.slashFilter = "";
    state.suggestIndex = 0;
    changed = true;
  }
  if (state.menuOpen) {
    state.menuOpen = false;
    changed = true;
  }
  return changed;
}

function onKeyDown(e: KeyboardEvent, input: HTMLTextAreaElement): void {
  // Escape always closes any open popup (even with zero matches)
  if (e.key === "Escape" && (state.suggestMode || state.menuOpen)) {
    e.preventDefault();
    e.stopPropagation();
    dismissPopups();
    render({ preserveFocus: true });
    focusInput(input.selectionStart);
    return;
  }

  if (
    state.suggestMode === "slash" ||
    state.suggestMode === "actions" ||
    state.suggestMode === "file"
  ) {
    const count =
      state.suggestMode === "file"
        ? state.suggestions.length
        : buildSlashActions().length;

    if (count > 0 && e.key === "ArrowDown") {
      e.preventDefault();
      state.suggestIndex = Math.min(state.suggestIndex + 1, count - 1);
      render({ preserveFocus: true });
      focusInput(input.selectionStart);
      return;
    }
    if (count > 0 && e.key === "ArrowUp") {
      e.preventDefault();
      state.suggestIndex = Math.max(state.suggestIndex - 1, 0);
      render({ preserveFocus: true });
      focusInput(input.selectionStart);
      return;
    }
    if (count > 0 && (e.key === "Enter" || e.key === "Tab")) {
      e.preventDefault();
      if (state.suggestMode === "file") {
        applyFileSuggestion(state.suggestions[state.suggestIndex]);
      } else {
        const actions = buildSlashActions();
        const a = actions[state.suggestIndex];
        if (a) runSlashAction(a.id);
      }
      return;
    }
  }

  const mod = e.ctrlKey || e.metaKey;
  const useCtrl = state.settings.useCtrlEnterToSend;
  if (e.key === "Enter" && !e.shiftKey) {
    if (useCtrl ? mod : !mod) {
      e.preventDefault();
      send();
    }
  }
}

function onInputChange(input: HTMLTextAreaElement): void {
  const val = input.value;
  const caret = input.selectionStart || 0;
  const before = val.slice(0, caret);
  const at = before.match(/(^|\s)@([^\s]*)$/);
  const slash = before.match(/(^|\s)\/([^\s]*)$/);

  if (at) {
    state.suggestMode = "file";
    state.suggestIndex = 0;
    state.slashFilter = "";
    post({ type: "searchFiles", query: at[2] || "" });
  } else if (slash) {
    state.suggestMode = "slash";
    state.suggestIndex = 0;
    state.slashFilter = slash[2] || "";
    render({ preserveFocus: true });
    focusInput(caret);
  } else if (state.suggestMode === "actions") {
    // keep open until escape/select
  } else if (state.suggestMode) {
    state.suggestMode = null;
    state.suggestions = [];
    state.slashFilter = "";
    render({ preserveFocus: true });
    focusInput(caret);
  }
}

function applyFileSuggestion(value: string): void {
  const input = document.getElementById("input") as HTMLTextAreaElement | null;
  if (!input) return;
  const caret = input.selectionStart || 0;
  const val = input.value;
  const before = val.slice(0, caret);
  const after = val.slice(caret);
  const replaced = before.replace(/(^|\s)@([^\s]*)$/, `$1@${value} `);
  if (!state.chips.includes(value)) state.chips.push(value);
  input.value = replaced + after;
  savedInput = input.value;
  state.suggestMode = null;
  state.suggestions = [];
  render();
  focusInput();
}

function focusInput(pos?: number | null): void {
  const input = document.getElementById("input") as HTMLTextAreaElement | null;
  if (!input) return;
  input.focus();
  if (pos != null) {
    input.selectionStart = input.selectionEnd = pos;
  } else {
    const len = input.value.length;
    input.selectionStart = input.selectionEnd = len;
  }
  autoSize(input);
}

function restoreTranscriptScroll(
  savedScrollTop: number,
  wantStick: boolean,
  forceBottom = false
): void {
  const el = document.getElementById("transcript");
  if (!el) return;
  applyTranscriptScroll(el, {
    wantStick,
    savedScrollTop,
    forceBottom,
  });
}

window.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || !msg.type) return;

  switch (msg.type) {
    case "ready":
      state.session = msg.session;
      state.settings = { ...state.settings, ...(msg.settings || {}) };
      state.error = null;
      state.voiceSupported = true;
      render();
      focusInput();
      break;
    case "voiceConfig":
      state.voiceConfig = msg.config || null;
      if (msg.config) {
        state.settings.whisperReady = !!msg.config.hasApiKey;
        state.settings.voiceEngine = msg.config.engine || "whisper";
        state.settings.voiceHoldToTalk = msg.config.holdToTalk;
        state.settings.voiceAutoSend = msg.config.autoSend;
        state.settings.voiceLanguage = msg.config.language || "";
      }
      if (state.settingsOpen && state.settingsNote === "Saving…") {
        state.settingsNote = msg.config?.hasApiKey
          ? "Saved. Hold Space or click the mic to dictate."
          : "Saved — still need an API key for voice.";
        setTimeout(() => {
          if (state.settingsNote?.startsWith("Saved")) {
            state.settingsNote = null;
            render({ preserveFocus: true });
          }
        }, 2500);
      }
      render({ preserveFocus: true });
      break;
    case "voiceFinal":
      if (typeof msg.text === "string" && msg.text.trim()) {
        onHostVoiceFinal(msg.text);
      }
      break;
    case "voiceState": {
      if (msg.engine === "web" && msg.listening) {
        hostVoiceActive = false;
        void startWebVoice();
        break;
      }
      // Never re-enter recording from a late host event while we're processing
      if (msg.listening) {
        if (state.voicePhase === "processing") {
          // Ignore stale "Recording…" after release
          break;
        }
        clearResultHoldTimer();
        const statusText =
          msg.status ||
          (msg.engine === "whisper" ? "Recording… (Whisper)" : "Recording…");
        // Prefer PTT-friendly status while Space is held
        const holdFriendly =
          spaceKeyPhysicallyDown || spaceHoldActive || spaceHoldStartedVoice
            ? "Release to stop…"
            : statusText;
        setVoiceRecording(holdFriendly);
        if (spaceKeyPhysicallyDown || spaceHoldActive || spaceHoldStartedVoice) {
          patchVoiceStatusDom(holdFriendly);
          // Do not full-render — that drops Space keyup
          break;
        }
      } else {
        if (msg.error) {
          // Keep error readable (denied UI has Dismiss)
          clearResultHoldTimer();
          setVoiceDenied(String(msg.error));
          break;
        }
        const st = (msg.status as string | undefined) || "";
        if (!st) {
          // Host "ended" with no status — do not flash-clear a result
          setVoiceIdle(null);
        } else if (/^Done\b|heard |Captured:/i.test(st)) {
          showVoiceResult(st, 15_000);
        } else if (/process|transcrib/i.test(st)) {
          setVoiceProcessing(st);
        } else if (st === "Cancelled.") {
          showVoiceResult(st, 4_000);
        } else {
          // Other info lines (e.g. Last capture diagnostics)
          showVoiceResult(st, 12_000);
        }
      }
      render({ preserveFocus: true });
      break;
    }
    case "session":
      state.session = msg.session;
      state.error = null;
      // Coalesced + transcript-only patch while streaming (no full shell rebuild)
      scheduleSessionPaint();
      break;
    case "status":
      state.ready = !!msg.ready;
      state.error = msg.error || null;
      state.cliPath = msg.cliPath || null;
      // Ready/error banner needs full shell
      render({ preserveFocus: true });
      break;
    case "fileSuggestions":
      if (state.suggestMode === "file") {
        state.suggestions = msg.files || [];
        state.suggestIndex = 0;
        render({ preserveFocus: true });
        focusInput();
      }
      break;
    case "slashCommands":
      state.slashCommands = msg.commands || [];
      break;
    case "focusComposer":
      focusInput();
      break;
    case "voiceHoldStart":
      // Host keybinding: start push-to-talk only if Whisper is ready
      if (!whisperReady()) {
        openVoiceSettings();
        break;
      }
      if (state.voicePhase === "idle") {
        spaceHoldActive = true;
        spaceHoldStartedVoice = true;
        void startVoice();
      }
      break;
    case "voiceHoldStop":
      if (state.voiceListening || hostVoiceActive || spaceHoldActive) {
        stopVoice();
      }
      break;
    case "insertText": {
      savedInput = (savedInput || "") + (msg.text || "");
      render();
      focusInput();
      break;
    }
    case "persistState": {
      // Lets VS Code restore this tab on next launch (beats cold create)
      if (msg.localId) {
        vscode.setState({ localId: msg.localId });
      }
      break;
    }
  }
});

initVoiceSupport();

// Restore localId from previous session if host hasn't sent ready yet
try {
  const st = vscode.getState() as { localId?: string } | undefined;
  if (st?.localId) {
    vscode.setState(st);
  }
} catch {
  /* ignore */
}

render();
post({ type: "ready" });
