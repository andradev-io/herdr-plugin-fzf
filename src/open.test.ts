import { test } from "node:test";
import assert from "node:assert/strict";
import { HerdrError } from "./herdr.js";
import { openArgs, runOpen, type OpenDeps } from "./open.js";

test("openArgs: picker popup, with the project scope for open-projects", () => {
  assert.deepEqual(openArgs("andradev-io.herdr-fzf"), [
    "plugin", "pane", "open", "--plugin", "andradev-io.herdr-fzf", "--entrypoint", "picker", "--focus",
  ]);
  assert.deepEqual(openArgs("p", "projects"), [
    "plugin", "pane", "open", "--plugin", "p", "--entrypoint", "picker", "--focus", "--env", "HERDR_FZF_SCOPE=project",
  ]);
  assert.deepEqual(openArgs("p", "other"), openArgs("p"));
});

function deps(fail?: Error): OpenDeps & { calls: string[][]; err: string } {
  const d = {
    calls: [] as string[][],
    err: "",
    async exec(args: readonly string[]): Promise<unknown> {
      d.calls.push([...args]);
      if (fail) throw fail;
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
