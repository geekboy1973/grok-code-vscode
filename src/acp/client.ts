import { ChildProcessWithoutNullStreams, spawn } from "child_process";
import { EventEmitter } from "events";
import * as readline from "readline";
import {
  ContentBlock,
  InitializeResult,
  JsonRpcId,
  JsonRpcMessage,
  PermissionOutcome,
  PermissionRequest,
  PromptResult,
  SessionListItem,
  SessionUpdate,
} from "./types";
import { log } from "../log";
import { buildAgentArgs, getWorkspaceCwd, loadWorkspaceEnv, resolveGrokBinary } from "../cli";

export interface AcpClientEvents {
  notification: (method: string, params: unknown) => void;
  sessionUpdate: (sessionId: string, update: SessionUpdate) => void;
  permissionRequest: (
    id: JsonRpcId,
    params: PermissionRequest
  ) => void;
  agentRequest: (id: JsonRpcId, method: string, params: unknown) => void;
  exit: (code: number | null, signal: NodeJS.Signals | null) => void;
  error: (err: Error) => void;
  stderr: (line: string) => void;
}

type Pending = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  method: string;
};

export class AcpClient extends EventEmitter {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<JsonRpcId, Pending>();
  private rl: readline.Interface | null = null;
  private initialized = false;
  private binary?: string;

  get isRunning(): boolean {
    return !!this.proc && !this.proc.killed;
  }

  get cliPath(): string | undefined {
    return this.binary;
  }

  async start(): Promise<InitializeResult> {
    if (this.proc) {
      await this.stop();
    }

    this.binary = resolveGrokBinary();
    if (!this.binary) {
      throw new Error(
        "Grok CLI not found. Install with: irm https://x.ai/cli/install.ps1 | iex  then run: grok login"
      );
    }

    const args = buildAgentArgs();
    const cwd = getWorkspaceCwd();
    const extraEnv = loadWorkspaceEnv();
    log("Spawning", this.binary, args.join(" "), "cwd=", cwd);

    this.proc = spawn(this.binary, args, {
      cwd,
      env: { ...process.env, ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    this.proc.on("error", (err) => {
      log("Process error", err.message);
      this.emit("error", err);
    });

    this.proc.on("exit", (code, signal) => {
      log("Process exit", code, signal);
      this.rejectAll(new Error(`Grok agent exited (${code ?? signal})`));
      this.proc = null;
      this.initialized = false;
      this.emit("exit", code, signal);
    });

    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on("line", (line) => this.onLine(line));

    this.proc.stderr.on("data", (buf: Buffer) => {
      const text = buf.toString("utf8");
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) {
          log("stderr:", line);
          this.emit("stderr", line);
        }
      }
    });

    const result = (await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
      },
      clientInfo: {
        name: "grok-code",
        title: "Grok Code",
        version: "0.1.0",
      },
    })) as InitializeResult;

    this.initialized = true;
    log("Initialized", result.agentInfo || result);
    return result;
  }

  async stop(): Promise<void> {
    this.rejectAll(new Error("Client stopped"));
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try {
        p.stdin.end();
      } catch {
        /* ignore */
      }
      const killed = p.kill();
      if (!killed && process.platform === "win32" && p.pid) {
        try {
          spawn("taskkill", ["/pid", String(p.pid), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore",
          });
        } catch {
          /* ignore */
        }
      }
    }
    this.initialized = false;
  }

  async newSession(cwd?: string): Promise<{ sessionId: string }> {
    return (await this.request("session/new", {
      cwd: cwd || getWorkspaceCwd(),
      mcpServers: [],
    })) as { sessionId: string };
  }

  async loadSession(sessionId: string, cwd?: string): Promise<unknown> {
    return this.request("session/load", {
      sessionId,
      cwd: cwd || getWorkspaceCwd(),
    });
  }

  async listSessions(): Promise<SessionListItem[]> {
    try {
      const res = (await this.request("session/list", {
        cwd: getWorkspaceCwd(),
      })) as { sessions?: SessionListItem[] } | SessionListItem[];
      if (Array.isArray(res)) return res;
      return res.sessions || [];
    } catch (e) {
      log("session/list failed", e);
      return [];
    }
  }

  async prompt(
    sessionId: string,
    prompt: ContentBlock[]
  ): Promise<PromptResult> {
    return (await this.request("session/prompt", {
      sessionId,
      prompt,
    })) as PromptResult;
  }

  cancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId });
  }

  respond(id: JsonRpcId, result: unknown): void {
    this.write({ jsonrpc: "2.0", id, result });
  }

  respondError(id: JsonRpcId, message: string, code = -32000): void {
    this.write({
      jsonrpc: "2.0",
      id,
      error: { code, message },
    });
  }

  respondPermission(id: JsonRpcId, outcome: PermissionOutcome["outcome"]): void {
    this.respond(id, { outcome });
  }

  private request(method: string, params?: unknown): Promise<unknown> {
    if (!this.proc) {
      return Promise.reject(new Error("Agent not running"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  private notify(method: string, params?: unknown): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  private write(msg: JsonRpcMessage): void {
    if (!this.proc?.stdin.writable) {
      log("Cannot write — stdin closed", msg);
      return;
    }
    const line = JSON.stringify(msg);
    if ((msg as { method?: string }).method) {
      log("→", (msg as { method: string }).method, "id" in msg ? (msg as { id: JsonRpcId }).id : "");
    } else if ("id" in msg) {
      log("→ result id=", (msg as { id: JsonRpcId }).id);
    }
    this.proc.stdin.write(line + "\n");
  }

  private onLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      log("Non-JSON stdout:", trimmed.slice(0, 200));
      return;
    }

    // Response to our request
    if ("id" in msg && msg.id !== undefined && !("method" in msg)) {
      const pending = this.pending.get(msg.id);
      if (!pending) {
        log("Unexpected response id", msg.id);
        return;
      }
      this.pending.delete(msg.id);
      const resp = msg as { result?: unknown; error?: { message: string } };
      if (resp.error) {
        log("← error", pending.method, resp.error.message);
        pending.reject(new Error(resp.error.message));
      } else {
        log("←", pending.method, "ok");
        pending.resolve(resp.result);
      }
      return;
    }

    // Request or notification from agent
    if ("method" in msg && msg.method) {
      const method = msg.method;
      const params = (msg as { params?: unknown }).params;
      const id = "id" in msg ? (msg as { id: JsonRpcId }).id : undefined;

      if (method === "session/update") {
        const p = params as { sessionId?: string; update?: SessionUpdate };
        if (p?.update) {
          this.emit("sessionUpdate", p.sessionId || "", p.update);
        }
        return;
      }

      if (method === "session/request_permission" && id !== undefined) {
        log("← permission request", id);
        this.emit("permissionRequest", id, params as PermissionRequest);
        return;
      }

      // Client methods the agent may call (fs, terminal, etc.)
      if (id !== undefined) {
        log("← agent request", method, id);
        this.emit("agentRequest", id, method, params);
        return;
      }

      log("← notification", method);
      this.emit("notification", method, params);
    }
  }

  private rejectAll(err: Error): void {
    for (const [, p] of this.pending) {
      p.reject(err);
    }
    this.pending.clear();
  }
}
