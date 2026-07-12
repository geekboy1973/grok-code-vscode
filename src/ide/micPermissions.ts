import * as vscode from "vscode";
import { log } from "../log";

/**
 * Open the OS microphone privacy / settings page when possible.
 * Windows: ms-settings:privacy-microphone
 * macOS: System Settings → Privacy → Microphone (deep link when available)
 */
export async function openOsMicrophoneSettings(): Promise<void> {
  try {
    if (process.platform === "win32") {
      await vscode.env.openExternal(
        vscode.Uri.parse("ms-settings:privacy-microphone")
      );
      return;
    }
    if (process.platform === "darwin") {
      // macOS Ventura+ Privacy & Security → Microphone
      try {
        await vscode.env.openExternal(
          vscode.Uri.parse(
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
          )
        );
        return;
      } catch {
        await vscode.env.openExternal(
          vscode.Uri.parse(
            "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension"
          )
        );
        return;
      }
    }
    // Linux — no universal URI; show help instead
    await showMicrophoneHelp();
  } catch (e) {
    log("openOsMicrophoneSettings failed", e);
    await showMicrophoneHelp();
  }
}

export function microphoneHelpMarkdown(): string {
  if (process.platform === "win32") {
    return [
      "### Microphone / voice input (Windows)",
      "",
      "**Why Visual Studio Code is not listed**",
      "",
      "Windows only lists apps that have requested the microphone through the normal OS path.",
      "Grok’s earlier voice path ran **inside a webview**, which is often **denied before** Windows can show a prompt — so **Code never appears in the list**. That is normal and does **not** mean desktop access is off.",
      "",
      "**What Grok Code does now**",
      "",
      "On Windows, the mic uses **Windows Speech Recognition** in the extension host (`System.Speech`) when possible — **local**, not the webview. With **Let desktop apps access your microphone** already **On**, that path should work after you **reload the window** and try the mic again.",
      "",
      "If host voice fails:",
      "",
      "1. Confirm **Settings → Privacy & security → Microphone → Let desktop apps access your microphone** is **On**.",
      "2. Install/enable a Windows **speech language** pack if needed (Settings → Time & language → Speech).",
      "3. Test the default microphone in Windows Sound settings.",
      "4. Fully restart VS Code and try again.",
      "",
      "Optional: Command palette → **Grok Code: Open Microphone Settings**.",
    ].join("\n");
  }
  if (process.platform === "darwin") {
    return [
      "### Allow the microphone for Grok Code (macOS)",
      "",
      "1. Open **System Settings → Privacy & Security → Microphone**.",
      "2. Enable **Visual Studio Code** (or **Code** / **Cursor** if that is your host).",
      "3. Fully quit and restart the app, then try the mic again in Grok Code.",
      "",
      "If VS Code is missing from the list, click the mic once in Grok Code first, then check Settings again.",
    ].join("\n");
  }
  return [
    "### Allow the microphone for Grok Code (Linux)",
    "",
    "1. Ensure your desktop session allows the microphone for apps (PipeWire/PulseAudio, flatpak overrides if applicable).",
    "2. If VS Code is installed via **Snap** or **Flatpak**, grant mic permission for that package.",
    "3. Restart VS Code and try the mic again.",
    "",
    "Example (Flatpak): `flatpak override --user --device=all com.visualstudio.code` (adjust app id).",
  ].join("\n");
}

/** Show a modal document with step-by-step mic permission help. */
export async function showMicrophoneHelp(): Promise<void> {
  const doc = await vscode.workspace.openTextDocument({
    content: microphoneHelpMarkdown(),
    language: "markdown",
  });
  await vscode.window.showTextDocument(doc, {
    preview: true,
    viewColumn: vscode.ViewColumn.Beside,
  });
}

/** One-shot modal with Open settings + How to fix. */
export async function promptMicrophonePermissionHelp(): Promise<void> {
  const choice = await vscode.window.showWarningMessage(
    "Grok Code needs microphone access for voice input. Allow the mic for VS Code in system settings, then reload the window.",
    "Open mic settings",
    "How to fix",
    "Dismiss"
  );
  if (choice === "Open mic settings") {
    await openOsMicrophoneSettings();
  } else if (choice === "How to fix") {
    await showMicrophoneHelp();
  }
}
