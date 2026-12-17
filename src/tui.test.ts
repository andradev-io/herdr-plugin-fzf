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
import { initState, step, toView } from "./state.js";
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

test("layout and listRows: prompt, scope bar and footer; preview at the right or below", () => {
  assert.equal(listRows({ cols: 80, rows: 24 }), 21);
  assert.equal(listRows({ cols: 1, rows: 1 }), 0);
  assert.equal(listRows({ cols: 10, rows: 3 }), 0);
  assert.equal(listRows({ cols: 10, rows: 4 }), 1);
  assert.deepEqual(layout({ cols: 100, rows: 30 }, true), { list: 27, preview: "right", previewLines: 26 });
  assert.deepEqual(layout({ cols: 73, rows: 24 }, true), { list: 13, preview: "bottom", previewLines: 7 });
  assert.deepEqual(layout({ cols: 73, rows: 12 }, true), { list: 9, preview: null, previewLines: 0 });
  assert.deepEqual(layout({ cols: 73, rows: 24 }, false), { list: 21, preview: null, previewLines: 0 });
  assert.equal(listRows({ cols: 73, rows: 24 }, true), 13);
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
  return { query: "her", mode: "filter", scope: "workspace", tree: false, rows, selected: 0, offset: 0, preview: null, message: null, ...over };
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
  [1, 1], [2, 1], [1, 5], [10, 3], [10, 1], [20, 2], [40, 10], [73, 12], [73, 24], [79, 24], [80, 24], [81, 5], [100, 30], [120, 40], [200, 50],
];

function hasEscape(lines: string[]): boolean {
  return lines.some((l) => l.includes("\x1b"));
}

test("render: the mock layout, plain", () => {
  let s = initState({ items: mockItems() });
  s = step(s, { type: "char", text: "jj" }, { cols: 66, rows: 15 }).state;
  const lines = render(toView(s), { cols: 66, rows: 15 }, { color: false });
  assert.deepEqual(lines, [
    "/ to filter                                               [normal]",
    " [0 all] s w t p a d c",
    " alex                                       2 tabs · C:\\Users\\alex",
    "   1                                                           tab",
    "▌    pwsh",
    "     vim                                         C:\\Users\\alex\\src",
    "   2                                                           tab",
    "     claude  claude working",
    " Sessions",
    "   default                                                 current",
    "   another                                                 stopped",
    " Claude",
    "   fix the footer row                     invented-app · 2h · main",
    "",
    "3/9  j/k move  / filter  enter open  q quit",
  ]);
});

test("render: filter mode prompt, cursor and query highlights in the tree", () => {
  let s = initState({ items: mockItems(), mode: "filter" });
  s = step(s, { type: "char", text: "vim" }, { cols: 66, rows: 10 }).state;
  const v = toView(s);
  const lines = render(v, { cols: 66, rows: 10 }, { color: false });
  assert.ok(lines[0]!.startsWith("> vim"));
  assert.ok(lines[0]!.endsWith("[filter]"));
  assert.equal(promptCursor(v, { cols: 66, rows: 10 }), 5);
  assert.ok(lines.includes("▌    [vim]                                       C:\\Users\\alex\\src"), lines.join("\n"));
  assert.ok(lines[lines.length - 1]!.startsWith("3/3  ↑↓ move  esc normal"), lines[lines.length - 1]);
});

test("render: normal mode shows the query dimmed or a hint, and hides the cursor", () => {
  const hint = state({ mode: "normal", query: "" });
  assert.ok(render(hint, { cols: 60, rows: 10 }, { color: false })[0]!.startsWith("/ to filter"));
  assert.equal(promptCursor(hint, { cols: 60, rows: 10 }), null);
  const q = state({ mode: "normal", query: "abc" });
  const plain = render(q, { cols: 60, rows: 10 }, { color: false })[0]!;
  assert.ok(plain.startsWith("abc") && plain.endsWith("[normal]"));
  const colored = render(q, { cols: 60, rows: 10 }, { color: true })[0]!;
  assert.ok(colored.includes("\x1b[0;2mabc"), JSON.stringify(colored));
});

test("render: scope bar full when it fits, keys only otherwise, active scope marked", () => {
  const full = render(state({ scope: "workspace" }), { cols: 100, rows: 6 }, { color: false })[1];
  assert.equal(full, " 0 all  s sessions  [w workspaces]  t tabs  p panes  a agents  d projects  c claude");
  const short = render(state({ scope: "workspace" }), { cols: 60, rows: 6 }, { color: false })[1];
  assert.equal(short, " 0 s [w workspaces] t p a d c");
  const tiny = render(state({ scope: "claude" }), { cols: 20, rows: 6 }, { color: false })[1];
  assert.equal(tiny, " 0 s w t p a d [c]");
  const colored = render(state({ scope: "tab" }), { cols: 100, rows: 6 }, { color: true })[1]!;
  assert.ok(colored.includes("\x1b[0;7;1mt tabs"), JSON.stringify(colored));
  assert.ok(!colored.replace(/\x1b\[[0-9;]*m/g, "").includes("["), "no brackets in colour mode");
});

test("render: flat rows keep the kind tag, matches and the selected marker", () => {
  const lines = render(state({ selected: 2 }), { cols: 60, rows: 10 }, { color: false });
  assert.ok(lines[2]!.startsWith(" wks [her]dr-plugin-fzf"), lines[2]);
  assert.ok(lines[2]!.endsWith("E:\\repos\\herdr-plugin-fzf"), "detail right-aligned");
  assert.ok(lines[3]!.startsWith(" tab editor"));
  assert.ok(lines[4]!.startsWith("▌agt [c]laude"), lines[4]);
  assert.ok(lines[5]!.startsWith(" dir dotfiles"));
  assert.ok(lines[6]!.startsWith(" ses default"));
  assert.ok(lines[7]!.startsWith(" pan pane 3"));
  assert.equal(lines.filter((l) => l.startsWith("▌")).length, 1);
});

test("render: highlights land on the right characters in a nested row and a right-aligned detail", () => {
  const nested = vrow("pane", "server", "E:\\api\\src", { depth: 2, badge: "claude idle" });
  // rowKey: "server  claude idle  E:\api\src"; "ser" in the label, "idle" in the badge, "src" in the detail
  nested.positions = [0, 1, 2, 15, 16, 17, 18, 28, 29, 30];
  const v = state({ tree: true, rows: [vrow("workspace", "api", "", { selectable: true }), nested], selected: 0 });
  const line = render(v, { cols: 60, rows: 6 }, { color: false })[3]!;
  assert.ok(line.startsWith("     [ser]ver  claude [idle]"), JSON.stringify(line));
  assert.ok(line.endsWith("E:\\api\\[src]"), JSON.stringify(line));
  assert.equal(visibleWidth(line), 60);
  const colored = render(v, { cols: 60, rows: 6 }, { color: true })[3]!;
  assert.ok(colored.includes("\x1b[0;1;32mser"), JSON.stringify(colored));
  assert.ok(colored.includes("\x1b[0;1;32msrc"), JSON.stringify(colored));
});

test("render: when the detail does not fit it follows the label and is cut with …", () => {
  const v = state({ rows: [vrow("workspace", "w".repeat(30), "d".repeat(50))], tree: true });
  const line = render(v, { cols: 40, rows: 5 }, { color: false })[2]!;
  assert.equal(visibleWidth(line), 40);
  assert.ok(line.startsWith("▌" + "w".repeat(30) + "  ddd"));
  assert.ok(line.endsWith("…"));
});

test("render: section headers have no marker and are never shown selected", () => {
  const v = state({ tree: true, rows: [vrow(null, "Sessions"), vrow("session", "default", "current", { depth: 1 })], selected: 0 });
  const lines = render(v, { cols: 40, rows: 6 }, { color: false });
  assert.equal(lines[2], " Sessions");
  assert.ok(lines[3]!.startsWith("   default"));
  assert.ok(lines[lines.length - 1]!.startsWith("0/1"));
});

test("render: dimmed ancestor rows", () => {
  const v = state({ tree: true, rows: [vrow("workspace", "api", "", { dim: true }), vrow("pane", "tail", "", { depth: 1, positions: [0] })], selected: 1 });
  const colored = render(v, { cols: 40, rows: 6 }, { color: true });
  assert.ok(colored[2]!.includes("\x1b[0;2mapi"), JSON.stringify(colored[2]));
});

test("render: item text is sanitised", () => {
  const s = state({ rows: [vrow("pane", "a\x1b[31mb\x07c\td")] });
  const lines = render(s, { cols: 40, rows: 5 }, { color: false });
  assert.ok(lines[2]!.startsWith("▌pan abc     d"), JSON.stringify(lines[2]));
});

test("render: preview at the right at 100x30", () => {
  const lines = render(state({ preview: PREVIEW }), { cols: 100, rows: 30 }, { color: false });
  assert.equal(lines.length, 30);
  assert.equal(lines[2]!.indexOf("│"), 49);
  assert.ok(lines[2]!.includes("│editor preview"), lines[2]);
  assert.ok(lines[3]!.includes("│line one"));
  assert.ok(lines[4]!.includes("│        indented red"), lines[4]);
  assert.ok(lines[5]!.endsWith("…"));
  assert.ok(!lines.some((l) => l.includes("─")));
});

test("render: preview under the list at 73x24", () => {
  const lines = render(state({ preview: PREVIEW }), { cols: 73, rows: 24 }, { color: false });
  assert.equal(lines.length, 24);
  assert.ok(!lines.some((l) => l.includes("│")));
  const sep = lines.findIndex((l) => l.startsWith("─ editor preview ─"));
  assert.equal(sep, 15, "2 header rows + 13 list rows");
  assert.equal(visibleWidth(lines[sep]!), 73);
  assert.equal(lines[sep + 1], "line one");
  assert.equal(lines[sep + 2], "        indented red");
  assert.ok(lines[sep + 3]!.endsWith("…"));
  assert.ok(lines[23]!.startsWith("1/6"));
});

test("render: no preview at 73x12", () => {
  const lines = render(state({ preview: PREVIEW }), { cols: 73, rows: 12 }, { color: false });
  assert.ok(lines.every((l) => !l.includes("│") && !l.includes("─") && !l.includes("editor preview")));
});

test("render: row count and width hold across sizes and states", () => {
  const tree = toView(initState({ items: mockItems() }));
  const variants: ViewState[] = [
    state(),
    state({ preview: PREVIEW }),
    state({ rows: [], preview: PREVIEW }),
    state({ rows: [] }),
    state({ selected: 99, offset: 50 }),
    state({ selected: -3, mode: "normal", query: "" }),
    state({ message: "herdr failed: something long happened here", query: "q".repeat(500) }),
    tree,
    { ...tree, preview: PREVIEW, mode: "filter" },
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
  assert.ok(lines[2]!.startsWith(" ses default"), lines[2]);
  assert.ok(lines[3]!.startsWith("▌pan pane 3"), lines[3]);
  const clamped = render(state({ selected: 99 }), { cols: 60, rows: 10 }, { color: false });
  assert.ok(clamped[7]!.startsWith("▌pan"));
});

test("render: empty rows show no matches", () => {
  const lines = render(state({ rows: [] }), { cols: 60, rows: 12 }, { color: false });
  const row = lines.findIndex((l) => l.includes("no matches"));
  assert.ok(row >= 2 && row <= 10);
  assert.ok(lines[11]!.startsWith("0/0"));
});

test("render: footer shows position/count, message, and drops hints from the right", () => {
  const wide = render(state({ selected: 1 }), { cols: 100, rows: 10 }, { color: false });
  assert.equal(wide[9], "2/6  ↑↓ move  esc normal  enter open  tab scope");
  const normal = render(state({ mode: "normal" }), { cols: 100, rows: 10 }, { color: false });
  assert.equal(normal[9], "1/6  j/k move  / filter  enter open  q quit");
  const msg = render(state({ message: "no herdr server", mode: "normal" }), { cols: 50, rows: 10 }, { color: false });
  assert.equal(msg[9], "1/6  no herdr server  j/k move  / filter");
  const tiny = render(state({ message: "no herdr server" }), { cols: 8, rows: 3 }, { color: false });
  assert.equal(tiny[2], "1/6  no…");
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
  assert.ok(lines[3]!.includes("\x1b[0;7m"), "selected row in reverse video");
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
