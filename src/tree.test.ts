import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionSnapshot } from "./herdr.js";
import { projectItems, sessionItems, snapshotItems } from "./sources.js";
import { buildRows, rowKey, rowOffsets, rowParts, type Row } from "./tree.js";
import type { Item } from "./types.js";

// --- fixture helpers -----------------------------------------------------------

interface PaneSpec {
  id: string; // "p1"
  cwd?: string;
  title?: string;
  agent?: { kind: string; status: string; name?: string };
}
interface TabSpec {
  id: string; // "t1"
  label?: string;
  panes: PaneSpec[];
}
interface WsSpec {
  id: string; // "w1"
  label: string;
  tabs: TabSpec[];
}

/** A snapshot shaped like Herdr's: the first tab of each workspace is active, the first pane of each tab focused. */
function snapshot(spaces: WsSpec[]): SessionSnapshot {
  const s: SessionSnapshot = { workspaces: [], tabs: [], panes: [], agents: [], layouts: [] };
  for (const w of spaces) {
    s.workspaces.push({ workspace_id: w.id, label: w.label, active_tab_id: `${w.id}:${w.tabs[0]?.id ?? "t1"}` });
    for (const t of w.tabs) {
      const tabId = `${w.id}:${t.id}`;
      s.tabs.push({ tab_id: tabId, workspace_id: w.id, label: t.label ?? t.id.slice(1) });
      s.layouts?.push({ workspace_id: w.id, tab_id: tabId, focused_pane_id: `${w.id}:${t.panes[0]?.id ?? "p1"}` });
      for (const p of t.panes) {
        const paneId = `${w.id}:${p.id}`;
        s.panes.push({ pane_id: paneId, workspace_id: w.id, tab_id: tabId, cwd: p.cwd ?? null, title: p.title ?? null });
        if (p.agent) {
          s.agents.push({
            pane_id: paneId,
            workspace_id: w.id,
            tab_id: tabId,
            agent: p.agent.kind,
            agent_status: p.agent.status,
            name: p.agent.name ?? null,
          });
        }
      }
    }
  }
  return s;
}

const HOME = "C:\\Users\\alex";

const tree = (items: Item[]): Row[] => buildRows(items, { scope: "all", query: "" }).rows;

/** One line per row: indent, label, `{badge}`, `| detail`; headers as `# label`. */
function outline(rows: readonly Row[]): string[] {
  return rows.map((r) => {
    if (r.item === null) return `# ${r.label}`;
    let s = "  ".repeat(r.depth) + r.label;
    if (r.badge) s += ` {${r.badge}}`;
    if (r.detail) s += ` | ${r.detail}`;
    return s;
  });
}

// --- hiding rules ----------------------------------------------------------------

test("tree: a one-tab one-pane workspace is a single row with its cwd", () => {
  const items = snapshotItems(snapshot([{ id: "w1", label: "alex", tabs: [{ id: "t1", panes: [{ id: "p1", cwd: HOME, title: "alex" }] }] }]));
  assert.deepEqual(outline(tree(items)), [`alex | ${HOME}`]);
});

test("tree: one tab with two panes shows the panes under the workspace, no tab row", () => {
  const items = snapshotItems(
    snapshot([{ id: "w1", label: "api", tabs: [{ id: "t1", panes: [{ id: "p1", cwd: "E:\\api", title: "shell" }, { id: "p2", cwd: "E:\\api\\src", title: "build" }] }] }]),
  );
  const rows = tree(items);
  assert.deepEqual(outline(rows), ["api | E:\\api", "  shell", "  build | E:\\api\\src"]);
  assert.equal(rows[1]?.parent, rows[0]);
  assert.equal(rows[2]?.item?.kind, "pane");
});

test("tree: a single pane with an agent is shown, with the agent as a badge", () => {
  const items = snapshotItems(
    snapshot([{ id: "w1", label: "api", tabs: [{ id: "t1", panes: [{ id: "p1", cwd: "E:\\api", title: "claude", agent: { kind: "claude", status: "working" } }] }] }]),
  );
  const rows = tree(items);
  assert.deepEqual(outline(rows), ["api | E:\\api", "  claude {claude working}"]);
  assert.ok(!rows.some((r) => r.item?.kind === "agent"), "no separate agent row");
});

