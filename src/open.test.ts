import { test } from "node:test";
import assert from "node:assert/strict";
import { HerdrError } from "./herdr.js";
import { readFileSync } from "node:fs";
import { openArgs, popupSizeFlags, runOpen, terminalArea, type OpenDeps } from "./open.js";

test("openArgs: picker popup, with the project scope for open-projects", () => {
  assert.deepEqual(openArgs("andradev-io.herdr-fzf"), [
    "plugin", "pane", "open", "--plugin", "andradev-io.herdr-fzf", "--entrypoint", "picker", "--focus",
  ]);
  assert.deepEqual(openArgs("p", "projects"), [
    "plugin", "pane", "open", "--plugin", "p", "--entrypoint", "picker", "--focus", "--env", "HERDR_FZF_SCOPE=project",
  ]);
  assert.deepEqual(openArgs("p", "other"), openArgs("p"));
});

function deps(fail?: Error, failIf: (args: readonly string[]) => boolean = () => true): OpenDeps & { calls: string[][]; err: string } {
  const d = {
    calls: [] as string[][],
    err: "",
    async exec(args: readonly string[]): Promise<unknown> {
      d.calls.push([...args]);
      if (fail && failIf(args)) throw fail;
      return '{"id":"cli:plugin","result":{"type":"ok"}}';
    },
    stderr(text: string): void {
      d.err += text;
    },
  };
  return d;
}

test("runOpen: success exits 0 and passes the mode", async () => {
  const d = deps();
  assert.equal(await runOpen(["projects"], { HERDR_PLUGIN_ID: "id" }, d), 0);
  assert.deepEqual(d.calls, [openArgs("id", "projects")]);
  assert.equal(d.err, "");
});

test("runOpen: missing HERDR_PLUGIN_ID exits 1 with a message and no call", async () => {
  const d = deps();
  assert.equal(await runOpen([], {}, d), 1);
  assert.deepEqual(d.calls, []);
  assert.match(d.err, /HERDR_PLUGIN_ID is not set/);
});

test("runOpen: ui_busy is silent success", async () => {
  const d = deps(new HerdrError("a popup pane is already open", { args: [], exitCode: 1, code: "ui_busy" }));
  assert.equal(await runOpen([], { HERDR_PLUGIN_ID: "id" }, d), 0);
  assert.equal(d.err, "");
});

test("runOpen: other errors exit 1 with code and message", async () => {
  const d = deps(new HerdrError("plugin x not found", { args: [], exitCode: 1, code: "plugin_not_found" }));
  assert.equal(await runOpen([], { HERDR_PLUGIN_ID: "id" }, d), 1);
  assert.match(d.err, /plugin_not_found: plugin x not found/);
  const e = deps(new Error("spawn herdr ENOENT"));
  assert.equal(await runOpen([], { HERDR_PLUGIN_ID: "id" }, e), 1);
  assert.match(e.err, /spawn herdr ENOENT/);
});

// --- popup size ----------------------------------------------------------------------

const FULL = ["--placement", "popup", "--width", "100%", "--height", "100%"];
const NORMAL = ["--placement", "popup", "--width", "80%", "--height", "80%"];

test("popupSizeFlags: auto is full below 120 columns or 36 rows, 80% from there", () => {
  assert.deepEqual(popupSizeFlags("auto", { width: 119, height: 50 }), FULL);
  assert.deepEqual(popupSizeFlags("auto", { width: 200, height: 35 }), FULL);
  assert.deepEqual(popupSizeFlags("auto", { width: 73, height: 22 }), FULL);
  assert.deepEqual(popupSizeFlags("auto", { width: 120, height: 36 }), NORMAL);
  assert.deepEqual(popupSizeFlags("auto", { width: 300, height: 90 }), NORMAL);
  assert.deepEqual(popupSizeFlags("auto", null), [], "unknown area: manifest default");
});

test("popupSizeFlags: full and normal ignore the area", () => {
  for (const area of [null, { width: 50, height: 10 }, { width: 300, height: 90 }]) {
    assert.deepEqual(popupSizeFlags("full", area), FULL);
    assert.deepEqual(popupSizeFlags("normal", area), NORMAL);
  }
});

test("openArgs: size flags go before --focus and the scope env", () => {
  assert.deepEqual(openArgs("p", "projects", FULL), [
    "plugin", "pane", "open", "--plugin", "p", "--entrypoint", "picker", ...FULL, "--focus", "--env", "HERDR_FZF_SCOPE=project",
  ]);
});

