# Changelog

## 0.2.53

### Stick-to-bottom / new question scroll

- Sending a new question **re-engages follow mode** and jumps to the latest turn (no longer freezes on the previous sticky prompt while new tokens stream off-screen).
- Programmatic scrolls no longer clear stick-to-bottom via late `scroll` events (time-based ignore window).
- `ResizeObserver` keeps the tail in view while content height grows during streaming.
- Removed size containment on `.transcript` (`contain: content` → `layout paint`) which could break `scrollHeight`.

## 0.2.52

### One permission card at a time

- Dock shows only the **oldest** pending Allow card (z-order).
- After allow/reject, the next pending card appears; label shows “N more after this”.

## 0.2.51

### Permission cards docked above the prompt

- Allow/Reject cards render in a **permission dock** above the composer (not inline with tool activity).
- Pending cards are omitted from the scrollable transcript so they stay visible.

## 0.2.50

### Shell / terminal commands work in the IDE

- Implemented ACP `terminal/*` (create, output, wait_for_exit, kill, release).
- Previously the client advertised `terminal: true` but rejected every call with “not implemented,” so shells failed **without** a Manual permission prompt (agent often blamed “permissions”).
- Shell permission cards show the command title more clearly; permission UI uses immediate flush so the card isn’t delayed by stream throttling.

## 0.2.49

### Much less UI flicker while streaming

- Host coalesces session updates (~50ms) instead of pushing every token.
- Webview paints stream updates on `requestAnimationFrame` and **patches only the transcript** (composer shell stays mounted).
- CSS containment on transcript rows to reduce paint thrash.

## 0.2.48

### Final answer below tools

- Close streaming **assistant** (not only thinking) when a tool call starts.
- Post-tool summary is a new message under the tool rows so stick-to-bottom shows it (was appending above tools and scrolling off-screen).

## 0.2.47

### Whisper-only voice

- Voice requires Whisper (API key or CLI). Windows/Web fallbacks removed.
- Mic click without Whisper → opens in-chat Settings.
- Space hold without Whisper → does nothing (normal typing only).

## 0.2.46

### In-chat settings panel

- Gear button (⚙) in the composer opens an inline **Settings** panel above the input.
- Configure speech engine, Whisper provider (Groq / OpenAI / custom), API key, model, hold-to-talk, auto-send.
- Saves to VS Code global settings without using the command palette.

## 0.2.45

### Whisper setup helper

- Command **Grok Code: Voice: Configure Whisper (recommended)**.
- Stopped using `XAI_API_KEY` for Whisper (not a Whisper endpoint).

## 0.2.44

### Hold-to-talk release + less gibberish

- **Space release stops recording** even when DOM re-renders (physical key tracking + 50ms poll).
- Avoid full UI re-render while Space is held (was dropping `keyup`).
- Resample capture to **16 kHz mono** before Windows SAPI (device-default WAVs often produced gibberish).

## 0.2.43

### Mic stop timeout + duplicate buttons

- Recorder stop uses a **flag file** instead of stdin (stdin was unreliable → “Microphone stop timed out”).
- Waits until recording actually starts; min ~400ms capture; 12s stop timeout.
- Voice status actions deduped (one row of buttons).

## 0.2.42

### Keep voice result on screen

- Capture/result status stays visible ~12–15s (was cleared instantly by `ended`).
- **Dismiss** / **Audio details** on the result banner.
- Success line includes a short transcript preview: `Done · heard 1.4s · peak 38% · "…"`.

## 0.2.41

### Hear-anything diagnostics

- After each capture, status shows **duration, size, peak %** (e.g. `Captured: 1.4s · 45 KB · peak 38%`).
- Near-silence is flagged explicitly (`⚠ SILENT`) with Windows mic guidance.
- Distinguishes: no audio vs audio but empty transcript.
- Keeps `%TEMP%\grok-voice-last.wav` for inspection.
- Command: **Grok Code: Voice: Last Capture Diagnostics** + in-UI **Audio details**.

## 0.2.40

### Voice UI phases (fix stuck “Listening + Processing”)

- Explicit phases: `idle` | `recording` | `processing`.
- Processing no longer shows “Listening… speak now” or locks the red mic.
- **Cancel** button + Escape while processing; 25s client watchdog.
- Ignore late host “Recording” events after release (race that re-locked the mic).
- Always send `voiceStop` to the host (no longer gated on a flag).

