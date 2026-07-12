import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ChatItem } from "../acp/types";
import { log } from "../log";

function uid(prefix = "hist"): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

/** Match Grok's session group folder naming for a workspace cwd. */
export function encodeSessionCwd(cwd: string): string {
  let p = path.resolve(cwd);
  // Grok stores Windows paths with a lowercase drive letter
  if (/^[A-Z]:/.test(p)) {
    p = p[0].toLowerCase() + p.slice(1);
  }
  return encodeURIComponent(p);
}

export function getGrokHome(): string {
  return process.env.GROK_HOME || path.join(os.homedir(), ".grok");
}

export function resolveSessionDir(
  sessionId: string,
  cwd: string
): string | undefined {
  const home = getGrokHome();
  const encoded = encodeSessionCwd(cwd);
  const direct = path.join(home, "sessions", encoded, sessionId);
  if (fs.existsSync(direct)) return direct;

  // Fallback: search under sessions/*/<sessionId>
  const sessionsRoot = path.join(home, "sessions");
  if (!fs.existsSync(sessionsRoot)) return undefined;
  try {
    for (const group of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!group.isDirectory()) continue;
      const candidate = path.join(sessionsRoot, group.name, sessionId);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch (e) {
    log("resolveSessionDir scan failed", e);
  }
  return undefined;
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!content || typeof content !== "object") return "";
  const c = content as { type?: string; text?: string };
  if (typeof c.text === "string") return c.text;
  return "";
}

/**
 * Replay ACP `updates.jsonl` into UI chat items (user / assistant / thinking / tools).
 */
export function loadTranscriptFromUpdates(filePath: string): ChatItem[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8");
  const lines = raw.split(/\r?\n/).filter((l) => l.trim());

  const items: ChatItem[] = [];
  type Buf =
    | { kind: "user"; text: string }
    | { kind: "assistant"; text: string }
    | { kind: "thinking"; text: string }
    | null;
  let buf: Buf = null;
  const tools = new Map<
    string,
    {
      id: string;
      kind: "tool";
      toolCallId: string;
      title: string;
      toolKind?: string;
      status: string;
      detail?: string;
    }
  >();

  const flush = () => {
    if (!buf) return;
    if (buf.kind === "user" && buf.text.trim()) {
      items.push({ id: uid("user"), kind: "user", text: buf.text });
    } else if (buf.kind === "assistant" && buf.text.trim()) {
      items.push({
        id: uid("asst"),
        kind: "assistant",
        text: buf.text,
        streaming: false,
      });
    } else if (buf.kind === "thinking" && buf.text.trim()) {
      items.push({
        id: uid("think"),
        kind: "thinking",
        text: buf.text,
        streaming: false,
        collapsed: true,
      });
    }
    buf = null;
  };

  for (const line of lines) {
    let row: {
      method?: string;
      params?: { update?: Record<string, unknown> };
    };
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const update = row.params?.update;
    if (!update || typeof update !== "object") continue;
    const kind = String(update.sessionUpdate || "");

    if (kind === "user_message_chunk") {
      if (buf && buf.kind !== "user") flush();
      if (!buf || buf.kind !== "user") buf = { kind: "user", text: "" };
      buf.text += textFromContent(update.content);
      continue;
    }

    if (kind === "agent_message_chunk") {
      if (buf && buf.kind !== "assistant") flush();
      if (!buf || buf.kind !== "assistant")
        buf = { kind: "assistant", text: "" };
      buf.text += textFromContent(update.content);
      continue;
    }

    if (kind === "agent_thought_chunk") {
      if (buf && buf.kind !== "thinking") flush();
      if (!buf || buf.kind !== "thinking")
        buf = { kind: "thinking", text: "" };
      buf.text += textFromContent(update.content);
      continue;
    }

    if (kind === "tool_call") {
      flush();
      const toolCallId = String(update.toolCallId || uid("tool"));
      const title = String(update.title || "Tool");
      const toolKind = update.kind ? String(update.kind) : undefined;
      const status = String(update.status || "pending");
      let detail: string | undefined;
      if (update.rawInput && typeof update.rawInput === "object") {
        try {
          const ri = update.rawInput as Record<string, unknown>;
          detail = String(
            ri.path ||
              ri.target_file ||
              ri.file_path ||
              ri.command ||
              ri.pattern ||
              JSON.stringify(ri).slice(0, 200)
          );
        } catch {
          /* ignore */
        }
      }
      const item = {
        id: uid("tool"),
        kind: "tool" as const,
        toolCallId,
        title,
        toolKind,
        status,
        detail,
      };
      tools.set(toolCallId, item);
      items.push(item);
      continue;
    }

    if (kind === "tool_call_update") {
      flush();
      const toolCallId = String(update.toolCallId || "");
      const existing = tools.get(toolCallId);
      if (existing) {
        if (update.status) existing.status = String(update.status);
        if (update.title) existing.title = String(update.title);
        if (update.kind) existing.toolKind = String(update.kind);
      }
      continue;
    }

    // Unknown update types: end open text buffers so they don't merge incorrectly
    if (
      kind === "available_commands_update" ||
      kind === "usage_update" ||
      kind === "plan"
    ) {
      flush();
    }
  }
  flush();
  return items;
}

