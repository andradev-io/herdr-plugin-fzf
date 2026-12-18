import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Config } from "./config.js";
import type { SessionList, SessionSnapshot } from "./herdr.js";
import type { ClaudeSession } from "./claude.js";
import { claudeSessionItems, findProjects, loadItems, pathKey, projectItems, sessionItems, snapshotItems, type SourceClient } from "./sources.js";
import type { Item, Kind } from "./types.js";

function fixture<T>(name: string): T {
  return JSON.parse(fs.readFileSync(path.join(process.cwd(), "fixtures", "herdr", name), "utf8")) as T;
}

const snap = fixture<{ result: { snapshot: SessionSnapshot } }>("api-snapshot.json").result.snapshot;
const list = fixture<SessionList>("session-list.json");
const FZF_SOCK = "C:\\Users\\USER\\AppData\\Roaming\\herdr\\sessions\\fzf-test\\herdr.sock";

function byKind(items: Item[], kind: Kind): Item[] {
  return items.filter((i) => i.kind === kind);
}
function find(items: Item[], kind: Kind, id: string): Item {
  const it = items.find((i) => i.kind === kind && i.id === id);
  assert.ok(it, `${kind} ${id} missing`);
  return it;
}
function assertUniqueIds(items: Item[]): void {
  const keys = items.map((i) => `${i.kind}\u0000${i.id}`);
  assert.equal(new Set(keys).size, keys.length, "ids unique within kind");
}

test("snapshotItems: counts per kind, order and unique ids", () => {
  const items = snapshotItems(snap);
  assert.equal(byKind(items, "workspace").length, snap.workspaces.length);
  assert.equal(byKind(items, "tab").length, snap.tabs.length);
  assert.equal(byKind(items, "pane").length, snap.panes.length);
  assert.equal(byKind(items, "agent").length, snap.agents.length);
  assert.deepEqual([...new Set(items.map((i) => i.kind))], ["workspace", "tab", "pane", "agent"]);
  assertUniqueIds(items);
});

test("snapshotItems: labels, details and targets", () => {
  const items = snapshotItems(snap);
  const w1 = find(items, "workspace", "w1");
  assert.equal(w1.label, "fzf-alpha");
  assert.equal(w1.detail, "1 tab, 2 panes · E:\\repos\\github\\andradev-io\\herdr-plugin-fzf");
  assert.deepEqual(w1.target, { workspace_id: "w1", preview_pane_id: "w1:p1", cwd: "E:\\repos\\github\\andradev-io\\herdr-plugin-fzf" });
  const w2 = find(items, "workspace", "w2");
  assert.equal(w2.target.preview_pane_id, "w2:p1");

  const logs = find(items, "tab", "w2:t2");
  assert.equal(logs.label, "logs");
  assert.equal(logs.detail, "w2:t2 · beta proj");
  assert.deepEqual(logs.target, { workspace_id: "w2", tab_id: "w2:t2", preview_pane_id: "w2:p2" });
  assert.equal(find(items, "tab", "w1:t1").target.preview_pane_id, "w1:p1");

  const p = find(items, "pane", "w1:p2");
  assert.equal(p.label, "herdr-plugin-fzf");
  assert.equal(p.detail, "w1:p2 · fzf-alpha · 1 · E:\\repos\\github\\andradev-io\\herdr-plugin-fzf");
  assert.deepEqual(p.target, {
    workspace_id: "w1",
    tab_id: "w1:t1",
    pane_id: "w1:p2",
    preview_pane_id: "w1:p2",
    cwd: "E:\\repos\\github\\andradev-io\\herdr-plugin-fzf",
  });

  const a = find(items, "agent", "w2:p2");
  assert.equal(a.label, "reviewer");
  assert.equal(a.detail, "claude · idle · beta proj");
  assert.deepEqual(a.target, {
    workspace_id: "w2",
    tab_id: "w2:t2",
    pane_id: "w2:p2",
    agent: "reviewer",
    preview_pane_id: "w2:p2",
    agent_badge: "reviewer",
    agent_status: "idle",
  });

  for (const it of items.filter((i) => i.kind !== "workspace")) {
    assert.ok(it.target.workspace_id && it.target.tab_id, `${it.kind} ${it.id} carries ids`);
    if (it.kind === "pane" || it.kind === "agent") assert.ok(it.target.pane_id);
  }
});

