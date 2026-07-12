import { ChildProcessWithoutNullStreams, spawn } from "child_process";
import * as path from "path";
import { getWorkspaceCwd } from "../cli";
import { log } from "../log";

export type TerminalCreateParams = {
  sessionId?: string;
  command: string;
  args?: string[];
  env?: Array<{ name: string; value: string }>;
  cwd?: string;
  outputByteLimit?: number;
};

type TerminalRecord = {
  id: string;
  proc: ChildProcessWithoutNullStreams;
  output: string;
  truncated: boolean;
  outputByteLimit: number;
  exitCode: number | null;
  signal: string | null;
  exited: boolean;
  waiters: Array<(status: { exitCode: number | null; signal: string | null }) => void>;
};

const terminals = new Map<string, TerminalRecord>();
let nextId = 1;

function uid(): string {
  return `term_${Date.now().toString(36)}_${(nextId++).toString(36)}`;
}

function appendOutput(rec: TerminalRecord, chunk: string): void {
  rec.output += chunk;
  const limit = rec.outputByteLimit;
  if (limit > 0) {
    // Approximate UTF-16 length as char count; good enough for UI
    while (Buffer.byteLength(rec.output, "utf8") > limit) {
      // Drop from start at a char boundary
      rec.output = rec.output.slice(Math.floor(rec.output.length * 0.1) || 1);
      rec.truncated = true;
    }
  }
}

function resolveCwd(cwd?: string): string {
  if (cwd && path.isAbsolute(cwd)) return cwd;
  const base = getWorkspaceCwd();
  if (cwd) return path.resolve(base, cwd);
  return base;
}

function buildEnv(
  extra?: Array<{ name: string; value: string }>
): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (extra) {
    for (const e of extra) {
      if (e?.name) env[e.name] = e.value ?? "";
    }
  }
  return env;
}

/**
 * ACP terminal/* methods — run shell commands in the extension host process
 * (not VS Code's integrated terminal UI; output is returned to the agent).
 */
export async function handleTerminalRequest(
  method: string,
  params: unknown
): Promise<unknown> {
  const p = (params || {}) as Record<string, unknown>;

  if (method === "terminal/create") {
    return createTerminal(p as TerminalCreateParams);
  }
  if (method === "terminal/output") {
    return getOutput(String(p.terminalId || ""));
  }
  if (method === "terminal/wait_for_exit") {
    return waitForExit(String(p.terminalId || ""));
  }
  if (method === "terminal/kill") {
    return killTerminal(String(p.terminalId || ""), false);
  }
  if (method === "terminal/release") {
    return killTerminal(String(p.terminalId || ""), true);
  }

  throw new Error(`Unsupported terminal method: ${method}`);
}

function createTerminal(params: TerminalCreateParams): { terminalId: string } {
  const command = params.command;
  if (!command || typeof command !== "string") {
    throw new Error("terminal/create requires command");
  }
  const args = Array.isArray(params.args) ? params.args.map(String) : [];
  const cwd = resolveCwd(params.cwd);
  const env = buildEnv(params.env);
  const outputByteLimit =
    typeof params.outputByteLimit === "number" && params.outputByteLimit > 0
      ? params.outputByteLimit
      : 1024 * 1024;

  const id = uid();
  log("terminal/create", id, command, args.join(" "), "cwd=", cwd);

  // Spawn without shell when we have discrete args; with shell for bare command strings
  // that include operators (agent sometimes sends command="git status" with empty args).
  const useShell =
    args.length === 0 &&
    /[\s|&;<>]/.test(command) &&
    process.platform === "win32"
      ? true
      : args.length === 0 && /[\s|&;<>]/.test(command);

  let proc: ChildProcessWithoutNullStreams;
  if (useShell) {
    // Full command line via platform shell
    if (process.platform === "win32") {
      proc = spawn("cmd.exe", ["/d", "/s", "/c", command], {
        cwd,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } else {
      proc = spawn("/bin/sh", ["-c", command], {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    }
  } else if (args.length === 0 && process.platform === "win32") {
    // Single token on Windows — still use cmd for .cmd/.bat resolution
    proc = spawn("cmd.exe", ["/d", "/s", "/c", command], {
      cwd,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } else {
    proc = spawn(command, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });
  }

  const rec: TerminalRecord = {
    id,
    proc,
    output: "",
    truncated: false,
    outputByteLimit,
    exitCode: null,
    signal: null,
    exited: false,
    waiters: [],
  };
  terminals.set(id, rec);

  proc.stdout.on("data", (buf: Buffer) => {
    appendOutput(rec, buf.toString("utf8"));
  });
  proc.stderr.on("data", (buf: Buffer) => {
    appendOutput(rec, buf.toString("utf8"));
  });
  proc.on("error", (err) => {
    appendOutput(rec, `\n[spawn error] ${err.message}\n`);
    if (!rec.exited) {
      rec.exited = true;
      rec.exitCode = 1;
      rec.signal = null;
      for (const w of rec.waiters) w({ exitCode: 1, signal: null });
      rec.waiters = [];
    }
  });
  proc.on("close", (code, signal) => {
    rec.exited = true;
    rec.exitCode = code;
    rec.signal = signal;
    for (const w of rec.waiters) w({ exitCode: code, signal });
    rec.waiters = [];
    log("terminal closed", id, code, signal);
  });

  return { terminalId: id };
}

function getOutput(terminalId: string): {
  output: string;
  truncated: boolean;
  exitStatus?: { exitCode: number | null; signal: string | null };
} {
  const rec = terminals.get(terminalId);
  if (!rec) throw new Error(`Unknown terminalId: ${terminalId}`);
  const result: {
    output: string;
    truncated: boolean;
    exitStatus?: { exitCode: number | null; signal: string | null };
  } = {
    output: rec.output,
    truncated: rec.truncated,
  };
  if (rec.exited) {
    result.exitStatus = { exitCode: rec.exitCode, signal: rec.signal };
  }
  return result;
}

function waitForExit(
  terminalId: string
): Promise<{ exitCode: number | null; signal: string | null }> {
  const rec = terminals.get(terminalId);
  if (!rec) return Promise.reject(new Error(`Unknown terminalId: ${terminalId}`));
  if (rec.exited) {
    return Promise.resolve({ exitCode: rec.exitCode, signal: rec.signal });
  }
  return new Promise((resolve) => {
    rec.waiters.push(resolve);
  });
}

function killTerminal(
  terminalId: string,
  release: boolean
): Record<string, never> {
  const rec = terminals.get(terminalId);
  if (!rec) {
    if (release) return {};
    throw new Error(`Unknown terminalId: ${terminalId}`);
  }

  if (!rec.exited) {
    try {
      if (process.platform === "win32" && rec.proc.pid) {
        spawn("taskkill", ["/pid", String(rec.proc.pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        });
      } else {
        rec.proc.kill("SIGTERM");
        setTimeout(() => {
          try {
            if (!rec.exited) rec.proc.kill("SIGKILL");
          } catch {
            /* ignore */
          }
        }, 2000);
      }
    } catch (e) {
      log("terminal kill failed", e);
    }
  }

  if (release) {
    terminals.delete(terminalId);
    try {
      rec.proc.kill();
    } catch {
      /* ignore */
    }
  }
  return {};
}

/** Cleanup all terminals (extension deactivate). */
export function disposeAllTerminals(): void {
  for (const id of [...terminals.keys()]) {
    try {
      killTerminal(id, true);
    } catch {
      /* ignore */
    }
  }
}
