# Grok Code for VS Code

**Unofficial** Claude Code–style IDE experience for [xAI Grok Build](https://x.ai).

Not affiliated with or endorsed by xAI. *Grok*, *Grok Build*, and *xAI* are trademarks of xAI.

## What you get

Claude Code–style layout for Grok Build via local **`grok agent stdio`** (ACP):

- **Left activity bar**: session list (+ New session, search, rename, delete)
- **Editor tabs**: each session opens as its own full chat tab (not a side panel dump)
- Streaming answers, thinking blocks, tool rows, permission cards + inline diffs
- Modes: **Manual · Plan · Auto edit · Bypass**
- **Resume** past local and CLI sessions with scrollable history restored from disk
- `@` mentions, rename sessions, xAI-style branding
- **First-run CLI install**: if the Grok CLI is missing, the extension offers to install it for you
- **Voice input**: mic in the composer — prefers **Whisper** (when configured), then Windows speech, then webview

The CLI still owns tools, MCP, memory, and models. This extension is the IDE skin.

## Requirements

1. **VS Code** 1.98+ (or Cursor / compatible)
2. **Grok CLI** — installed automatically on first use if missing, or manually:

```powershell
irm https://x.ai/cli/install.ps1 | iex
grok login
```

```bash
curl -fsSL https://x.ai/cli/install.sh | bash
grok login
```

SuperGrok or X Premium+ (or an xAI API key, depending on your plan).

### Automatic CLI setup (v0.2.32+)

On activate / first agent start, if `grok` is not found:

1. A **modal prompt** asks whether to install the official Grok CLI from xAI.
2. **Install Grok CLI** runs the official installer into `~/.grok/bin` (progress notification).
3. **Don't install — remove extension** uninstalls Grok Code (the extension cannot work without the CLI).
4. Dismissing the dialog does **not** uninstall; you will be prompted again later.

You can also run **Grok Code: Install / Repair Grok CLI** from the Command Palette anytime.

After the binary is installed you may still need **`grok login`** (or `XAI_API_KEY`) once if you have never authenticated.

Setting: `grokCode.autoInstallCli` (default `true`) — when `false`, skips the automatic prompt (manual install command still works).

## Install (local VSIX)

```powershell
cd E:\Git\grok-code-vscode
npm install
npm run build
# or: .\scripts\package-vsix.ps1
code --install-extension .\grok-code-0.2.33.vsix --force
```

Then **Developer: Reload Window**, open a workspace, and press **`Ctrl+;`** (or click **Grok Code** in the status bar).

### Development (F5)

Open this folder in VS Code → **Run and Debug** → **Run Extension**.

## Shortcuts

| Key | Action |
| --- | --- |
| `Ctrl+;` | Open Grok Code |
| `Ctrl+Esc` | Toggle focus composer ↔ editor |
| `Ctrl+Shift+Esc` | Open session in new tab |
| `Alt+K` | Insert `@file#lines` for selection |

## Commands (palette)

| Command | Action |
| --- | --- |
| **Grok Code: Install / Repair Grok CLI** | Run official CLI installer (or update/repair) |
| **Grok Code: Resume Session** | Resume local or CLI sessions |
| **Grok Code: Restart Agent** | Restart the ACP agent process |

## Settings

Search **Grok Code** in Settings:

- `grokCode.cliPath` — override binary path
- `grokCode.autoInstallCli` — prompt to install CLI when missing (default on; declining removes the extension)
- `grokCode.voice.engine` — `auto` | `whisper` | `windows` | `web` (auto prefers Whisper when configured)
- `grokCode.voice.holdToTalk` — hold Space (empty prompt) / Ctrl+Space in composer (default on)
- `grokCode.voice.whisper.apiKey` / `baseUrl` / `model` / `cliPath` — higher-quality STT (or use `OPENAI_API_KEY` / `GROQ_API_KEY`)
- `grokCode.voice.language` — speech language (e.g. `en-US`); empty = OS default
- `grokCode.voice.autoSend` — auto-send after a final voice phrase (default off)
- `grokCode.defaultModel` / `defaultEffort`
- `grokCode.initialPermissionMode`
- `grokCode.openOnStartup`
- `grokCode.useCtrlEnterToSend`
- `grokCode.showThinking`
- `grokCode.includeActiveFileByDefault`

## Architecture (short)

```
Webview UI  ←→  Extension host  ←→  grok agent stdio (ACP / JSON-RPC)
                     │
                     ├─ CLI bootstrap (install if missing)
                     ├─ fs/read|write for the agent
                     ├─ session history from ~/.grok/sessions
                     └─ permission / inline diff mediation
```

## Status

v0.2.x — active development. See [CHANGELOG.md](./CHANGELOG.md).

## License

MIT
