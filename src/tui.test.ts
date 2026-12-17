import { test } from "node:test";
import assert from "node:assert/strict";
import {
  clampOffset,
  frameSequence,
  ESCAPE_TIMEOUT_MS,
  KeyReader,
  listRows,
  parseKeys,
  promptCursor,
  render,
  splitPendingEscape,
  visibleWidth,
  type KeyEvent,
  type KeyTimers,
  type ViewState,
} from "./tui.js";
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

test("listRows: rows minus prompt and footer, never negative", () => {
  assert.equal(listRows({ cols: 80, rows: 24 }), 22);
  assert.equal(listRows({ cols: 1, rows: 1 }), 0);
  assert.equal(listRows({ cols: 10, rows: 2 }), 0);
  assert.equal(listRows({ cols: 10, rows: 3 }), 1);
});

// --- render ----------------------------------------------------------------

function item(kind: Kind, label: string, detail = ""): Item {
  return { kind, id: `${kind}:${label}`, label, detail, target: {} };
}

function state(over: Partial<ViewState> = {}): ViewState {
  const results = [
    { item: item("workspace", "herdr-plugin-fzf", "E:\\repos\\herdr-plugin-fzf"), positions: [0, 1, 2] },
    { item: item("tab", "editor", "herdr-plugin-fzf"), positions: [] },
    { item: item("agent", "claude", "working"), positions: [0] },
    { item: item("project", "dotfiles", "/home/me/dotfiles"), positions: [] },
    { item: item("session", "default"), positions: [] },
    { item: item("pane", "pane 3", "zsh"), positions: [] },
  ];
  return {
    query: "her",
    scope: "all",
    results,
    total: 42,
    selected: 0,
    offset: 0,
    preview: null,
    message: null,
    ...over,
  };
}

const PREVIEW = { title: "editor preview", lines: ["line one", "\tindented\x1b[31m red\x1b[0m", "x".repeat(300)] };
const SIZES: Array<[number, number]> = [
  [1, 1], [2, 1], [1, 5], [10, 3], [10, 1], [20, 2], [40, 10], [79, 24], [80, 24], [81, 5], [120, 40], [200, 50],
];

function hasEscape(lines: string[]): boolean {
  return lines.some((l) => l.includes("\x1b"));
}

test("render: row count and width hold across sizes and states", () => {
  const variants: ViewState[] = [
    state(),
    state({ preview: PREVIEW }),
    state({ results: [], preview: PREVIEW }),
    state({ results: [] }),
    state({ selected: 99, offset: 50 }),
    state({ selected: -3 }),
    state({ message: "herdr failed: something long happened here", query: "q".repeat(500) }),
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
});

test("render: prompt row shows query and scope tag", () => {
  const lines = render(state({ scope: "workspace" }), { cols: 60, rows: 10 }, { color: false });
  assert.ok(lines[0]!.startsWith("> her"));
  assert.ok(lines[0]!.endsWith("[workspace]"));
  const all = render(state(), { cols: 60, rows: 10 }, { color: false });
  assert.ok(all[0]!.endsWith("[all]"));
  assert.equal(promptCursor(state(), { cols: 60, rows: 10 }), 5);
});

test("render: long query shows its tail and keeps the cursor in range", () => {
  const s = state({ query: "abcdefghijklmnopqrstuvwxyz" });
  const lines = render(s, { cols: 20, rows: 5 }, { color: false });
  assert.ok(lines[0]!.startsWith("> …"));
  assert.ok(lines[0]!.includes("xyz"));
  assert.ok(promptCursor(s, { cols: 20, rows: 5 }) < 20);
});

test("render: result rows carry kind tags, matches and the selected marker", () => {
  const lines = render(state({ selected: 2 }), { cols: 60, rows: 10 }, { color: false });
  assert.ok(lines[1]!.startsWith(" wks [her]dr-plugin-fzf  E:\\repos"), lines[1]);
  assert.ok(lines[2]!.startsWith(" tab editor"));
  assert.ok(lines[3]!.startsWith("▌agt [c]laude  working"), lines[3]);
  assert.ok(lines[4]!.startsWith(" dir dotfiles"));
  assert.ok(lines[5]!.startsWith(" ses default"));
  assert.ok(lines[6]!.startsWith(" pan pane 3"));
  assert.equal(lines.filter((l) => l.startsWith("▌")).length, 1);
});

test("render: selection scrolls into view", () => {
  const lines = render(state({ selected: 5, offset: 0 }), { cols: 60, rows: 4 }, { color: false });
  // 2 result rows: offset becomes 4
  assert.ok(lines[1]!.startsWith(" ses default"));
  assert.ok(lines[2]!.startsWith("▌pan pane 3"));
});

test("render: out-of-range selection is clamped", () => {
  const lines = render(state({ selected: 99 }), { cols: 60, rows: 10 }, { color: false });
  assert.ok(lines[6]!.startsWith("▌pan"));
});

test("render: long labels are truncated with …", () => {
  const s = state({ results: [{ item: item("workspace", "w".repeat(200), "d".repeat(50)), positions: [] }] });
  const lines = render(s, { cols: 40, rows: 5 }, { color: false });
  assert.equal(visibleWidth(lines[1]!), 40);
  assert.ok(lines[1]!.endsWith("…"));
});

test("render: item text is sanitised", () => {
  const s = state({ results: [{ item: item("pane", "a\x1b[31mb\x07c\td", ""), positions: [] }] });
  const lines = render(s, { cols: 40, rows: 5 }, { color: false });
  assert.ok(lines[1]!.startsWith("▌pan abc     d"), JSON.stringify(lines[1]));
});

test("render: preview shown at 80 columns, hidden at 79", () => {
  const s = state({ preview: PREVIEW });
  const wide = render(s, { cols: 80, rows: 24 }, { color: false });
  assert.ok(wide[1]!.includes("│editor preview"), wide[1]);
  assert.ok(wide[2]!.includes("│line one"));
  assert.ok(wide[3]!.includes("│        indented red"), wide[3]);
  assert.ok(wide[4]!.endsWith("…"));
  assert.equal(wide[1]!.indexOf("│"), 39);
  const narrow = render(s, { cols: 79, rows: 24 }, { color: false });
  assert.ok(narrow.every((l) => !l.includes("│") && !l.includes("editor preview")));
});

test("render: empty results show no matches", () => {
  const lines = render(state({ results: [] }), { cols: 60, rows: 12 }, { color: false });
  const row = lines.findIndex((l) => l.includes("no matches"));
  assert.ok(row >= 1 && row <= 10);
  assert.ok(lines[row]!.startsWith(" "));
  assert.ok(lines[11]!.startsWith("0/42"));
});

test("render: footer shows counts, message and drops hints first", () => {
  const wide = render(state(), { cols: 100, rows: 10 }, { color: false });
  assert.ok(wide[9]!.startsWith("6/42"));
  assert.ok(wide[9]!.includes("enter open"));
  const msg = render(state({ message: "no herdr server" }), { cols: 100, rows: 10 }, { color: false });
  assert.ok(msg[9]!.startsWith("6/42  no herdr server"));
  const tight = render(state({ message: "no herdr server" }), { cols: 22, rows: 10 }, { color: false });
  assert.ok(tight[9]!.startsWith("6/42  no herdr server"));
  assert.ok(!tight[9]!.includes("enter"));
  const tiny = render(state({ message: "no herdr server" }), { cols: 8, rows: 3 }, { color: false });
  assert.equal(tiny[2], "6/42  n…");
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
  assert.ok(lines[2]!.includes("\x1b[0;7m"), "selected row in reverse video");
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
