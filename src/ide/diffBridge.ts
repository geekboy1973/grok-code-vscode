import * as vscode from "vscode";
import * as path from "path";
import { log } from "../log";
import { getConfig } from "../cli";
export { extractEditPreview } from "./editPreview";

/**
 * Virtual document provider for proposed edits shown in the native diff editor.
 */
export class ProposedEditProvider implements vscode.TextDocumentContentProvider {
  static readonly scheme = "grok-code-proposed";

  private content = new Map<string, string>();
  private readonly _onDidChange = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this._onDidChange.event;

  set(uri: vscode.Uri, text: string): void {
    this.content.set(uri.toString(), text);
    this._onDidChange.fire(uri);
  }

  get(uri: vscode.Uri): string | undefined {
    return this.content.get(uri.toString());
  }

  delete(uri: vscode.Uri): void {
    this.content.delete(uri.toString());
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.content.get(uri.toString()) ?? "";
  }
}

function resolveDiffColumn(): vscode.ViewColumn {
  const col = getConfig().get<string>("diff.viewColumn") || "active";
  switch (col) {
    case "one":
      return vscode.ViewColumn.One;
    case "beside":
      return vscode.ViewColumn.Beside;
    case "active":
    default:
      return vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;
  }
}

/**
 * Stretch the diff editor to use as much horizontal space as VS Code allows.
 * The native `vscode.diff` API has no "full width" flag, so we compose layout commands.
 */
async function applyDiffLayout(): Promise<void> {
  const cfg = getConfig();
  const fullWidth = cfg.get<boolean>("diff.fullWidth") ?? true;
  if (!fullWidth) return;

  // Drop side chrome that steals horizontal space
  try {
    await vscode.commands.executeCommand("workbench.action.closeAuxiliaryBar");
  } catch {
    /* ignore */
  }
  if (cfg.get<boolean>("diff.hidePrimarySidebar") ?? true) {
    try {
      await vscode.commands.executeCommand("workbench.action.closeSidebar");
    } catch {
      /* ignore */
    }
  }
  if (cfg.get<boolean>("diff.hidePanel") ?? false) {
    try {
      await vscode.commands.executeCommand("workbench.action.closePanel");
    } catch {
      /* ignore */
    }
  }

  // Maximize the active editor group (diff tab)
  // Prefer hide-sidebar maximize when available; fall back to group maximize.
  const maximizeCmds = [
    "workbench.action.maximizeEditorHideSidebar",
    "workbench.action.maximizeEditor",
    "workbench.action.toggleMaximizeEditorGroup",
  ];
  for (const cmd of maximizeCmds) {
    try {
      await vscode.commands.executeCommand(cmd);
      break;
    } catch {
      /* try next */
    }
  }
}

/** Demo / smoke-test: open a sample diff using the same layout as real proposals. */
export async function openDemoDiff(provider: ProposedEditProvider): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const samplePath = folder
    ? path.join(folder, ".grok-code-diff-demo.txt")
    : path.join(
        process.env.TEMP || process.env.TMP || ".",
        "grok-code-diff-demo.txt"
      );

  const oldText = [
    "Grok Code — diff layout demo",
    "",
    "This is the CURRENT side (left).",
    "The right side is the proposed change.",
    "",
    "function greet() {",
    '  return "hello";',
    "}",
    "",
  ].join("\n");

  const newText = [
    "Grok Code — diff layout demo",
    "",
    "This is the CURRENT side (left).",
    "The right side is the proposed change.",
    "",
    "function greet(name: string) {",
    "  return `hello, ${name}`;",
    "}",
    "",
    "// Full-width layout is controlled by grokCode.diff.* settings.",
    "",
  ].join("\n");

  await openNativeDiff(provider, samplePath, newText, oldText);
}

export async function openNativeDiff(
  provider: ProposedEditProvider,
  filePath: string,
  newText: string,
  oldText?: string
): Promise<void> {
  try {
    const abs = path.isAbsolute(filePath)
      ? filePath
      : path.join(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || "", filePath);

    const fileUri = vscode.Uri.file(abs);
    const proposedUri = vscode.Uri.parse(
      `${ProposedEditProvider.scheme}:proposed/${encodeURIComponent(abs)}?t=${Date.now()}`
    );
    provider.set(proposedUri, newText);

    // Left side: prefer explicit oldText (demo / captured baseline).
    // Only fall back to on-disk file when oldText was not provided.
    let leftUri: vscode.Uri;
    if (oldText !== undefined) {
      leftUri = vscode.Uri.parse(
        `${ProposedEditProvider.scheme}:current/${encodeURIComponent(abs)}?t=${Date.now()}`
      );
      provider.set(leftUri, oldText);
    } else {
      try {
        await vscode.workspace.fs.stat(fileUri);
        leftUri = fileUri;
      } catch {
        leftUri = vscode.Uri.parse(
          `${ProposedEditProvider.scheme}:empty/${encodeURIComponent(path.basename(abs))}?t=${Date.now()}`
        );
        provider.set(leftUri, "");
      }
    }

    const title = `${path.basename(abs)} (Grok proposal)`;
    const viewColumn = resolveDiffColumn();
    const preview = getConfig().get<boolean>("diff.previewTab") ?? false;

    // 4th arg: TextDocumentShowOptions (viewColumn, preview, preserveFocus, …)
    await vscode.commands.executeCommand(
      "vscode.diff",
      leftUri,
      proposedUri,
      title,
      {
        viewColumn,
        preview,
        preserveFocus: false,
      }
    );

    // Give the workbench a tick to activate the diff tab, then stretch layout
    await new Promise((r) => setTimeout(r, 50));
    await applyDiffLayout();
  } catch (e) {
    log("openNativeDiff failed", e);
    void vscode.window.showErrorMessage(`Could not open diff: ${e}`);
  }
}
