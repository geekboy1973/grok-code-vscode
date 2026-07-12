import { execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { promisify } from "util";
import * as vscode from "vscode";
import { getConfig } from "../../cli";
import { log } from "../../log";

const execFileAsync = promisify(execFile);

export type WhisperConfig = {
  apiKey: string;
  baseUrl: string;
  model: string;
  cliPath?: string;
};

/** True when Whisper API key/CLI is available for transcription. */
export function isWhisperConfigured(): boolean {
  return !!resolveWhisperConfig();
}

/** Resolve Whisper settings from config + env. */
export function resolveWhisperConfig(): WhisperConfig | null {
  const cfg = getConfig();
  const baseUrl = (
    cfg.get<string>("voice.whisper.baseUrl") ||
    process.env.OPENAI_BASE_URL ||
    "https://api.openai.com/v1"
  )
    .trim()
    .replace(/\/+$/, "");

  const model =
    cfg.get<string>("voice.whisper.model")?.trim() ||
    process.env.GROK_WHISPER_MODEL ||
    "whisper-1";

  const cliPath =
    cfg.get<string>("voice.whisper.cliPath")?.trim() ||
    process.env.WHISPER_CLI ||
    "";

  // Do NOT use XAI_API_KEY here — xAI is not a Whisper endpoint
  const apiKey =
    cfg.get<string>("voice.whisper.apiKey")?.trim() ||
    process.env.OPENAI_API_KEY ||
    process.env.GROQ_API_KEY ||
    "";

  // Local CLI alone is enough
  if (cliPath && fs.existsSync(cliPath)) {
    return { apiKey, baseUrl, model, cliPath };
  }

  // Common local names on PATH later
  if (apiKey) {
    return { apiKey, baseUrl, model, cliPath: cliPath || undefined };
  }

  // Try bare whisper on PATH as last local option
  return null;
}

export function whisperAvailable(): boolean {
  return !!resolveWhisperConfig() || !!findWhisperOnPath();
}

function findWhisperOnPath(): string | undefined {
  const cfg = getConfig().get<string>("voice.whisper.cliPath")?.trim();
  if (cfg && fs.existsSync(cfg)) return cfg;
  // Lightweight check — actual run will validate
  return undefined;
}

/**
 * Transcribe a local audio file with Whisper API (OpenAI-compatible) or CLI.
 */
export async function transcribeAudioFile(
  filePath: string,
  language?: string
): Promise<string> {
  const cfg = resolveWhisperConfig();
  const cli =
    cfg?.cliPath ||
    getConfig().get<string>("voice.whisper.cliPath")?.trim() ||
    "";

  if (cli && fs.existsSync(cli)) {
    return transcribeWithCli(cli, filePath, language);
  }

  if (!cfg?.apiKey) {
    throw new Error(
      "Whisper is not configured. Set grokCode.voice.whisper.apiKey (or OPENAI_API_KEY / GROQ_API_KEY), or voice.whisper.cliPath to a local Whisper binary."
    );
  }

  return transcribeWithApi(filePath, cfg, language);
}

async function transcribeWithApi(
  filePath: string,
  cfg: WhisperConfig,
  language?: string
): Promise<string> {
  const url = `${cfg.baseUrl}/audio/transcriptions`;
  log("Whisper API", url, "model", cfg.model);

  const buf = fs.readFileSync(filePath);
  const fileName = path.basename(filePath);

  // Node 18+ FormData / Blob
  const form = new FormData();
  form.append(
    "file",
    new Blob([new Uint8Array(buf)], { type: "audio/wav" }),
    fileName
  );
  form.append("model", cfg.model);
  form.append("response_format", "json");
  const lang = language?.trim();
  if (lang) {
    // API wants ISO-639-1 (e.g. en) more often than en-US
    form.append("language", lang.split("-")[0].toLowerCase());
  }

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: form,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Whisper API ${res.status}: ${body.slice(0, 400) || res.statusText}`
    );
  }

  const data = (await res.json()) as { text?: string };
  const text = (data.text || "").trim();
  if (!text) throw new Error("Whisper returned empty text");
  return text;
}

async function transcribeWithCli(
  cliPath: string,
  filePath: string,
  language?: string
): Promise<string> {
  log("Whisper CLI", cliPath, filePath);
  // Support whisper.cpp style: whisper-cli -m model -f file -otxt
  // and openai-whisper: whisper file --output_format txt
  const base = path.basename(cliPath).toLowerCase();
  try {
    if (base.includes("whisper-cli") || base.includes("main.exe")) {
      const outDir = path.dirname(filePath);
      const args = ["-f", filePath, "-otxt", "-of", path.join(outDir, "grok-wout")];
      const lang = language?.split("-")[0];
      if (lang) args.push("-l", lang);
      await execFileAsync(cliPath, args, { timeout: 180_000, windowsHide: true });
      const txt = path.join(outDir, "grok-wout.txt");
      if (fs.existsSync(txt)) {
        return fs.readFileSync(txt, "utf8").trim();
      }
    }
    // openai-whisper python CLI
    const args = [filePath, "--output_format", "txt", "--output_dir", path.dirname(filePath)];
    const lang = language?.split("-")[0];
    if (lang) args.push("--language", lang);
    const { stdout } = await execFileAsync(cliPath, args, {
      timeout: 300_000,
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024,
    });
    const stem = path.basename(filePath, path.extname(filePath));
    const txt = path.join(path.dirname(filePath), `${stem}.txt`);
    if (fs.existsSync(txt)) return fs.readFileSync(txt, "utf8").trim();
    return (stdout || "").trim();
  } catch (e) {
    throw new Error(
      `Whisper CLI failed: ${e instanceof Error ? e.message : String(e)}`
    );
  }
}

/** Prompt user once to store Whisper API key in settings (optional helper). */
export async function promptWhisperApiKey(): Promise<boolean> {
  const key = await vscode.window.showInputBox({
    prompt: "Whisper API key (OpenAI, Groq, or compatible)",
    password: true,
    placeHolder: "sk-… or gsk_…",
    ignoreFocusOut: true,
  });
  if (!key?.trim()) return false;
  await getConfig().update(
    "voice.whisper.apiKey",
    key.trim(),
    vscode.ConfigurationTarget.Global
  );
  return true;
}

/**
 * Guided setup: pick provider → paste key → write settings.
 * Returns true if Whisper is configured afterward.
 */
export async function configureWhisperInteractive(): Promise<boolean> {
  const provider = await vscode.window.showQuickPick(
    [
      {
        label: "Groq (recommended)",
        description: "Fast Whisper · free tier available",
        id: "groq" as const,
      },
      {
        label: "OpenAI",
        description: "whisper-1",
        id: "openai" as const,
      },
      {
        label: "Custom OpenAI-compatible URL",
        description: "Any /v1/audio/transcriptions endpoint",
        id: "custom" as const,
      },
    ],
    {
      placeHolder: "Where will Whisper run?",
      title: "Grok Code — Configure Whisper STT",
    }
  );
  if (!provider) return false;

  let baseUrl = "https://api.openai.com/v1";
  let model = "whisper-1";
  let keyHint = "sk-…";

  if (provider.id === "groq") {
    baseUrl = "https://api.groq.com/openai/v1";
    model = "whisper-large-v3";
    keyHint = "gsk_… (from console.groq.com)";
  } else if (provider.id === "custom") {
    const url = await vscode.window.showInputBox({
      prompt: "OpenAI-compatible base URL (no trailing slash required)",
      value: "https://api.openai.com/v1",
      ignoreFocusOut: true,
    });
    if (!url?.trim()) return false;
    baseUrl = url.trim().replace(/\/+$/, "");
    const m = await vscode.window.showInputBox({
      prompt: "Model id",
      value: "whisper-1",
      ignoreFocusOut: true,
    });
    if (m?.trim()) model = m.trim();
  }

  const key = await vscode.window.showInputBox({
    prompt: `API key for ${provider.label}`,
    password: true,
    placeHolder: keyHint,
    ignoreFocusOut: true,
    validateInput: (v) =>
      v.trim().length < 8 ? "Paste a valid API key" : undefined,
  });
  if (!key?.trim()) return false;

  const cfg = getConfig();
  await cfg.update(
    "voice.whisper.apiKey",
    key.trim(),
    vscode.ConfigurationTarget.Global
  );
  await cfg.update(
    "voice.whisper.baseUrl",
    baseUrl,
    vscode.ConfigurationTarget.Global
  );
  await cfg.update(
    "voice.whisper.model",
    model,
    vscode.ConfigurationTarget.Global
  );
  await cfg.update("voice.engine", "whisper", vscode.ConfigurationTarget.Global);

  // Verify with a tiny dry-run of config resolve
  const ok = !!resolveWhisperConfig();
  if (ok) {
    void vscode.window.showInformationMessage(
      `Whisper ready (${provider.label}, model ${model}). Hold Space in Grok Code to dictate — status should say "Whisper".`
    );
  }
  return ok;
}
