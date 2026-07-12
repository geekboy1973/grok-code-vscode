import { EventEmitter } from "events";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { AcpClient } from "../acp/client";
import {
  ChatItem,
  ContentBlock,
  PermissionMode,
  PermissionRequest,
  SessionState,
  SessionUpdate,
  UsageState,
} from "../acp/types";
import { openNativeDiff, ProposedEditProvider } from "../ide/diffBridge";
import { extractEditPreview } from "../ide/editPreview";
import { handleFsRequest } from "../ide/fsHandlers";
import {
  disposeAllTerminals,
  handleTerminalRequest,
} from "../ide/terminalHandlers";
import { getConfig, getWorkspaceCwd } from "../cli";
import { ensureGrokCliReady } from "../cliBootstrap";
import { log } from "../log";
import { JsonRpcId } from "../acp/types";
import { loadSessionTranscript } from "./historyLoader";

function uid(prefix = "id"): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

interface PersistedSession {
  id: string;
  title: string;
  sessionId?: string;
  mode: PermissionMode;
  model?: string;
  effort?: string;
  createdAt: number;
  updatedAt: number;
}

const STORAGE_SESSIONS = "grokCode.sessions.v1";
const STORAGE_LAST = "grokCode.lastSessionId.v1";

export class SessionManager extends EventEmitter {
  readonly client = new AcpClient();
  private sessions = new Map<string, SessionState>();
  private activeLocalId: string | null = null;
  private starting = false;
  private ready = false;
  private agentCaps: unknown;
  private pendingPermissions = new Map<
    string,
    {
      rpcId: JsonRpcId;
      localId: string;
      options?: Array<{ optionId: string; name: string; kind?: string }>;
      preview?: { path?: string; oldText?: string; newText?: string };
    }
  >();
  private allowAlways = new Set<string>();
  readonly proposedEdits = new ProposedEditProvider();

  constructor(private readonly context: vscode.ExtensionContext) {
    super();
    this.wireClient();
    this.hydrateFromStorage();
  }

  private storage() {
    return this.context.workspaceState;
  }

  private hydrateFromStorage(): void {
    const saved =
      this.storage().get<PersistedSession[]>(STORAGE_SESSIONS) || [];
    for (const p of saved) {
      const state: SessionState = {
        id: p.id,
        title: p.title || "New session",
        sessionId: p.sessionId,
        items: [],
        status: "idle",
        unread: false,
        mode: p.mode || "manual",
        model: p.model,
        effort: p.effort,
        planApproved: (p.mode || "manual") !== "plan",
        createdAt: p.createdAt || Date.now(),
        updatedAt: p.updatedAt || Date.now(),
      };
      this.sessions.set(state.id, state);
    }
    const last = this.storage().get<string>(STORAGE_LAST);
    if (last && this.sessions.has(last)) {
      this.activeLocalId = last;
    } else if (this.sessions.size) {
      this.activeLocalId = this.listLocalSessions()[0]?.id ?? null;
    }
  }

  private persist(): void {
    const list: PersistedSession[] = this.listLocalSessions().map((s) => ({
      id: s.id,
      title: s.title,
      sessionId: s.sessionId,
      mode: s.mode,
      model: s.model,
      effort: s.effort,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    }));
    void this.storage().update(STORAGE_SESSIONS, list);
    void this.storage().update(STORAGE_LAST, this.activeLocalId);
  }

  getLastSessionId(): string | null {
    return (
      this.storage().get<string>(STORAGE_LAST) ||
      this.activeLocalId ||
      this.listLocalSessions()[0]?.id ||
      null
    );
  }

  get isReady(): boolean {
    return this.ready && this.client.isRunning;
  }

  get activeSession(): SessionState | undefined {
    return this.activeLocalId
      ? this.sessions.get(this.activeLocalId)
      : undefined;
  }

  getActiveLocalId(): string | null {
    return this.activeLocalId;
  }

