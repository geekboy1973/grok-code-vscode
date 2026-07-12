import * as vscode from "vscode";
import { SessionManager } from "../session/manager";
import { SessionTabs } from "./SessionTabs";
import { getNonce } from "./html";

/**
 * Left activity-bar session list — Claude Code style.
 */
export class SessionsSidebar implements vscode.WebviewViewProvider {
  public static readonly viewType = "grokCode.sessions";
  private view?: vscode.WebviewView;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly sessions: SessionManager,
    private readonly tabs: SessionTabs
  ) {
    sessions.on("sessionsChanged", () => this.render());
    sessions.on("sessionChanged", () => this.render());
    sessions.on("activeChanged", () => this.render());
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _ctx: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.extensionUri, "dist"),
        vscode.Uri.joinPath(this.extensionUri, "media"),
      ],
    };
    this.render();

    webviewView.webview.onDidReceiveMessage(async (msg: {
      type: string;
      id?: string;
      title?: string;
      query?: string;
    }) => {
      try {
        switch (msg.type) {
          case "new":
            await this.tabs.newSessionAndOpen();
            break;
          case "select":
            if (msg.id) {
              await this.tabs.openSession(msg.id);
            }
            break;
          case "rename":
            if (msg.id) {
              const s = this.sessions.getSession(msg.id);
              if (!s) break;
              const title = await vscode.window.showInputBox({
                prompt: "Rename session",
                value: s.title,
              });
              if (title !== undefined && title.trim()) {
                this.sessions.renameSession(msg.id, title.trim());
              }
            }
            break;
          case "delete":
            if (msg.id) {
              const s = this.sessions.getSession(msg.id);
              if (!s) break;
              const ok = await vscode.window.showWarningMessage(
                `Delete session “${s.title}”?`,
                { modal: true },
                "Delete"
              );
              if (ok === "Delete") {
                this.sessions.deleteSession(msg.id);
              }
            }
            break;
          case "ready":
            this.render();
            break;
        }
      } catch (e) {
        void vscode.window.showErrorMessage(
          `Grok Code: ${e instanceof Error ? e.message : String(e)}`
        );
      }
    });
  }

  private render(): void {
    if (!this.view) return;
    const webview = this.view.webview;
    const list = this.sessions.listLocalSessions();
    const active = this.sessions.getActiveLocalId();
    const markUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "grok-icon-192.png")
    );
    const nonce = getNonce();

    const items = list
      .map((s) => {
        const selected = s.id === active ? " selected" : "";
        const statusClass =
          s.status === "working"
            ? "st-work"
            : s.status === "needs_you"
              ? "st-need"
              : s.unread
                ? "st-unread"
                : s.status === "error"
                  ? "st-err"
                  : "st-idle";
        return `<div class="row${selected}" data-id="${esc(s.id)}">
          <button class="main" data-act="select" data-id="${esc(s.id)}" title="${esc(s.title)}">
            <span class="dot ${statusClass}"></span>
            <span class="title">${esc(s.title)}</span>
          </button>
          <div class="row-actions">
            <button class="ico" data-act="rename" data-id="${esc(s.id)}" title="Rename">✎</button>
            <button class="ico" data-act="delete" data-id="${esc(s.id)}" title="Delete">×</button>
          </div>
        </div>`;
      })
      .join("");

    webview.html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;" />
  <style>
    :root {
      --muted: var(--vscode-descriptionForeground);
      --border: var(--vscode-widget-border, rgba(127,127,127,.25));
      --hover: var(--vscode-list-hoverBackground);
      --active: var(--vscode-list-activeSelectionBackground);
      --active-fg: var(--vscode-list-activeSelectionForeground);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 0;
      font-family: var(--vscode-font-family);
      font-size: 13px;
      color: var(--vscode-foreground);
      background: var(--vscode-sideBar-background);
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 14px 14px 10px;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      opacity: 0.85;
    }
    .brand img { width: 16px; height: 16px; opacity: 0.95; }
    .new-btn {
      display: flex;
      align-items: center;
      gap: 8px;
      width: calc(100% - 16px);
      margin: 0 8px 10px;
      padding: 8px 10px;
      border: none;
      border-radius: 6px;
      background: transparent;
      color: inherit;
      font: inherit;
      cursor: pointer;
      text-align: left;
    }
    .new-btn:hover { background: var(--hover); }
    .new-btn .plus {
      width: 18px; height: 18px;
      display: inline-flex; align-items: center; justify-content: center;
      border-radius: 4px;
      background: color-mix(in srgb, var(--vscode-button-background) 25%, transparent);
      font-size: 14px;
    }
    .tabs {
      display: flex;
      gap: 4px;
      padding: 0 10px 8px;
    }
    .tab {
      border: none;
      background: transparent;
      color: var(--muted);
      font: inherit;
      font-size: 12px;
      padding: 4px 10px;
      border-radius: 999px;
      cursor: default;
    }
    .tab.on {
      background: color-mix(in srgb, var(--vscode-badge-background) 50%, transparent);
      color: var(--vscode-foreground);
    }
    .search-wrap { padding: 0 10px 10px; }
    .search {
      width: 100%;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      padding: 6px 10px;
      font: inherit;
      font-size: 12px;
      outline: none;
    }
    .search:focus { border-color: var(--vscode-focusBorder); }
    .empty {
      padding: 16px 14px;
      color: var(--muted);
      font-size: 12px;
    }
    .list { padding: 0 6px 16px; }
    .row {
      display: flex;
      align-items: center;
      border-radius: 6px;
      margin-bottom: 1px;
    }
    .row:hover { background: var(--hover); }
    .row.selected { background: var(--active); color: var(--active-fg); }
    .row.selected .ico { color: var(--active-fg); opacity: 0.85; }
    .main {
      flex: 1;
      min-width: 0;
      display: flex;
      align-items: center;
      gap: 8px;
      border: none;
      background: transparent;
      color: inherit;
      font: inherit;
      text-align: left;
      padding: 7px 6px 7px 8px;
      cursor: pointer;
    }
    .title {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .dot {
      width: 8px; height: 8px;
      border-radius: 50%;
      flex-shrink: 0;
      background: color-mix(in srgb, var(--muted) 50%, transparent);
    }
    .dot.st-work { background: #3b82f6; box-shadow: 0 0 0 2px color-mix(in srgb, #3b82f6 25%, transparent); }
    .dot.st-need { background: #eab308; }
    .dot.st-unread { background: #22c55e; }
    .dot.st-err { background: #ef4444; }
    .row-actions {
      display: none;
      flex-shrink: 0;
      padding-right: 4px;
      gap: 0;
    }
    .row:hover .row-actions,
    .row.selected .row-actions { display: flex; }
    .ico {
      border: none;
      background: transparent;
      color: inherit;
      opacity: 0.65;
      cursor: pointer;
      width: 24px;
      height: 24px;
      border-radius: 4px;
      font-size: 12px;
    }
    .ico:hover { opacity: 1; background: color-mix(in srgb, var(--vscode-foreground) 10%, transparent); }
  </style>
</head>
<body>
  <div class="brand">
    <img src="${markUri}" alt="" />
    <span>Grok Code</span>
  </div>
  <button class="new-btn" id="new"><span class="plus">+</span> New session</button>
  <div class="tabs">
    <span class="tab on">Local</span>
  </div>
  <div class="search-wrap">
    <input class="search" id="search" type="search" placeholder="Search sessions…" />
  </div>
  <div class="list" id="list">
    ${items || '<div class="empty">No sessions yet</div>'}
  </div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const filter = () => {
      const q = (document.getElementById('search').value || '').toLowerCase();
      document.querySelectorAll('.row').forEach(row => {
        const t = (row.querySelector('.title')?.textContent || '').toLowerCase();
        row.style.display = !q || t.includes(q) ? '' : 'none';
      });
    };
    document.getElementById('new')?.addEventListener('click', () => vscode.postMessage({ type: 'new' }));
    document.getElementById('search')?.addEventListener('input', filter);
    document.getElementById('list')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      const id = btn.dataset.id;
      const act = btn.dataset.act;
      if (act === 'select') vscode.postMessage({ type: 'select', id });
      if (act === 'rename') vscode.postMessage({ type: 'rename', id });
      if (act === 'delete') vscode.postMessage({ type: 'delete', id });
    });
  </script>
</body>
</html>`;
  }
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
