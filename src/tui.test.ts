import { test } from "node:test";
import assert from "node:assert/strict";
import {
  clampOffset,
  frameSequence,
  ESCAPE_TIMEOUT_MS,
  KeyReader,
  layout,
  listRows,
  parseKeys,
  previewWanted,
  promptCursor,
  render,
  splitPendingEscape,
  visibleWidth,
  type KeyEvent,
  type KeyTimers,
  type ViewRow,
  type ViewState,
} from "./tui.js";
import type { SessionSnapshot } from "./herdr.js";
import { sessionItems, snapshotItems } from "./sources.js";
import { initState, setPreview, step, toView } from "./state.js";
import { rowKey } from "./tree.js";
import type { Item, Kind } from "./types.js";

// --- parseKeys -------------------------------------------------------------

const k = (type: Exclude<KeyEvent["type"], "char">): KeyEvent => ({ type }) as KeyEvent;
const ch = (text: string): KeyEvent => ({ type: "char", text });

test("parseKeys: enter, backspace, tab and ctrl keys", () => {
  assert.deepEqual(parseKeys("\r"), [k("enter")]);
  assert.deepEqual(parseKeys("\n"), [k("enter")]);
  assert.deepEqual(parseKeys("\r\n"), [k("enter")]);
  assert.deepEqual(parseKeys("\x7f"), [k("backspace")]);
  assert.deepEqual(parseKeys("\x08"), [k("backspace")]);
  assert.deepEqual(parseKeys("\t"), [k("tab")]);
  assert.deepEqual(parseKeys("\x03"), [k("ctrl-c")]);
  assert.deepEqual(parseKeys("\x0e"), [k("ctrl-n")]);
  assert.deepEqual(parseKeys("\x0f"), [k("ctrl-o")]);
  assert.deepEqual(parseKeys("\x10"), [k("ctrl-p")]);
  assert.deepEqual(parseKeys("\x15"), [k("ctrl-u")]);
  assert.deepEqual(parseKeys("\x17"), [k("ctrl-w")]);
});

test("parseKeys: CSI and SS3 arrows", () => {
  const arrows: Array<[string, string]> = [["A", "up"], ["B", "down"], ["C", "right"], ["D", "left"]];
  for (const [f, name] of arrows) {
    assert.deepEqual(parseKeys(`\x1b[${f}`), [k(name as "up")], `CSI ${f}`);
    assert.deepEqual(parseKeys(`\x1bO${f}`), [k(name as "up")], `SS3 ${f}`);
    assert.deepEqual(parseKeys(`\x1b[1;5${f}`), [k(name as "up")], `ctrl ${f}`);
    assert.deepEqual(parseKeys(`\x1b[1;2${f}`), [k(name as "up")], `shift ${f}`);
  }
});

test("parseKeys: home, end, delete, paging, shift-tab", () => {
  assert.deepEqual(parseKeys("\x1b[H"), [k("home")]);
  assert.deepEqual(parseKeys("\x1b[F"), [k("end")]);
  assert.deepEqual(parseKeys("\x1bOH"), [k("home")]);
  assert.deepEqual(parseKeys("\x1bOF"), [k("end")]);
  assert.deepEqual(parseKeys("\x1b[1~"), [k("home")]);
  assert.deepEqual(parseKeys("\x1b[4~"), [k("end")]);
  assert.deepEqual(parseKeys("\x1b[7~"), [k("home")]);
  assert.deepEqual(parseKeys("\x1b[8~"), [k("end")]);
  assert.deepEqual(parseKeys("\x1b[3~"), [k("delete")]);
  assert.deepEqual(parseKeys("\x1b[3;5~"), [k("delete")]);
  assert.deepEqual(parseKeys("\x1b[5~"), [k("pageup")]);
  assert.deepEqual(parseKeys("\x1b[6~"), [k("pagedown")]);
  assert.deepEqual(parseKeys("\x1b[Z"), [k("shift-tab")]);
});

test("parseKeys: lone escape and escape + char", () => {
  assert.deepEqual(parseKeys("\x1b"), [k("escape")]);
  assert.deepEqual(parseKeys("\x1bx"), [k("escape"), ch("x")]);
  assert.deepEqual(parseKeys("\x1b\x1b"), [k("escape"), k("escape")]);
  assert.deepEqual(parseKeys("\x1b\r"), [k("escape"), k("enter")]);
});

test("parseKeys: escape + complete CSI/SS3 is the sequence's key (alt+arrow)", () => {
  assert.deepEqual(parseKeys("\x1b\x1b[A"), [k("up")]);
  assert.deepEqual(parseKeys("\x1b\x1bOB"), [k("down")]);
  assert.deepEqual(parseKeys("\x1b\x1b[5~"), [k("pageup")]);
  assert.deepEqual(parseKeys("a\x1b\x1b[1;3Cb"), [ch("a"), k("right"), ch("b")]);
  assert.deepEqual(parseKeys("\x1b\x1b\x1b[A"), [k("escape"), k("up")]);
  // incomplete after the double escape: escape, the rest dropped as before
  assert.deepEqual(parseKeys("\x1b\x1b["), [k("escape")]);
});

