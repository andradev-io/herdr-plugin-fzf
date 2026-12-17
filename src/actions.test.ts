import { test } from "node:test";
import assert from "node:assert/strict";
import { attachHint, runAction, type ActionClient } from "./actions.js";
import { Herdr, HerdrError } from "./herdr.js";
import type { Item, Kind } from "./types.js";

// Compile-time check: the real client satisfies the interface.
const _real: ActionClient = new Herdr({ bin: "herdr-not-run" });
void _real;

type Call = [session: string | null, method: string, ...args: unknown[]];

/** Recording fake. `fail` maps "method" or "session:method" to the error it throws. */
function fake(fail: Record<string, Error> = {}): { client: ActionClient; calls: Call[] } {
  const calls: Call[] = [];
  const make = (session: string | null): ActionClient => {
    const rec = async (method: string, ...args: unknown[]): Promise<void> => {
      calls.push([session, method, ...args]);
      const err = fail[session === null ? method : `${session}:${method}`];
      if (err) throw err;
    };
    return {
      focusWorkspace: (id) => rec("focusWorkspace", id),
      focusTab: (id) => rec("focusTab", id),
      focusAgent: (t) => rec("focusAgent", t),
      focusPane: (id) => rec("focusPane", id),
      createWorkspace: async (opts) => {
        await rec("createWorkspace", opts);
        return { type: "workspace_created" };
      },
      notify: (text) => rec("notify", text),
      withSession: (name) => make(name),
    };
  };
  return { client: make(null), calls };
}

function item(kind: Kind, target: Record<string, string>, id = "x"): Item {
  return { kind, id, label: id, detail: "", target };
}

const herdrErr = (code: string, msg: string): HerdrError => new HerdrError(msg, { args: [], exitCode: 1, code });

test("workspace: focusWorkspace", async () => {
  const { client, calls } = fake();
  assert.deepEqual(await runAction(item("workspace", { workspace_id: "w1", preview_pane_id: "w1:p1" }), client), { ok: true });
  assert.deepEqual(calls, [[null, "focusWorkspace", "w1"]]);
});

test("tab: focusTab", async () => {
  const { client, calls } = fake();
  assert.deepEqual(await runAction(item("tab", { workspace_id: "w2", tab_id: "w2:t2" }), client), { ok: true });
  assert.deepEqual(calls, [[null, "focusTab", "w2:t2"]]);
});

