import * as fs from "fs/promises";
import * as path from "path";
import * as vscode from "vscode";
import { getConfig } from "../cli";
import { log } from "../log";

export async function maybeAutosave(filePath?: string): Promise<void> {
  if (!getConfig().get<boolean>("autosave")) return;
  for (const doc of vscode.workspace.textDocuments) {
    if (!doc.isDirty) continue;
    if (filePath && path.normalize(doc.uri.fsPath) !== path.normalize(filePath)) {
      continue;
    }
    try {
      await doc.save();
    } catch (e) {
      log("autosave failed", doc.uri.fsPath, e);
    }
  }
}

export async function handleFsRequest(
  method: string,
  params: unknown
): Promise<unknown> {
  const p = (params || {}) as {
    path?: string;
    uri?: string;
    content?: string;
    text?: string;
    line?: number;
    limit?: number;
  };

  const filePath = normalizePath(p.path || p.uri || "");
  if (!filePath) {
    throw new Error("Missing path");
  }

  if (method === "fs/read_text_file" || method === "fs/readTextFile") {
    await maybeAutosave(filePath);
    const text = await fs.readFile(filePath, "utf8");
    if (p.line !== undefined || p.limit !== undefined) {
      const lines = text.split(/\r?\n/);
      const start = Math.max(0, (p.line || 1) - 1);
      const end = p.limit ? start + p.limit : lines.length;
      return { content: lines.slice(start, end).join("\n") };
    }
    return { content: text };
  }

  if (method === "fs/write_text_file" || method === "fs/writeTextFile") {
    const content = p.content ?? p.text ?? "";
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content, "utf8");
    // Never open/reveal editors for agent writes — review happens inline in Grok chat.
    // If the file is already open and not dirty, VS Code reloads from disk quietly.
    // If dirty, leave the buffer alone (user owns unsaved edits).
    return {};
  }

  throw new Error(`Unsupported fs method: ${method}`);
}

function normalizePath(input: string): string {
  if (!input) return "";
  let p = input;
  if (p.startsWith("file://")) {
    p = vscode.Uri.parse(p).fsPath;
  }
  if (!path.isAbsolute(p)) {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (root) p = path.join(root, p);
  }
  return p;
}
