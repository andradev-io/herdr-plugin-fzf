import { test } from "node:test";
import assert from "node:assert/strict";
import {
  effectiveScope,
  initState,
  itemKey,
  parseScope,
  resize,
  selectedItem,
  setItems,
  setMessage,
  setPreview,
  step,
  toView,
  warningMessage,
  type PickerState,
} from "./state.js";
import type { KeyEvent, Size } from "./tui.js";
import type { Item, Kind } from "./types.js";

const size: Size = { cols: 100, rows: 12 }; // 10 list rows

function item(kind: Kind, id: string, label: string, detail = ""): Item {
  return { kind, id, label, detail, target: {} };
}

const ITEMS: Item[] = [
  item("workspace", "w1", "alpha", "2 tabs"),
  item("workspace", "w2", "beta proj", "1 tab"),
  item("tab", "w1:t1", "editor", "w1:t1 · alpha"),
  item("pane", "w1:p1", "shell", "w1:p1 · alpha"),
  item("agent", "w2:p2", "reviewer", "claude · idle"),
  item("session", "default", "default", "current"),
  item("project", "/r/fzf", "fzf", "/r/fzf"),
];

function many(n: number): Item[] {
  return Array.from({ length: n }, (_, i) => item("tab", `t${i}`, `tab ${i}`));
}

const key = (type: Exclude<KeyEvent["type"], "char">): KeyEvent => ({ type }) as KeyEvent;
const ch = (text: string): KeyEvent => ({ type: "char", text });

function run(state: PickerState, ...events: KeyEvent[]): PickerState {
  let s = state;
  for (const e of events) s = step(s, e, size).state;
  return s;
}

const labels = (s: PickerState): string[] => s.results.map((r) => r.item.label);

test("initState: empty query keeps load order, total counts the scope", () => {
  const s = initState({ items: ITEMS });
  assert.deepEqual(labels(s), ITEMS.map((i) => i.label));
  assert.equal(s.total, ITEMS.length);
  assert.equal(s.selected, 0);
  const w = initState({ items: ITEMS, scope: "workspace" });
  assert.deepEqual(labels(w), ["alpha", "beta proj"]);
  assert.equal(w.total, 2);
});

test("char appends, backspace removes, ctrl-u clears", () => {
  let s = run(initState({ items: ITEMS }), ch("rev"));
  assert.equal(s.query, "rev");
  assert.equal(labels(s)[0], "reviewer");
  s = run(s, key("backspace"));
  assert.equal(s.query, "re");
  s = run(s, key("ctrl-u"));
  assert.equal(s.query, "");
  assert.equal(s.results.length, ITEMS.length);
  s = run(s, key("backspace")); // on empty query: no-op
  assert.equal(s.query, "");
});

test("backspace removes a whole code point (emoji)", () => {
  const s = run(initState({ items: ITEMS }), ch("a😀"), key("backspace"));
  assert.equal(s.query, "a");
  const t = run(initState(), ch("ção"), key("backspace"), key("backspace"));
  assert.equal(t.query, "ç");
});

test("ctrl-w deletes the last word and trailing spaces", () => {
  let s = run(initState(), ch("foo bar  "));
  s = run(s, key("ctrl-w"));
  assert.equal(s.query, "foo ");
  s = run(s, key("ctrl-w"));
  assert.equal(s.query, "");
  s = run(s, ch("w foo"), key("ctrl-w"));
  assert.equal(s.query, "w ");
});

test("up/down and ctrl-p/ctrl-n wrap around", () => {
  let s = initState({ items: ITEMS });
  s = run(s, key("up"));
  assert.equal(s.selected, ITEMS.length - 1);
  s = run(s, key("down"));
  assert.equal(s.selected, 0);
  s = run(s, key("ctrl-n"), key("ctrl-n"));
  assert.equal(s.selected, 2);
  s = run(s, key("ctrl-p"));
  assert.equal(s.selected, 1);
});

test("moving with no results does nothing", () => {
  const s = run(initState({ items: ITEMS }), ch("zzzzzz"), key("down"), key("up"), key("pagedown"), key("end"));
  assert.equal(s.results.length, 0);
  assert.equal(s.selected, 0);
  assert.equal(s.offset, 0);
});