test("tree: a named agent's badge uses its name", () => {
  const items = snapshotItems(
    snapshot([{ id: "w1", label: "api", tabs: [{ id: "t1", panes: [{ id: "p1", cwd: "E:\\api", title: "x", agent: { kind: "claude", status: "idle", name: "reviewer" } }] }] }]),
  );
  assert.equal(tree(items)[1]?.badge, "reviewer idle");
});

test("tree: several tabs and panes; single-pane tabs show no pane row", () => {
  const items = snapshotItems(
    snapshot([
      {
        id: "w2",
        label: "api",
        tabs: [
          { id: "t1", panes: [{ id: "p1", cwd: "E:\\api", title: "shell" }, { id: "p2", cwd: "E:\\api", title: "tests" }] },
          { id: "t2", label: "logs", panes: [{ id: "p3", cwd: "E:\\api", title: "tail" }] },
          { id: "t3", panes: [{ id: "p4", cwd: "E:\\api", title: "claude", agent: { kind: "claude", status: "working" } }] },
        ],
      },
    ]),
  );
  const rows = tree(items);
  assert.deepEqual(outline(rows), [
    "api | 3 tabs · E:\\api",
    "  tab 1",
    "    shell",
    "    tests",
    "  logs",
    "  tab 3",
    "    claude {claude working}",
  ]);
  assert.equal(rows[2]?.parent, rows[1]);
  assert.equal(rows[1]?.parent, rows[0]);
  assert.equal(rows[6]?.parent, rows[5]);
  assert.equal(rows[0]?.parent, null);
});

test("tree: ids appear only on rows whose label repeats a sibling's", () => {
  const items = snapshotItems(
    snapshot([
      { id: "w1", label: "alex", tabs: [{ id: "t1", panes: [{ id: "p1", cwd: HOME, title: "pwsh" }, { id: "p2", cwd: HOME, title: "pwsh" }, { id: "p3", cwd: HOME, title: "vim" }] }] },
      { id: "w2", label: "alex", tabs: [{ id: "t1", panes: [{ id: "p1", cwd: HOME, title: "alex" }] }] },
    ]),
  );
  assert.deepEqual(outline(tree(items)), [
    `alex | w1 · ${HOME}`,
    "  pwsh | w1:p1",
    "  pwsh | w1:p2",
    "  vim",
    `alex | w2 · ${HOME}`,
  ]);
});

test("tree: a pane shows its cwd only when it differs from the workspace row's", () => {
  const items = snapshotItems(
    snapshot([{ id: "w1", label: "api", tabs: [{ id: "t1", panes: [{ id: "p1", cwd: "E:\\API", title: "a" }, { id: "p2", cwd: "E:\\other", title: "b" }, { id: "p3", title: "c" }] }] }]),
  );
  const rows = tree(items);
  assert.equal(rows[1]?.detail, "", "same folder");
  assert.equal(rows[2]?.detail, "E:\\other");
  assert.equal(rows[3]?.detail, "", "no cwd known");
});

// --- sections ----------------------------------------------------------------------

const ONE = snapshot([{ id: "w1", label: "alex", tabs: [{ id: "t1", panes: [{ id: "p1", cwd: HOME, title: "alex" }] }] }]);
const SESSIONS = sessionItems(
  {
    sessions: [
      { name: "default", running: true, socket_path: "S1" },
      { name: "another", running: true, socket_path: "S2" },
      { name: "old", running: false, socket_path: "S3" },
    ],
  },
  "S1",
);
const CLAUDE: Item = {
  kind: "claude",
  id: "c1",
  label: "fix the footer row",
  detail: "invented-app · 2h · main · E:\\code\\invented-app",
  target: { session_id: "c1", cwd: "E:\\code\\invented-app", file: "x.jsonl" },
};

