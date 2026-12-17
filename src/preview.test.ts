import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  fitPreview,
  itemPreviewSource,
  PREVIEW_DELAY_MS,
  PreviewLoader,
  readmeLines,
  screenLines,
  type PreviewClient,
  type PreviewSource,
} from "./preview.js";
import type { Item, Kind } from "./types.js";

function item(kind: Kind, id: string, target: Record<string, string> = {}): Item {
  return { kind, id, label: `L-${id}`, detail: "", target };
}

/** Lets queued promise callbacks run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

interface Deferred {
  resolve(lines: string[]): void;
  reject(err: Error): void;
}

/** Fake reader: every load is recorded and settled by the test. */
function harness() {
  const loads: Array<{ key: string } & Deferred> = [];
  const updates: Array<[string | undefined, string[] | null]> = [];
  const resolve = (it: Item): PreviewSource | null =>
    it.target.pane === undefined
      ? null
      : {
          key: it.target.pane,
          load: () =>
            new Promise<string[]>((res, rej) => {
              loads.push({ key: it.target.pane ?? "", resolve: res, reject: rej });
            }),
        };
  const loader = new PreviewLoader({ resolve, onUpdate: (it, lines) => updates.push([it?.id, lines]) });
  return { loader, loads, updates };
}

test("PreviewLoader: debounces until the selection settles", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { loader, loads, updates } = harness();
  const a = item("pane", "a", { pane: "p1" });
  const b = item("pane", "b", { pane: "p2" });
  loader.select(a);
  t.mock.timers.tick(PREVIEW_DELAY_MS - 1);
  loader.select(b); // moved before the delay: a is never read
  t.mock.timers.tick(PREVIEW_DELAY_MS - 1);
  await flush();
  assert.equal(loads.length, 0);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(loads.map((l) => l.key), ["p2"]);
  loads[0]?.resolve(["b1", "b2"]);
  await flush();
  assert.deepEqual(updates, [
    ["a", null],
    ["b", null],
    ["b", ["b1", "b2"]],
  ]);
});

test("PreviewLoader: cached per key, shown at once without a new read", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { loader, loads, updates } = harness();
  const a = item("pane", "a", { pane: "p1" });
  const sameKey = item("tab", "t", { pane: "p1" });
  const b = item("pane", "b", { pane: "p2" });
  loader.select(a);
  t.mock.timers.tick(PREVIEW_DELAY_MS);
  await flush();
  loads[0]?.resolve(["x"]);
  await flush();
  loader.select(b);
  loader.select(sameKey);
  assert.deepEqual(updates.at(-1), ["t", ["x"]]);
  t.mock.timers.tick(PREVIEW_DELAY_MS * 3);
  await flush();
  assert.equal(loads.length, 1);
  assert.deepEqual(loader.cached(), ["x"]);
});

test("PreviewLoader: a result that arrives after the selection moved on is ignored", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { loader, loads, updates } = harness();
  const a = item("pane", "a", { pane: "p1" });
  const b = item("pane", "b", { pane: "p2" });
  loader.select(a);
  t.mock.timers.tick(PREVIEW_DELAY_MS);
  await flush();
  loader.select(b); // a's read is in flight
  loads[0]?.resolve(["late"]);
  await flush();
  assert.deepEqual(updates, [
    ["a", null],
    ["b", null],
  ]);
  // but it was cached: going back shows it immediately
  loader.select(a);
  assert.deepEqual(updates.at(-1), ["a", ["late"]]);
});

test("PreviewLoader: failed read shows a note, is not cached, and is retried", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { loader, loads, updates } = harness();
  const a = item("pane", "a", { pane: "p1" });
  const b = item("session", "s");
  loader.select(a);
  t.mock.timers.tick(PREVIEW_DELAY_MS);
  await flush();
  loads[0]?.reject(new Error("pane_not_found"));
  await flush();
  assert.deepEqual(updates.at(-1), ["a", ["(no preview: pane_not_found)"]]);
  loader.select(b);
  assert.deepEqual(updates.at(-1), ["s", []]); // no source: empty at once
  loader.select(a);
  t.mock.timers.tick(PREVIEW_DELAY_MS);
  await flush();
  assert.equal(loads.length, 2);
});

test("PreviewLoader: same selection does not restart; undefined clears; dispose stops updates", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { loader, loads, updates } = harness();
  const a = item("pane", "a", { pane: "p1" });
  loader.select(a);
  t.mock.timers.tick(PREVIEW_DELAY_MS - 10);
  loader.select({ ...a }); // same identity (e.g. after a reload)
  t.mock.timers.tick(10);
  await flush();
  assert.equal(loads.length, 1);
  assert.equal(updates.length, 1);
  loader.select(undefined);
  assert.deepEqual(updates.at(-1), [undefined, null]);
  loader.select(a);
  loader.dispose();
  loads[0]?.resolve(["x"]);
  t.mock.timers.tick(PREVIEW_DELAY_MS * 2);
  await flush();
  assert.equal(loads.length, 1);
  assert.deepEqual(updates.at(-1), ["a", null]);
});

