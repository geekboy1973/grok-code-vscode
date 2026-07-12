import * as vscode from "vscode";

let channel: vscode.OutputChannel | undefined;

export function getLog(): vscode.OutputChannel {
  if (!channel) {
    channel = vscode.window.createOutputChannel("Grok Code");
  }
  return channel;
}

export function log(...args: unknown[]): void {
  const line = args
    .map((a) => {
      if (typeof a === "string") return a;
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    })
    .join(" ");
  const ts = new Date().toISOString().slice(11, 23);
  getLog().appendLine(`[${ts}] ${line}`);
}

export function showLogs(): void {
  getLog().show(true);
}
