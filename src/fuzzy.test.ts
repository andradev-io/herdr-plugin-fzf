import { test } from "node:test";
import assert from "node:assert/strict";
import { fuzzyMatch, partsKey, rank, rankItems, type ItemParts } from "./fuzzy.js";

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

// ---- Query syntax (fzf extended search) ----

const ZERO = { score: 0, positions: [] };
const ident = (s: string) => s;

test("'exact: substring only, contiguous positions", () => {
  assert.deepEqual(must("'plug", "herdr-plugin").positions, [6, 7, 8, 9]);
  assert.equal(fuzzyMatch("'hp", "herdr-plugin"), null); // fuzzy "hp" would match
  assert.ok(fuzzyMatch("hp", "herdr-plugin"));
  assert.equal(fuzzyMatch("'pl", "x-p-l"), null);
  // the best occurrence wins: word start over mid-word
  assert.deepEqual(must("'ab", "xab-ab").positions, [4, 5]);
  // everything after the quote is literal
  assert.deepEqual(must("'^a$", "x^a$").positions, [1, 2, 3]);
});

test("^prefix, suffix$ and ^equal$", () => {
  assert.deepEqual(must("^herd", "herdr-plugin").positions, [0, 1, 2, 3]);
  assert.equal(fuzzyMatch("^plug", "herdr-plugin"), null);
  assert.deepEqual(must("fzf$", "herdr-plugin-fzf").positions, [13, 14, 15]);
  assert.equal(fuzzyMatch("herdr$", "herdr-plugin"), null);
  assert.deepEqual(must("^fzf$", "fzf").positions, [0, 1, 2]);
  assert.equal(fuzzyMatch("^fzf$", "fzf2"), null);
  assert.equal(fuzzyMatch("^fzf$", "xfzf"), null);
});

test("!negation: exact substring, prefix, suffix and equal forms only exclude", () => {
  assert.deepEqual(fuzzyMatch("!fzf", "herdr-plugin"), ZERO);
  assert.equal(fuzzyMatch("!plug", "herdr-plugin"), null);
  assert.deepEqual(fuzzyMatch("!hp", "herdr-plugin"), ZERO); // not a substring, so not excluded
  assert.equal(fuzzyMatch("!^herdr", "herdr-plugin"), null);
  assert.deepEqual(fuzzyMatch("!^herdr", "my-herdr"), ZERO);
  assert.equal(fuzzyMatch("!fzf$", "herdr-fzf"), null);
  assert.deepEqual(fuzzyMatch("!fzf$", "fzf-herdr"), ZERO);
  assert.equal(fuzzyMatch("!^a$", "a"), null);
  assert.deepEqual(fuzzyMatch("!^a$", "ab"), ZERO);
  assert.equal(fuzzyMatch("!'plug", "herdr-plugin"), null);
  // negated terms add no score and no positions
  assert.deepEqual(fuzzyMatch("plug !fzf", "herdr-plugin"), fuzzyMatch("plug", "herdr-plugin"));
});

test("smart case applies to the text after the operator", () => {
  assert.equal(fuzzyMatch("'Plug", "herdr-plugin"), null);
  assert.deepEqual(must("'Plug", "herdr-Plugin").positions, [6, 7, 8, 9]);
  assert.equal(fuzzyMatch("^HER", "herdr"), null);
  assert.ok(fuzzyMatch("^her", "HERDR"));
  assert.ok(fuzzyMatch("DR$", "herDR"));
  assert.equal(fuzzyMatch("DR$", "herdr"), null);
  assert.deepEqual(fuzzyMatch("!Plug", "herdr-plugin"), ZERO); // case-sensitive: no exclusion
  assert.equal(fuzzyMatch("!Plug", "herdr-Plugin"), null);
  assert.equal(fuzzyMatch("!plug", "herdr-PLUGIN"), null); // case-insensitive
});

test("half-typed operators are ignored, never emptying the list", () => {
  const items = ["c", "b", "a"];
  for (const q of ["'", "!", "^", "$", "!^", "^$", "!'", "!$", "  !  ^ "]) {
    assert.deepEqual(fuzzyMatch(q, "anything"), ZERO, q);
    assert.deepEqual(
      rank(q, items, ident).map((r) => r.item),
      items,
      q,
    );
  }
  assert.deepEqual(fuzzyMatch("plug !", "herdr-plugin"), fuzzyMatch("plug", "herdr-plugin"));
  assert.deepEqual(fuzzyMatch("plug ^", "herdr-plugin"), fuzzyMatch("plug", "herdr-plugin"));
});

