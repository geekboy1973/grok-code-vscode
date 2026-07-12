import * as path from "path";
import * as vscode from "vscode";
import { getConfig } from "../cli";
import { ContentBlock } from "../acp/types";

export interface EditorContext {
  filePath?: string;
  relativePath?: string;
  selectionText?: string;
  selectionRange?: { startLine: number; endLine: number };
  languageId?: string;
}

export function getEditorContext(): EditorContext {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.uri.scheme !== "file") {
    return {};
  }
  const doc = editor.document;
  const filePath = doc.uri.fsPath;
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const relativePath = root
    ? path.relative(root, filePath).replace(/\\/g, "/")
    : path.basename(filePath);

  const sel = editor.selection;
  let selectionText: string | undefined;
  let selectionRange: { startLine: number; endLine: number } | undefined;
  if (!sel.isEmpty) {
    selectionText = doc.getText(sel);
    selectionRange = {
      startLine: sel.start.line + 1,
      endLine: sel.end.line + 1,
    };
  }

  return {
    filePath,
    relativePath,
    selectionText,
    selectionRange,
    languageId: doc.languageId,
  };
}

export function formatMention(ctx: EditorContext): string {
  if (!ctx.relativePath && !ctx.filePath) return "";
  const file = ctx.relativePath || ctx.filePath || "";
  if (ctx.selectionRange) {
    return `@${file}#${ctx.selectionRange.startLine}-${ctx.selectionRange.endLine}`;
  }
  return `@${file}`;
}

export function buildPromptBlocks(
  userText: string,
  options: {
    includeActiveFile?: boolean;
    includeSelection?: boolean;
    extraPaths?: string[];
  } = {}
): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  const cfg = getConfig();
  const includeActive =
    options.includeActiveFile ??
    cfg.get<boolean>("includeActiveFileByDefault") ??
    true;
  const includeSelection = options.includeSelection ?? true;

  const ctx = getEditorContext();
  let text = userText;

  // Prefix implicit context hints (CLI resolves @paths)
  const prefixes: string[] = [];
  if (includeActive && ctx.relativePath) {
    if (includeSelection && ctx.selectionRange) {
      prefixes.push(formatMention(ctx));
    } else if (!userText.includes(`@${ctx.relativePath}`)) {
      prefixes.push(`@${ctx.relativePath}`);
    }
  }
  for (const p of options.extraPaths || []) {
    if (p && !text.includes(`@${p}`)) prefixes.push(`@${p}`);
  }

  if (prefixes.length) {
    text = `${prefixes.join(" ")}\n\n${text}`;
  }

  blocks.push({ type: "text", text });

  // Embed selection as resource for precision when present
  if (includeSelection && ctx.selectionText && ctx.filePath) {
    blocks.push({
      type: "resource",
      resource: {
        uri: vscode.Uri.file(ctx.filePath).toString(),
        mimeType: "text/plain",
        text: ctx.selectionText,
      },
    });
  }

  return blocks;
}

export async function fuzzyFindFiles(
  query: string,
  maxResults = 40
): Promise<string[]> {
  const root = vscode.workspace.workspaceFolders?.[0];
  if (!root) return [];

  const respectGitIgnore = getConfig().get<boolean>("respectGitIgnore") ?? true;
  const pattern = query
    ? `**/*${query.replace(/[\\*{}()[\]?]/g, "")}*`
    : "**/*";

  const exclude = respectGitIgnore
    ? "**/{node_modules,dist,build,.git,out,coverage,.next}/**"
    : null;

  const uris = await vscode.workspace.findFiles(
    pattern,
    exclude,
    maxResults
  );

  return uris.map((u) =>
    path.relative(root.uri.fsPath, u.fsPath).replace(/\\/g, "/")
  );
}