/**
 * Fallback: chat_history.jsonl (user/assistant messages; skip system noise).
 */
export function loadTranscriptFromChatHistory(filePath: string): ChatItem[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8");
  const items: ChatItem[] = [];

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row: {
      type?: string;
      content?: unknown;
      synthetic_reason?: string;
    };
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const type = row.type;
    if (type === "system") continue;
    if (row.synthetic_reason) continue;

    if (type === "user") {
      let text = "";
      if (Array.isArray(row.content)) {
        text = row.content
          .map((c) => textFromContent(c))
          .filter(Boolean)
          .join("\n");
      } else {
        text = textFromContent(row.content);
      }
      // Strip huge system-reminder wrappers if present
      text = text
        .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
        .trim();
      if (!text) continue;
      // Prefer user_query tag content when present
      const uq = text.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/i);
      if (uq) text = uq[1].trim();
      if (text) {
        items.push({ id: uid("user"), kind: "user", text });
      }
      continue;
    }

    if (type === "assistant" || type === "model") {
      let text = "";
      if (Array.isArray(row.content)) {
        text = row.content
          .map((c) => textFromContent(c))
          .filter(Boolean)
          .join("\n");
      } else if (typeof row.content === "string") {
        text = row.content;
      } else {
        text = textFromContent(row.content);
      }
      // Skip tool-call-only assistant rows with no text
      if (text.trim()) {
        items.push({
          id: uid("asst"),
          kind: "assistant",
          text: text.trim(),
          streaming: false,
        });
      }
    }
  }
  return items;
}

/**
 * Load scrollable UI transcript for a Grok session id.
 * Prefers updates.jsonl (rich); falls back to chat_history.jsonl.
 */
export function loadSessionTranscript(
  sessionId: string,
  cwd: string
): ChatItem[] {
  const dir = resolveSessionDir(sessionId, cwd);
  if (!dir) {
    log("No session dir for", sessionId, cwd);
    return [];
  }

  const updatesPath = path.join(dir, "updates.jsonl");
  if (fs.existsSync(updatesPath) && fs.statSync(updatesPath).size > 0) {
    try {
      const items = loadTranscriptFromUpdates(updatesPath);
      if (items.length) {
        log("Loaded", items.length, "items from updates.jsonl", sessionId);
        return items;
      }
    } catch (e) {
      log("updates.jsonl parse failed", e);
    }
  }

  const chatPath = path.join(dir, "chat_history.jsonl");
  try {
    const items = loadTranscriptFromChatHistory(chatPath);
    log("Loaded", items.length, "items from chat_history.jsonl", sessionId);
    return items;
  } catch (e) {
    log("chat_history.jsonl parse failed", e);
    return [];
  }
}
