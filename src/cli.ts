import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { log } from "./log";

export function getConfig() {
  return vscode.workspace.getConfiguration("grokCode");
}

export function resolveGrokBinary(): string | undefined {
  const configured = getConfig().get<string>("cliPath")?.trim();
  if (configured) {
    if (fs.existsSync(configured)) return configured;
    log(`Configured cliPath not found: ${configured}`);
  }

  const home = os.homedir();
  const candidates = [
    path.join(home, ".grok", "bin", process.platform === "win32" ? "grok.exe" : "grok"),
    path.join(home, ".local", "bin", "grok"),
  ];

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }

  // PATH lookup is left to spawn with shell:false + bare name only if nothing else
  // Try common Windows path expansions
  const pathEnv = process.env.PATH || process.env.Path || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const exe =
      process.platform === "win32"
        ? path.join(dir, "grok.exe")
        : path.join(dir, "grok");
    if (fs.existsSync(exe)) return exe;
  }

  return undefined;
}

export function getWorkspaceCwd(): string {
  const folder = vscode.workspace.workspaceFolders?.[0];
  return folder?.uri.fsPath || process.cwd();
}

export function loadWorkspaceEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  const cwd = getWorkspaceCwd();
  const envPath = path.join(cwd, ".env");
  if (!fs.existsSync(envPath)) return out;
  try {
    const text = fs.readFileSync(envPath, "utf8");
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (key) out[key] = val;
    }
  } catch (e) {
    log("Failed to read workspace .env", e);
  }
  return out;
}

export function buildAgentArgs(): string[] {
  const cfg = getConfig();
  const args = ["agent"];
  const model = cfg.get<string>("defaultModel")?.trim();
  if (model) {
    args.push("--model", model);
  }
  const effort = cfg.get<string>("defaultEffort")?.trim();
  if (effort) {
    args.push("--reasoning-effort", effort);
  }
  const mode = cfg.get<string>("initialPermissionMode");
  if (mode === "bypass") {
    args.push("--always-approve");
  }
  args.push("stdio");
  return args;
}
