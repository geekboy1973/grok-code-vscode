import * as vscode from "vscode";
import { getConfig } from "../cli";
import { log } from "../log";

/**
 * Keep Grok chat out of the right secondary/auxiliary bar unless the user
 * explicitly wants that UI chrome open.
 */
export async function prepareMainEditorForGrok(): Promise<vscode.ViewColumn> {
  const closeRight = getConfig().get<boolean>("closeSecondarySidebarOnOpen") ?? true;
  if (closeRight) {
    try {
      // VS Code right sidebar (auxiliary bar) — Chat / Claude / old Grok docks
      await vscode.commands.executeCommand("workbench.action.closeAuxiliaryBar");
    } catch (e) {
      log("closeAuxiliaryBar unavailable", e);
    }
  }

  // Prefer a normal editor column, not a side-group quirk
  const activeCol = vscode.window.tabGroups.activeTabGroup?.viewColumn;
  if (typeof activeCol === "number" && activeCol >= 1) {
    return activeCol;
  }
  return vscode.ViewColumn.One;
}

/** Open the left Grok sessions activity view only when requested. */
export async function showSessionsSidebar(): Promise<void> {
  await vscode.commands.executeCommand("workbench.view.extension.grok-code");
}
