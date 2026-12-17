// Builds picker Items from Herdr snapshots, the session list and project folders.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { claudeItems, claudeProjectsDir, listClaudeSessions, type ClaudeSession } from "./claude.js";
import type { Config } from "./config.js";
import type { SessionList, SessionSnapshot, TabInfo } from "./herdr.js";
import type { Item } from "./types.js";

/** Separator between the parts of an item's detail text. */
export const DETAIL_SEP = " · ";

/** The part of the Herdr client that loadItems needs; `Herdr` satisfies it. */
export interface SourceClient {
  snapshot(): Promise<SessionSnapshot>;
  sessionList(): Promise<SessionList>;
  withSession(name: string): SourceClient;
}

function nonEmpty(s: string | null | undefined): string | undefined {
  return typeof s === "string" && s.trim() !== "" ? s : undefined;
}

/** Last path segment, accepting both separators. */
export function lastSegment(p: string): string {
  const parts = p.split(/[\\/]+/).filter((x) => x !== "");
  return parts[parts.length - 1] ?? p;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function joinDetail(session: string | undefined, parts: (string | undefined)[]): string {
  const body = parts.filter((p): p is string => p !== undefined && p !== "").join(DETAIL_SEP);
  return session === undefined ? body : `@${session} ${body}`.trimEnd();
}

export function snapshotItems(snapshot: SessionSnapshot, opts: { session?: string } = {}): Item[] {
  const session = opts.session;
  const prefix = session === undefined ? "" : `${session}/`;
  const withSession = (t: Record<string, string>): Record<string, string> => (session === undefined ? t : { ...t, session });

  const workspaces = snapshot.workspaces ?? [];
  const tabs = snapshot.tabs ?? [];
  const panes = snapshot.panes ?? [];
  const agents = snapshot.agents ?? [];
  const layouts = snapshot.layouts ?? [];

  const wsLabel = new Map(workspaces.map((w) => [w.workspace_id, w.label]));
  const tabById = new Map<string, TabInfo>(tabs.map((t) => [t.tab_id, t]));
  const paneById = new Map(panes.map((p) => [p.pane_id, p]));
  const tabLabel = (id: string): string => nonEmpty(tabById.get(id)?.label) ?? id;

  const focusedPaneOfTab = (tabId: string | undefined): string | undefined => {
    if (tabId === undefined) return undefined;
    const fromLayout = nonEmpty(layouts.find((l) => l.tab_id === tabId)?.focused_pane_id);
    if (fromLayout !== undefined) return fromLayout;
    const inTab = panes.filter((p) => p.tab_id === tabId);
    const focused = inTab.find((p) => p.focused);
    if (focused) return focused.pane_id;
    return inTab.length === 1 ? inTab[0]?.pane_id : undefined;
  };

  const items: Item[] = [];

  for (const w of workspaces) {
    const preview = focusedPaneOfTab(nonEmpty(w.active_tab_id));
    const cwd = preview === undefined ? undefined : nonEmpty(paneById.get(preview)?.cwd);
    const tabCount = w.tab_count ?? tabs.filter((t) => t.workspace_id === w.workspace_id).length;
    const paneCount = w.pane_count ?? panes.filter((p) => p.workspace_id === w.workspace_id).length;
    const target: Record<string, string> = { workspace_id: w.workspace_id };
    if (preview !== undefined) target.preview_pane_id = preview;
    if (cwd !== undefined) target.cwd = cwd;
    items.push({
      kind: "workspace",
      id: prefix + w.workspace_id,
      label: nonEmpty(w.label) ?? w.workspace_id,
      detail: joinDetail(session, [`${plural(tabCount, "tab")}, ${plural(paneCount, "pane")}`, cwd]),
      target: withSession(target),
    });
  }

  for (const t of tabs) {
    const preview = focusedPaneOfTab(t.tab_id);
    const target: Record<string, string> = { workspace_id: t.workspace_id, tab_id: t.tab_id };
    if (preview !== undefined) target.preview_pane_id = preview;
    items.push({
      kind: "tab",
      id: prefix + t.tab_id,
      label: nonEmpty(t.label) ?? t.tab_id,
      detail: joinDetail(session, [t.tab_id, wsLabel.get(t.workspace_id) ?? t.workspace_id]),
      target: withSession(target),
    });
  }

  for (const p of panes) {
    const cwd = nonEmpty(p.cwd);
    const target: Record<string, string> = { workspace_id: p.workspace_id, tab_id: p.tab_id, pane_id: p.pane_id, preview_pane_id: p.pane_id };
    if (cwd !== undefined) target.cwd = cwd;
    items.push({
      kind: "pane",
      id: prefix + p.pane_id,
      label: nonEmpty(p.label) ?? nonEmpty(p.title) ?? (cwd === undefined ? undefined : lastSegment(cwd)) ?? p.pane_id,
      detail: joinDetail(session, [p.pane_id, wsLabel.get(p.workspace_id) ?? p.workspace_id, tabLabel(p.tab_id), cwd]),
      target: withSession(target),
    });
  }

  for (const a of agents) {
    // Label: the agent's name, else its kind and the folder it runs in ("claude herdr-plugin-fzf").
    const kindName = nonEmpty(a.agent) ?? nonEmpty(a.display_agent);
    const cwd = nonEmpty(a.cwd) ?? nonEmpty(paneById.get(a.pane_id)?.cwd);
    const status = nonEmpty(a.agent_status) ?? "unknown";
    const unnamed = [kindName, cwd === undefined ? undefined : lastSegment(cwd)].filter((x): x is string => x !== undefined).join(" ");
    items.push({
      kind: "agent",
      id: prefix + a.pane_id,
      label: nonEmpty(a.name) ?? (unnamed === "" ? a.pane_id : unnamed),
      detail: joinDetail(session, [kindName, status, wsLabel.get(a.workspace_id) ?? a.workspace_id]),
      target: withSession({
        workspace_id: a.workspace_id,
        tab_id: a.tab_id,
        pane_id: a.pane_id,
        agent: nonEmpty(a.name) ?? a.pane_id,
        preview_pane_id: a.pane_id,
        // For the tree's pane badge: the agent's name (or kind) and status.
        agent_badge: nonEmpty(a.name) ?? kindName ?? "agent",
        agent_status: status,
      }),
    });
  }

  return items;
}

function sameSocket(a: string | undefined, b: string | undefined, platform: NodeJS.Platform): boolean {
  if (!a || !b) return false;
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function sessionItems(list: SessionList, currentSocketPath: string | undefined, platform: NodeJS.Platform = process.platform): Item[] {
  return (list.sessions ?? []).map((s) => {
    const current = sameSocket(s.socket_path, currentSocketPath, platform);
    const running = s.running === true;
    return {
      kind: "session" as const,
      id: s.name,
      label: s.name,
      detail: current ? "current" : running ? "running" : "stopped",
      target: { session: s.name, running: String(running), current: String(current) },
    };
  });
}

/** Directories under each root down to `depth` levels. Symlinked directories are listed but not entered. */
export async function findProjects(roots: readonly string[], depth: number): Promise<string[]> {
  const max = Math.max(1, Math.trunc(Number.isFinite(depth) ? depth : 1));
  const found = new Set<string>();

  async function walk(dir: string, level: number): Promise<void> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const subdirs: string[] = [];
    for (const e of entries) {
      const name = String(e.name);
      if (name.startsWith(".") || name === "node_modules") continue;
      const full = path.join(dir, name);
      if (e.isDirectory()) {
        found.add(full);
        subdirs.push(full);
      } else if (e.isSymbolicLink()) {
        try {
          if ((await fs.stat(full)).isDirectory()) found.add(full);
        } catch {
          // dangling link
        }
      }
    }
    if (level < max) await Promise.all(subdirs.map((d) => walk(d, level + 1)));
  }

  await Promise.all(roots.filter((r) => r.trim() !== "").map((r) => walk(path.resolve(r), 1)));
  return [...found].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Path key for comparing folders: one separator kind, no trailing separator, case-folded on Windows. */
export function pathKey(p: string, platform: NodeJS.Platform = process.platform): string {
  let k = p.replace(/\\/g, "/");
  while (k.length > 1 && k.endsWith("/")) k = k.slice(0, -1);
  return platform === "win32" ? k.toLowerCase() : k;
}

/** pathKey of every pane cwd -> the first workspace that has a pane there. */
function workspaceByCwd(snapshot: SessionSnapshot | null | undefined, platform: NodeJS.Platform): Map<string, string> {
  const byCwd = new Map<string, string>();
  for (const p of snapshot?.panes ?? []) {
    const cwd = nonEmpty(p.cwd);
    if (cwd === undefined) continue;
    const key = pathKey(cwd, platform);
    if (!byCwd.has(key)) byCwd.set(key, p.workspace_id);
  }
  return byCwd;
}

export function projectItems(dirs: readonly string[], snapshot: SessionSnapshot | null | undefined, platform: NodeJS.Platform = process.platform): Item[] {
  const byCwd = workspaceByCwd(snapshot, platform);
  return dirs.map((dir) => {
    const target: Record<string, string> = { path: dir };
    const ws = byCwd.get(pathKey(dir, platform));
    if (ws !== undefined) target.workspace_id = ws;
    return { kind: "project" as const, id: dir, label: lastSegment(dir), detail: dir, target };
  });
}

/**
 * Claude session items with `target.workspace_id` set when an open workspace of the current
 * session has a pane in the conversation's folder (Enter then opens a tab there).
 */
export function claudeSessionItems(
  sessions: readonly ClaudeSession[],
  snapshot: SessionSnapshot | null | undefined,
  now: Date,
  platform: NodeJS.Platform = process.platform,
): Item[] {
  const byCwd = workspaceByCwd(snapshot, platform);
  return claudeItems(sessions, now).map((it) => {
    const ws = byCwd.get(pathKey(it.target.cwd ?? "", platform));
    return ws === undefined ? it : { ...it, target: { ...it.target, workspace_id: ws } };
  });
}

/** Injected edges of loadItems; the defaults read the real Claude config folder. */
export interface LoadDeps {
  claudeSessions?: (max: number) => Promise<ClaudeSession[]>;
  now?: () => Date;
  home?: string;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function loadItems(
  herdr: SourceClient,
  config: Config,
  env: NodeJS.ProcessEnv,
  deps: LoadDeps = {},
): Promise<{ items: Item[]; warnings: string[] }> {
  const warnings: string[] = [];
  const loadClaude =
    deps.claudeSessions ?? ((max: number) => listClaudeSessions(claudeProjectsDir(env, deps.home ?? os.homedir()), { max }));
  const [snapR, listR, projR, claudeR] = await Promise.allSettled([
    herdr.snapshot(),
    herdr.sessionList(),
    findProjects(config.projectRoots, config.projectDepth),
    config.claudeSessions ? loadClaude(config.claudeSessionsMax) : Promise.resolve([]),
  ]);

  const snapshot = snapR.status === "fulfilled" ? snapR.value : null;
  if (snapR.status === "rejected") warnings.push(`current session: ${errText(snapR.reason)}`);
  const list: SessionList = listR.status === "fulfilled" ? listR.value : { sessions: [] };
  if (listR.status === "rejected") warnings.push(`session list: ${errText(listR.reason)}`);
  const dirs = projR.status === "fulfilled" ? projR.value : [];
  if (projR.status === "rejected") warnings.push(`projects: ${errText(projR.reason)}`);
  const claude = claudeR.status === "fulfilled" ? claudeR.value : [];
  if (claudeR.status === "rejected") warnings.push(`claude sessions: ${errText(claudeR.reason)}`);

  const sessions = sessionItems(list, env.HERDR_SOCKET_PATH);
  // Current session: socket match, else HERDR_SESSION, else (outside Herdr) the default session the CLI talks to.
  const currentName =
    sessions.find((s) => s.target.current === "true")?.id ??
    nonEmpty(env.HERDR_SESSION) ??
    (env.HERDR_SOCKET_PATH ? undefined : list.sessions.find((s) => s.default === true)?.name);

  const otherItems: Item[] = [];
  if (config.otherSessions) {
    const others = list.sessions.filter((s) => s.running === true && s.name !== currentName);
    const results = await Promise.allSettled(others.map((s) => herdr.withSession(s.name).snapshot()));
    results.forEach((r, i) => {
      const name = others[i]?.name ?? "?";
      if (r.status === "fulfilled") otherItems.push(...snapshotItems(r.value, { session: name }));
      else warnings.push(`session ${name}: ${errText(r.reason)}`);
    });
  }

  const items: Item[] = [
    ...(snapshot ? snapshotItems(snapshot) : []),
    ...otherItems,
    ...sessions,
    ...projectItems(dirs, snapshot),
    ...claudeSessionItems(claude, snapshot, (deps.now ?? (() => new Date()))()),
  ];
  return { items, warnings };
}