test("tree: sections Sessions, Projects and Claude; empty ones are omitted", () => {
  const items = [...snapshotItems(ONE), ...SESSIONS.slice(0, 1), ...projectItems(["E:\\code\\invented-app"], null), CLAUDE];
  const rows = tree(items);
  assert.deepEqual(outline(rows), [
    `alex | ${HOME}`,
    "# Sessions",
    "  default | current",
    "# Projects",
    "  invented-app | E:\\code\\invented-app",
    "# Claude",
    "  fix the footer row | invented-app · 2h · main",
  ]);
  const headers = rows.filter((r) => r.item === null);
  assert.ok(headers.every((h) => !h.selectable));
  assert.deepEqual(outline(tree(snapshotItems(ONE))), [`alex | ${HOME}`], "no sections without rows");
  assert.deepEqual(outline(tree([CLAUDE])), ["# Claude", "  fix the footer row | invented-app · 2h · main"]);
});

test("tree: another running session nests its workspaces with the same rules", () => {
  const other = snapshotItems(
    snapshot([
      { id: "w1", label: "remote", tabs: [{ id: "t1", panes: [{ id: "p1", cwd: "/srv", title: "a" }, { id: "p2", cwd: "/srv/x", title: "b" }] }] },
    ]),
    { session: "another" },
  );
  const rows = tree([...snapshotItems(ONE), ...other, ...SESSIONS]);
  assert.deepEqual(outline(rows), [
    `alex | ${HOME}`,
    "# Sessions",
    "  default | current",
    "  another | running",
    "    remote | /srv",
    "      a",
    "      b | /srv/x",
    "  old | stopped",
  ]);
  const remote = rows[4];
  assert.equal(remote?.parent, rows[3]);
  assert.equal(rows[5]?.parent, remote);
  assert.equal(remote?.item?.target.session, "another");
});

// --- query mode ------------------------------------------------------------------------

const MIXED = [
  ...snapshotItems(
    snapshot([
      { id: "w1", label: "alex", tabs: [{ id: "t1", panes: [{ id: "p1", cwd: HOME, title: "alex" }] }] },
      {
        id: "w2",
        label: "api",
        tabs: [
          { id: "t1", panes: [{ id: "p1", cwd: "E:\\api", title: "server" }, { id: "p2", cwd: "E:\\api", title: "tests" }] },
          { id: "t2", label: "logs", panes: [{ id: "p3", cwd: "E:\\api", title: "tail" }] },
        ],
      },
    ]),
  ),
  ...SESSIONS,
  ...projectItems(["E:\\code\\tailwind"], null),
];

test("query in scope all: matches with their ancestors, in tree order, ancestors dimmed", () => {
  const { rows, best } = buildRows(MIXED, { scope: "all", query: "tail" });
  assert.deepEqual(outline(rows), ["api | 2 tabs · E:\\api", "  logs", "    tail", "# Projects", "  tailwind | E:\\code\\tailwind"]);
  assert.equal(rows[0]?.dim, true);
  assert.equal(rows[1]?.dim, true);
  assert.equal(rows[2]?.dim, false);
  assert.ok(rows[0]?.selectable && rows[1]?.selectable, "dimmed ancestors stay selectable");
  assert.equal(rows[2]?.parent, rows[1]);
  assert.equal(rows[1]?.parent, rows[0]);
  // best match first: "tail" (exact label) ranks above "tailwind"
  assert.equal(rows[best]?.label, "tail");
});

test("query in scope all: hiding is off, so a lone pane can be found", () => {
  const { rows } = buildRows(MIXED, { scope: "all", query: "alex" });
  // the one-tab one-pane workspace "alex" is a single row without a query; with one, its tab and pane are listed
  assert.deepEqual(outline(rows).slice(0, 3), [`alex | ${HOME}`, "  tab 1", "    alex"]);
});

test("query in scope all: the selection starts on the best-ranked match, not the first row", () => {
  const { rows, best } = buildRows(MIXED, { scope: "all", query: "ta" });
  const firstMatch = rows.findIndex((r) => r.selectable && !r.dim);
  assert.equal(rows[firstMatch]?.label, "tab 1", "a weaker match (`tab 1`) comes first in tree order");
  assert.equal(rows[best]?.label, "tail", "but the best label match is selected");
  assert.ok(best > firstMatch);
});

