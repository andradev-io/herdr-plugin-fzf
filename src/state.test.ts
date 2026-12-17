import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionSnapshot } from "./herdr.js";
import { sessionItems, snapshotItems } from "./sources.js";
import {
  effectiveScope,
  initState,
  parseMode,
  parseScope,
  resize,
  selectedItem,
  setItems,
  setMessage,
  previewRequested,
  setPreview,
  step,
  toView,
  warningMessage,
  type PickerState,
} from "./state.js";
import { rowKey } from "./tree.js";
import type { KeyEvent, Size } from "./tui.js";
import type { Item, Kind } from "./types.js";

const size: Size = { cols: 100, rows: 12 }; // 10 list rows (prompt, scope bar; no footer below 14 rows)

function item(kind: Kind, id: string, label: string, detail = ""): Item {
  return { kind, id, label, detail, target: {} };
}

/** Flat items, no tree relations. */
const ITEMS: Item[] = [
  item("workspace", "w1", "alpha", "2 tabs"),
  item("workspace", "w2", "beta proj", "1 tab"),
  item("tab", "w1:t1", "editor", "w1:t1 · alpha"),
  item("pane", "w1:p1", "shell", "w1:p1 · alpha"),
  item("agent", "w2:p2", "reviewer", "claude · idle"),
  item("session", "default", "default", "current"),
  item("project", "/r/fzf", "fzf", "/r/fzf"),
  item("claude", "c1", "fix the footer", "fzf · 2h"),
];

function many(n: number): Item[] {
  return Array.from({ length: n }, (_, i) => item("tab", `t${i}`, `tab ${i}`));
}

/**
 * Tree fixture: workspace "alex" (one tab, one pane: a single row), workspace "api" with two
 * tabs (tab 1 split in two panes), two sessions.
 *   0 alex
 *   1 api
 *   2   tab 1
 *   3     server
 *   4     tests
 *   5   logs
 *   6 # Sessions
 *   7   default
 *   8   another
 */
