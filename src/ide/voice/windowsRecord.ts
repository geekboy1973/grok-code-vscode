import {
  ChildProcessWithoutNullStreams,
  spawn,
} from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { log } from "../../log";

/**
 * Record default Windows microphone to a WAV file.
 *
 * Uses winmm MCI + a **stop flag file** (stdin is unreliable with powershell -File).
 */
export class WindowsWavRecorder {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private outPath: string | null = null;
  private stopPath: string | null = null;
  private scriptPath: string | null = null;
  private started = false;
  private sawRecording = false;
  private startedAt = 0;

  get isRecording(): boolean {
    return this.started && !!this.proc;
  }

  get filePath(): string | null {
    return this.outPath;
  }

  start(): string {
    if (process.platform !== "win32") {
      throw new Error("WAV recording helper is Windows-only");
    }
    if (this.isRecording) {
      this.cancel();
    }

    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const out = path.join(os.tmpdir(), `grok-voice-${id}.wav`);
    const stopPath = path.join(os.tmpdir(), `grok-voice-${id}.stop`);
    const scriptPath = path.join(os.tmpdir(), `grok-rec-${id}.ps1`);

    this.outPath = out;
    this.stopPath = stopPath;
    this.scriptPath = scriptPath;
    this.sawRecording = false;
    this.startedAt = Date.now();

    try {
      if (fs.existsSync(stopPath)) fs.unlinkSync(stopPath);
    } catch {
      /* ignore */
    }

    const safeOut = out.replace(/'/g, "''");
    const safeStop = stopPath.replace(/'/g, "''");

    // Stop via flag file — more reliable than stdin under VS Code's spawn
    const scriptBody = `
$ErrorActionPreference = 'Stop'
$path = '${safeOut}'
$stopFile = '${safeStop}'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class GrokMciRec {
  [DllImport("winmm.dll", EntryPoint="mciSendStringA", CharSet=CharSet.Ansi)]
  public static extern int mciSendString(string command, StringBuilder returnValue, int returnLength, IntPtr winHandle);
  public static void Send(string cmd) {
    var sb = new StringBuilder(512);
    int r = mciSendString(cmd, sb, sb.Capacity, IntPtr.Zero);
    if (r != 0) {
      throw new Exception("MCI error " + r + " for: " + cmd);
    }
  }
}
'@

try { [GrokMciRec]::Send('close grokrec') } catch {}

[GrokMciRec]::Send('open new type waveaudio alias grokrec')
# Prefer device default format — forced PCM rates break many BT headsets
try {
  [GrokMciRec]::Send('set grokrec time format bytes')
} catch {}

[GrokMciRec]::Send('record grokrec')
Write-Output 'RECORDING'
[Console]::Out.Flush()

$deadline = (Get-Date).AddMinutes(3)
while (-not (Test-Path -LiteralPath $stopFile)) {
  if ((Get-Date) -gt $deadline) { break }
  Start-Sleep -Milliseconds 40
}

try { [GrokMciRec]::Send('stop grokrec') } catch { Write-Output ('WARN_STOP:' + $_.Exception.Message) }
try {
  $saveCmd = 'save grokrec "' + $path + '"'
  [GrokMciRec]::Send($saveCmd)
} catch {
  Write-Output ('ERR_SAVE:' + $_.Exception.Message)
  try { [GrokMciRec]::Send('close grokrec') } catch {}
  exit 2
}
try { [GrokMciRec]::Send('close grokrec') } catch {}

if (-not (Test-Path -LiteralPath $path)) {
  Write-Output 'ERR:WAV missing after save'
  exit 3
}
$len = (Get-Item -LiteralPath $path).Length
Write-Output ('SAVED:' + $path + ':' + $len)
`.trim();

    fs.writeFileSync(scriptPath, scriptBody, "utf8");

    this.proc = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-STA",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        scriptPath,
      ],
      {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: process.env,
      }
    );
    this.started = true;

    this.proc.stdout.on("data", (c: Buffer) => {
      const t = c.toString("utf8");
      if (t.includes("RECORDING")) this.sawRecording = true;
      log("recorder stdout:", t.trim().slice(0, 300));
    });
    this.proc.stderr.on("data", (c: Buffer) => {
      const t = c.toString("utf8").trim();
      if (t) log("recorder stderr:", t);
    });

    log("Windows WAV recording started", out, "stop=", stopPath);
    return out;
  }