// --- splitPendingEscape / KeyReader -------------------------------------------

test("splitPendingEscape: keeps only an incomplete trailing sequence", () => {
  assert.deepEqual(splitPendingEscape("abc"), { complete: "abc", pending: "" });
  assert.deepEqual(splitPendingEscape("\x1b[A"), { complete: "\x1b[A", pending: "" });
  assert.deepEqual(splitPendingEscape("\x1bx"), { complete: "\x1bx", pending: "" });
  assert.deepEqual(splitPendingEscape("a\x1b"), { complete: "a", pending: "\x1b" });
  assert.deepEqual(splitPendingEscape("a\x1b["), { complete: "a", pending: "\x1b[" });
  assert.deepEqual(splitPendingEscape("\x1b[5"), { complete: "", pending: "\x1b[5" });
  assert.deepEqual(splitPendingEscape("\x1bO"), { complete: "", pending: "\x1bO" });
  assert.deepEqual(splitPendingEscape("\x1b\x1b"), { complete: "", pending: "\x1b\x1b" });
  assert.deepEqual(splitPendingEscape("x\x1b\x1b[1;"), { complete: "x", pending: "\x1b\x1b[1;" });
});

/** Manual timers: `fire()` runs the pending callback. */
function fakeTimers(): KeyTimers & { fire(): void; pending(): number; lastMs: number } {
  let next = 1;
  const map = new Map<number, () => void>();
  const t = {
    lastMs: -1,
    setTimeout(fn: () => void, ms: number): unknown {
      t.lastMs = ms;
      const id = next++;
      map.set(id, fn);
      return id;
    },
    clearTimeout(h: unknown): void {
      map.delete(h as number);
    },
    fire(): void {
      const fns = [...map.values()];
      map.clear();
      for (const fn of fns) fn();
    },
    pending(): number {
      return map.size;
    },
  };
  return t;
}

function reader(): { r: KeyReader; out: KeyEvent[][]; timers: ReturnType<typeof fakeTimers> } {
  const out: KeyEvent[][] = [];
  const timers = fakeTimers();
  const r = new KeyReader((keys) => out.push(keys), { timers });
  return { r, out, timers };
}

test("KeyReader: arrow split across two chunks is one key", () => {
  const { r, out, timers } = reader();
  r.push("\x1b");
  assert.deepEqual(out, []);
  assert.equal(timers.pending(), 1);
  assert.equal(timers.lastMs, ESCAPE_TIMEOUT_MS);
  r.push("[A");
  assert.deepEqual(out, [[k("up")]]);
  assert.equal(timers.pending(), 0);

  const b = reader();
  b.r.push("ab\x1b[");
  b.r.push("B");
  assert.deepEqual(b.out, [[ch("ab")], [k("down")]]);
});

test("KeyReader: paging key split mid-parameters", () => {
  const { r, out } = reader();
  r.push("\x1b[");
  r.push("6");
  r.push("~x");
  assert.deepEqual(out, [[k("pagedown"), ch("x")]]);
});

test("KeyReader: lone escape becomes escape after the timeout", () => {
  const { r, out, timers } = reader();
  r.push("\x1b");
  assert.deepEqual(out, []);
  timers.fire();
  assert.deepEqual(out, [[k("escape")]]);
  assert.equal(timers.pending(), 0);
});

test("KeyReader: escape followed quickly by a character", () => {
  const { r, out, timers } = reader();
  r.push("\x1b");
  r.push("x");
  assert.deepEqual(out, [[k("escape"), ch("x")]]);
  assert.equal(timers.pending(), 0);
});

test("KeyReader: alt+arrow split after the double escape", () => {
  const { r, out } = reader();
  r.push("\x1b\x1b");
  r.push("[A");
  assert.deepEqual(out, [[k("up")]]);
});

test("KeyReader: incomplete CSI flushed on timeout leaks nothing; dispose stops output", () => {
  const { r, out, timers } = reader();
  r.push("\x1b[1;");
  timers.fire();
  assert.deepEqual(out, []);
  r.push("\x1b");
  r.dispose();
  timers.fire();
  r.push("a");
  assert.deepEqual(out, []);
});

test("parseKeys: printable runs become one char event", () => {
  assert.deepEqual(parseKeys("a"), [ch("a")]);
  assert.deepEqual(parseKeys("hello world"), [ch("hello world")]);
  assert.deepEqual(parseKeys("ção 日本 😀"), [ch("ção 日本 😀")]);
});

test("parseKeys: mixed chunks keep order", () => {
  assert.deepEqual(parseKeys("ab\x1b[Acd\r"), [ch("ab"), k("up"), ch("cd"), k("enter")]);
  assert.deepEqual(parseKeys("\x1b[B\x1b[B\x1bOA\t\x1b[Z"), [k("down"), k("down"), k("up"), k("tab"), k("shift-tab")]);
  assert.deepEqual(parseKeys("x\x7f\x7fy"), [ch("x"), k("backspace"), k("backspace"), ch("y")]);
});

