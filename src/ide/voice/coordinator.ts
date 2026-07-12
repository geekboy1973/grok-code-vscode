import { EventEmitter } from "events";
import * as fs from "fs";
import { getConfig } from "../../cli";
import { log } from "../../log";
import { WindowsWavRecorder } from "./windowsRecord";
import {
  analyzeWav,
  saveLastCapture,
  type WavCaptureStats,
} from "./wavAnalyze";
import {
  isWhisperConfigured,
  resolveWhisperConfig,
  transcribeAudioFile,
} from "./whisper";

export type ResolvedEngine = "whisper";

/** Voice only runs when Whisper is configured — no Windows/web fallbacks. */
export function resolvePreferredEngine(): ResolvedEngine | null {
  return isWhisperConfigured() ? "whisper" : null;
}

export { isWhisperConfigured };

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`));
    }, ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      }
    );
  });
}

/**
 * Host-side push-to-talk with Whisper only.
 * Emits: final, status, error, ended, engine, needsConfig
 */
export class VoiceCoordinator extends EventEmitter {
  private mode: ResolvedEngine | null = null;
  private recorder: WindowsWavRecorder | null = null;
  private active = false;
  private processing = false;
  private language?: string;
  private stopPromise: Promise<void> | null = null;

  get isRunning(): boolean {
    return this.active || this.processing;
  }

  get isProcessing(): boolean {
    return this.processing;
  }

  get currentEngine(): ResolvedEngine | null {
    return this.mode;
  }

  async start(language?: string): Promise<ResolvedEngine | "needs_config" | "error"> {
    await this.cancel();
    this.language = language;

    if (!isWhisperConfigured()) {
      this.emit("needsConfig");
      this.emit("ended");
      return "needs_config";
    }

    if (process.platform !== "win32") {
      this.emit(
        "error",
        "Host microphone capture is currently Windows-only. Whisper is configured, but recording is not available on this OS yet."
      );
      this.emit("ended");
      return "error";
    }

    try {
      this.recorder = new WindowsWavRecorder();
      this.recorder.start();
      this.mode = "whisper";
      this.active = true;
      this.processing = false;
      this.emit("engine", "whisper");
      this.emit("status", "Recording… (release to transcribe with Whisper)");
      log("Voice recording started (Whisper)");
      return "whisper";
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log("Voice record start failed", msg);
      this.emit("error", msg);
      this.emit("ended");
      this.mode = null;
      this.active = false;
      return "error";
    }
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this.stopInternal(true).finally(() => {
      this.stopPromise = null;
    });
    return this.stopPromise;
  }

  async cancel(): Promise<void> {
    log("Voice cancel");
    this.active = false;
    this.processing = false;
    if (this.recorder) {
      try {
        this.recorder.cancel();
      } catch {
        /* ignore */
      }
      this.recorder = null;
    }
    this.mode = null;
    this.stopPromise = null;
    this.emit("ended");
  }

  private async stopInternal(emitEnded: boolean): Promise<void> {
    if (!this.recorder && !this.active && !this.processing) {
      if (emitEnded) this.emit("ended");
      return;
    }

    const lang =
      this.language ||
      getConfig().get<string>("voice.language")?.trim() ||
      "en-US";

    this.active = false;
    this.processing = true;
    this.emit("processing", "Processing audio…");

    const rec = this.recorder;
    this.recorder = null;

    if (rec) {
      try {
        const wav = await withTimeout(
          rec.stop(),
          8_000,
          "Stopping microphone"
        );
        const last = saveLastCapture(wav);
        const stats: WavCaptureStats = analyzeWav(wav);
        log("Voice WAV ready", stats.summary, "path", last);

        this.emit(
          "processing",
          stats.silent
            ? `Captured: ${stats.summary} — no real audio (wrong/muted mic?)`
            : `Captured: ${stats.summary}`
        );

        if (stats.bytes < 500 || stats.durationSec < 0.12) {
          throw new Error(
            `Recording too short (${stats.summary}). Hold the key longer while speaking.`
          );
        }

        if (stats.silent) {
          throw new Error(
            `Mic recorded near-silence (${stats.summary}). ` +
              `Windows Settings → System → Sound → Input — pick your real mic ` +
              `(not Bluetooth "Hands-Free AG Audio"). Last file: ${last}`
          );
        }

        if (!isWhisperConfigured()) {
          throw new Error("Whisper is not configured.");
        }

        this.emit(
          "processing",
          `Transcribing with Whisper… (${stats.summary})`
        );
        const text = await withTimeout(
          transcribeAudioFile(wav, lang),
          45_000,
          "Whisper"
        );

        try {
          fs.unlinkSync(wav);
        } catch {
          /* ignore */
        }

        if (text?.trim()) {
          this.emit(
            "processing",
            `Done · heard ${stats.summary} · “${text.trim().slice(0, 80)}${
              text.trim().length > 80 ? "…" : ""
            }”`
          );
          this.emit("final", text.trim());
        } else {
          this.emit(
            "error",
            `Audio was captured (${stats.summary}) but Whisper returned empty text. Last file: ${last}`
          );
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        log("voice stop/transcribe failed", msg);
        try {
          rec.cancel();
        } catch {
          /* ignore */
        }
        this.emit("error", msg);
      }
    }

    this.processing = false;
    this.mode = null;
    if (emitEnded) this.emit("ended");
  }
}

let shared: VoiceCoordinator | null = null;

export function getVoiceCoordinator(): VoiceCoordinator {
  if (!shared) shared = new VoiceCoordinator();
  return shared;
}

export function describeVoiceEngines(): string {
  return isWhisperConfigured()
    ? "Whisper: configured"
    : "Whisper: not configured (open Settings ⚙ and add an API key)";
}

// keep resolveWhisperConfig import used for typing side effects
void resolveWhisperConfig;
