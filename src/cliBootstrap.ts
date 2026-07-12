import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { promisify } from "util";
import * as vscode from "vscode";
import { getConfig, resolveGrokBinary } from "./cli";
import { log, showLogs } from "./log";

const execFileAsync = promisify(execFile);

const INSTALL_BTN = "Install Grok CLI";
const DECLINE_BTN = "Don't install — remove extension";
const RETRY_BTN = "Retry install";
const LOGS_BTN = "Show logs";

/** True once the user chose to remove the extension this session. */
let uninstalling = false;

/** In-flight ensure so concurrent open/start share one prompt. */
let ensureInFlight: Promise<boolean> | null = null;

export function getExtensionId(context: vscode.ExtensionContext): string {
  const pub = context.extension.packageJSON?.publisher as string | undefined;
  const name = context.extension.packageJSON?.name as string | undefined;
  if (pub && name) return `${pub}.${name}`;
  return context.extension.id;
}

/**
 * Prepend ~/.grok/bin to this process PATH so a just-installed binary is
 * visible without reloading the window.
 */
export function prependGrokBinToPath(): void {
  const binDir = path.join(os.homedir(), ".grok", "bin");
  if (!fs.existsSync(binDir)) return;
  const cur = process.env.PATH || process.env.Path || "";
  const parts = cur.split(path.delimiter).filter(Boolean);
  if (parts.some((p) => path.resolve(p) === path.resolve(binDir))) return;
  process.env.PATH = binDir + path.delimiter + cur;
  if (process.env.Path !== undefined) {
    process.env.Path = process.env.PATH;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Poll until resolveGrokBinary() succeeds or timeout. */
async function waitForBinary(timeoutMs = 45_000): Promise<string | undefined> {
  prependGrokBinToPath();
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const bin = resolveGrokBinary();
    if (bin) return bin;
    await sleep(400);
    prependGrokBinToPath();
  }
  return resolveGrokBinary();
}

async function runOfficialInstaller(
  progress: vscode.Progress<{ message?: string }>
): Promise<void> {
  progress.report({ message: "Downloading installer from x.ai…" });
  log("Running official Grok CLI installer");

  if (process.platform === "win32") {
    const { stdout, stderr } = await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        "irm https://x.ai/cli/install.ps1 | iex",
      ],
      {
        timeout: 300_000,
        maxBuffer: 20 * 1024 * 1024,
        windowsHide: true,
        env: process.env,
      }
    );
    if (stdout?.trim()) log("installer stdout:", stdout.trim().slice(0, 4000));
    if (stderr?.trim()) log("installer stderr:", stderr.trim().slice(0, 4000));
  } else {
    const { stdout, stderr } = await execFileAsync(
      "bash",
      ["-lc", "curl -fsSL https://x.ai/cli/install.sh | bash"],
      {
        timeout: 300_000,
        maxBuffer: 20 * 1024 * 1024,
        env: process.env,
      }
    );
    if (stdout?.trim()) log("installer stdout:", stdout.trim().slice(0, 4000));
    if (stderr?.trim()) log("installer stderr:", stderr.trim().slice(0, 4000));
  }

  progress.report({ message: "Locating grok binary…" });
  const bin = await waitForBinary();
  if (!bin) {
    throw new Error(
      "Installer finished but the grok binary was not found under ~/.grok/bin. Check Output → Grok Code."
    );
  }
  log("Grok CLI installed at", bin);
}

/** Uninstall this extension — it is useless without the CLI. */
export async function uninstallThisExtension(
  context: vscode.ExtensionContext
): Promise<void> {
  if (uninstalling) return;
  uninstalling = true;
  const id = getExtensionId(context);
  log("Uninstalling extension (user declined CLI install):", id);
  try {
    await vscode.commands.executeCommand(
      "workbench.extensions.uninstallExtension",
      id
    );
  } catch (e) {
    log("uninstallExtension failed", e);
    void vscode.window.showErrorMessage(
      `Could not uninstall Grok Code automatically. Please remove "${id}" from Extensions. (${
        e instanceof Error ? e.message : String(e)
      })`
    );
  }
}

async function promptMissingCli(): Promise<"install" | "uninstall" | "dismiss"> {
  const choice = await vscode.window.showWarningMessage(
    "Grok Code needs the Grok Build CLI (one-time install from xAI). Without it this extension cannot run. Install now?",
    {
      modal: true,
      detail:
        "Installs via the official xAI script into ~/.grok/bin. Choosing not to install will remove the Grok Code extension.",
    },
    INSTALL_BTN,
    DECLINE_BTN
  );
  if (choice === INSTALL_BTN) return "install";
  if (choice === DECLINE_BTN) return "uninstall";
  log("CLI install prompt dismissed");
  return "dismiss";
}