## 0.2.39

### Unstick voice “Processing audio…”

- Mic unlocks as soon as recording stops (processing no longer holds `listening`).
- Hard timeouts: stop mic ~6s, Windows SAPI ~18–20s, Whisper ~45s.
- Force-kill hung PowerShell/MCI recorder processes.
- Click mic again or **Escape** cancels stuck processing.
- Status `processing` events no longer re-lock the mic button.

## 0.2.38

### Voice capture fix (hold-to-talk actually hears you)

- Hold-to-talk now **always records a WAV**, then transcribes on release (Claude-style).
- Fixes empty results from killing live Windows SAPI mid-`Recognize()`.
- Without Whisper key: transcribe the WAV with **System.Speech offline**.
- Clearer errors for silent/too-short recordings and Bluetooth “Hands-Free” mic issues.
- More reliable MCI recorder (script file + default device format fallback).

## 0.2.37

### Hold-to-talk

- **Hold Space** in the Grok composer (empty prompt) to dictate; release to stop.
- **Ctrl+Space** works even when the prompt already has text.
- Brief warmup (~200ms) so a quick Space tap still types a space.
- **Ctrl+Shift+Space** host shortcut: press to start, press again to stop (VS Code cannot detect key-up for true global hold).
- Escape cancels an in-progress hold/recording.

## 0.2.36

### Preferred higher-quality voice (Whisper)

- **`voice.engine`**: `auto` (default) | `whisper` | `windows` | `web`
- **auto** prefers **Whisper** when an API key or local CLI is configured, then Windows SAPI, then webview.
- Whisper path: record on host (Windows) → transcribe via OpenAI-compatible API or local CLI (better quality than System.Speech).
- Settings: `voice.whisper.apiKey`, `baseUrl`, `model`, `cliPath` (or `OPENAI_API_KEY` / `GROQ_API_KEY`).
- UX: click mic to **start recording**, click again to **stop & transcribe**.

## 0.2.35

### Windows host voice (fixes webview mic denial)

- On Windows, voice input defaults to **local System.Speech** in the extension host — not the webview.
- Explains why **Visual Studio Code is not listed** under Microphone apps (webview was denied before the OS prompt).
- Setting: `grokCode.voice.useHost` (default on for Windows).

## 0.2.34

### Voice mic permission help

- On microphone denied: **Open mic settings** (Windows Privacy → Microphone) and **How to fix** with step-by-step instructions.
- Command palette: **Grok Code: Open Microphone Settings**, **Grok Code: How to Enable Voice Input**.
- Tries `getUserMedia` first so the OS permission prompt can appear when possible.

## 0.2.33

### Voice input

- Microphone button in the composer for speech-to-text (Web Speech API in the webview).
- Toggle listening; interim text streams into the prompt; final phrases append.
- Settings: `grokCode.voice.language` (BCP-47), `grokCode.voice.autoSend` (send after a final phrase).
- Requires microphone permission for VS Code; not available if the host blocks speech recognition.

## 0.2.32

### First-run Grok CLI install

- If the Grok CLI is missing, the extension shows a **modal prompt** to install it via the official xAI installer (`install.ps1` / `install.sh` → `~/.grok/bin`).
- **Install Grok CLI** — downloads and installs with a progress notification; binary is picked up without requiring a full PATH reload when possible.
- **Don't install — remove extension** — uninstalls Grok Code (extension cannot run without the CLI).
- Dismissing the dialog does not uninstall; the prompt returns on the next use.
- Command palette: **Grok Code: Install / Repair Grok CLI**.
- Setting: `grokCode.autoInstallCli` (default `true`).

### Notes

- After CLI install, you may still need `grok login` or `XAI_API_KEY` for authentication.

## 0.2.31

### Session resume scrollback

- Resuming a local or CLI session restores chat history from `~/.grok/sessions` (`updates.jsonl`, fallback `chat_history.jsonl`) so the transcript is scrollable like the TUI.
- History hydrates on tab open, panel restore, and after `session/load`.

## 0.2.30 and earlier

- Editor-tab sessions, sessions sidebar, Plan mode UI, inline permission diffs, smart scroll / sticky prompts, collapsible code blocks, branding, and related UX polish.