test("snapshotItems: fallbacks for labels and missing layouts", () => {
  const s: SessionSnapshot = {
    workspaces: [{ workspace_id: "w1", label: "ws", active_tab_id: "w1:t9" }],
    tabs: [{ tab_id: "w1:t1", workspace_id: "w1", label: "" }],
    panes: [
      { pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", title: "Plugin title", cwd: "/x/y" },
      { pane_id: "w1:p2", workspace_id: "w1", tab_id: "w1:t1", cwd: "/home/u/proj/" },
      { pane_id: "w1:p3", workspace_id: "w1", tab_id: "w1:t1", cwd: null, extra_field: 1 } as never,
    ],
    agents: [{ pane_id: "w1:p2", workspace_id: "w1", tab_id: "w1:t1", agent: "codex", agent_status: "working" }],
  };
  const items = snapshotItems(s);
  assert.equal(find(items, "tab", "w1:t1").label, "w1:t1");
  assert.equal(find(items, "tab", "w1:t1").target.preview_pane_id, undefined, "3 panes, none focused, no layout");
  assert.equal(find(items, "workspace", "w1").target.preview_pane_id, undefined);
  assert.equal(find(items, "workspace", "w1").detail, "1 tab, 3 panes");
  assert.equal(find(items, "pane", "w1:p1").label, "Plugin title");
  assert.equal(find(items, "pane", "w1:p2").label, "proj");
  assert.equal(find(items, "pane", "w1:p3").label, "w1:p3");
  const a = find(items, "agent", "w1:p2");
  assert.equal(a.label, "codex proj", "unnamed agent: kind plus the folder of its pane's cwd");
  assert.equal(a.detail, "codex · working · ws");
  assert.equal(a.target.agent, "w1:p2");
});

test("snapshotItems: agent rows carry kind, folder and status", () => {
  const s: SessionSnapshot = {
    workspaces: [{ workspace_id: "w1", label: "ws" }],
    tabs: [],
    panes: [{ pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", cwd: "/pane/cwd" }],
    agents: [
      { pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", agent: "claude", agent_status: "blocked", cwd: "E:\\repos\\invented-app" },
      { pane_id: "w1:p2", workspace_id: "w1", tab_id: "w1:t1", display_agent: "Codex" },
      { pane_id: "w1:p3", workspace_id: "w1", tab_id: "w1:t1" },
      { pane_id: "w1:p4", workspace_id: "w1", tab_id: "w1:t1", agent: "claude", name: "reviewer", agent_status: "done", cwd: "/x/y" },
    ],
  };
  const items = snapshotItems(s);
  const a1 = find(items, "agent", "w1:p1");
  assert.equal(a1.label, "claude invented-app", "the agent's own cwd wins over the pane's");
  assert.equal(a1.detail, "claude · blocked · ws");
  const a2 = find(items, "agent", "w1:p2");
  assert.equal(a2.label, "Codex");
  assert.equal(a2.detail, "Codex · unknown · ws");
  const a3 = find(items, "agent", "w1:p3");
  assert.equal(a3.label, "w1:p3");
  assert.equal(a3.detail, "unknown · ws");
  const a4 = find(items, "agent", "w1:p4");
  assert.equal(a4.label, "reviewer");
  assert.equal(a4.detail, "claude · done · ws");
  assert.deepEqual(a4.target, {
    workspace_id: "w1",
    tab_id: "w1:t1",
    pane_id: "w1:p4",
    agent: "reviewer",
    preview_pane_id: "w1:p4",
    agent_badge: "reviewer",
    agent_status: "done",
  });
  assert.equal(a1.target.agent_badge, "claude", "unnamed agent: badge is its kind");
  assert.equal(a3.target.agent_badge, "agent");
  assert.equal(a3.target.agent_status, "unknown");
});

test("snapshotItems with a session: prefixed ids and details, merge stays unique", () => {
  const cur = snapshotItems(snap);
  const other = snapshotItems(snap, { session: "another" });
  const third = snapshotItems(snap, { session: "repos" });
  assertUniqueIds([...cur, ...other, ...third]);
  const t = find(other, "tab", "another/w2:t2");
  assert.equal(t.detail, "@another w2:t2 · beta proj");
  assert.equal(t.target.session, "another");
  assert.equal(t.target.tab_id, "w2:t2");
  for (const it of other) {
    assert.ok(it.detail.startsWith("@another "));
    assert.equal(it.target.session, "another");
  }
  for (const it of cur) assert.equal(it.target.session, undefined);
});

test("sessionItems: one per session with current/running/stopped", () => {
  const items = sessionItems(list, FZF_SOCK.toUpperCase(), "win32");
  assert.equal(items.length, 4);
  assert.deepEqual(items.map((i) => [i.label, i.detail]), [["default", "stopped"], ["another", "stopped"], ["fzf-test", "current"], ["repos", "stopped"]]);
  assert.deepEqual(find(items, "session", "fzf-test").target, { session: "fzf-test", running: "true", current: "true" });
  assert.deepEqual(find(items, "session", "repos").target, { session: "repos", running: "false", current: "false" });

  // case matters off Windows
  assert.equal(sessionItems(list, FZF_SOCK.toUpperCase(), "linux").find((i) => i.id === "fzf-test")?.detail, "running");
  assert.equal(sessionItems(list, undefined, "win32").find((i) => i.id === "fzf-test")?.detail, "running");
});

test("projectItems: matching on Windows-style paths", () => {
  const dirs = [
    "e:\\Repos\\github\\andradev-io\\herdr-plugin-fzf\\",
    "E:/repos/github/andradev-io/herdr-plugin-fzf",
    "C:\\Users\\USER\\AppData\\Local\\Temp\\claude\\s\\589871314931\\scratchpad\\proj-beta",
    "E:\\repos\\other",
  ];
  const items = projectItems(dirs, snap, "win32");
  assert.equal(items[0]?.target.workspace_id, "w1");
  assert.equal(items[0]?.label, "herdr-plugin-fzf");
  assert.equal(items[1]?.target.workspace_id, "w1");
  assert.equal(items[2]?.target.workspace_id, "w2");
  assert.deepEqual(items[3]?.target, { path: "E:\\repos\\other" });
  assert.equal(items[3]?.detail, "E:\\repos\\other");
  // off Windows the case differs, so no match
  assert.equal(projectItems(dirs, snap, "linux")[0]?.target.workspace_id, undefined);
  assert.equal(projectItems(dirs, null, "win32")[0]?.target.workspace_id, undefined);
});

test("projectItems: matching on POSIX-style paths", () => {
  const s: SessionSnapshot = {
    workspaces: [{ workspace_id: "w3", label: "api" }],
    tabs: [],
    panes: [{ pane_id: "w3:p1", workspace_id: "w3", tab_id: "w3:t1", cwd: "/home/u/src/api" }],
    agents: [],
  };
  const items = projectItems(["/home/u/src/api/", "/home/u/src/API", "/home/u/src/web"], s, "linux");
  assert.equal(items[0]?.target.workspace_id, "w3");
  assert.equal(items[1]?.target.workspace_id, undefined);
  assert.equal(items[2]?.target.workspace_id, undefined);
  assert.equal(items[0]?.label, "api");
  assert.equal(pathKey("/", "linux"), "/");
  assert.equal(pathKey("C:\\A\\b\\\\", "win32"), "c:/a/b");
});

let tmp = "";
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-fzf-sources-"));
  const mk = (...p: string[]): void => {
    fs.mkdirSync(path.join(tmp, ...p), { recursive: true });
  };
  mk("root1", "alpha", "inner");
  mk("root1", "beta");
  mk("root1", ".hidden", "x");
  mk("root1", "node_modules", "pkg");
  mk("root2", "gamma");
  fs.writeFileSync(path.join(tmp, "root1", "file.txt"), "x");
});
after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("findProjects: depth 1, skips dot folders, node_modules and files, ignores missing roots", async () => {
  const r1 = path.join(tmp, "root1");
  const r2 = path.join(tmp, "root2");
  const got = await findProjects([r1, r2, path.join(tmp, "missing"), r1], 1);
  assert.deepEqual(got, [path.join(r1, "alpha"), path.join(r1, "beta"), path.join(r2, "gamma")].sort());
});

test("findProjects: depth 2 includes grandchildren", async () => {
  const r1 = path.join(tmp, "root1");
  const got = await findProjects([r1], 2);
  assert.deepEqual(got, [path.join(r1, "alpha"), path.join(r1, "alpha", "inner"), path.join(r1, "beta")].sort());
});

test("findProjects: a symlink loop is listed but not entered", async (t) => {
  const r = path.join(tmp, "looproot");
  fs.mkdirSync(path.join(r, "a"), { recursive: true });
  try {
    fs.symlinkSync(r, path.join(r, "a", "back"), "junction");
  } catch {
    t.skip("cannot create links here");
    return;
  }
  const got = await findProjects([r], 4);
  assert.deepEqual(got, [path.join(r, "a"), path.join(r, "a", "back")]);
});

// ---- loadItems with a fake client ----

// claudeSessions off by default: tests must never read the real ~/.claude.
const CONFIG: Config = { projectRoots: [], projectDepth: 1, preview: true, otherSessions: true, claudeSessions: false, claudeSessionsMax: 50, startMode: "normal", popupSize: "auto", attachCommand: "auto" };

function runningList(): SessionList {
  return {
    sessions: [
      { name: "default", default: true, running: true, socket_path: "C:\\h\\herdr.sock" },
      { name: "fzf-test", running: true, socket_path: FZF_SOCK },
      { name: "another", running: true, socket_path: "C:\\h\\sessions\\another\\herdr.sock" },
      { name: "repos", running: false, socket_path: "C:\\h\\sessions\\repos\\herdr.sock" },
    ],
  };
}

function fakeClient(opts: { failCurrent?: boolean; failing?: string[]; calls?: string[] } = {}): SourceClient {
  const make = (session: string | undefined): SourceClient => ({
    async snapshot() {
      opts.calls?.push(session ?? "(current)");
      if (session === undefined && opts.failCurrent) throw new Error("server_not_running");
      if (session !== undefined && opts.failing?.includes(session)) throw new Error(`${session} broke`);
      return snap;
    },
    async sessionList() {
      return runningList();
    },
    withSession(name: string) {
      return make(name);
    },
  });
  return make(undefined);
}

test("loadItems: all good, order and other sessions", async () => {
  const calls: string[] = [];
  const projDir = path.join(tmp, "root2");
  const { items, warnings } = await loadItems(fakeClient({ calls }), { ...CONFIG, projectRoots: [projDir] }, { HERDR_SOCKET_PATH: FZF_SOCK });
  assert.deepEqual(warnings, []);
  assert.deepEqual(calls.sort(), ["(current)", "another", "default"]);
  assertUniqueIds(items);
  const per = snap.workspaces.length + snap.tabs.length + snap.panes.length + snap.agents.length;
  assert.equal(items.length, per * 3 + 4 + 1);
  // order: current kinds, then other sessions, then sessions, then projects
  assert.deepEqual(items.slice(0, per).map((i) => i.target.session), new Array(per).fill(undefined));
  assert.equal(items[0]?.kind, "workspace");
  assert.ok(items.slice(per, per * 3).every((i) => i.target.session === "default" || i.target.session === "another"));
  assert.deepEqual(items.slice(per * 3, per * 3 + 4).map((i) => i.kind), ["session", "session", "session", "session"]);
  assert.equal(items[items.length - 1]?.kind, "project");
  assert.equal(find(items, "session", "fzf-test").detail, "current");
});

test("loadItems: otherSessions false skips other snapshots", async () => {
  const calls: string[] = [];
  const { items } = await loadItems(fakeClient({ calls }), { ...CONFIG, otherSessions: false }, { HERDR_SOCKET_PATH: FZF_SOCK });
  assert.deepEqual(calls, ["(current)"]);
  assert.ok(items.every((i) => i.target.session === undefined || i.kind === "session"));
});

test("loadItems: one other session failing becomes a warning", async () => {
  const { items, warnings } = await loadItems(fakeClient({ failing: ["another"] }), CONFIG, { HERDR_SOCKET_PATH: FZF_SOCK });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /another/);
  assert.ok(items.some((i) => i.target.session === "default" && i.kind === "pane"));
  assert.ok(!items.some((i) => i.target.session === "another" && i.kind !== "session"));
});

test("loadItems: current snapshot failing keeps sessions and projects", async () => {
  const projDir = path.join(tmp, "root2");
  const { items, warnings } = await loadItems(
    fakeClient({ failCurrent: true }),
    { ...CONFIG, projectRoots: [projDir], otherSessions: false },
    { HERDR_SOCKET_PATH: FZF_SOCK },
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /current session/);
  assert.deepEqual([...new Set(items.map((i) => i.kind))], ["session", "project"]);
});

// ---- Claude sessions (fake loader; never the real ~/.claude) ----

const SID1 = "11111111-2222-4333-8444-555555555555";
const SID2 = "66666666-7777-4888-9999-000000000000";
const FZF_CWD = "E:\\repos\\github\\andradev-io\\herdr-plugin-fzf";
const NOW = new Date("2026-12-17T12:00:00Z");

function sessionsFixture(): ClaudeSession[] {
  return [
    { id: SID1, cwd: FZF_CWD.toUpperCase() + "\\", title: "Invented A", modified: new Date(NOW.getTime() - 120_000), gitBranch: "main", file: "a.jsonl" },
    { id: SID2, cwd: "D:\\nowhere\\other", title: "Invented B", modified: NOW, file: "b.jsonl" },
  ];
}

test("loadItems: Claude sessions enabled go last, with the max passed to the loader", async () => {
  const maxes: number[] = [];
  const { items, warnings } = await loadItems(
    fakeClient(),
    { ...CONFIG, otherSessions: false, claudeSessions: true, claudeSessionsMax: 7 },
    { HERDR_SOCKET_PATH: FZF_SOCK },
    {
      claudeSessions: async (max) => {
        maxes.push(max);
        return sessionsFixture();
      },
      now: () => NOW,
    },
  );
  assert.deepEqual(warnings, []);
  assert.deepEqual(maxes, [7]);
  assertUniqueIds(items);
  assert.deepEqual(items.slice(-2).map((i) => [i.kind, i.id]), [["claude", SID1], ["claude", SID2]]);
  assert.equal(items[items.length - 2]?.detail, `HERDR-PLUGIN-FZF · 2m · main · ${FZF_CWD.toUpperCase()}\\`);
});

test("loadItems: Claude sessions disabled never call the loader", async () => {
  let called = false;
  const { items } = await loadItems(fakeClient(), { ...CONFIG, claudeSessions: false }, { HERDR_SOCKET_PATH: FZF_SOCK }, {
    claudeSessions: async () => {
      called = true;
      return sessionsFixture();
    },
  });
  assert.equal(called, false);
  assert.ok(!items.some((i) => i.kind === "claude"));
});

test("loadItems: a failing Claude loader is a warning, the rest still loads", async () => {
  const { items, warnings } = await loadItems(fakeClient(), { ...CONFIG, otherSessions: false, claudeSessions: true }, { HERDR_SOCKET_PATH: FZF_SOCK }, {
    claudeSessions: async () => {
      throw new Error("EACCES: invented failure");
    },
  });
  assert.deepEqual(warnings, ["claude sessions: EACCES: invented failure"]);
  assert.ok(items.some((i) => i.kind === "workspace"));
  assert.ok(!items.some((i) => i.kind === "claude"));
});

test("loadItems: the default Claude loader reads CLAUDE_CONFIG_DIR, missing folder gives no items", async () => {
  const cfg = path.join(tmp, "claude-config-missing");
  const { items, warnings } = await loadItems(fakeClient(), { ...CONFIG, otherSessions: false, claudeSessions: true }, {
    HERDR_SOCKET_PATH: FZF_SOCK,
    CLAUDE_CONFIG_DIR: cfg,
  });
  assert.deepEqual(warnings, []);
  assert.ok(!items.some((i) => i.kind === "claude"));
});

test("claudeSessionItems: workspace_id when a pane of the snapshot is in the folder", () => {
  const items = claudeSessionItems(sessionsFixture(), snap, NOW, "win32");
  assert.equal(items[0]?.target.workspace_id, "w1", "case and trailing separator ignored on Windows");
  assert.equal(items[1]?.target.workspace_id, undefined);
  assert.deepEqual(claudeSessionItems(sessionsFixture(), null, NOW, "win32").map((i) => i.target.workspace_id), [undefined, undefined]);
  assert.equal(claudeSessionItems(sessionsFixture(), snap, NOW, "linux")[0]?.target.workspace_id, undefined, "case-sensitive elsewhere");
});
