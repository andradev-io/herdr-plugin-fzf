// Herdr client: CLI calls through HERDR_BIN_PATH plus a raw socket call for what the CLI cannot do.
// Shapes and commands follow .claude/documents/API-NOTES.md and fixtures/herdr/.
import { execFile } from "node:child_process";
import net from "node:net";

export type AgentStatus = "idle" | "working" | "blocked" | "done" | "unknown";

export interface SessionEntry {
  name: string;
  default?: boolean;
  running: boolean;
  session_dir?: string;
  socket_path?: string;
}

export interface SessionList {
  sessions: SessionEntry[];
}

export interface WorkspaceInfo {
  workspace_id: string;
  number?: number;
  label: string;
  focused?: boolean;
  pane_count?: number;
  tab_count?: number;
  active_tab_id?: string;
  agent_status?: AgentStatus | string;
  tokens?: Record<string, string>;
  worktree?: {
    repo_key?: string;
    repo_name?: string;
    repo_root?: string;
    checkout_path?: string;
    is_linked_worktree?: boolean;
  } | null;
}

export interface TabInfo {
  tab_id: string;
  workspace_id: string;
  number?: number;
  label?: string;
  focused?: boolean;
  pane_count?: number;
  agent_status?: AgentStatus | string;
}

export interface PaneInfo {
  pane_id: string;
  terminal_id?: string;
  workspace_id: string;
  tab_id: string;
  focused?: boolean;
  agent_status?: AgentStatus | string;
  revision?: number;
  cwd?: string | null;
  foreground_cwd?: string | null;
  label?: string | null;
  title?: string | null;
  terminal_title?: string | null;
  terminal_title_stripped?: string | null;
  agent?: string | null;
  display_agent?: string | null;
  scroll?: { offset_from_bottom: number; max_offset_from_bottom: number; viewport_rows: number } | null;
  tokens?: Record<string, string>;
  state_labels?: Record<string, string>;
  agent_session?: object | null;
  restore_error?: string | null;
}

export interface AgentInfo extends Omit<PaneInfo, "label" | "scroll" | "restore_error"> {
  name?: string | null;
  state_change_seq?: number;
  completion_seq?: number | null;
  interactive_ready?: boolean;
  launch_pending?: boolean;
  screen_detection_skipped?: boolean;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TabLayout {
  workspace_id: string;
  tab_id: string;
  focused_pane_id?: string | null;
  zoomed?: boolean;
  area?: Rect;
  panes?: { pane_id: string; focused?: boolean; rect?: Rect }[];
  splits?: { id: string; direction: string; ratio: number; rect?: Rect }[];
}

export interface SessionSnapshot {
  version?: string;
  protocol?: number;
  workspaces: WorkspaceInfo[];
  tabs: TabInfo[];
  panes: PaneInfo[];
  agents: AgentInfo[];
  layouts?: TabLayout[];
  focused_workspace_id?: string | null;
  focused_tab_id?: string | null;
  focused_pane_id?: string | null;
}

export interface SnapshotResult {
  type: "session_snapshot";
  snapshot: SessionSnapshot;
}

export interface WorkspaceCreated {
  type: "workspace_created";
  workspace: WorkspaceInfo;
  tab: TabInfo;
  root_pane: PaneInfo;
}

/** `tab create` result. UNVERIFIED: not recorded in fixtures; assumed to mirror `workspace_created`. */
export interface TabCreated {
  type?: string;
  tab?: TabInfo;
  root_pane?: PaneInfo;
}

/**
 * UNVERIFIED: the notification command. API-NOTES section 4 names
 * `herdr notification show "<text>"` as the way to show a message, but the
 * call was never run or recorded in the fixtures. Change it here only.
 */
export const NOTIFY_COMMAND: readonly string[] = ["notification", "show"];

export class HerdrError extends Error {
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly code: string | undefined;

  constructor(message: string, opts: { args: readonly string[]; exitCode?: number | null; code?: string; cause?: unknown }) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "HerdrError";
    this.args = opts.args;
    this.exitCode = opts.exitCode ?? null;
    this.code = opts.code;
  }
}