test("pageup/pagedown move by a page and stop at the ends; offset keeps selection visible", () => {
  let s = initState({ items: many(25) });
  s = run(s, key("pagedown"));
  assert.equal(s.selected, 10);
  assert.equal(s.offset, 1);
  s = run(s, key("pagedown"), key("pagedown"));
  assert.equal(s.selected, 24);
  assert.equal(s.offset, 15);
  s = run(s, key("pagedown"));
  assert.equal(s.selected, 24);
  s = run(s, key("pageup"));
  assert.equal(s.selected, 14);
  assert.equal(s.offset, 14);
  s = run(s, key("pageup"), key("pageup"));
  assert.equal(s.selected, 0);
  assert.equal(s.offset, 0);
});

test("home/end jump to first/last", () => {
  let s = run(initState({ items: many(25) }), key("end"));
  assert.equal(s.selected, 24);
  assert.equal(s.offset, 15);
  s = run(s, key("home"));
  assert.equal(s.selected, 0);
  assert.equal(s.offset, 0);
});

test("wraparound scrolls the window to the selection", () => {
  const s = run(initState({ items: many(25) }), key("up"));
  assert.equal(s.selected, 24);
  assert.equal(s.offset, 15);
  const t = run(s, key("down"));
  assert.equal(t.selected, 0);
  assert.equal(t.offset, 0);
});

test("tab/shift-tab cycle the Tab scope and reset the selection", () => {
  let s = run(initState({ items: ITEMS }), key("down"), key("down"));
  s = run(s, key("tab"));
  assert.equal(s.tabScope, "session");
  assert.equal(s.selected, 0);
  assert.deepEqual(labels(s), ["default"]);
  s = run(s, key("shift-tab"), key("shift-tab"), key("shift-tab"));
  assert.equal(s.tabScope, "project");
  assert.deepEqual(labels(s), ["fzf"]);
});

test("query change resets the selection to the first row", () => {
  let s = run(initState({ items: many(25) }), key("end"));
  s = run(s, ch("tab"));
  assert.equal(s.selected, 0);
  assert.equal(s.offset, 0);
});

test("scope prefix in the query wins over the Tab scope while present", () => {
  let s = initState({ items: ITEMS, scope: "agent" });
  assert.equal(effectiveScope(s), "agent");
  s = run(s, ch("w "));
  assert.equal(effectiveScope(s), "workspace");
  assert.deepEqual(labels(s), ["alpha", "beta proj"]);
  assert.equal(toView(s).scope, "workspace");
  s = run(s, ch("bet"));
  assert.deepEqual(labels(s), ["beta proj"]);
  // Tab changes the Tab scope but the prefix still wins
  s = run(s, key("tab"));
  assert.equal(s.tabScope, "project");
  assert.equal(effectiveScope(s), "workspace");
  // prefix removed: Tab scope applies again
  s = run(s, key("ctrl-u"));
  assert.equal(effectiveScope(s), "project");
  assert.deepEqual(labels(s), ["fzf"]);
  assert.equal(toView(s).scope, "project");
});

test("the scorer sees the query without the prefix", () => {
  const s = run(initState({ items: ITEMS }), ch("w alpha"));
  assert.deepEqual(labels(s), ["alpha"]);
  const pos = s.results[0]?.positions ?? [];
  assert.deepEqual(pos, [0, 1, 2, 3, 4]);
});

test("enter accepts the selected item; nothing with no results", () => {
  const s = run(initState({ items: ITEMS }), key("down"));
  const r = step(s, key("enter"), size);
  assert.deepEqual(r.effect, { type: "accept", item: ITEMS[1] });
  const empty = run(initState({ items: ITEMS }), ch("qqqqq"));
  assert.deepEqual(step(empty, key("enter"), size).effect, { type: "none" });
  assert.deepEqual(step(initState(), key("enter"), size).effect, { type: "none" });
});

test("escape and ctrl-c cancel; other keys are ignored", () => {
  const s = initState({ items: ITEMS });
  assert.deepEqual(step(s, key("escape"), size).effect, { type: "cancel" });
  assert.deepEqual(step(s, key("ctrl-c"), size).effect, { type: "cancel" });
  for (const k of ["left", "right", "delete"] as const) {
    const r = step(s, key(k), size);
    assert.deepEqual(r.effect, { type: "none" });
    assert.equal(r.state, s);
  }
});