test("PreviewLoader: a load that throws synchronously never escapes select", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const updates: Array<string[] | null> = [];
  const loader = new PreviewLoader({
    resolve: () => ({
      key: "k",
      load: () => {
        throw new Error("boom");
      },
    }),
    onUpdate: (_it, lines) => updates.push(lines),
  });
  loader.select(item("pane", "a"));
  t.mock.timers.tick(PREVIEW_DELAY_MS);
  await flush();
  assert.deepEqual(updates, [null, ["(no preview: boom)"]]);
});

test("itemPreviewSource: pane screens through the item's session, READMEs for projects", async () => {
  const calls: Array<[string | null, string]> = [];
  const client = (session: string | null): PreviewClient => ({
    readPane: async (id) => {
      calls.push([session, id]);
      return `screen of ${id}\n\n\n`;
    },
    withSession: (name) => client(name),
  });
  const local = itemPreviewSource(item("workspace", "w1", { workspace_id: "w1", preview_pane_id: "w1:p1" }), client(null));
  assert.equal(local?.key, "pane::w1:p1");
  assert.deepEqual(await local?.load(), ["screen of w1:p1"]);
  const remote = itemPreviewSource(item("tab", "o/w1:t1", { tab_id: "w1:t1", preview_pane_id: "w1:p1", session: "o" }), client(null));
  assert.equal(remote?.key, "pane:o:w1:p1");
  await remote?.load();
  assert.deepEqual(calls, [[null, "w1:p1"], ["o", "w1:p1"]]);
  assert.equal(itemPreviewSource(item("session", "s", { session: "s" }), client(null)), null);
  assert.equal(itemPreviewSource(item("tab", "t", {}), client(null)), null);
  assert.equal(itemPreviewSource(item("project", "/x", { path: "/x" }), client(null))?.key, "readme:/x");
});

test("readmeLines: first lines of README.md, [] when missing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fzf-preview-"));
  try {
    assert.deepEqual(await readmeLines(dir), []);
    fs.writeFileSync(path.join(dir, "README.md"), "\uFEFF# Title\r\n\r\nbody\r\n" + "x\n".repeat(500));
    const lines = await readmeLines(dir);
    assert.deepEqual(lines.slice(0, 3), ["# Title", "", "body"]);
    assert.equal(lines.length, 200);
    assert.deepEqual(await readmeLines(path.join(dir, "missing")), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("screenLines and fitPreview", () => {
  assert.deepEqual(screenLines("a\r\nb\n  \n\n"), ["a", "b"]);
  assert.deepEqual(screenLines(""), []);
  const lines = ["1", "2", "3", "4"];
  assert.deepEqual(fitPreview(item("pane", "p"), lines, 2), ["3", "4"]);
  assert.deepEqual(fitPreview(item("project", "d"), lines, 2), ["1", "2"]);
  assert.deepEqual(fitPreview(item("pane", "p"), lines, 10), lines);
  assert.deepEqual(fitPreview(item("pane", "p"), lines, 0), []);
  assert.deepEqual(fitPreview(item("pane", "p"), lines, -3), []);
});

test("screenLines: one line per source line, trailing spaces and trailing blank lines dropped", () => {
  const screen = "   alex@box  pwsh   \n echo hi\nhi\n\n╰─ \n   \n\n";
  assert.deepEqual(screenLines(screen), ["   alex@box  pwsh", " echo hi", "hi", "", "╰─"], "prompt decoration is kept");
  const long = "x".repeat(500);
  assert.deepEqual(screenLines(long + "\n"), [long], "a long line stays one line (render cuts it)");
  const recorded = screenLines(fs.readFileSync("fixtures/herdr/pane-read.txt", "utf8"));
  assert.ok(recorded.length > 0 && recorded.every((l) => l === l.trimEnd()));
  assert.notEqual(recorded[recorded.length - 1], "");
});

test("fitPreview: the last non-blank lines of a pane, the top of a README", () => {
  const lines = ["1", "2", "3", "", "  "];
  assert.deepEqual(fitPreview(item("pane", "p"), lines, 2), ["2", "3"], "trailing blanks take no row");
  assert.deepEqual(fitPreview(item("claude", "c"), lines, 1), ["3"]);
  assert.deepEqual(fitPreview(item("project", "d"), ["a", "", "b", ""], 10), ["a", "", "b"]);
});