export interface HerdrOptions {
  bin?: string;
  /** Arguments put before every call, e.g. a script path when `bin` is an interpreter. */
  binArgs?: readonly string[];
  session?: string;
  env?: NodeJS.ProcessEnv;
  /** Socket for `request`; defaults to `env.HERDR_SOCKET_PATH` when no session is set. */
  socketPath?: string;
}

/** Maps a Herdr socket path to what `net.connect` needs: a named pipe on Windows, the path elsewhere. */
export function socketConnectPath(socketPath: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return socketPath;
  if (socketPath.startsWith("\\\\.\\pipe\\")) return socketPath;
  return "\\\\.\\pipe\\" + socketPath;
}

function parseErrorJson(text: string): { code?: string; message?: string } | undefined {
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const v: unknown = JSON.parse(t);
      if (v && typeof v === "object" && "error" in v) {
        const e = (v as { error: unknown }).error;
        if (e && typeof e === "object") {
          const o = e as { code?: unknown; message?: unknown };
          return {
            code: typeof o.code === "string" ? o.code : undefined,
            message: typeof o.message === "string" ? o.message : undefined,
          };
        }
      }
    } catch {
      // not JSON, keep looking
    }
  }
  return undefined;
}

function unwrap<T>(value: unknown): T {
  if (value && typeof value === "object" && !Array.isArray(value) && "result" in value && "id" in value) {
    return (value as { result: T }).result;
  }
  return value as T;
}

export class Herdr {
  readonly bin: string;
  readonly binArgs: readonly string[];
  readonly session: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly socketPath: string | undefined;

  constructor(opts: HerdrOptions = {}) {
    this.env = opts.env ?? process.env;
    this.bin = opts.bin ?? this.env.HERDR_BIN_PATH ?? "herdr";
    this.binArgs = opts.binArgs ?? [];
    this.session = opts.session;
    this.socketPath = opts.socketPath ?? (opts.session === undefined ? this.env.HERDR_SOCKET_PATH : undefined);
  }

  /** A client for another session's server (`--session <name>` on every CLI call). */
  withSession(name: string): Herdr {
    return new Herdr({ bin: this.bin, binArgs: this.binArgs, session: name, env: this.env });
  }

  exec(args: readonly string[], opts: { timeoutMs?: number } = {}): Promise<string> {
    const full = [...(this.session === undefined ? [] : ["--session", this.session]), ...args];
    const timeout = opts.timeoutMs ?? 5000;
    return new Promise((resolve, reject) => {
      execFile(
        this.bin,
        [...this.binArgs, ...full],
        { env: this.env, timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
        (err, stdout, stderr) => {
          if (!err) {
            resolve(stdout);
            return;
          }
          const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null; code?: unknown };
          if (e.killed && e.signal) {
            reject(new HerdrError(`herdr ${full.join(" ")} timed out after ${timeout} ms`, { args: full, code: "timeout", cause: err }));
            return;
          }
          const exitCode = typeof e.code === "number" ? e.code : null;
          const parsed = parseErrorJson(stderr);
          const text = parsed?.message ?? (stderr.trim() || e.message);
          const code = parsed?.code ?? (typeof e.code === "string" ? e.code : undefined);
          reject(new HerdrError(text, { args: full, exitCode, code, cause: err }));
        },
      );
    });
  }

  async json<T>(args: readonly string[], opts?: { timeoutMs?: number }): Promise<T> {
    const out = await this.exec(args, opts);
    let value: unknown;
    try {
      value = JSON.parse(out);
    } catch (err) {
      throw new HerdrError(`herdr ${args.join(" ")}: output is not JSON`, { args, exitCode: 0, code: "invalid_json", cause: err });
    }
    return unwrap<T>(value);
  }