test("setItems keeps the query and the selected item when it still exists", () => {
  let s = run(initState({ items: ITEMS }), ch("a"), key("down"));
  const chosen = selectedItem(s);
  assert.ok(chosen);
  const reloaded = [item("tab", "new", "zzz"), ...ITEMS.map((i) => ({ ...i, target: { fresh: "1" } }))];
  s = setItems(s, reloaded, size);
  assert.equal(s.query, "a");
  assert.equal(selectedItem(s)?.id, chosen.id);
  assert.equal(selectedItem(s)?.target.fresh, "1");
  // selected item gone: first row
  s = setItems(s, ITEMS.filter((i) => i.id !== chosen.id), size);
  assert.equal(s.selected, 0);
});

test("setItems before load: typing is kept and filters the new items", () => {
  let s = initState({ message: "loading…" });
  s = run(s, ch("rev"));
  assert.equal(s.results.length, 0);
  s = setItems(s, ITEMS);
  assert.equal(s.query, "rev");
  assert.equal(labels(s)[0], "reviewer");
  assert.equal(s.selected, 0);
});

test("setItems keeps the selection visible", () => {
  let s = run(initState({ items: many(25) }), key("end"));
  s = setItems(s, many(30), size);
  assert.equal(s.selected, 24);
  assert.ok(s.offset <= 24 && s.offset + 10 > 24);
});

test("resize keeps the selection visible", () => {
  let s = run(initState({ items: many(25) }), key("end"));
  s = resize(s, { cols: 80, rows: 5 });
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
  assert.equal(v.total, ITEMS.length);
  assert.equal(v.results.length, ITEMS.length);
  assert.equal(v.selected, 0);
  assert.equal(v.offset, 0);
});

test("toView positions line up with the item key", () => {
  const queries = ["rev", "clau idle", "alp", "w1 al", "fzf", "beta"];
  for (const q of queries) {
    const v = toView(run(initState({ items: ITEMS }), ch(q)));
    assert.ok(v.results.length > 0, q);
    const wanted = q.replace(/\s+/g, "").toLowerCase();
    for (const r of v.results) {
      const text = itemKey(r.item);
      const got = r.positions.map((p) => text[p] ?? "").join("").toLowerCase();
      assert.equal([...got].sort().join(""), [...wanted].sort().join(""), `${q} on ${text}`);
      assert.ok(r.positions.every((p) => p >= 0 && p < text.length));
    }
  }
  assert.equal(itemKey(item("tab", "x", "lbl", "")), "lbl");
  assert.equal(itemKey(item("tab", "x", "lbl", "det")), "lbl  det");
});

test("typing a query ranks a label match above a detail match", () => {
  const rows = [
    item("pane", "w2:p3", "api", "w2:p3 · api · 1 · C:\\Users\\vinci\\repos\\api"),
    item("pane", "w1:p1", "vinci", "w1:p1 · vinci · 1 · C:\\Users\\vinci"),
  ];
  const s = run(initState({ items: rows }), ch("v"), ch("i"), ch("n"));
  assert.deepEqual(labels(s), ["vinci", "api"]);
  assert.deepEqual(s.results[0]?.positions, [0, 1, 2]);
  const apiKey = itemKey(rows[0] as Item);
  const apiPos = s.results[1]?.positions ?? [];
  assert.equal(apiPos.map((p) => apiKey[p]).join("").toLowerCase(), "vin");
  assert.ok(apiPos.every((p) => p >= "api  ".length));
});

test("query operators work through step", () => {
  let s = run(initState({ items: ITEMS }), ch("'alp !tab"));
  assert.deepEqual(labels(s).sort(), ["editor", "shell"]); // "alpha" has "2 tabs"
  s = run(initState({ items: ITEMS }), ch("^rev"));
  assert.deepEqual(labels(s), ["reviewer"]);
  s = run(initState({ items: ITEMS }), ch("!"));
  assert.deepEqual(labels(s), ITEMS.map((i) => i.label)); // half-typed operator ignored
  s = run(initState({ items: ITEMS }), ch("w !beta"));
  assert.deepEqual(labels(s), ["alpha"]); // scope prefix and negation together
});

test("parseScope and warningMessage", () => {
  assert.equal(parseScope("project"), "project");
  assert.equal(parseScope("all"), "all");
  assert.equal(parseScope("projects"), null);
  assert.equal(parseScope(undefined), null);
  assert.equal(warningMessage([]), null);
  assert.equal(warningMessage(["a"]), "a");
  assert.equal(warningMessage(["a", "b", "c"]), "a +2");
});