test("parseKeys: unknown and incomplete sequences are dropped without leaking", () => {
  assert.deepEqual(parseKeys("\x1b["), []);
  assert.deepEqual(parseKeys("\x1b[1;5"), []);
  assert.deepEqual(parseKeys("\x1bO"), []);
  assert.deepEqual(parseKeys("\x1b[2~"), []); // insert: not handled
  assert.deepEqual(parseKeys("\x1b[99~"), []);
  assert.deepEqual(parseKeys("\x1b[15~"), []); // F5
  assert.deepEqual(parseKeys("\x1bOP"), []); // F1
  assert.deepEqual(parseKeys("\x1b[<0;10;5M"), []); // mouse report
  assert.deepEqual(parseKeys("\x1b[200~"), []); // bracketed paste start
  assert.deepEqual(parseKeys("a\x1b[1;5"), [ch("a")]);
  assert.deepEqual(parseKeys("\x1b[1\x1b[A"), [k("up")]); // broken CSI restarted at the next ESC
  assert.deepEqual(parseKeys("\x1b[1\x01b"), [ch("b")]); // malformed final byte dropped
});

test("parseKeys: other control bytes are ignored", () => {
  assert.deepEqual(parseKeys("\x00\x01\x02a\x1f\x85b"), [ch("ab")]);
  assert.deepEqual(parseKeys("\x04\x1a"), []);
});

// --- clampOffset / listRows ------------------------------------------------

test("clampOffset: keeps selection visible", () => {
  assert.equal(clampOffset(0, 0, 10, 100), 0);
  assert.equal(clampOffset(15, 0, 10, 100), 6);
  assert.equal(clampOffset(3, 6, 10, 100), 3);
  assert.equal(clampOffset(50, 45, 10, 100), 45);
  assert.equal(clampOffset(99, 0, 10, 100), 90);
});

test("clampOffset: edge cases", () => {
  assert.equal(clampOffset(0, 5, 10, 0), 0); // no results
  assert.equal(clampOffset(3, 2, 0, 10), 0); // no rows
  assert.equal(clampOffset(-4, 3, 5, 20), 0); // selection below range
  assert.equal(clampOffset(500, 0, 5, 20), 15); // selection above range
  assert.equal(clampOffset(2, 50, 5, 20), 2); // stale offset beyond the list
  assert.equal(clampOffset(18, 17, 5, 20), 15); // never leaves empty rows at the bottom
  assert.equal(clampOffset(1, 0, 10, 3), 0); // fewer results than rows
});

test("layout: chrome rows by height; the prompt and one list row always remain", () => {
  const at = (cols: number, rows: number, preview = false) => layout({ cols, rows }, preview);
  assert.deepEqual(at(80, 24), { scopeBar: true, gap: true, footer: true, body: 20, list: 20, preview: null, previewLines: 0 });
  assert.deepEqual(at(73, 22), { scopeBar: true, gap: true, footer: true, body: 18, list: 18, preview: null, previewLines: 0 });
  assert.deepEqual(at(73, 19), { scopeBar: true, gap: false, footer: true, body: 16, list: 16, preview: null, previewLines: 0 });
  assert.deepEqual(at(73, 14), { scopeBar: true, gap: false, footer: true, body: 11, list: 11, preview: null, previewLines: 0 });
  assert.deepEqual(at(73, 13), { scopeBar: true, gap: false, footer: false, body: 11, list: 11, preview: null, previewLines: 0 });
  assert.deepEqual(at(73, 10), { scopeBar: true, gap: false, footer: false, body: 8, list: 8, preview: null, previewLines: 0 });
  assert.deepEqual(at(73, 9), { scopeBar: false, gap: false, footer: false, body: 8, list: 8, preview: null, previewLines: 0 });
  assert.equal(at(2, 2).list, 1);
  assert.equal(at(1, 1).list, 0);
  assert.equal(at(0, 0).list, 0);
  assert.equal(listRows({ cols: 80, rows: 24 }), 20);
});

test("layout: preview at the right from 96 columns, else in the lower half of the body", () => {
  assert.deepEqual(layout({ cols: 100, rows: 30 }, true), { scopeBar: true, gap: true, footer: true, body: 26, list: 26, preview: "right", previewLines: 25 });
  assert.deepEqual(layout({ cols: 73, rows: 22 }, true), { scopeBar: true, gap: true, footer: true, body: 18, list: 9, preview: "bottom", previewLines: 8 });
  assert.deepEqual(layout({ cols: 95, rows: 5 }, true), { scopeBar: false, gap: false, footer: false, body: 4, list: 2, preview: "bottom", previewLines: 1 });
  assert.equal(layout({ cols: 95, rows: 4 }, true).preview, null, "no room for the rule and one line");
  assert.equal(listRows({ cols: 73, rows: 22 }, true), 9);
});