  request<T>(method: string, params: Record<string, unknown>, opts: { timeoutMs?: number } = {}): Promise<T> {
    const args = [method];
    const socketPath = this.socketPath;
    if (!socketPath) {
      return Promise.reject(new HerdrError(`no Herdr socket path for ${method}`, { args, code: "no_socket_path" }));
    }
    const timeout = opts.timeoutMs ?? 3000;
    return new Promise<T>((resolve, reject) => {
      let done = false;
      let buf = "";
      const sock = net.connect(socketConnectPath(socketPath));
      const finish = (fn: () => void): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        sock.destroy();
        fn();
      };
      const timer = setTimeout(() => {
        finish(() => reject(new HerdrError(`${method} timed out after ${timeout} ms`, { args, code: "timeout" })));
      }, timeout);
      sock.setEncoding("utf8");
      sock.on("connect", () => {
        sock.write(JSON.stringify({ id: `fzf:${method}`, method, params }) + "\n");
      });
      sock.on("data", (chunk: string) => {
        buf += chunk;
        const nl = buf.indexOf("\n");
        if (nl >= 0) handleLine(buf.slice(0, nl));
      });
      sock.on("end", () => {
        if (buf.trim()) handleLine(buf);
        else finish(() => reject(new HerdrError(`${method}: connection closed without a response`, { args, code: "no_response" })));
      });
      sock.on("error", (err: NodeJS.ErrnoException) => {
        finish(() => reject(new HerdrError(`${method}: ${err.message}`, { args, code: err.code ?? "connection_error", cause: err })));
      });
      function handleLine(line: string): void {
        let msg: unknown;
        try {
          msg = JSON.parse(line);
        } catch (err) {
          finish(() => reject(new HerdrError(`${method}: response is not JSON`, { args, code: "invalid_json", cause: err })));
          return;
        }
        const o = (msg ?? {}) as { result?: unknown; error?: { code?: unknown; message?: unknown } };
        if (o.error) {
          const code = typeof o.error.code === "string" ? o.error.code : undefined;
          const message = typeof o.error.message === "string" ? o.error.message : `${method} failed`;
          finish(() => reject(new HerdrError(message, { args, code })));
          return;
        }
        finish(() => resolve(o.result as T));
      }
    });
  }

  // ---- typed helpers ----

  async snapshot(): Promise<SessionSnapshot> {
    const r = await this.json<SnapshotResult>(["api", "snapshot"]);
    return r.snapshot;
  }

  sessionList(): Promise<SessionList> {
    return this.json<SessionList>(["session", "list", "--json"]);
  }

  /** Visible screen text of a pane. `lines` keeps only the last N lines (trimmed here, not by Herdr). */
  async readPane(paneId: string, lines?: number): Promise<string> {
    const out = await this.exec(["pane", "read", paneId, "--source", "visible"]);
    if (lines === undefined) return out;
    const all = out.replace(/\r?\n$/, "").split(/\r?\n/);
    return all.slice(Math.max(0, all.length - lines)).join("\n");
  }

  async focusWorkspace(workspaceId: string): Promise<void> {
    await this.exec(["workspace", "focus", workspaceId]);
  }

  async focusTab(tabId: string): Promise<void> {
    await this.exec(["tab", "focus", tabId]);
  }

  /** `target` is an agent name or its pane id. */
  async focusAgent(target: string): Promise<void> {
    await this.exec(["agent", "focus", target]);
  }

  /** Raw socket `pane.focus`: the CLI has no way to focus an arbitrary pane. */
  async focusPane(paneId: string): Promise<void> {
    await this.request("pane.focus", { pane_id: paneId });
  }

  createWorkspace(opts: { cwd: string; label: string }): Promise<WorkspaceCreated> {
    return this.json<WorkspaceCreated>(["workspace", "create", "--cwd", opts.cwd, "--label", opts.label, "--focus"]);
  }

  /** New tab in a workspace; the result carries the new root pane (`root_pane.pane_id`). */
  createTab(opts: { workspaceId: string; cwd: string; label: string }): Promise<TabCreated> {
    return this.json<TabCreated>(["tab", "create", "--workspace", opts.workspaceId, "--cwd", opts.cwd, "--label", opts.label, "--focus"]);
  }

  /** Types `command` into a pane's shell and presses Enter (`pane run`). */
  async runInPane(paneId: string, command: string): Promise<void> {
    await this.exec(["pane", "run", paneId, command]);
  }

  async notify(text: string): Promise<void> {
    await this.exec([...NOTIFY_COMMAND, text]);
  }
}