  listLocalSessions(): SessionState[] {
    return [...this.sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getSession(localId: string): SessionState | undefined {
    return this.sessions.get(localId);
  }

  private wireClient(): void {
    this.client.on("sessionUpdate", (sessionId: string, update: SessionUpdate) => {
      this.onSessionUpdate(sessionId, update);
    });

    this.client.on("permissionRequest", (id: JsonRpcId, params: PermissionRequest) => {
      void this.onPermission(id, params);
    });

    this.client.on("agentRequest", (id: JsonRpcId, method: string, params: unknown) => {
      void this.onAgentRequest(id, method, params);
    });

    this.client.on("exit", () => {
      this.ready = false;
      const s = this.activeSession;
      if (s) {
        s.status = "error";
        this.pushItem(s, {
          id: uid("sys"),
          kind: "error",
          text: "Grok agent process exited. Use Restart Agent to reconnect.",
        });
        this.emitChange(s);
      }
      this.emit("status", { ready: false });
    });

    this.client.on("error", (err: Error) => {
      log("Client error", err.message);
      this.emit("error", err);
    });
  }

  async ensureStarted(): Promise<void> {
    if (this.ready && this.client.isRunning) return;
    if (this.starting) {
      await new Promise<void>((resolve) => {
        const t = setInterval(() => {
          if (!this.starting) {
            clearInterval(t);
            resolve();
          }
        }, 50);
      });
      return;
    }
    this.starting = true;
    try {
      const cliOk = await ensureGrokCliReady(this.context);
      if (!cliOk) {
        throw new Error(
          "Grok CLI is not available. Install it or reinstall the Grok Code extension."
        );
      }
      this.agentCaps = await this.client.start();
      this.ready = true;
      this.emit("status", { ready: true, caps: this.agentCaps });
    } finally {
      this.starting = false;
    }
  }

  async restart(): Promise<void> {
    await this.client.stop();
    this.ready = false;
    await this.ensureStarted();
    // Rebind active session
    const active = this.activeSession;
    if (active) {
      active.status = "starting";
      this.emitChange(active);
      const { sessionId } = await this.client.newSession();
      active.sessionId = sessionId;
      active.status = "idle";
      this.pushItem(active, {
        id: uid("sys"),
        kind: "system",
        text: "Agent restarted. New session created (history not transferred).",
      });
      this.emitChange(active);
    }
  }

  /**
   * Create local session state immediately (no agent spawn).
   * Call ensureLiveSession later to bind ACP — keeps UI opening fast.
   */
  createLocalSession(title?: string): SessionState {
    const mode =
      (getConfig().get<PermissionMode>("initialPermissionMode") as PermissionMode) ||
      "manual";
    const localId = uid("local");
    const state: SessionState = {
      id: localId,
      title: title || "New session",
      items: [],
      status: "starting",
      unread: false,
      mode,
      model: getConfig().get<string>("defaultModel") || undefined,
      effort: getConfig().get<string>("defaultEffort") || undefined,
      planApproved: mode !== "plan",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.sessions.set(localId, state);
    this.activeLocalId = localId;
    this.emitChange(state);
    this.persist();
    this.emit("sessionsChanged");
    return state;
  }

  async createSession(title?: string): Promise<SessionState> {
    const state = this.createLocalSession(title);
    await this.ensureLiveSession(state.id);
    if (state.mode === "plan" && !state.items.some((i) => i.kind === "system")) {
      this.pushItem(state, {
        id: uid("sys"),
        kind: "system",
        text: "Plan mode: Grok will outline a plan first. Writes and shell commands stay blocked until you approve.",
      });
      this.emitChange(state);
    }
    return state;
  }

  /** True when the UI already has real conversation content (not just system banners). */
  private hasUserFacingTranscript(s: SessionState): boolean {
    return s.items.some(
      (i) =>
        i.kind === "user" ||
        i.kind === "assistant" ||
        i.kind === "thinking" ||
        i.kind === "tool" ||
        i.kind === "permission" ||
        i.kind === "plan"
    );
  }

  /**
   * Replay disk transcript (updates.jsonl / chat_history.jsonl) into session items
   * so resumed chats are scrollable like the TUI. No-op when items already present
   * unless `force` is true.
   */
  hydrateTranscript(
    s: SessionState,
    agentSessionId?: string,
    force = false
  ): boolean {
    const sid = agentSessionId || s.sessionId;
    if (!sid) return false;
    if (!force && this.hasUserFacingTranscript(s)) return false;
    try {
      const items = loadSessionTranscript(sid, getWorkspaceCwd());
      if (!items.length) {
        log("hydrateTranscript: no items for", sid);
        return false;
      }
      s.items = items;
      s.updatedAt = Date.now();
      // Prefer a title from first user message when still generic
      if (
        (!s.title || s.title === "New session" || s.title === "Resumed session") &&
        items.some((i) => i.kind === "user")
      ) {
        const firstUser = items.find((i) => i.kind === "user");
        if (firstUser && firstUser.kind === "user" && firstUser.text.trim()) {
          const t = firstUser.text.trim();
          s.title = t.slice(0, 48) + (t.length > 48 ? "…" : "");
        }
      }
      this.emitChange(s);
      log("hydrateTranscript: restored", items.length, "items for", sid);
      return true;
    } catch (e) {
      log("hydrateTranscript failed", e);
      return false;
    }
  }

  /**
   * Bind a CLI / remote agent session id to a new local tab shell and load
   * scrollback from disk. Agent process binding happens via ensureLiveSession.
   */
  prepareResumeFromAgent(
    agentSessionId: string,
    title?: string
  ): SessionState {
    const state = this.createLocalSession(title || "Resumed session");
    state.sessionId = agentSessionId;
    this.hydrateTranscript(state, agentSessionId, true);
    this.persist();
    this.emit("sessionsChanged");
    return state;
  }

  /**
   * Ensure a restored (persisted) session has a live ACP sessionId.
   * Prefers loading the previous agent session when possible.
   * Also hydrates UI transcript from ~/.grok/sessions when empty.
   */
  async ensureLiveSession(localId: string): Promise<SessionState> {
    await this.ensureStarted();
    let s = this.sessions.get(localId);
    if (!s) {
      return this.createSession();
    }
    // Paint scrollback ASAP (before / even if agent load is slow)
    if (s.sessionId) {
      this.hydrateTranscript(s, s.sessionId);
    }
    if (s.sessionId && s.status !== "error") {
      // Already has an agent session id — try load to resume agent state
      try {
        s.status = "starting";
        this.emitChange(s);
        await this.client.loadSession(s.sessionId, getWorkspaceCwd());
        // Second chance if first hydrate ran before files were ready
        this.hydrateTranscript(s, s.sessionId);
        s.status = "idle";
        this.emitChange(s);
        this.persist();
        return s;
      } catch (e) {
        log("session/load failed, creating new agent session", e);
        s.sessionId = undefined;
      }
    }
    try {
      s.status = "starting";
      this.emitChange(s);
      const { sessionId } = await this.client.newSession(getWorkspaceCwd());
      s.sessionId = sessionId;
      s.status = "idle";
      this.emitChange(s);
      this.persist();
    } catch (e) {
      s.status = "error";
      this.pushItem(s, {
        id: uid("err"),
        kind: "error",
        text: e instanceof Error ? e.message : String(e),
      });
      this.emitChange(s);
      throw e;
    }
    return s;
  }

  async setActive(localId: string): Promise<void> {
    const s = this.sessions.get(localId);
    if (!s) return;
    this.activeLocalId = localId;
    s.unread = false;
    s.updatedAt = Date.now();
    this.emitChange(s);
    this.emit("activeChanged", localId);
    this.persist();
  }

  setMode(localId: string, mode: PermissionMode): void {
    const s = this.sessions.get(localId);
    if (!s) return;
    s.mode = mode;
    if (mode === "plan") {
      s.planApproved = false;
    } else {
      s.planApproved = true;
    }
    if (mode === "bypass") {
      // Note: bypass for already-running agent is soft (client auto-approves)
    }
    this.emitChange(s);
  }

  setEffort(localId: string, effort: string): void {
    const s = this.sessions.get(localId);
    if (!s) return;
    s.effort = effort;
    s.updatedAt = Date.now();
    this.emitChange(s);
  }

  renameSession(localId: string, title: string): void {
    const s = this.sessions.get(localId);
    if (!s) return;
    const t = title.trim();
    if (!t) return;
    s.title = t;
    s.updatedAt = Date.now();
    this.emitChange(s);
    this.emit("sessionsChanged");
    this.persist();
  }

  deleteSession(localId: string): void {
    const s = this.sessions.get(localId);
    if (!s) return;
    this.sessions.delete(localId);
    if (this.activeLocalId === localId) {
      const next = this.listLocalSessions()[0];
      this.activeLocalId = next?.id ?? null;
    }
    this.emit("sessionDeleted", localId);
    this.emit("sessionsChanged");
    this.emit("activeChanged", this.activeLocalId);
    this.persist();
  }

  async sendPrompt(localId: string, text: string, blocks?: ContentBlock[]): Promise<void> {
    const s = this.sessions.get(localId);
    if (!s?.sessionId) {
      throw new Error("Session not ready");
    }
    if (s.status === "working") {
      throw new Error("Already working — stop the current turn first");
    }

    const trimmed = text.trim();
    if (!trimmed && !blocks?.length) return;

    // Auto-title from first user message
    if (s.items.filter((i) => i.kind === "user").length === 0) {
      s.title = trimmed.slice(0, 48) + (trimmed.length > 48 ? "…" : "");
    }

    this.pushItem(s, {
      id: uid("user"),
      kind: "user",
      text: trimmed,
    });
    s.status = "working";
    s.updatedAt = Date.now();
    this.emitChange(s);

    const promptBlocks = blocks || [{ type: "text" as const, text: trimmed }];

    try {
      const result = await this.client.prompt(s.sessionId, promptBlocks);
      // finalize streaming items
      for (const item of s.items) {
        if (item.kind === "assistant" || item.kind === "thinking") {
          item.streaming = false;
        }
      }
      if (result.stopReason === "cancelled") {
        this.pushItem(s, {
          id: uid("sys"),
          kind: "system",
          text: "Cancelled.",
        });
      }
      s.status = "idle";
      if (this.activeLocalId !== localId) {
        s.unread = true;
      }
      s.updatedAt = Date.now();
      this.emitChange(s);
      this.emit("sessionsChanged");
    } catch (e) {
      for (const item of s.items) {
        if (item.kind === "assistant" || item.kind === "thinking") {
          item.streaming = false;
        }
      }
      s.status = "error";
      this.pushItem(s, {
        id: uid("err"),
        kind: "error",
        text: e instanceof Error ? e.message : String(e),
      });
      this.emitChange(s);
    }
  }

  cancel(localId: string): void {
    const s = this.sessions.get(localId);
    if (!s?.sessionId) return;
    this.client.cancel(s.sessionId);
  }

  async resolvePermission(
    requestId: string,
    action: "allow" | "allowAlways" | "reject"
  ): Promise<void> {
    const pending = this.pendingPermissions.get(requestId);

    // Find the session + card (real agent request OR demo card with no RPC)
    let s =
      (pending && this.sessions.get(pending.localId)) ||
      [...this.sessions.values()].find((sess) =>
        sess.items.some(
          (i) => i.kind === "permission" && i.requestId === requestId
        )
      );

    if (s) {
      const card = s.items.find(
        (i) => i.kind === "permission" && i.requestId === requestId
      );
      if (card && card.kind === "permission") {
        card.resolved = action === "reject" ? "reject" : action;
      }
      if (s.status === "needs_you") {
        // Demo has no follow-up agent turn — go idle. Real agent keeps working.
        s.status = pending ? "working" : "idle";
      }
      if (action === "allowAlways") {
        this.allowAlways.add(s.id);
      }
      if (!pending) {
        // Demo-only: surface what would happen
        this.pushItem(s, {
          id: uid("sys"),
          kind: "system",
          text:
            action === "reject"
              ? "Demo: Reject — no file write (layout test only)."
              : action === "allowAlways"
                ? "Demo: Allow always — would auto-approve later edits this session."
                : "Demo: Allow once — would write the proposed file once.",
        });
      }
      this.emitChange(s);
    }

    if (!pending) {
      // No live agent permission request (e.g. Preview Diff Layout demo)
      return;
    }

    this.pendingPermissions.delete(requestId);

    if (action === "reject") {
      this.client.respondPermission(pending.rpcId, { outcome: "cancelled" });
      return;
    }

    const options = pending.options || [];
    const pickByKind = (kind: string) =>
      options.find((o) => (o.kind || "").toLowerCase() === kind)?.optionId;
    const pickById = (...ids: string[]) =>
      options.find((o) => ids.includes(o.optionId))?.optionId;

    let optionId: string | undefined;
    if (action === "allowAlways") {
      optionId =
        pickByKind("allow_always") ||
        pickById("allow_always", "allow-always", "allowAlways") ||
        pickByKind("allow_once") ||
        pickById("allow_once", "allow-once", "allow");
    } else {
      optionId =
        pickByKind("allow_once") ||
        pickById("allow_once", "allow-once", "allow") ||
        options[0]?.optionId;
    }

    this.client.respondPermission(pending.rpcId, {
      outcome: "selected",
      optionId: optionId || "allow-once",
    });
  }

  async openDiffForPermission(requestId: string): Promise<void> {
    // Prefer the permission card (includes demo oldText/newText)
    for (const s of this.sessions.values()) {
      const card = s.items.find(
        (i) => i.kind === "permission" && i.requestId === requestId
      );
      if (card && card.kind === "permission") {
        const newText = card.newText ?? card.summary;
        if (newText === undefined && !card.path) continue;
        await openNativeDiff(
          this.proposedEdits,
          card.path || "untitled-proposal",
          newText ?? "",
          card.oldText // must pass through — was previously dropped (empty left pane)
        );
        return;
      }
    }
    const pending = this.pendingPermissions.get(requestId);
    if (pending?.preview?.path && pending.preview.newText !== undefined) {
      await openNativeDiff(
        this.proposedEdits,
        pending.preview.path,
        pending.preview.newText,
        pending.preview.oldText
      );
    }
  }

  approvePlan(localId: string, approved: boolean): void {
    const s = this.sessions.get(localId);
    if (!s) return;
    s.planApproved = approved;
    const plan = [...s.items].reverse().find((i) => i.kind === "plan");
    if (plan && plan.kind === "plan") {
      plan.approved = approved;
    }
    this.pushItem(s, {
      id: uid("sys"),
      kind: "system",
      text: approved
        ? "Plan approved. Grok may proceed with edits and commands."
        : "Plan rejected. Tell Grok what to change.",
    });
    this.emitChange(s);
  }

  private findSessionByAgentId(sessionId: string): SessionState | undefined {
    if (!sessionId) return this.activeSession;
    for (const s of this.sessions.values()) {
      if (s.sessionId === sessionId) return s;
    }
    return this.activeSession;
  }

  private onSessionUpdate(sessionId: string, update: SessionUpdate): void {
    const s = this.findSessionByAgentId(sessionId);
    if (!s) return;

    const kind = update.sessionUpdate;

    if (kind === "agent_message_chunk") {
      const text = update.content?.text || "";
      let last = [...s.items].reverse().find((i) => i.kind === "assistant" && i.streaming);
      if (!last) {
        last = {
          id: uid("asst"),
          kind: "assistant",
          text: "",
          streaming: true,
        };
        s.items.push(last);
      }
      if (last.kind === "assistant") {
        last.text += text;
      }
      s.updatedAt = Date.now();
      this.emitChange(s); // throttled while streaming
      return;
    }

    if (kind === "agent_thought_chunk") {
      const text = update.content?.text || "";
      let last = [...s.items].reverse().find((i) => i.kind === "thinking" && i.streaming);
      if (!last) {
        last = {
          id: uid("think"),
          kind: "thinking",
          text: "",
          streaming: true,
          collapsed: true,
        };
        s.items.push(last);
      }
      if (last.kind === "thinking") {
        last.text += text;
      }
      s.updatedAt = Date.now();
      this.emitChange(s); // throttled
      return;
    }

    if (kind === "tool_call") {
      // End any open streaming text/thinking so post-tool assistant text becomes a
      // NEW bubble BELOW the tools (otherwise summary appends above and scrolls away).
      for (const item of s.items) {
        if (
          (item.kind === "thinking" || item.kind === "assistant") &&
          item.streaming
        ) {
          item.streaming = false;
        }
      }
      const toolCallId = update.toolCallId;
      s.items.push({
        id: uid("tool"),
        kind: "tool",
        toolCallId,
        title: update.title || "Tool",
        toolKind: update.kind,
        status: update.status || "pending",
        detail: summarizeToolInput(update.rawInput),
      });
      s.updatedAt = Date.now();
      this.emitChange(s);
      return;
    }

    if (kind === "tool_call_update") {
      const tool = s.items.find(
        (i) => i.kind === "tool" && i.toolCallId === update.toolCallId
      );
      if (tool && tool.kind === "tool") {
        if (update.status) tool.status = update.status;
        if (update.title) tool.title = update.title;
        if (update.kind) tool.toolKind = update.kind;
        const detail = summarizeToolInput(update.rawInput) || summarizeToolContent(update.content);
        if (detail) tool.detail = detail;
      }
      s.updatedAt = Date.now();
      this.emitChange(s);
      return;
    }

    if (kind === "plan") {
      for (const item of s.items) {
        if (
          (item.kind === "thinking" || item.kind === "assistant") &&
          item.streaming
        ) {
          item.streaming = false;
        }
      }
      s.items.push({
        id: uid("plan"),
        kind: "plan",
        entries: update.entries || [],
        approved: null,
      });
      s.updatedAt = Date.now();
      this.emitChange(s);
      return;
    }

    if (kind === "usage_update") {
      s.usage = {
        used: update.used,
        size: update.size,
        cost: update.cost,
      };
      this.emitChange(s);
      return;
    }

    log("Unhandled session update", kind);
  }

  private async onPermission(id: JsonRpcId, params: PermissionRequest): Promise<void> {
    const sessionId = params.sessionId;
    const s = this.findSessionByAgentId(sessionId);
    if (!s) {
      this.client.respondPermission(id, { outcome: "cancelled" });
      return;
    }

    const tool = params.toolCall || {
      toolCallId: params.toolCallId,
      title: params.title,
      kind: params.kind,
      rawInput: params.rawInput,
    };

    const kind = (tool.kind || "").toLowerCase();
    const isEdit =
      kind.includes("edit") ||
      kind.includes("write") ||
      kind.includes("delete");
    const isShell =
      kind.includes("execute") ||
      kind.includes("shell") ||
      kind.includes("terminal") ||
      kind.includes("bash");

    // Plan gate
    if (s.mode === "plan" && !s.planApproved && (isEdit || isShell)) {
      this.client.respondPermission(id, { outcome: "cancelled" });
      this.pushItem(s, {
        id: uid("sys"),
        kind: "system",
        text: `Blocked in Plan mode: ${tool.title || kind || "action"}. Approve the plan to continue.`,
      });
      this.emitChange(s);
      return;
    }

    // Auto modes
    if (s.mode === "bypass" || this.allowAlways.has(s.id)) {
      this.client.respondPermission(id, {
        outcome: "selected",
        optionId: "allow-once",
      });
      return;
    }
    if (s.mode === "autoEdit" && isEdit && !isShell) {
      this.client.respondPermission(id, {
        outcome: "selected",
        optionId: "allow-once",
      });
      return;
    }

    const preview = extractEditPreview(tool.rawInput, tool.content);
    const requestId = uid("perm");
    this.pendingPermissions.set(requestId, {
      rpcId: id,
      localId: s.id,
      options: params.options,
      preview,
    });

    let summary = preview.newText;
    if (!summary && tool.rawInput) {
      try {
        summary = JSON.stringify(tool.rawInput, null, 2).slice(0, 4000);
      } catch {
        summary = String(tool.rawInput);
      }
    }

    // Prefer disk contents for left side of inline diff when agent omitted oldText
    let oldText = preview.oldText;
    const editPath = preview.path || tool.locations?.[0]?.path;
    if (oldText === undefined && editPath && preview.newText !== undefined) {
      try {
        const abs = path.isAbsolute(editPath)
          ? editPath
          : path.join(getWorkspaceCwd(), editPath);
        oldText = await fs.promises.readFile(abs, "utf8");
      } catch {
        oldText = "";
      }
    }

    // Shell: surface the command clearly (no file diff)
    let title = tool.title || "Permission required";
    if (isShell && !preview.newText) {
      const cmd =
        typeof tool.rawInput === "object" && tool.rawInput
          ? String(
              (tool.rawInput as Record<string, unknown>).command ||
                (tool.rawInput as Record<string, unknown>).cmd ||
                title
            )
          : title;
      title = `Run command: ${cmd}`.slice(0, 200);
    }

    this.pushItem(s, {
      id: uid("perm"),
      kind: "permission",
      requestId,
      title,
      toolKind: tool.kind || (isShell ? "execute" : undefined),
      path: editPath,
      summary: summary?.slice(0, 8000),
      newText: preview.newText?.slice(0, 200_000),
      oldText: oldText?.slice(0, 200_000),
    });
    s.status = "needs_you";
    if (this.activeLocalId !== s.id) s.unread = true;
    this.emitChange(s, { immediate: true });
    this.emit("sessionsChanged");

    // Never auto-open native editor tabs for proposals — inline chat diffs only.
    // User can still click "Open in VS Code" on the permission card.
  }

  /** Inject a sample permission card with inline diff for layout testing. */
  injectDemoPermission(localId?: string): void {
    const s = (localId && this.sessions.get(localId)) || this.activeSession;
    if (!s) {
      throw new Error("No active session — open Grok Code first");
    }
    const requestId = uid("demo");
    const oldText = [
      "export function greet() {",
      '  return "hello";',
      "}",
      "",
    ].join("\n");
    const newText = [
      "export function greet(name: string) {",
      "  return `hello, ${name}`;",
      "}",
      "",
      "export function farewell(name: string) {",
      "  return `bye, ${name}`;",
      "}",
      "",
    ].join("\n");
    this.pushItem(s, {
      id: uid("perm"),
      kind: "permission",
      requestId,
      title: "Edit file (demo)",
      toolKind: "edit",
      path: "src/demo/greet.ts",
      summary: newText,
      oldText,
      newText,
    });
    s.status = "needs_you";
    this.emitChange(s);
    this.emit("sessionsChanged");
  }

  private async onAgentRequest(
    id: JsonRpcId,
    method: string,
    params: unknown
  ): Promise<void> {
    try {
      if (method.startsWith("fs/") || method === "fs/read_text_file" || method === "fs/write_text_file") {
        const result = await handleFsRequest(method, params);
        this.client.respond(id, result);
        return;
      }

      if (method.startsWith("terminal/")) {
        try {
          const result = await handleTerminalRequest(method, params);
          this.client.respond(id, result);
        } catch (e) {
          this.client.respondError(
            id,
            e instanceof Error ? e.message : String(e)
          );
        }
        return;
      }

      // Never open editors / reveal files in response to agent UI requests
      if (
        method.includes("showDocument") ||
        method.includes("show_document") ||
        method.includes("openFile") ||
        method.includes("open_file") ||
        method.includes("reveal")
      ) {
        log("Ignoring agent open/reveal request", method);
        this.client.respond(id, {});
        return;
      }

      log("Unhandled agent request", method);
      this.client.respondError(id, `Unsupported method: ${method}`);
    } catch (e) {
      this.client.respondError(
        id,
        e instanceof Error ? e.message : String(e)
      );
    }
  }

  private pushItem(s: SessionState, item: ChatItem): void {
    s.items.push(item);
    s.updatedAt = Date.now();
  }

  /** Coalesce high-frequency stream updates so the webview isn't rebuilt every token. */
  private emitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private emitPending = new Map<string, SessionState>();

  private emitChange(s: SessionState, opts?: { immediate?: boolean }): void {
    const immediate =
      opts?.immediate ||
      s.status === "needs_you" ||
      s.status === "error" ||
      s.status === "idle" ||
      s.status === "starting";

    if (immediate) {
      const t = this.emitTimers.get(s.id);
      if (t) {
        clearTimeout(t);
        this.emitTimers.delete(s.id);
      }
      this.emitPending.delete(s.id);
      this.emit("sessionChanged", s);
      return;
    }

    // During streaming / tool progress: max ~20 UI updates per second
    this.emitPending.set(s.id, s);
    if (this.emitTimers.has(s.id)) return;
    this.emitTimers.set(
      s.id,
      setTimeout(() => {
        this.emitTimers.delete(s.id);
        const pending = this.emitPending.get(s.id);
        this.emitPending.delete(s.id);
        if (pending) this.emit("sessionChanged", pending);
      }, 50)
    );
  }

  async dispose(): Promise<void> {
    disposeAllTerminals();
    await this.client.stop();
    this.sessions.clear();
  }
}

function summarizeToolInput(raw: unknown): string | undefined {
  if (!raw) return undefined;
  if (typeof raw === "string") return raw.slice(0, 500);
  if (typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    const path = o.path || o.file || o.filePath || o.command || o.cmd;
    if (typeof path === "string") return path;
    try {
      return JSON.stringify(raw).slice(0, 500);
    } catch {
      return undefined;
    }
  }
  return String(raw).slice(0, 500);
}

function summarizeToolContent(content: unknown): string | undefined {
  if (!content) return undefined;
  if (typeof content === "string") return content.slice(0, 500);
  try {
    return JSON.stringify(content).slice(0, 500);
  } catch {
    return undefined;
  }
}