const PANE = { workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p2", preview_pane_id: "w1:p2" };
const AGENT = { workspace_id: "w2", tab_id: "w2:t2", pane_id: "w2:p2", agent: "reviewer", preview_pane_id: "w2:p2" };

test("pane: focusPane through the socket", async () => {
  const { client, calls } = fake();
  assert.deepEqual(await runAction(item("pane", PANE), client), { ok: true });
  assert.deepEqual(calls, [[null, "focusPane", "w1:p2"]]);
});

test("pane: socket failure falls back to its tab with a message", async () => {
  const { client, calls } = fake({ focusPane: herdrErr("no_socket_path", "no Herdr socket path for pane.focus") });
  const r = await runAction(item("pane", PANE), client);
  assert.equal(r.ok, true);
  assert.match(r.message ?? "", /could not focus pane w1:p2 directly/);
  assert.match(r.message ?? "", /no_socket_path/);
  assert.deepEqual(calls, [[null, "focusPane", "w1:p2"], [null, "focusTab", "w1:t1"]]);
});

test("pane: both focus calls fail -> ok false", async () => {
  const { client } = fake({ focusPane: herdrErr("timeout", "t"), focusTab: herdrErr("tab_not_found", "tab w1:t1 not found") });
  assert.deepEqual(await runAction(item("pane", PANE), client), { ok: false, message: "tab_not_found: tab w1:t1 not found" });
});

test("agent: focusAgent", async () => {
  const { client, calls } = fake();
  assert.deepEqual(await runAction(item("agent", AGENT), client), { ok: true });
  assert.deepEqual(calls, [[null, "focusAgent", "reviewer"]]);
});

test("agent: failure falls back to the pane behaviour", async () => {
  const { client, calls } = fake({ focusAgent: herdrErr("agent_not_found", "agent reviewer not found") });
  assert.deepEqual(await runAction(item("agent", AGENT), client), { ok: true });
  assert.deepEqual(calls, [[null, "focusAgent", "reviewer"], [null, "focusPane", "w2:p2"]]);

  const both = fake({ focusAgent: herdrErr("agent_not_found", "a"), focusPane: herdrErr("timeout", "b") });
  const r = await runAction(item("agent", AGENT), both.client);
  assert.equal(r.ok, true);
  assert.match(r.message ?? "", /focused its tab w2:t2/);
  assert.deepEqual(both.calls.map((c) => c[1]), ["focusAgent", "focusPane", "focusTab"]);
});

test("project with a workspace: focusWorkspace", async () => {
  const { client, calls } = fake();
  assert.deepEqual(await runAction(item("project", { path: "/r/fzf", workspace_id: "w3" }), client), { ok: true });
  assert.deepEqual(calls, [[null, "focusWorkspace", "w3"]]);
});

test("project without a workspace: createWorkspace with the folder name", async () => {
  const { client, calls } = fake();
  assert.deepEqual(await runAction(item("project", { path: "E:\\repos\\my-proj" }), client), { ok: true });
  assert.deepEqual(calls, [[null, "createWorkspace", { cwd: "E:\\repos\\my-proj", label: "my-proj" }]]);
  const unix = fake();
  await runAction(item("project", { path: "/home/u/code/app/" }), unix.client);
  assert.deepEqual(unix.calls, [[null, "createWorkspace", { cwd: "/home/u/code/app/", label: "app" }]]);
});

test("session, current: nothing happens", async () => {
  const { client, calls } = fake();
  const r = await runAction(item("session", { session: "fzf-test", running: "true", current: "true" }), client);
  assert.deepEqual(r, { ok: true, message: "already in session fzf-test" });
  assert.deepEqual(calls, []);
});

test("session, other: notify the attach command", async () => {
  const { client, calls } = fake();
  const r = await runAction(item("session", { session: "repos", running: "false", current: "false" }), client);
  assert.deepEqual(r, { ok: true, message: "Run: herdr session attach repos" });
  assert.equal(attachHint("repos"), "Run: herdr session attach repos");
  assert.deepEqual(calls, [[null, "notify", "Run: herdr session attach repos"]]);
});

test("items of another session: CLI focus in that session, then notify", async () => {
  const hint = "Run: herdr session attach other";
  const cases: Array<[Kind, Record<string, string>, Call]> = [
    ["workspace", { workspace_id: "w1", session: "other" }, ["other", "focusWorkspace", "w1"]],
    ["tab", { workspace_id: "w1", tab_id: "w1:t2", session: "other" }, ["other", "focusTab", "w1:t2"]],
    ["pane", { ...PANE, session: "other" }, ["other", "focusTab", "w1:t1"]],
    ["agent", { ...AGENT, session: "other" }, ["other", "focusAgent", "reviewer"]],
  ];
  for (const [kind, target, call] of cases) {
    const { client, calls } = fake();
    const r = await runAction(item(kind, target), client);
    assert.deepEqual(r, { ok: true, message: hint }, kind);
    assert.deepEqual(calls, [call, [null, "notify", hint]], kind);
  }
});

test("agent of another session: focusAgent failure falls back to its tab there", async () => {
  const { client, calls } = fake({ "other:focusAgent": herdrErr("agent_not_found", "x") });
  const r = await runAction(item("agent", { ...AGENT, session: "other" }), client);
  assert.equal(r.ok, true);
  assert.deepEqual(calls, [
    ["other", "focusAgent", "reviewer"],
    ["other", "focusTab", "w2:t2"],
    [null, "notify", "Run: herdr session attach other"],
  ]);
});

test("errors become ok false with code and message; runAction never throws", async () => {
  const ws = fake({ focusWorkspace: herdrErr("workspace_not_found", "workspace w9 not found") });
  assert.deepEqual(await runAction(item("workspace", { workspace_id: "w9" }), ws.client), {
    ok: false,
    message: "workspace_not_found: workspace w9 not found",
  });
  const n = fake({ notify: new Error("spawn herdr ENOENT") });
  assert.deepEqual(await runAction(item("session", { session: "b", current: "false" }), n.client), {
    ok: false,
    message: "spawn herdr ENOENT",
  });
  const remote = fake({ "other:focusTab": herdrErr("server_not_running", "no herdr server is running") });
  const r = await runAction(item("tab", { tab_id: "w1:t1", session: "other" }), remote.client);
  assert.deepEqual(r, { ok: false, message: "server_not_running: no herdr server is running" });
  assert.deepEqual(remote.calls.map((c) => c[1]), ["focusTab"]); // no notify after a failure
  const missing = fake();
  const m = await runAction(item("tab", {}), missing.client);
  assert.equal(m.ok, false);
  assert.match(m.message ?? "", /no tab_id/);
  assert.deepEqual(missing.calls, []);
});