test("previewWanted: auto means the right column only; shown and hidden ignore the width", () => {
  assert.equal(previewWanted("auto", 95), false);
  assert.equal(previewWanted("auto", 96), true);
  assert.equal(previewWanted("auto", 97), true, "full-screen popup on a 100-column terminal");
  assert.equal(layout({ cols: 96, rows: 30 }, true).preview, "right");
  assert.equal(previewWanted("shown", 40), true);
  assert.equal(previewWanted("hidden", 200), false);
});

// --- render ----------------------------------------------------------------

function item(kind: Kind, label: string, detail = ""): Item {
  return { kind, id: `${kind}:${label}`, label, detail, target: {} };
}

function vrow(kind: Kind | null, label: string, detail = "", over: Partial<ViewRow> = {}): ViewRow {
  return { item: kind === null ? null : item(kind, label, detail), depth: 0, label, detail, selectable: kind !== null, dim: false, positions: [], ...over };
}

/** A flat view (scope `workspace`-like rows of several kinds) for size and style checks. */
function state(over: Partial<ViewState> = {}): ViewState {
  const rows = [
    vrow("workspace", "herdr-plugin-fzf", "E:\\repos\\herdr-plugin-fzf", { positions: [0, 1, 2] }),
    vrow("tab", "editor", "herdr-plugin-fzf"),
    vrow("agent", "claude", "working", { positions: [0] }),
    vrow("project", "dotfiles", "/home/me/dotfiles"),
    vrow("session", "default"),
    vrow("pane", "pane 3", "zsh"),
  ];
  return { query: "her", mode: "filter", scope: "workspace", tree: false, rows, selected: 0, offset: 0, previewMode: "auto", preview: null, message: null, ...over };
}