function treeItems(): Item[] {
  const snap: SessionSnapshot = {
    workspaces: [
      { workspace_id: "w1", label: "alex", active_tab_id: "w1:t1" },
      { workspace_id: "w2", label: "api", active_tab_id: "w2:t1" },
    ],
    tabs: [
      { tab_id: "w1:t1", workspace_id: "w1", label: "1" },
      { tab_id: "w2:t1", workspace_id: "w2", label: "1" },
      { tab_id: "w2:t2", workspace_id: "w2", label: "logs" },
    ],
    panes: [
      { pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", cwd: "C:\\Users\\alex", title: "alex" },
      { pane_id: "w2:p1", workspace_id: "w2", tab_id: "w2:t1", cwd: "E:\\api", title: "server" },
      { pane_id: "w2:p2", workspace_id: "w2", tab_id: "w2:t1", cwd: "E:\\api", title: "tests" },
      { pane_id: "w2:p3", workspace_id: "w2", tab_id: "w2:t2", cwd: "E:\\api", title: "tail" },
    ],
    agents: [],
    layouts: [],
  };
  const sessions = sessionItems(
    { sessions: [{ name: "default", running: true, socket_path: "S1" }, { name: "another", running: false, socket_path: "S2" }] },
    "S1",
  );
  return [...snapshotItems(snap), ...sessions];
}

const key = (type: Exclude<KeyEvent["type"], "char">): KeyEvent => ({ type }) as KeyEvent;
const ch = (text: string): KeyEvent => ({ type: "char", text });

function run(state: PickerState, ...events: KeyEvent[]): PickerState {
  let s = state;
  for (const e of events) s = step(s, e, size).state;
  return s;
}

const labels = (s: PickerState): string[] => s.rows.map((r) => r.label);
const selLabel = (s: PickerState): string | undefined => s.rows[s.selected]?.label;
const filter = (opts: Parameters<typeof initState>[0] = {}): PickerState => initState({ ...opts, mode: "filter" });

// --- init and startMode ---------------------------------------------------------------

test("initState: normal mode by default, startMode filter honoured", () => {
  assert.equal(initState({ items: ITEMS }).mode, "normal");
  assert.equal(initState({ items: ITEMS, mode: "filter" }).mode, "filter");
});

test("initState: flat scope keeps load order; the tree selects its first selectable row", () => {
  const w = initState({ items: ITEMS, scope: "workspace" });
  assert.deepEqual(labels(w), ["alpha", "beta proj"]);
  assert.equal(w.selected, 0);
  const sessionsOnly = initState({ items: treeItems().filter((i) => i.kind === "session") });
  assert.deepEqual(labels(sessionsOnly), ["Sessions", "default", "another"]);
  assert.equal(sessionsOnly.selected, 1, "the header is skipped");
});

// --- normal mode movement --------------------------------------------------------------

test("normal: j/k, Down/Up and Ctrl+N/Ctrl+P move and wrap", () => {
  let s = initState({ items: ITEMS, scope: "workspace" });
  s = run(s, ch("j"));
  assert.equal(s.selected, 1);
  s = run(s, ch("j"));
  assert.equal(s.selected, 0, "wraps down");
  s = run(s, ch("k"));
  assert.equal(s.selected, 1, "wraps up");
  s = run(s, key("up"), key("down"), key("down"));
  assert.equal(s.selected, 0);
  s = run(s, key("ctrl-n"));
  assert.equal(s.selected, 1);
  s = run(s, key("ctrl-p"));
  assert.equal(s.selected, 0);
  assert.equal(s.mode, "normal");
  assert.equal(s.query, "");
});

test("normal: a run of keys in one event is handled key by key", () => {
  const s = run(initState({ items: many(5), scope: "tab" }), ch("jjj"));
  assert.equal(s.selected, 3);
  assert.equal(s.query, "");
  const r = step(initState({ items: many(5), scope: "tab" }), ch("jq"), size);
  assert.deepEqual(r.effect, { type: "cancel" });
});

test("normal: g/Home and G/End go to the first and last row", () => {
  let s = run(initState({ items: many(25), scope: "tab" }), ch("G"));
  assert.equal(s.selected, 24);
  assert.equal(s.offset, 15);
  s = run(s, ch("g"));
  assert.equal(s.selected, 0);
  assert.equal(s.offset, 0);
  s = run(s, key("end"));
  assert.equal(s.selected, 24);
  s = run(s, key("home"));
  assert.equal(s.selected, 0);
});

test("normal: PageUp/PageDown move by a page and stop at the ends", () => {
  let s = initState({ items: many(25), scope: "tab" });
  s = run(s, key("pagedown"));
  assert.equal(s.selected, 10);
  assert.equal(s.offset, 1);
  s = run(s, key("pagedown"), key("pagedown"));
  assert.equal(s.selected, 24);
  assert.equal(s.offset, 15);
  s = run(s, key("pageup"));
  assert.equal(s.selected, 14);
  assert.equal(s.offset, 14);
  s = run(s, key("pageup"), key("pageup"));
  assert.equal(s.selected, 0);
  assert.equal(s.offset, 0);
});

test("normal: wraparound scrolls the window to the selection", () => {
  const s = run(initState({ items: many(25), scope: "tab" }), ch("k"));
  assert.equal(s.selected, 24);
  assert.equal(s.offset, 15);
  const t = run(s, ch("j"));
  assert.equal(t.selected, 0);
  assert.equal(t.offset, 0);
});

test("normal: h/Left selects the parent row, l/Right the first child", () => {
  let s = initState({ items: treeItems() });
  assert.deepEqual(labels(s), ["alex", "api", "tab 1", "server", "tests", "logs", "Sessions", "default", "another"]);
  s = run(s, ch("h"));
  assert.equal(s.selected, 0, "top level: no-op");
  s = run(s, ch("l"));
  assert.equal(s.selected, 0, "no children: no-op");
  s = run(s, ch("j"), ch("l"));
  assert.equal(selLabel(s), "tab 1");
  s = run(s, key("right"));
  assert.equal(selLabel(s), "server");
  s = run(s, ch("j"), ch("h"));
  assert.equal(selLabel(s), "tab 1", "parent of tests");
  s = run(s, key("left"));
  assert.equal(selLabel(s), "api");
  s = run(s, ch("G"), ch("h"));
  assert.equal(selLabel(s), "another", "section entries have no parent");
});

test("normal: section headers are skipped by movement and by wraparound", () => {
  let s = initState({ items: treeItems() });
  s = run(s, ch("jjjjj"));
  assert.equal(selLabel(s), "logs");
  s = run(s, ch("j"));
  assert.equal(selLabel(s), "default", "skips the Sessions header");
  s = run(s, ch("k"));
  assert.equal(selLabel(s), "logs");
  const only = initState({ items: treeItems().filter((i) => i.kind === "session") });
  let o = run(only, ch("k"));
  assert.equal(selLabel(o), "another", "wraps to the last row");
  o = run(o, ch("j"));
  assert.equal(selLabel(o), "default", "wraps past the header at the top");
  o = run(o, key("home"));
  assert.equal(selLabel(o), "default");
  o = run(o, key("pageup"));
  assert.equal(selLabel(o), "default", "paging never lands on a header");
});

test("normal: other printable keys and editing keys do nothing", () => {
  const s = initState({ items: ITEMS });
  for (const e of [ch("x"), ch("z"), ch("1"), ch("Q"), key("backspace"), key("ctrl-u"), key("ctrl-w"), key("delete")]) {
    const r = step(s, e, size);
    assert.deepEqual(r.effect, { type: "none" });
    assert.equal(r.state, s, JSON.stringify(e));
  }
});

// --- scope keys -----------------------------------------------------------------------------

test("normal: scope keys 0 s w t p a d c pick the scope", () => {
  const want: Array<[string, string, string[]]> = [
    ["s", "session", ["default"]],
    ["w", "workspace", ["alpha", "beta proj"]],
    ["t", "tab", ["editor"]],
    ["p", "pane", ["shell"]],
    ["a", "agent", ["reviewer"]],
    ["d", "project", ["fzf"]],
    ["c", "claude", ["fix the footer"]],
  ];
  for (const [k, scope, rows] of want) {
    const s = run(initState({ items: ITEMS }), ch(k));
    assert.equal(s.tabScope, scope, k);
    assert.equal(effectiveScope(s), scope);
    assert.deepEqual(labels(s), rows, k);
    assert.equal(s.mode, "normal");
    const back = run(s, ch("0"));
    assert.equal(back.tabScope, "all");
  }
});

test("Tab/Shift+Tab cycle the scope in both modes and reset the selection", () => {
  let s = run(initState({ items: ITEMS }), key("down"), key("down"));
  s = run(s, key("tab"));
  assert.equal(s.tabScope, "session");
  assert.equal(s.selected, 0);
  s = run(s, key("shift-tab"), key("shift-tab"));
  assert.equal(s.tabScope, "claude");
  let f = run(filter({ items: ITEMS }), key("tab"));
  assert.equal(f.tabScope, "session");
  f = run(f, key("shift-tab"));
  assert.equal(f.tabScope, "all");
  assert.equal(f.mode, "filter");
});

test("a typed scope prefix wins over the chosen scope while present", () => {
  let s = filter({ items: ITEMS, scope: "agent" });
  s = run(s, ch("w "));
  assert.equal(effectiveScope(s), "workspace");
  assert.equal(toView(s).scope, "workspace");
  s = run(s, ch("bet"));
  assert.deepEqual(labels(s), ["beta proj"]);
  s = run(s, key("tab"));
  assert.equal(s.tabScope, "project");
  assert.equal(effectiveScope(s), "workspace");
  s = run(s, key("ctrl-u"));
  assert.equal(effectiveScope(s), "project");
  assert.deepEqual(labels(s), ["fzf"]);
});

// --- modes ------------------------------------------------------------------------------------

test("/ enters filter mode keeping the query; typing then appends", () => {
  let s = initState({ items: ITEMS });
  s = run(s, ch("/"));
  assert.equal(s.mode, "filter");
  s = run(s, ch("jk"));
  assert.equal(s.query, "jk", "letters are text in filter mode");
  s = run(s, key("escape"));
  assert.equal(s.mode, "normal");
  assert.equal(s.query, "jk", "Esc in filter keeps the query");
  s = run(s, ch("/"), ch("x"));
  assert.equal(s.query, "jkx", "the kept query is edited further");
  const fast = run(initState({ items: ITEMS }), ch("/rev"));
  assert.equal(fast.mode, "filter");
  assert.equal(fast.query, "rev");
});

test("filter: text, Backspace by code point, Ctrl+U and Ctrl+W", () => {
  let s = run(filter({ items: ITEMS }), ch("rev"));
  assert.equal(selLabel(s), "reviewer");
  s = run(s, key("backspace"));
  assert.equal(s.query, "re");
  s = run(s, key("ctrl-u"));
  assert.equal(s.query, "");
  assert.equal(s.mode, "filter");
  s = run(s, ch("a😀"), key("backspace"));
  assert.equal(s.query, "a");
  s = run(s, key("ctrl-u"), ch("foo bar  "), key("ctrl-w"));
  assert.equal(s.query, "foo ");
  s = run(s, key("ctrl-w"));
  assert.equal(s.query, "");
  s = run(s, ch("w foo"), key("ctrl-w"));
  assert.equal(s.query, "w ");
});

test("filter: Backspace on an empty query returns to normal mode", () => {
  let s = run(filter({ items: ITEMS }), ch("a"), key("backspace"));
  assert.equal(s.mode, "filter");
  s = run(s, key("backspace"));
  assert.equal(s.mode, "normal");
  assert.equal(s.query, "");
});

test("Esc: in normal clears a query first, then quits", () => {
  let s = run(filter({ items: ITEMS }), ch("rev"), key("escape"));
  assert.equal(s.mode, "normal");
  const r1 = step(s, key("escape"), size);
  assert.deepEqual(r1.effect, { type: "none" });
  s = r1.state;
  assert.equal(s.query, "");
  assert.equal(s.rows.filter((r) => r.selectable).length, ITEMS.length);
  assert.deepEqual(step(s, key("escape"), size).effect, { type: "cancel" });
});

test("q and Ctrl+C quit in normal mode; in filter q is text and Ctrl+C quits", () => {
  const n = initState({ items: ITEMS });
  assert.deepEqual(step(n, ch("q"), size).effect, { type: "cancel" });
  assert.deepEqual(step(n, key("ctrl-c"), size).effect, { type: "cancel" });
  const f = filter({ items: ITEMS });
  const r = step(f, ch("q"), size);
  assert.deepEqual(r.effect, { type: "none" });
  assert.equal(r.state.query, "q");
  assert.deepEqual(step(f, key("ctrl-c"), size).effect, { type: "cancel" });
});

test("filter: Up/Down, Ctrl+P/Ctrl+N and PageUp/PageDown move; Home/End/Left/Right do nothing", () => {
  let s = filter({ items: many(25), scope: "tab" });
  s = run(s, key("down"), key("ctrl-n"));
  assert.equal(s.selected, 2);
  s = run(s, key("up"), key("ctrl-p"), key("up"));
  assert.equal(s.selected, 24, "wraps");
  s = run(s, key("pageup"));
  assert.equal(s.selected, 14);
  s = run(s, key("pagedown"));
  assert.equal(s.selected, 24);
  for (const k of ["home", "end", "left", "right", "delete"] as const) {
    const r = step(s, key(k), size);
    assert.equal(r.state, s, k);
  }
});

// --- selection after typing, enter ----------------------------------------------------------------

test("typing selects the best match, not the first row", () => {
  const s = run(filter({ items: treeItems() }), ch("ta"));
  const first = s.rows.findIndex((r) => r.selectable && !r.dim);
  assert.equal(selLabel(s), "tail");
  assert.ok(s.selected > first, "a weaker match sits above it");
  assert.equal(selectedItem(s)?.id, "w2:p3");
});

test("query change resets the selection; scope change too", () => {
  let s = run(filter({ items: many(25), scope: "tab" }), key("pageup"));
  s = run(s, ch("tab"));
  assert.equal(s.selected, 0);
  assert.equal(s.offset, 0);
});

test("Enter opens the selected item in both modes; nothing with no rows", () => {
  const s = run(initState({ items: ITEMS, scope: "workspace" }), ch("j"));
  assert.deepEqual(step(s, key("enter"), size).effect, { type: "accept", item: ITEMS[1] });
  const t = run(filter({ items: treeItems() }), ch("tests"));
  const r = step(t, key("enter"), size);
  assert.equal(r.effect.type, "accept");
  assert.equal(r.effect.type === "accept" ? r.effect.item.id : "", "w2:p2");
  const empty = run(filter({ items: ITEMS }), ch("qqqqq"));
  assert.equal(empty.rows.length, 0);
  assert.deepEqual(step(empty, key("enter"), size).effect, { type: "none" });
  assert.deepEqual(step(initState(), key("enter"), size).effect, { type: "none" });
  const moved = run(empty, key("down"), key("up"), key("pagedown"));
  assert.equal(moved.selected, 0);
});

// --- reload, resize, view ---------------------------------------------------------------------------

test("setItems keeps the query and the selected item when it still exists", () => {
  let s = run(filter({ items: ITEMS }), ch("a"), key("down"));
  const chosen = selectedItem(s);
  assert.ok(chosen);
  const reloaded = [item("tab", "new", "zzz"), ...ITEMS.map((i) => ({ ...i, target: { fresh: "1" } }))];
  s = setItems(s, reloaded, size);
  assert.equal(s.query, "a");
  assert.equal(s.mode, "filter");
  assert.equal(selectedItem(s)?.id, chosen.id);
  assert.equal(selectedItem(s)?.target.fresh, "1");
});

test("setItems before load: typing is kept and filters the new items", () => {
  let s = initState({ message: "loading…", mode: "filter" });
  s = run(s, ch("rev"));
  assert.equal(s.rows.length, 0);
  s = setItems(s, ITEMS);
  assert.equal(s.query, "rev");
  assert.equal(selLabel(s), "reviewer");
});

test("setItems and resize keep the selection visible", () => {
  let s = run(initState({ items: many(25), scope: "tab" }), ch("G"));
  s = setItems(s, many(30), size);
  assert.equal(s.selected, 24);
  assert.ok(s.offset <= 24 && s.offset + 10 > 24);
  s = resize(s, { cols: 80, rows: 4 }); // 3 list rows
  assert.equal(s.offset, 22);
});

test("setMessage, setPreview and toView", () => {
  let s = initState({ items: ITEMS, message: "loading…" });
  assert.equal(toView(s).message, "loading…");
  s = setMessage(s, null);
  assert.equal(toView(s).message, null);
  s = setPreview(s, { title: "alpha", lines: ["x"] });
  const v = toView(s);
  assert.deepEqual(v.preview, { title: "alpha", lines: ["x"] });
  assert.equal(v.mode, "normal");
  assert.equal(v.scope, "all");
  assert.equal(v.tree, true);
  assert.equal(v.rows.filter((r) => r.selectable).length, ITEMS.length);
  assert.equal(toView(run(s, ch("w"))).tree, false);
});

test("view positions line up with each row's key", () => {
  const queries = ["rev", "clau idle", "alp", "w1 al", "fzf", "beta", "tail", "api ser"];
  for (const items of [ITEMS, treeItems()]) {
    for (const q of queries) {
      const v = toView(run(filter({ items }), ch(q)));
      for (const r of v.rows) {
        const text = rowKey(r);
        assert.ok(r.positions.every((p) => p >= 0 && p < text.length), `${q} on ${text}`);
        if (r.dim || r.item === null) continue;
        const got = r.positions.map((p) => text[p] ?? "").join("").toLowerCase();
        assert.equal([...got].sort().join(""), [...q.replace(/\s+/g, "").toLowerCase()].sort().join(""), `${q} on ${text}`);
      }
    }
  }
});

test("typing ranks a label match above a detail match", () => {
  const rows = [
    item("pane", "w2:p3", "api", "w2:p3 · api · 1 · C:\\Users\\alex\\repos\\api"),
    item("pane", "w1:p1", "alex", "w1:p1 · alex · 1 · C:\\Users\\alex"),
  ];
  const s = run(filter({ items: rows, scope: "pane" }), ch("a"), ch("l"), ch("e"));
  assert.deepEqual(labels(s), ["alex", "api"]);
  assert.deepEqual(s.rows[0]?.positions, [0, 1, 2]);
});

test("query operators work through step", () => {
  const flat = (q: string): string[] => labels(run(filter({ items: ITEMS, scope: "workspace" }), ch(q)));
  assert.deepEqual(flat("!beta"), ["alpha"]);
  assert.deepEqual(flat("^bet"), ["beta proj"]);
  assert.deepEqual(flat("!"), ["alpha", "beta proj"], "half-typed operator ignored");
  assert.deepEqual(labels(run(filter({ items: ITEMS }), ch("w !beta"))), ["alpha"]);
});

test("parseScope, parseMode and warningMessage", () => {
  assert.equal(parseScope("project"), "project");
  assert.equal(parseScope("all"), "all");
  assert.equal(parseScope("projects"), null);
  assert.equal(parseScope(undefined), null);
  assert.equal(parseMode("filter"), "filter");
  assert.equal(parseMode("normal"), "normal");
  assert.equal(parseMode("insert"), null);
  assert.equal(warningMessage([]), null);
  assert.equal(warningMessage(["a"]), "a");
  assert.equal(warningMessage(["a", "b", "c"]), "a +2");
});

// --- preview toggle ------------------------------------------------------------------------

const NARROW: Size = { cols: 73, rows: 22 };
const WIDE: Size = { cols: 100, rows: 30 };

test("preview toggle: auto at first; v and Ctrl+O flip what is on screen at the current width", () => {
  const s = initState({ items: ITEMS });
  assert.equal(s.previewMode, "auto");
  assert.equal(previewRequested(s, NARROW), false, "no preview below 100 columns by default");
  assert.equal(previewRequested(s, WIDE), true, "right column from 100 columns");
  const narrow = step(s, ch("v"), NARROW).state;
  assert.equal(narrow.previewMode, "shown");
  assert.equal(previewRequested(narrow, NARROW), true);
  assert.equal(step(narrow, ch("v"), NARROW).state.previewMode, "hidden");
  const wide = step(s, key("ctrl-o"), WIDE).state;
  assert.equal(wide.previewMode, "hidden");
  assert.equal(step(wide, key("ctrl-o"), WIDE).state.previewMode, "shown");
  assert.equal(toView(narrow).previewMode, "shown");
});

test("preview toggle: Ctrl+O works in filter mode, where v is query text", () => {
  const f = filter({ items: ITEMS });
  const typed = step(f, ch("v"), NARROW).state;
  assert.equal(typed.query, "v");
  assert.equal(typed.previewMode, "auto");
  const toggled = step(f, key("ctrl-o"), NARROW).state;
  assert.equal(toggled.previewMode, "shown");
  assert.equal(toggled.mode, "filter");
});

test("preview toggle: does nothing when the preview is off in the config", () => {
  const s = initState({ items: ITEMS, preview: false });
  assert.equal(s.previewMode, "hidden");
  assert.equal(previewRequested(s, WIDE), false);
  assert.equal(step(s, ch("v"), WIDE).state, s);
  assert.equal(step(s, key("ctrl-o"), NARROW).state, s);
});

test("preview toggle: the bottom preview halves the list and the selection stays in view", () => {
  // 73x22: 18 list rows; with the bottom preview 9
  let s = run(initState({ items: many(25), scope: "tab" }), ch("G"));
  s = step(s, ch("v"), NARROW).state;
  s = setPreview(s, { title: "tab 24", lines: [] }, NARROW);
  assert.equal(s.selected, 24);
  assert.equal(s.offset, 16, "last 9 rows");
  s = step(s, ch("v"), NARROW).state;
  assert.equal(s.offset, 7, "last 18 rows once the preview is hidden");
});