test("query in scope all: the agent badge is searchable and highlighted", () => {
  const items = snapshotItems(
    snapshot([{ id: "w1", label: "api", tabs: [{ id: "t1", panes: [{ id: "p1", cwd: "E:\\api", title: "shell", agent: { kind: "claude", status: "blocked" } }] }] }]),
  );
  const { rows, best } = buildRows(items, { scope: "all", query: "blocked" });
  const row = rows[best];
  assert.ok(row);
  const key = rowKey(row);
  assert.equal(row.positions.map((p) => key[p]).join(""), "blocked");
  assert.ok(row.positions.every((p) => p >= rowOffsets(row).badge));
});

test("query in scope all: no match gives no rows", () => {
  const { rows, best } = buildRows(MIXED, { scope: "all", query: "zzzzqq" });
  assert.deepEqual(rows, []);
  assert.equal(best, -1);
});

// --- flat scopes ---------------------------------------------------------------------------

test("flat scopes: one kind, load order without a query, ranked with one, nothing hidden", () => {
  const panes = buildRows(MIXED, { scope: "pane", query: "" });
  assert.deepEqual(
    panes.rows.map((r) => r.label),
    ["alex", "server", "tests", "tail"],
  );
  assert.ok(panes.rows.every((r) => r.depth === 0 && r.parent === null && r.selectable));
  assert.ok(panes.rows[1]?.detail.includes("api"), "flat detail names the parents");
  const ranked = buildRows(MIXED, { scope: "pane", query: "tes" });
  assert.equal(ranked.rows[0]?.label, "tests");
  assert.equal(ranked.best, 0);
  const sessions = buildRows(MIXED, { scope: "session", query: "" });
  assert.deepEqual(sessions.rows.map((r) => r.label), ["default", "another", "old"]);
});

test("flat scope agent lists the agents as rows", () => {
  const items = snapshotItems(
    snapshot([{ id: "w1", label: "api", tabs: [{ id: "t1", panes: [{ id: "p1", cwd: "E:\\api", title: "x", agent: { kind: "claude", status: "idle", name: "reviewer" } }] }] }]),
  );
  const { rows } = buildRows(items, { scope: "agent", query: "" });
  assert.deepEqual(rows.map((r) => [r.item?.kind, r.label]), [["agent", "reviewer"]]);
});

test("rowParts, rowKey and rowOffsets agree", () => {
  const r = { label: "pane", badge: "claude idle", detail: "E:\\x" };
  assert.deepEqual(rowParts(r), { label: "pane", detail: "claude idle  E:\\x" });
  assert.equal(rowKey(r), "pane  claude idle  E:\\x");
  assert.deepEqual(rowOffsets(r), { badge: 6, detail: 19 });
  assert.deepEqual(rowOffsets({ label: "ab", detail: "cd" }), { badge: -1, detail: 4 });
  assert.deepEqual(rowOffsets({ label: "ab", badge: "b", detail: "" }), { badge: 4, detail: -1 });
  assert.equal(rowKey({ label: "ab", detail: "" }), "ab");
});

test("tree: a numbered tab is labelled `tab N` and ranked on that same text", () => {
  const items = snapshotItems(
    snapshot([{ id: "w1", label: "api", tabs: [{ id: "t1", panes: [{ id: "p1", cwd: "E:\\api", title: "a" }] }, { id: "t2", label: "7", panes: [{ id: "p2", cwd: "E:\\api", title: "b" }] }] }]),
  );
  const rows = tree(items);
  assert.deepEqual(rows.slice(1).map((r) => [r.label, r.detail]), [["tab 1", ""], ["tab 7", ""]]);
  const { rows: found, best } = buildRows(items, { scope: "all", query: "tab7" });
  const row = found[best];
  assert.ok(row);
  assert.equal(row.label, "tab 7");
  assert.equal(row.positions.map((p) => rowKey(row)[p]).join(""), "tab7");
});