test("terminalArea: the focused tab's layout area from the recorded snapshot", () => {
  const raw = JSON.parse(readFileSync("fixtures/herdr/api-snapshot.json", "utf8")) as { result?: { snapshot: unknown }; snapshot?: unknown };
  const snap = raw.result?.snapshot ?? raw.snapshot;
  assert.deepEqual(terminalArea(snap), { width: 120, height: 40 });
  const layouts = [
    { workspace_id: "w1", tab_id: "w1:t1", area: { x: 0, y: 0, width: 80, height: 24 } },
    { workspace_id: "w2", tab_id: "w2:t1", area: { x: 0, y: 0, width: 160, height: 45 } },
  ];
  assert.deepEqual(terminalArea({ layouts, focused_tab_id: "w2:t1" }), { width: 160, height: 45 });
  assert.deepEqual(terminalArea({ layouts }, "w2:t1"), { width: 160, height: 45 }, "env tab id when the snapshot has no focus");
  assert.deepEqual(terminalArea({ layouts, focused_tab_id: "gone" }), { width: 80, height: 24 }, "first layout as the last resort");
  assert.equal(terminalArea(null), null);
  assert.equal(terminalArea({}), null);
  assert.equal(terminalArea({ layouts: [{ tab_id: "t" }] }), null);
  assert.equal(terminalArea({ layouts: [{ tab_id: "t", area: { width: 0, height: 10 } }] }), null);
  assert.equal(terminalArea({ layouts: [{ tab_id: "t", area: { width: "80", height: 24 } }] }), null);
});

test("runOpen: auto size reads the snapshot and passes the flags", async () => {
  const small = deps();
  small.snapshot = async () => ({ layouts: [{ tab_id: "t", area: { width: 73, height: 22 } }] });
  assert.equal(await runOpen([], { HERDR_PLUGIN_ID: "id" }, small), 0);
  assert.deepEqual(small.calls, [openArgs("id", undefined, FULL)]);
  const big = deps();
  big.popupSize = () => "auto";
  big.snapshot = async () => ({ layouts: [{ tab_id: "t", area: { width: 160, height: 45 } }] });
  assert.equal(await runOpen([], { HERDR_PLUGIN_ID: "id" }, big), 0);
  assert.deepEqual(big.calls, [openArgs("id", undefined, NORMAL)]);
});

test("runOpen: full and normal do not read the snapshot", async () => {
  for (const [setting, flags] of [["full", FULL], ["normal", NORMAL]] as const) {
    const d = deps();
    let read = 0;
    d.popupSize = () => setting;
    d.snapshot = async () => {
      read++;
      return {};
    };
    assert.equal(await runOpen(["projects"], { HERDR_PLUGIN_ID: "id" }, d), 0);
    assert.deepEqual(d.calls, [openArgs("id", "projects", flags)]);
    assert.equal(read, 0);
  }
});

test("runOpen: a failed or empty snapshot opens without size flags", async () => {
  const failed = deps();
  failed.snapshot = async () => {
    throw new HerdrError("no server", { args: [], code: "server_not_running" });
  };
  assert.equal(await runOpen([], { HERDR_PLUGIN_ID: "id" }, failed), 0);
  assert.deepEqual(failed.calls, [openArgs("id")]);
  assert.equal(failed.err, "");
  const empty = deps();
  empty.snapshot = async () => ({ layouts: [] });
  assert.equal(await runOpen([], { HERDR_PLUGIN_ID: "id" }, empty), 0);
  assert.deepEqual(empty.calls, [openArgs("id")]);
  const throwingConfig = deps();
  throwingConfig.popupSize = () => {
    throw new Error("boom");
  };
  assert.equal(await runOpen([], { HERDR_PLUGIN_ID: "id" }, throwingConfig), 0);
  assert.deepEqual(throwingConfig.calls, [openArgs("id")]);
});

test("runOpen: an open rejected with size flags is retried once without them; ui_busy is not retried", async () => {
  const rejected = deps(new HerdrError("unknown flag --width", { args: [], code: "invalid_params" }), (a) => a.includes("--width"));
  rejected.popupSize = () => "full";
  assert.equal(await runOpen([], { HERDR_PLUGIN_ID: "id" }, rejected), 0);
  assert.deepEqual(rejected.calls, [openArgs("id", undefined, FULL), openArgs("id")]);
  assert.equal(rejected.err, "");
  const busy = deps(new HerdrError("a popup pane is already open", { args: [], code: "ui_busy" }));
  busy.popupSize = () => "full";
  assert.equal(await runOpen([], { HERDR_PLUGIN_ID: "id" }, busy), 0);
  assert.equal(busy.calls.length, 1);
  const both = deps(new HerdrError("plugin x not found", { args: [], code: "plugin_not_found" }));
  both.popupSize = () => "normal";
  assert.equal(await runOpen([], { HERDR_PLUGIN_ID: "id" }, both), 1);
  assert.equal(both.calls.length, 2);
  assert.match(both.err, /plugin_not_found/);
});