/** The tree fixture of the README mock: workspace alex with two tabs, sessions, one Claude conversation. */
function mockItems(): Item[] {
  const snap: SessionSnapshot = {
    workspaces: [{ workspace_id: "w1", label: "alex", active_tab_id: "w1:t1" }],
    tabs: [
      { tab_id: "w1:t1", workspace_id: "w1", label: "1" },
      { tab_id: "w1:t2", workspace_id: "w1", label: "2" },
    ],
    panes: [
      { pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", cwd: "C:\\Users\\alex", title: "pwsh" },
      { pane_id: "w1:p2", workspace_id: "w1", tab_id: "w1:t1", cwd: "C:\\Users\\alex\\src", title: "vim" },
      { pane_id: "w1:p4", workspace_id: "w1", tab_id: "w1:t2", cwd: "C:\\Users\\alex", title: "claude" },
    ],
    agents: [{ pane_id: "w1:p4", workspace_id: "w1", tab_id: "w1:t2", agent: "claude", agent_status: "working" }],
    layouts: [{ workspace_id: "w1", tab_id: "w1:t1", focused_pane_id: "w1:p1" }],
  };
  const claude: Item = {
    kind: "claude",
    id: "c1",
    label: "fix the footer row",
    detail: "invented-app · 2h · main · E:\\code\\invented-app",
    target: { session_id: "c1", cwd: "E:\\code\\invented-app", file: "x.jsonl" },
  };
  const sessions = sessionItems(
    { sessions: [{ name: "default", running: true, socket_path: "S" }, { name: "another", running: false, socket_path: "T" }] },
    "S",
  );
  return [...snapshotItems(snap), ...sessions, claude];
}

const PREVIEW = { title: "editor preview", lines: ["line one", "\tindented\x1b[31m red\x1b[0m", "x".repeat(300)] };
const SIZES: Array<[number, number]> = [
  [1, 1], [2, 2], [2, 1], [1, 5], [10, 3], [10, 1], [20, 2], [40, 8], [40, 10], [73, 9], [73, 12], [73, 13], [73, 14],
  [73, 22], [79, 24], [80, 24], [81, 5], [95, 30], [96, 30], [99, 30], [100, 30], [120, 40], [160, 45], [200, 60],
];

function hasEscape(lines: string[]): boolean {
  return lines.some((l) => l.includes("\x1b"));
}

/** The mock tree with the selection on `pwsh` (third row). */
function mockState(size: { cols: number; rows: number }) {
  return step(initState({ items: mockItems() }), ch("jj"), size).state;
}

const MOCK_73x22 = [
  "/ to filter                                                           3/9",
  "scope: all  ·  tab to change",
  "",
  " alex  2 tabs · C:\\Users\\alex",
  "   tab 1",
  "▌    pwsh",
  "     vim  C:\\Users\\alex\\src",
  "   tab 2",
  "     claude  claude working",
  "",
  " Sessions",
  "   default  current",
  "   another  stopped",
  "",
  " Claude",
  "   fix the footer row  invented-app · 2h · main",
  "",
  "",
  "",
  "",
  "",
  "j/k move  / filter  enter open  v preview  q quit",
];

test("render: the mock tree at 73x22, plain: no preview by default, even with one loaded", () => {
  const size = { cols: 73, rows: 22 };
  const s = mockState(size);
  assert.deepEqual(render(toView(s), size, { color: false }), MOCK_73x22);
  const loaded = setPreview(s, { title: "pwsh", lines: ["PS C:\\> echo hi"] }, size);
  assert.deepEqual(render(toView(loaded), size, { color: false }), MOCK_73x22);
});

test("render: v at 73x22 puts the preview in the lower half under a rule with the title", () => {
  const size = { cols: 73, rows: 22 };
  let s = step(mockState(size), ch("v"), size).state;
  s = setPreview(s, { title: "pwsh", lines: ["PS C:\\> echo hi", "hi", "PS C:\\>"] }, size);
  assert.deepEqual(render(toView(s), size, { color: false }), [
    MOCK_73x22[0],
    MOCK_73x22[1],
    "",
    " alex  2 tabs · C:\\Users\\alex",
    "   tab 1",
    "▌    pwsh",
    "     vim  C:\\Users\\alex\\src",
    "   tab 2",
    "     claude  claude working",
    " Sessions",
    "   default  current",
    "   another  stopped",
    "─ pwsh " + "─".repeat(66),
    "PS C:\\> echo hi",
    "hi",
    "PS C:\\>",
    "",
    "",
    "",
    "",
    "",
    MOCK_73x22[21],
  ]);
  const off = step(s, { type: "ctrl-o" }, size).state;
  assert.deepEqual(render(toView(off), size, { color: false }), MOCK_73x22, "ctrl-o hides it again");
});

test("render: preview at the right at 100x30 by default; v turns it off", () => {
  const size = { cols: 100, rows: 30 };
  const lines = render(state({ preview: PREVIEW }), size, { color: false });
  assert.equal(lines.length, 30);
  assert.equal(lines[3]!.indexOf("│"), 49, "list starts after prompt, scope bar and blank row");
  assert.ok(lines[3]!.includes("│editor preview"), lines[3]);
  assert.ok(lines[4]!.includes("│line one"));
  assert.ok(lines[5]!.includes("│        indented red"), lines[5]);
  assert.ok(lines[6]!.endsWith("x…"), "a long line is cut, not wrapped");
  assert.ok(!lines[7]!.includes("x"), "nothing of it on the next line");
  assert.ok(!lines.some((l) => l.includes("─")));
  const off = render(state({ preview: PREVIEW, previewMode: "hidden" }), size, { color: false });
  assert.ok(off.every((l) => !l.includes("│") && !l.includes("editor preview")));
  assert.ok(off[3]!.startsWith("▌wks [her]dr-plugin-fzf  E:\\repos\\herdr-plugin-fzf"), off[3]);
});

test("render: bottom preview lines are cut, not wrapped", () => {
  const lines = render(state({ preview: PREVIEW, previewMode: "shown" }), { cols: 73, rows: 22 }, { color: false });
  const rule = lines.findIndex((l) => l.startsWith("─ editor preview ─"));
  assert.equal(rule, 12, "prompt, scope bar, blank row, 9 list rows");
  assert.equal(visibleWidth(lines[rule]!), 73);
  assert.equal(lines[rule + 1], "line one");
  assert.equal(lines[rule + 2], "        indented red");
  assert.equal(lines[rule + 3], "x".repeat(72) + "…");
  assert.equal(lines[rule + 4], "");
});

test("render: the prompt row shows selected/total at the right and no mode tag", () => {
  const size = { cols: 66, rows: 14 };
  let s = initState({ items: mockItems(), mode: "filter" });
  s = step(s, ch("vim"), size).state;
  const v = toView(s);
  const lines = render(v, size, { color: false });
  assert.ok(lines[0]!.startsWith("> vim"));
  assert.ok(lines[0]!.endsWith(" 3/3"), lines[0]);
  assert.ok(!lines.some((l) => l.includes("[filter]") || l.includes("[normal]")));
  assert.equal(promptCursor(v, size), 5);
  assert.ok(lines.includes("▌    [vim]  C:\\Users\\alex\\src"), lines.join("\n"));
  assert.equal(lines[13], "↑↓ move  esc normal  enter open  tab scope  ctrl-o preview");
  assert.ok(render(state({ rows: [] }), size, { color: false })[0]!.endsWith(" 0/0"));
});

test("render: normal mode shows the query dimmed or a hint, and hides the cursor", () => {
  const hint = state({ mode: "normal", query: "" });
  assert.ok(render(hint, { cols: 60, rows: 10 }, { color: false })[0]!.startsWith("/ to filter"));
  assert.equal(promptCursor(hint, { cols: 60, rows: 10 }), null);
  const q = state({ mode: "normal", query: "abc" });
  const plain = render(q, { cols: 60, rows: 10 }, { color: false })[0]!;
  assert.ok(plain.startsWith("abc") && plain.endsWith("1/6"), plain);
  const colored = render(q, { cols: 60, rows: 10 }, { color: true })[0]!;
  assert.ok(colored.includes("\x1b[0;2mabc"), JSON.stringify(colored));
});

test("render: scope bar with words (two spaces, then one), else one line naming the active scope", () => {
  const full = render(state({ scope: "workspace" }), { cols: 100, rows: 10 }, { color: false })[1];
  assert.equal(full, "0 all  s sessions  [w workspaces]  t tabs  p panes  a agents  d projects  c claude");
  const short = render(state({ scope: "workspace" }), { cols: 60, rows: 10 }, { color: false })[1];
  assert.equal(short, "scope: workspaces  ·  tab to change");
  const tiny = render(state({ scope: "claude" }), { cols: 20, rows: 10 }, { color: false })[1];
  assert.equal(tiny, "scope: claude  ·  t…");
  const colored = render(state({ scope: "tab" }), { cols: 100, rows: 10 }, { color: true })[1]!;
  assert.ok(colored.includes("\x1b[0;7;1mt tabs"), JSON.stringify(colored));
  assert.ok(!colored.replace(/\x1b\[[0-9;]*m/g, "").includes("["), "no brackets in colour mode");
  // 80 columns: the wide bar fits in colour (80 wide) but not plain (82 with the brackets): plain gets the tight one
  assert.equal(render(state({ scope: "all" }), { cols: 80, rows: 10 }, { color: true })[1]!.replace(/\x1b\[[0-9;]*m/g, ""), "0 all  s sessions  w workspaces  t tabs  p panes  a agents  d projects  c claude");
  const plain = (cols: number) => render(state({ scope: "all" }), { cols, rows: 10 }, { color: false })[1];
  const stripped = (cols: number) => render(state({ scope: "all" }), { cols, rows: 10 }, { color: true })[1]!.replace(/\x1b\[[0-9;]*m/g, "");
  const tight = "0 all s sessions w workspaces t tabs p panes a agents d projects c claude";
  assert.equal(tight.length, 73);
  assert.equal(plain(80), "[0 all] s sessions w workspaces t tabs p panes a agents d projects c claude");
  assert.equal(plain(75), "[0 all] s sessions w workspaces t tabs p panes a agents d projects c claude");
  assert.equal(plain(74), "scope: all  ·  tab to change");
  assert.equal(stripped(79), tight, "one column short of the wide bar");
  assert.equal(stripped(77), tight, "full-screen popup on an 80-column terminal");
  assert.equal(stripped(73), tight);
  assert.equal(stripped(72), "scope: all  ·  tab to change");
});

test("render: footer dropped below 14 rows, scope bar below 10", () => {
  const at = (rows: number) => render(state({ mode: "normal" }), { cols: 73, rows }, { color: false });
  assert.equal(at(14)[13], "j/k move  / filter  enter open  v preview  q quit");
  assert.ok(at(13).every((l) => !l.includes("j/k move")), "13 rows: no footer");
  assert.equal(at(13)[1], "scope: workspaces  ·  tab to change");
  assert.equal(at(10)[1], "scope: workspaces  ·  tab to change");
  const nine = at(9);
  assert.ok(nine.every((l) => !l.startsWith("scope:") && !l.includes("j/k move")), "9 rows: no scope bar, no footer");
  assert.ok(nine[1]!.startsWith("▌wks"), nine[1]);
  const two = render(state(), { cols: 40, rows: 2 }, { color: false });
  assert.ok(two[0]!.startsWith("> her"));
  assert.ok(two[1]!.startsWith("▌wks"), "prompt and one list row");
});

test("render: blank rows before section headers only when the whole list fits", () => {
  const items = mockItems(); // 11 rows, two of them the headers Sessions and Claude: 13 lines with the blanks
  const fits = render(toView(initState({ items })), { cols: 73, rows: 16 }, { color: false }); // 13 list rows
  assert.equal(fits[fits.indexOf(" Sessions") - 1], "");
  assert.equal(fits[fits.indexOf(" Sessions") - 2], "     claude  claude working");
  assert.equal(fits[fits.indexOf(" Claude") - 1], "");
  assert.equal(fits[2], "▌alex  2 tabs · C:\\Users\\alex", "no blank line above the first row");
  const scrolls = render(toView(initState({ items })), { cols: 73, rows: 15 }, { color: false }); // 12 list rows
  assert.equal(scrolls[scrolls.indexOf(" Sessions") - 1], "     claude  claude working");
  assert.equal(scrolls[scrolls.indexOf(" Claude") - 1], "   another  stopped");
  assert.ok(!scrolls.slice(2, 13).includes(""), "no blank line between the rows");
});

test("render: flat rows keep the kind tag; the detail follows the label, dimmed", () => {
  const lines = render(state({ selected: 2 }), { cols: 60, rows: 10 }, { color: false });
  assert.equal(lines[2], " wks [her]dr-plugin-fzf  E:\\repos\\herdr-plugin-fzf");
  assert.equal(lines[3], " tab editor  herdr-plugin-fzf");
  assert.equal(lines[4], "▌agt [c]laude  working");
  assert.equal(lines[5], " dir dotfiles  /home/me/dotfiles");
  assert.equal(lines[6], " ses default");
  assert.equal(lines[7], " pan pane 3  zsh");
  assert.equal(lines.filter((l) => l.startsWith("▌")).length, 1);
  const colored = render(state({ selected: 2 }), { cols: 60, rows: 10 }, { color: true });
  assert.ok(colored[3]!.includes("editor  \x1b[0;2mherdr-plugin-fzf"), JSON.stringify(colored[3]));
});

test("render: highlights land on the right characters in a nested row with badge and detail", () => {
  const nested = vrow("pane", "server", "E:\\api\\src", { depth: 2, badge: "claude idle" });
  // rowKey: "server  claude idle  E:\api\src"; "ser" in the label, "idle" in the badge, "src" in the detail
  nested.positions = [0, 1, 2, 15, 16, 17, 18, 28, 29, 30];
  const v = state({ tree: true, rows: [vrow("workspace", "api", "", { selectable: true }), nested], selected: 0 });
  const line = render(v, { cols: 60, rows: 10 }, { color: false })[3]!;
  assert.equal(line, "     [ser]ver  claude [idle]  E:\\api\\[src]");
  const colored = render(v, { cols: 60, rows: 10 }, { color: true })[3]!;
  assert.ok(colored.includes("\x1b[0;1;32mser"), JSON.stringify(colored));
  assert.ok(colored.includes("\x1b[0;1;32msrc"), JSON.stringify(colored));
});

test("render: numbered tabs read `tab N` and their highlights land on the drawn characters", () => {
  const size = { cols: 66, rows: 14 };
  const s = step(initState({ items: mockItems(), mode: "filter" }), ch("b2"), size).state;
  const row = s.rows.find((r) => r.label === "tab 2");
  assert.ok(row);
  assert.equal(row.detail, "", "no trailing tab detail");
  assert.deepEqual(row.positions.map((p) => rowKey(row)[p]), ["b", "2"]);
  const lines = render(toView(s), size, { color: false });
  assert.ok(lines.includes("▌  ta[b] [2]"), lines.join("\n"));
});

test("render: the detail is cut with … first; the label only when it alone does not fit", () => {
  const at = (row: ViewRow, cols = 40) => render(state({ rows: [row], tree: true }), { cols, rows: 10 }, { color: false })[2]!;
  assert.equal(at(vrow("workspace", "w".repeat(30), "d".repeat(50))), "▌" + "w".repeat(30) + "  dddddd…");
  assert.equal(at(vrow("pane", "server", "d".repeat(50), { badge: "claude idle" })), "▌server  claude idle  ddddddddddddddddd…");
  assert.equal(at(vrow("pane", "x".repeat(50), "detail")), "▌" + "x".repeat(38) + "…");
  assert.equal(at(vrow("pane", "y".repeat(37), "detail")), "▌" + "y".repeat(37), "no room for `  …`: the tail is left out");
  for (const line of [at(vrow("pane", "server", "d".repeat(50), { badge: "b".repeat(60) }))]) assert.equal(visibleWidth(line), 40);
});

test("render: section headers have no marker and are never shown selected", () => {
  const v = state({ tree: true, rows: [vrow(null, "Sessions"), vrow("session", "default", "current", { depth: 1 })], selected: 0 });
  const lines = render(v, { cols: 40, rows: 10 }, { color: false });
  assert.equal(lines[2], " Sessions");
  assert.ok(lines[3]!.startsWith("   default  current"));
  assert.ok(lines[0]!.endsWith("0/1"));
});

test("render: dimmed ancestor rows", () => {
  const v = state({ tree: true, rows: [vrow("workspace", "api", "", { dim: true }), vrow("pane", "tail", "", { depth: 1, positions: [0] })], selected: 1 });
  const colored = render(v, { cols: 40, rows: 10 }, { color: true });
  assert.ok(colored[2]!.includes("\x1b[0;2mapi"), JSON.stringify(colored[2]));
});

test("render: item text is sanitised", () => {
  const s = state({ rows: [vrow("pane", "a\x1b[31mb\x07c\td")] });
  const lines = render(s, { cols: 40, rows: 10 }, { color: false });
  assert.ok(lines[2]!.startsWith("▌pan abc     d"), JSON.stringify(lines[2]));
});

test("render: exactly `rows` lines, none wider than `cols`, across sizes, modes and preview states", () => {
  const tree = toView(initState({ items: mockItems() }));
  const variants: ViewState[] = [
    state(),
    state({ preview: PREVIEW }),
    state({ preview: PREVIEW, previewMode: "shown" }),
    state({ preview: PREVIEW, previewMode: "hidden" }),
    state({ rows: [], preview: PREVIEW, previewMode: "shown" }),
    state({ rows: [] }),
    state({ selected: 99, offset: 50 }),
    state({ selected: -3, mode: "normal", query: "" }),
    state({ message: "herdr failed: something long happened here", query: "q".repeat(500) }),
    tree,
    { ...tree, mode: "filter" },
    { ...tree, preview: PREVIEW, previewMode: "shown", mode: "filter" },
    { ...tree, preview: PREVIEW, previewMode: "shown", mode: "normal" },
    { ...tree, preview: PREVIEW, previewMode: "auto", mode: "normal" },
  ];
  for (const [cols, rows] of SIZES) {
    for (const v of variants) {
      for (const color of [false, true]) {
        const lines = render(v, { cols, rows }, { color });
        assert.equal(lines.length, rows, `rows ${cols}x${rows}`);
        for (const line of lines) {
          assert.ok(visibleWidth(line) <= cols, `width ${cols}x${rows} color=${color}: ${JSON.stringify(line)}`);
        }
        if (!color) assert.equal(hasEscape(lines), false);
      }
    }
  }
});

test("render: zero size does not throw", () => {
  assert.deepEqual(render(state(), { cols: 0, rows: 0 }, { color: false }), []);
  assert.deepEqual(render(state(), { cols: 0, rows: 2 }, { color: false }), ["", ""]);
  assert.equal(render(state(), { cols: 1, rows: 1 }, { color: false }).length, 1);
});

test("render: long query shows its tail and keeps the cursor in range", () => {
  const s = state({ query: "abcdefghijklmnopqrstuvwxyz" });
  const lines = render(s, { cols: 20, rows: 5 }, { color: false });
  assert.ok(lines[0]!.startsWith("> …"));
  assert.ok(lines[0]!.includes("xyz"));
  const c = promptCursor(s, { cols: 20, rows: 5 });
  assert.ok(c !== null && c < 20);
});

test("render: selection scrolls into view and out-of-range selection is clamped", () => {
  const lines = render(state({ selected: 5, offset: 0 }), { cols: 60, rows: 5 }, { color: false });
  assert.ok(lines[1]!.startsWith(" agt"), lines[1]);
  assert.ok(lines[4]!.startsWith("▌pan pane 3"), lines[4]);
  const clamped = render(state({ selected: 99 }), { cols: 60, rows: 10 }, { color: false });
  assert.ok(clamped[7]!.startsWith("▌pan"));
});

test("render: empty rows show no matches", () => {
  const lines = render(state({ rows: [] }), { cols: 60, rows: 14 }, { color: false });
  const row = lines.findIndex((l) => l.includes("no matches"));
  assert.ok(row >= 2 && row <= 12);
  assert.ok(lines[0]!.endsWith("0/0"));
});

test("render: footer shows the message first, then the hints of the mode, dropped from the right", () => {
  const wide = render(state({ selected: 1 }), { cols: 100, rows: 14 }, { color: false });
  assert.equal(wide[13], "↑↓ move  esc normal  enter open  tab scope  ctrl-o preview");
  const normal = render(state({ mode: "normal" }), { cols: 100, rows: 14 }, { color: false });
  assert.equal(normal[13], "j/k move  / filter  enter open  v preview  q quit");
  const msg = render(state({ message: "no herdr server", mode: "normal" }), { cols: 50, rows: 14 }, { color: false });
  assert.equal(msg[13], "no herdr server  j/k move  / filter  enter open");
  const tiny = render(state({ message: "no herdr server" }), { cols: 8, rows: 14 }, { color: false });
  assert.equal(tiny[13], "no herd…");
});

test("render: colour output still fits and uses escapes", () => {
  const s = state({ preview: PREVIEW, message: "hello", selected: 1 });
  for (const [cols, rows] of SIZES) {
    const lines = render(s, { cols, rows }, { color: true });
    for (const line of lines) {
      const visible = line.replace(/\x1b\[[0-9;]*m/g, "");
      assert.ok([...visible].length <= cols, `${cols}x${rows}: ${JSON.stringify(line)}`);
    }
  }
  const lines = render(s, { cols: 80, rows: 24 }, { color: true });
  assert.ok(hasEscape(lines));
  assert.ok(lines[4]!.includes("\x1b[0;7m"), "selected row in reverse video");
});

// --- frameSequence -----------------------------------------------------------

test("frameSequence: a full-height frame does not clear below (the clear would erase the footer row)", () => {
  // Seen in Herdr: the cursor move to row rows+1 is clamped to the last row, then ESC[J erased the footer.
  const size = { cols: 20, rows: 3 };
  const out = frameSequence(["> q", "row", "1/1 footer"], size, 2);
  assert.ok(out.includes("\x1b[3;1H1/1 footer"), "footer drawn on the last row");
  assert.ok(!out.includes("\x1b[J"), "no clear-to-end after a full frame");
});

test("frameSequence: a shorter frame clears the rows below it", () => {
  const out = frameSequence(["> q", "footer"], { cols: 20, rows: 5 }, 2);
  assert.ok(out.includes("\x1b[3;1H\x1b[J"));
  assert.ok(out.endsWith("\x1b[1;3H\x1b[?25h\x1b[?2026l"), "cursor at the end of the prompt");
});

test("frameSequence: a null cursor column keeps the cursor hidden", () => {
  const out = frameSequence(["/ to filter", "footer"], { cols: 20, rows: 2 }, null);
  assert.ok(out.startsWith("\x1b[?2026h\x1b[?25l"));
  assert.ok(!out.includes("\x1b[?25h"));
  assert.ok(out.endsWith("\x1b[?2026l"));
});