type InstallOutcome = "ok" | "failed" | "declined";

async function installWithUi(): Promise<InstallOutcome> {
  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Grok Code",
        cancellable: false,
      },
      async (progress) => {
        progress.report({ message: "Installing Grok CLI…" });
        await runOfficialInstaller(progress);
      }
    );
    if (!resolveGrokBinary()) return "failed";
    void vscode.window.showInformationMessage(
      `Grok CLI installed. You may need to run \`grok login\` once if you are not already signed in.`
    );
    return "ok";
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log("CLI install failed", msg);
    const choice = await vscode.window.showErrorMessage(
      `Grok CLI install failed: ${msg}`,
      RETRY_BTN,
      DECLINE_BTN,
      LOGS_BTN
    );
    if (choice === RETRY_BTN) {
      return installWithUi();
    }
    if (choice === LOGS_BTN) {
      showLogs();
      return "failed";
    }
    if (choice === DECLINE_BTN) {
      return "declined";
    }
    return "failed";
  }
}

/**
 * Ensure the Grok CLI is available. Prompts to install if missing.
 * - Install → official installer; returns true on success
 * - Don't install → uninstalls this extension; returns false
 * - Dismiss dialog → returns false (prompts again next time)
 */
export async function ensureGrokCliReady(
  context: vscode.ExtensionContext,
  options?: { force?: boolean }
): Promise<boolean> {
  if (uninstalling) return false;

  prependGrokBinToPath();
  if (!options?.force && resolveGrokBinary()) {
    return true;
  }

  // Setting off: still allow manual install command; skip auto prompt
  const auto = getConfig().get<boolean>("autoInstallCli") ?? true;
  if (!auto && !options?.force) {
    log("autoInstallCli disabled and CLI missing");
    return false;
  }

  if (ensureInFlight) {
    return ensureInFlight;
  }

  ensureInFlight = (async () => {
    prependGrokBinToPath();
    if (!options?.force && resolveGrokBinary()) return true;

    const decision = await promptMissingCli();
    if (decision === "dismiss") {
      return false;
    }
    if (decision === "uninstall") {
      await uninstallThisExtension(context);
      return false;
    }

    const outcome = await installWithUi();
    if (outcome === "ok" && resolveGrokBinary()) {
      return true;
    }
    if (outcome === "declined") {
      await uninstallThisExtension(context);
      return false;
    }

    // failed (or dismissed error UI)
    if (!resolveGrokBinary()) {
      const again = await vscode.window.showWarningMessage(
        "Grok CLI is still missing. Install again, or remove the Grok Code extension?",
        { modal: true },
        RETRY_BTN,
        DECLINE_BTN
      );
      if (again === RETRY_BTN) {
        const retry = await installWithUi();
        if (retry === "ok" && resolveGrokBinary()) return true;
        if (retry === "declined") {
          await uninstallThisExtension(context);
          return false;
        }
      } else if (again === DECLINE_BTN) {
        await uninstallThisExtension(context);
        return false;
      }
    }
    return !!resolveGrokBinary();
  })().finally(() => {
    ensureInFlight = null;
  });

  return ensureInFlight;
}

/** Command palette: install or re-run official installer. */
export async function installOrRepairCli(
  context: vscode.ExtensionContext
): Promise<boolean> {
  const existing = resolveGrokBinary();
  if (existing) {
    const choice = await vscode.window.showInformationMessage(
      `Grok CLI is already installed at:\n${existing}\n\nRe-run the official installer to update/repair?`,
      "Update / repair",
      "Cancel"
    );
    if (choice !== "Update / repair") return true;
  } else {
    const decision = await promptMissingCli();
    if (decision === "uninstall") {
      await uninstallThisExtension(context);
      return false;
    }
    if (decision === "dismiss") return false;
  }

  const outcome = await installWithUi();
  if (outcome === "ok" && resolveGrokBinary()) {
    return true;
  }
  if (outcome === "declined" || !resolveGrokBinary()) {
    if (outcome === "declined") {
      await uninstallThisExtension(context);
      return false;
    }
    const again = await vscode.window.showWarningMessage(
      "Grok CLI is still missing. Remove the Grok Code extension?",
      { modal: true },
      DECLINE_BTN,
      "Keep extension"
    );
    if (again === DECLINE_BTN) {
      await uninstallThisExtension(context);
    }
    return false;
  }
  return true;
}