  async stop(): Promise<string> {
    if (!this.proc || !this.outPath || !this.stopPath) {
      throw new Error("Not recording");
    }
    const proc = this.proc;
    const expected = this.outPath;
    const stopPath = this.stopPath;

    // Ensure MCI has actually started (Add-Type can take a moment)
    const waitStart = Date.now();
    while (!this.sawRecording && Date.now() - waitStart < 4000) {
      await sleep(50);
    }
    // Minimum capture length so tiny holds still get some samples
    const elapsed = Date.now() - this.startedAt;
    if (elapsed < 400) {
      await sleep(400 - elapsed);
    }

    return new Promise((resolve, reject) => {
      let buf = "";
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        this.cleanupPaths(false);
        this.started = false;
        this.proc = null;
        fn();
      };
      const onData = (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        if (buf.includes("SAVED:")) {
          finish(() => {
            if (fs.existsSync(expected) && fs.statSync(expected).size > 200) {
              resolve(expected);
            } else {
              reject(
                new Error(
                  "Recording finished but WAV is empty. Check Windows default input device."
                )
              );
            }
          });
        }
        if (buf.includes("ERR:") || buf.includes("ERR_SAVE:")) {
          log("recorder error", buf.slice(0, 400));
        }
      };
      const onExit = (code: number | null) => {
        finish(() => {
          if (fs.existsSync(expected) && fs.statSync(expected).size > 200) {
            resolve(expected);
          } else {
            reject(
              new Error(
                `Recording exited (${code}) with no usable audio. ` +
                  `Windows Settings → System → Sound → Input: pick your real mic ` +
                  `(avoid Bluetooth "Hands-Free AG Audio").`
              )
            );
          }
        });
      };
      const cleanup = () => {
        proc.stdout.off("data", onData);
        proc.off("exit", onExit);
      };

      proc.stdout.on("data", onData);
      proc.on("exit", onExit);

      // Signal stop via flag file (not stdin)
      try {
        fs.writeFileSync(stopPath, "1", "utf8");
        log("Wrote stop flag", stopPath);
      } catch (e) {
        finish(() =>
          reject(e instanceof Error ? e : new Error(String(e)))
        );
        return;
      }

      setTimeout(() => {
        if (!settled) {
          log("recorder stop timed out — killing process");
          this.killProc(proc);
          finish(() => {
            if (fs.existsSync(expected) && fs.statSync(expected).size > 200) {
              resolve(expected);
            } else {
              reject(
                new Error(
                  "Microphone stop timed out (no WAV saved). " +
                    "Check Output → Grok Code logs. Often fixed by changing the Windows default input device."
                )
              );
            }
          });
        }
      }, 12_000);
    });
  }

  cancel(): void {
    if (this.stopPath) {
      try {
        fs.writeFileSync(this.stopPath, "1", "utf8");
      } catch {
        /* ignore */
      }
    }
    if (this.proc) {
      this.killProc(this.proc);
    }
    this.proc = null;
    this.started = false;
    this.cleanupPaths(true);
  }

  private killProc(proc: ChildProcessWithoutNullStreams): void {
    try {
      proc.kill();
    } catch {
      /* ignore */
    }
    try {
      if (proc.pid) {
        spawn("taskkill", ["/pid", String(proc.pid), "/f", "/t"], {
          windowsHide: true,
          stdio: "ignore",
        });
      }
    } catch {
      /* ignore */
    }
  }

  private cleanupPaths(deleteWav: boolean): void {
    if (this.stopPath) {
      try {
        fs.unlinkSync(this.stopPath);
      } catch {
        /* ignore */
      }
    }
    if (this.scriptPath) {
      try {
        fs.unlinkSync(this.scriptPath);
      } catch {
        /* ignore */
      }
    }
    if (deleteWav && this.outPath) {
      try {
        fs.unlinkSync(this.outPath);
      } catch {
        /* ignore */
      }
      this.outPath = null;
    }
    this.stopPath = null;
    this.scriptPath = null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
