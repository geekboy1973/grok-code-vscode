import { ChildProcessWithoutNullStreams, spawn } from "child_process";
import { EventEmitter } from "events";
import * as os from "os";
import * as path from "path";
import { log } from "../log";

/**
 * Local speech-to-text on the extension host (not the webview).
 * Windows: System.Speech.Recognition (SAPI / OS speech pack).
 * Avoids VS Code webview mic permission issues.
 */
export class HostVoiceDictation extends EventEmitter {
  private proc: ChildProcessWithoutNullStreams | null = null;

  get isRunning(): boolean {
    return !!this.proc && !this.proc.killed;
  }

  get supported(): boolean {
    return process.platform === "win32";
  }

  /**
   * Start listening. Emits:
   * - "final" (text: string)
   * - "status" (message: string)
   * - "error" (message: string)
   * - "ended"
   */
  start(language?: string): void {
    if (this.isRunning) {
      this.stop();
    }
    if (process.platform !== "win32") {
      this.emit(
        "error",
        "Host voice dictation is currently only available on Windows. Use Web Speech on other platforms when the webview allows the mic."
      );
      return;
    }

    const culture = (language || "").trim() || "en-US";
    const script = buildWindowsSpeechScript(culture);
    log("Starting host voice dictation", culture);

    // -NoProfile keeps it faster; STA needed for some speech COM
    this.proc = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-STA",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        script,
      ],
      {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: process.env,
      }
    );

    let buf = "";
    this.proc.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || "";
      for (const line of lines) {
        this.onLine(line.trim());
      }
    });

    this.proc.stderr.on("data", (chunk: Buffer) => {
      const t = chunk.toString("utf8").trim();
      if (t) log("host voice stderr:", t);
    });

    this.proc.on("error", (err) => {
      log("host voice process error", err);
      this.proc = null;
      this.emit("error", err.message);
      this.emit("ended");
    });

    this.proc.on("exit", (code) => {
      log("host voice exit", code);
      this.proc = null;
      this.emit("ended");
    });

    this.emit("status", "Listening (Windows speech)…");
  }

  stop(): void {
    if (!this.proc) return;
    try {
      // Graceful: write stop then kill
      this.proc.stdin.write("stop\n");
      this.proc.stdin.end();
    } catch {
      /* ignore */
    }
    try {
      this.proc.kill();
    } catch {
      /* ignore */
    }
    this.proc = null;
    this.emit("ended");
  }

  private onLine(line: string): void {
    if (!line) return;
    if (line.startsWith("READY")) {
      this.emit("status", "Listening (Windows speech)…");
      return;
    }
    if (line.startsWith("FINAL:")) {
      const text = line.slice(6).trim();
      if (text) this.emit("final", text);
      return;
    }
    if (line.startsWith("ERR:")) {
      this.emit("error", line.slice(4).trim() || "Speech recognition failed");
      return;
    }
    log("host voice unknown line", line);
  }
}

function buildWindowsSpeechScript(culture: string): string {
  // Single-quoted culture injection — culture is constrained to BCP-47-ish
  const safeCulture = culture.replace(/'/g, "");
  // PowerShell: dictation loop until stdin has data or process killed
  return `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Speech | Out-Null
  $culture = [System.Globalization.CultureInfo]::GetCultureInfo('${safeCulture}')
  try {
    $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine $culture
  } catch {
    $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine
  }
  $engine.SetInputToDefaultAudioDevice()
  $grammar = New-Object System.Speech.Recognition.DictationGrammar
  $engine.LoadGrammar($grammar)
  $engine.InitialSilenceTimeout = [TimeSpan]::FromSeconds(15)
  $engine.BabbleTimeout = [TimeSpan]::FromSeconds(8)
  $engine.EndSilenceTimeout = [TimeSpan]::FromMilliseconds(900)
  $engine.EndSilenceTimeoutAmbiguous = [TimeSpan]::FromMilliseconds(900)
  Write-Output 'READY'
  [Console]::Out.Flush()

  # Non-blocking check for "stop" on stdin between utterances
  $stdin = [Console]::In
  while ($true) {
    if ($stdin.Peek() -ge 0) {
      $cmd = $stdin.ReadLine()
      if ($cmd -match 'stop') { break }
    }
    try {
      $result = $engine.Recognize([TimeSpan]::FromSeconds(45))
      if ($null -ne $result -and $result.Text -and $result.Text.Trim().Length -gt 0) {
        $t = $result.Text.Trim() -replace "[\\r\\n]+", " "
        Write-Output ("FINAL:" + $t)
        [Console]::Out.Flush()
      }
    } catch {
      Write-Output ("ERR:" + $_.Exception.Message)
      [Console]::Out.Flush()
      break
    }
  }
  $engine.Dispose()
} catch {
  Write-Output ("ERR:" + $_.Exception.Message)
  [Console]::Out.Flush()
  exit 1
}
`.trim();
}

/** Shared singleton for the extension process. */
let shared: HostVoiceDictation | null = null;

export function getHostVoice(): HostVoiceDictation {
  if (!shared) shared = new HostVoiceDictation();
  return shared;
}

export function hostVoiceSupported(): boolean {
  return process.platform === "win32";
}

export function describeHostVoiceEngine(): string {
  if (process.platform === "win32") {
    return "Windows Speech Recognition (local, System.Speech)";
  }
  return "Not available on this OS";
}
