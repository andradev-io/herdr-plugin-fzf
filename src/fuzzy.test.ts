import { test } from "node:test";
import assert from "node:assert/strict";
import { fuzzyMatch, rank } from "./fuzzy.js";

function must(query: string, text: string) {
  const m = fuzzyMatch(query, text);
  assert.ok(m, `expected "${query}" to match "${text}"`);
  return m;
}

function score(query: string, text: string): number {
  return must(query, text).score;
}

test("empty or whitespace query matches everything with score 0", () => {
  assert.deepEqual(fuzzyMatch("", "anything"), { score: 0, positions: [] });
  assert.deepEqual(fuzzyMatch("   \t ", "anything"), { score: 0, positions: [] });
  assert.deepEqual(fuzzyMatch("", ""), { score: 0, positions: [] });
});

test("no match returns null", () => {
  assert.equal(fuzzyMatch("xyz", "herdr"), null);
  assert.equal(fuzzyMatch("rdh", "herdr"), null);
  assert.equal(fuzzyMatch("abc", "ab"), null);
  assert.equal(fuzzyMatch("a", ""), null);
});

test("smart case: lowercase term is case-insensitive", () => {
  assert.deepEqual(must("herdr", "HerdrPlugin").positions, [0, 1, 2, 3, 4]);
  assert.ok(fuzzyMatch("plug", "HerdrPLUGIN"));
});

test("smart case: term with uppercase is case-sensitive", () => {
  assert.equal(fuzzyMatch("Herdr", "herdr-plugin"), null);
  assert.deepEqual(must("Herdr", "my Herdr").positions, [3, 4, 5, 6, 7]);
  assert.equal(fuzzyMatch("FZF", "herdr-plugin-fzf"), null);
});

test("multi-term AND, any order", () => {
  const text = "herdr-plugin-fzf";
  const a = must("fzf herdr", text);
  const b = must("herdr fzf", text);
  assert.equal(a.score, b.score);
  assert.deepEqual(a.positions, b.positions);
  assert.deepEqual(a.positions, [0, 1, 2, 3, 4, 13, 14, 15]);
  assert.equal(fuzzyMatch("herdr xyz", text), null);
});

test("multi-term positions are sorted and de-duplicated", () => {
  const m = must("plug lug", "herdr-plugin");
  assert.deepEqual(m.positions, [6, 7, 8, 9]);
});

test("positions pick the best alignment, not the first greedy one", () => {
  assert.deepEqual(must("ab", "a_x_ab").positions, [4, 5]);
  assert.deepEqual(must("fzf", "f-z-fzf").positions, [4, 5, 6]);
  assert.deepEqual(must("hp", "herdr-plugin").positions, [0, 6]);
});

test("positions are UTF-16 indices", () => {
  assert.deepEqual(must("ab", "\u{1F600}ab").positions, [2, 3]);
});

test("exact substring beats scattered match of the same term", () => {
  assert.ok(score("ab", "xab") > score("ab", "a_b"));
  assert.ok(score("herdr", "xxherdrxx") > score("herdr", "h_e_r_d_r"));
  assert.ok(score("fzf", "zzfzf") > score("fzf", "f/z/f"));
});

test("word start beats mid-word", () => {
  assert.ok(score("p", "herdr plugin") > score("p", "herdrxplugin"));
  assert.ok(score("pl", "x-plugin") > score("pl", "xxplugin"));
});

test("path separators count as word boundaries", () => {
  const win = "C:\\repos\\herdr-plugin-fzf";
  assert.deepEqual(must("rhpf", win).positions, [3, 9, 15, 22]);
  assert.ok(score("repos", win) > score("repos", "C:xreposxherdr"));
  assert.ok(score("fz", "src/fuzzy.ts") > score("fz", "srcafuzzy.ts"));
  assert.deepEqual(must("sft", "src/fuzzy.ts").positions, [0, 4, 10]);
});

test("camelCase boundary bonus", () => {
  assert.ok(score("p", "herdrPlugin") > score("p", "herdrplugin"));
  assert.deepEqual(must("hp", "herdrPlugin").positions, [0, 5]);
});

test("earlier match beats later match", () => {
  assert.ok(score("fzf", "fzf-xxxxxxxxxx") > score("fzf", "xxxxxxxxxx-fzf"));
});

test("rank: empty query returns all items in input order", () => {
  const items = ["c", "b", "a"];
  assert.deepEqual(
    rank("", items, (s) => s).map((r) => r.item),
    items,
  );
});

test("rank: filters non-matches and sorts by score descending", () => {
  const items = ["xxplugin", "nothing", "plugin", "p_l"];
  const out = rank("plug", items, (s) => s);
  assert.deepEqual(
    out.map((r) => r.item),
    ["plugin", "xxplugin"],
  );
  assert.ok((out[0]?.score ?? 0) > (out[1]?.score ?? 0));
});

test("rank: shorter key wins on equal score", () => {
  const out = rank("ab", ["ab-long", "ab"], (s) => s);
  assert.deepEqual(
    out.map((r) => r.item),
    ["ab", "ab-long"],
  );
});

test("rank: equal scores keep input order (stable)", () => {
  const items = [{ k: "foo-1" }, { k: "foo-2" }, { k: "foo-3" }, { k: "foo-4" }];
  const out = rank("foo", items, (i) => i.k);
  assert.deepEqual(
    out.map((r) => r.item),
    items,
  );
  assert.ok(out.every((r) => r.score === out[0]?.score));
});

test("long texts use the greedy fallback and still match", () => {
  const text = "a".repeat(600) + "/bc";
  const m = must("abc", text);
  assert.equal(m.positions.length, 3);
  assert.ok(fuzzyMatch("abc", "x".repeat(600) + "abc"));
});

test("rank: 5,000 items with ~60-char keys under 200 ms", () => {
  const words = ["herdr", "plugin", "fzf", "session", "workspace", "pane", "agent", "tab", "src", "repos"];
  let seed = 42;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed;
  };
  const items: string[] = [];
  for (let i = 0; i < 5000; i++) {
    let s = "";
    while (s.length < 60) s += (words[rand() % words.length] ?? "x") + (rand() % 2 ? "/" : "-");
    items.push(s.slice(0, 60));
  }
  rank("hpfsa", items, (s) => s); // warm-up
  const start = performance.now();
  const out = rank("hpfsa", items, (s) => s);
  const ms = performance.now() - start;
  console.log(`rank over 5000 items: ${ms.toFixed(2)} ms, ${out.length} matches`);
  assert.ok(out.length > 0);
  assert.ok(ms < 200, `took ${ms} ms`);
});
