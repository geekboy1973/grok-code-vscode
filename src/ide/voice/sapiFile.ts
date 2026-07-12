import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { promisify } from "util";
import { log } from "../../log";
import { convertWavToSapiFriendly } from "./wavResample";

const execFileAsync = promisify(execFile);

/**
 * Offline Windows STT: run System.Speech on a recorded WAV file.
 * Resamples to 16 kHz mono first — device-default WAVs often make SAPI output gibberish.
 */
export async function transcribeWavWithSapi(
  wavPath: string,
  culture = "en-US"
): Promise<string> {
  if (!fs.existsSync(wavPath)) {
    throw new Error("WAV file missing for SAPI transcription");
  }
  const size = fs.statSync(wavPath).size;
  if (size < 1000) {
    throw new Error(
      `Recording too short/silent (${size} bytes). Check the Windows default input device.`
    );
  }

  const converted = path.join(
    os.tmpdir(),
    `grok-sapi-in-${Date.now()}.wav`
  );
  try {
    convertWavToSapiFriendly(wavPath, converted);
  } catch (e) {
    log("wav convert failed, using original", e);
    fs.copyFileSync(wavPath, converted);
  }

  const safeCulture = culture.replace(/'/g, "") || "en-US";
  const safeWav = converted.replace(/'/g, "''");
  const scriptPath = path.join(
    os.tmpdir(),
    `grok-sapi-${Date.now()}.ps1`
  );

  const body = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech | Out-Null
$wav = '${safeWav}'
$cultureName = '${safeCulture}'
try {
  $culture = [System.Globalization.CultureInfo]::GetCultureInfo($cultureName)
  $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine $culture
} catch {
  $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine
}
try {
  $engine.SetInputToWaveFile($wav)
} catch {
  Write-Output ('ERR:Cannot open WAV for speech recognition: ' + $_.Exception.Message)
  exit 2
}
$grammar = New-Object System.Speech.Recognition.DictationGrammar
$engine.LoadGrammar($grammar)
$engine.BabbleTimeout = [TimeSpan]::FromSeconds(0)
$engine.InitialSilenceTimeout = [TimeSpan]::FromSeconds(0)
$engine.EndSilenceTimeout = [TimeSpan]::FromSeconds(0)
$engine.EndSilenceTimeoutAmbiguous = [TimeSpan]::FromSeconds(0)

# Single pass — RecognizeAsync not used; one Recognize drains the stream on many systems
$text = ''
try {
  $result = $engine.Recognize()
  if ($null -ne $result -and $result.Text) { $text = $result.Text.Trim() }
  # Optional second pass if more audio remains
  if ($text.Length -eq 0) {
    $result2 = $engine.Recognize()
    if ($null -ne $result2 -and $result2.Text) { $text = $result2.Text.Trim() }
  }
} catch {
  Write-Output ('ERR:SAPI recognize failed: ' + $_.Exception.Message)
  $engine.Dispose()
  exit 4
}
$engine.Dispose()
if ($text.Length -eq 0) {
  Write-Output 'ERR:No speech recognized. Speak longer, or set a Whisper API key. Check Windows default mic (avoid Bluetooth Hands-Free).'
  exit 3
}
Write-Output ('OK:' + $text)
`.trim();

  fs.writeFileSync(scriptPath, body, "utf8");
  try {
    const { stdout, stderr } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
      {
        // SAPI can hang forever on some WAV formats — keep this short
        timeout: 18_000,
        windowsHide: true,
        maxBuffer: 5 * 1024 * 1024,
        killSignal: "SIGTERM",
      }
    );
    if (stderr?.trim()) log("sapi file stderr", stderr.trim().slice(0, 400));
    const line = (stdout || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .pop() || "";
    if (line.startsWith("OK:")) {
      return line.slice(3).trim();
    }
    if (line.startsWith("ERR:")) {
      throw new Error(line.slice(4));
    }
    throw new Error(line || "SAPI returned no text");
  } finally {
    try {
      fs.unlinkSync(scriptPath);
    } catch {
      /* ignore */
    }
    try {
      fs.unlinkSync(converted);
    } catch {
      /* ignore */
    }
  }
}