test("a query made only of negated terms keeps input order", () => {
  const items = ["abc", "long-xyz", "bb", "q", "xyz"];
  const out = rank("!b", items, ident);
  assert.deepEqual(
    out.map((r) => r.item),
    ["long-xyz", "q", "xyz"],
  );
  assert.ok(out.every((r) => r.score === 0 && r.positions.length === 0));
  assert.deepEqual(
    rankItems("!b !^x", [{ label: "zz", detail: "long" }, { label: "a", detail: "" }, { label: "xa", detail: "" }], (p) => p).map(
      (r) => r.item.label,
    ),
    ["zz", "a"],
  );
});

test("mix of fuzzy, exact and negated terms", () => {
  const items = ["herdr-plugin-fzf", "herdr-pl-ug", "herdr-plugin", "hrd-plugin", "herdr-plug"];
  const out = rank("hrd 'plug !fzf", items, ident);
  assert.deepEqual(out.map((r) => r.item).sort(), ["herdr-plug", "herdr-plugin", "hrd-plugin"]);
  for (const r of out) {
    const at = r.item.indexOf("plug");
    for (let t = 0; t < 4; t++) assert.ok(r.positions.includes(at + t), r.item);
    assert.equal(r.positions.length, 7, r.item);
    assert.deepEqual(r.positions, [...r.positions].sort((a, b) => a - b));
  }
});

test("exact-style terms rank sensibly against fuzzy terms", () => {
  // a term matched contiguously scores the same with or without the quote
  assert.equal(score("'plug", "herdr-plugin"), score("plug", "herdr-plugin"));
  assert.equal(score("^herd", "herdr-plugin"), score("herd", "herdr-plugin"));
  // prefix at a word start beats a scattered fuzzy match of the same term
  assert.ok(score("^fz", "fzf") > score("fz", "f-x-z"));
});

// ---- Names first (rankItems) ----

const VINIC: ItemParts = { label: "vinci", detail: "w1:p1 · vinci · 1 · C:\\Users\\vinci" };
const API: ItemParts = { label: "api", detail: "w2:p3 · api · 1 · C:\\Users\\vinci\\repos\\api" };
const self = (p: ItemParts) => p;

test("partsKey joins label and detail with two spaces", () => {
  assert.equal(partsKey({ label: "lbl", detail: "" }), "lbl");
  assert.equal(partsKey({ label: "lbl", detail: "det" }), "lbl  det");
});

test("rankItems: a label match outranks a detail-only match", () => {
  for (const items of [
    [API, VINIC],
    [VINIC, API],
  ]) {
    const out = rankItems("vin", items, self);
    assert.deepEqual(
      out.map((r) => r.item.label),
      ["vinci", "api"],
    );
    assert.deepEqual(out[0]?.positions, [0, 1, 2]);
    // the detail-only row still lists, highlighted inside its detail
    const apiKey = partsKey(API);
    const apiPos = out[1]?.positions ?? [];
    assert.ok(apiPos.every((p) => p >= "api  ".length));
    assert.equal(apiPos.map((p) => apiKey[p]).join("").toLowerCase(), "vin");
  }
  // even a scattered label match beats a contiguous detail match at a word start
  const out = rankItems("vin", [{ label: "zz", detail: "vin" }, { label: "v-i-n-x", detail: "" }], self);
  assert.deepEqual(
    out.map((r) => r.item.label),
    ["v-i-n-x", "zz"],
  );
  // rank on the joined key does not know about the label: the old behaviour is unchanged
  assert.ok(rank("vin", [API, VINIC], partsKey).length === 2);
});

test("rankItems: two terms in the label beat one", () => {
  const one = { label: "herdr", detail: "plugin" }; // shorter key, earlier in input
  const two = { label: "herdr-plugin", detail: "x" };
  const none = { label: "x", detail: "herdr plugin" };
  const out = rankItems("her plu", [none, one, two], self);
  assert.deepEqual(
    out.map((r) => r.item),
    [two, one, none],
  );
  const s = out.map((r) => r.score);
  assert.ok((s[0] ?? 0) > (s[1] ?? 0) && (s[1] ?? 0) > (s[2] ?? 0));
});

test("rankItems: positions index into the full key", () => {
  const one = { label: "herdr", detail: "plugin" };
  const r = rankItems("her plu", [one], self)[0];
  assert.deepEqual(r?.positions, [0, 1, 2, 7, 8, 9]);
  // a term longer than the label falls back to the full key
  const long = rankItems("herdrplugin", [one], self)[0];
  assert.equal(long?.positions.map((p) => partsKey(one)[p]).join(""), "herdrplugin");
  // empty detail: the key is the label alone
  const bare = rankItems("rd", [{ label: "herdr", detail: "" }], self)[0];
  assert.deepEqual(bare?.positions, [2, 3]);
});

test("rankItems: exact, prefix, suffix and equal terms anchor on the label, then the full key", () => {
  const vKey = partsKey(VINIC);
  const aKey = partsKey(API);
  const pos = (q: string, p: ItemParts) => rankItems(q, [p], self)[0]?.positions;
  assert.deepEqual(pos("'nci", VINIC), [2, 3, 4]); // in the label, not the detail
  assert.deepEqual(pos("^vin", VINIC), [0, 1, 2]);
  assert.deepEqual(pos("vinci$", VINIC), [0, 1, 2, 3, 4]); // label ends with it
  assert.deepEqual(pos("^api$", API), [0, 1, 2]);
  // fallbacks: suffix on the end of the detail, exact anywhere in the key
  const n = aKey.length;
  const span = (from: number, len: number) => Array.from({ length: len }, (_, t) => from + t);
  assert.deepEqual(pos("vinci\\repos\\api$", API), span(n - 15, 15));
  assert.deepEqual(pos("'repos", API), span(aKey.indexOf("repos"), 5));
  assert.deepEqual(pos("'\\api", API), span(n - 4, 4));
  assert.equal(pos("Users$", API), undefined); // the key does not end with it
  // prefix on the key is the label's start; a detail word never satisfies ^
  assert.equal(pos("^w2", API), undefined);
  // ^x$ on the label only matches the whole label
  assert.equal(pos("^vin$", VINIC), undefined);
  assert.ok(vKey.startsWith("vinci  "));
  // label match outranks a detail-only match for exact terms too
  assert.deepEqual(
    rankItems("'vin", [API, VINIC], self).map((r) => r.item.label),
    ["vinci", "api"],
  );
});

test("rankItems: negated terms test the full key", () => {
  assert.deepEqual(
    rankItems("!repos", [API, VINIC], self).map((r) => r.item.label),
    ["vinci"],
  );
  assert.deepEqual(
    rankItems("vin !^api", [API, VINIC], self).map((r) => r.item.label),
    ["vinci"],
  );
  assert.deepEqual(
    rankItems("vin !\\api$", [API, VINIC], self).map((r) => r.item.label),
    ["vinci"],
  );
});

test("rankItems: ties keep shorter key first, then input order", () => {
  const items = [
    { label: "foo", detail: "long detail" },
    { label: "foo", detail: "a" },
    { label: "foo", detail: "b" },
  ];
  const out = rankItems("foo", items, self);
  assert.deepEqual(
    out.map((r) => r.item),
    [items[1], items[2], items[0]],
  );
});

test("rankItems: 5,000 items with a label and a detail under 200 ms", () => {
  const words = ["herdr", "plugin", "fzf", "session", "workspace", "pane", "agent", "tab", "src", "repos"];
  let seed = 7;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed;
  };
  const build = (len: number) => {
    let s = "";
    while (s.length < len) s += (words[rand() % words.length] ?? "x") + (rand() % 2 ? "/" : "-");
    return s.slice(0, len);
  };
  const items: ItemParts[] = [];
  for (let i = 0; i < 5000; i++) items.push({ label: build(15), detail: build(45) });
  rankItems("hpfsa", items, self); // warm-up
  const start = performance.now();
  const out = rankItems("hpfsa", items, self);
  const ms = performance.now() - start;
  console.log(`rankItems over 5000 items: ${ms.toFixed(2)} ms, ${out.length} matches`);
  assert.ok(out.length > 0);
  assert.ok(ms < 200, `took ${ms} ms`);
});
