import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  attachArgv,
  attachHint,
  isSafeSessionName,
  resumeCommand,
  rootPaneId,
  runAction,
  stayOpenMessage,
  type ActionClient,
  type AttachOptions,
} from "./actions.js";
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
        return { type: "workspace_created", root_pane: { pane_id: "w9:p1" } };
      },
      createTab: async (opts) => {
        await rec("createTab", opts);
        return { type: "tab_created", root_pane: { pane_id: "w1:p9" } };
      },
      runInPane: (id, command) => rec("runInPane", id, command),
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

// ---- claude: resume a saved conversation ----

const SID = "0f8fad5b-d9cb-469f-a165-70867728950e";

function claudeDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "herdr-fzf-resume-"));
}

test("claude with a matching workspace: new tab there, then claude --resume in its pane", async () => {
  const cwd = claudeDir();
  try {
    const { client, calls } = fake();
    const r = await runAction(item("claude", { session_id: SID, cwd, workspace_id: "w1", file: "/f.jsonl" }), client);
    assert.deepEqual(r, { ok: true });
    assert.deepEqual(calls, [
      [null, "createTab", { workspaceId: "w1", cwd, label: "claude" }],
      [null, "runInPane", "w1:p9", `claude --resume ${SID}`],
    ]);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("claude without a workspace: new workspace named after the folder", async () => {
  const parent = claudeDir();
  const cwd = path.join(parent, "invented-proj");
  fs.mkdirSync(cwd);
  try {
    const { client, calls } = fake();
    assert.deepEqual(await runAction(item("claude", { session_id: SID, cwd }), client), { ok: true });
    assert.deepEqual(calls, [
      [null, "createWorkspace", { cwd, label: "invented-proj" }],
      [null, "runInPane", "w9:p1", `claude --resume ${SID}`],
    ]);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("claude: missing folder and invalid session ids create nothing", async () => {
  const cwd = claudeDir();
  try {
    const gone = fake();
    const missing = path.join(cwd, "deleted-folder");
    const r = await runAction(item("claude", { session_id: SID, cwd: missing }), gone.client);
    assert.deepEqual(r, { ok: false, message: `folder no longer exists: ${missing}` });
    assert.deepEqual(gone.calls, []);
    for (const bad of ["not-a-uuid", `${SID} && del x`, `${SID}\n`, "--help", ""]) {
      const f = fake();
      const res = await runAction(item("claude", { session_id: bad, cwd }), f.client);
      assert.equal(res.ok, false, JSON.stringify(bad));
      assert.deepEqual(f.calls, [], JSON.stringify(bad));
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("claude: no pane id in the create result, or a failing run, is ok false", async () => {
  const cwd = claudeDir();
  try {
    const { client, calls } = fake();
    const noPane: ActionClient = { ...client, createWorkspace: async () => ({ type: "workspace_created" }) };
    const r = await runAction(item("claude", { session_id: SID, cwd }), noPane);
    assert.equal(r.ok, false);
    assert.match(r.message ?? "", /no pane id/);
    assert.ok(r.message?.includes(`claude --resume ${SID}`));
    assert.deepEqual(calls, []);
    const failing = fake({ runInPane: herdrErr("pane_not_found", "pane w9:p1 not found") });
    assert.deepEqual(await runAction(item("claude", { session_id: SID, cwd }), failing.client), {
      ok: false,
      message: "pane_not_found: pane w9:p1 not found",
    });
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("rootPaneId and resumeCommand", () => {
  assert.equal(rootPaneId({ root_pane: { pane_id: "w3:p1" } }), "w3:p1");
  for (const v of [undefined, null, "x", {}, { root_pane: null }, { root_pane: { pane_id: 3 } }, { root_pane: { pane_id: "" } }]) {
    assert.equal(rootPaneId(v), undefined);
  }
  assert.equal(resumeCommand(SID), `claude --resume ${SID}`);
});

// ---- another session: open a terminal tab with herdr session attach ----

test("attachArgv: auto is Windows Terminal on win32 and nothing on linux / darwin; off is nothing", () => {
  assert.deepEqual(attachArgv("auto", "win32", "herdr", "work"), ["wt.exe", "-w", "0", "new-tab", "herdr", "session", "attach", "work"]);
  assert.equal(attachArgv("auto", "linux", "herdr", "work"), null);
  assert.equal(attachArgv("auto", "darwin", "herdr", "work"), null);
  for (const p of ["win32", "linux", "darwin"] as const) assert.equal(attachArgv("off", p, "herdr", "work"), null);
});

test("attachArgv: templates replace {session} and {herdr} in every element, also inside longer ones", () => {
  const kitty = ["kitty", "@", "launch", "--type=tab", "{herdr}", "session", "attach", "{session}"];
  assert.deepEqual(attachArgv(kitty, "linux", "/opt/herdr/bin/herdr", "work"), ["kitty", "@", "launch", "--type=tab", "/opt/herdr/bin/herdr", "session", "attach", "work"]);
  const tmux = ["tmux", "new-window", "{herdr} session attach {session}"];
  assert.deepEqual(attachArgv(tmux, "darwin", "herdr", "work"), ["tmux", "new-window", "herdr session attach work"]);
  // the template is used on every platform, and replacement text is taken literally
  assert.deepEqual(attachArgv(["x", "{session}{session}"], "win32", "C:\\a$&b\\herdr.exe", "s1"), ["x", "s1s1"]);
  assert.deepEqual(attachArgv(["{herdr}", "{session}"], "win32", "C:\\a$&b\\herdr.exe", "s1"), ["C:\\a$&b\\herdr.exe", "s1"]);
  assert.deepEqual(kitty[4], "{herdr}", "the template itself is not changed");
});

test("attachArgv: {herdr} is HERDR_BIN_PATH when set, else herdr (Herdr.bin)", () => {
  const bin = new Herdr({ env: { HERDR_BIN_PATH: "C:\\tools\\herdr\\herdr.exe" } }).bin;
  assert.equal(bin, "C:\\tools\\herdr\\herdr.exe");
  assert.deepEqual(attachArgv("auto", "win32", bin, "work")?.[4], "C:\\tools\\herdr\\herdr.exe");
  assert.deepEqual(attachArgv(["{herdr}", "session", "attach", "{session}"], "linux", new Herdr({ env: {} }).bin, "work"), ["herdr", "session", "attach", "work"]);
});

test("isSafeSessionName", () => {
  for (const ok of ["default", "fzf-test", "my_session.2", "A1", "a-", "x.y"]) assert.equal(isSafeSessionName(ok), true, ok);
  for (const bad of ["", "-x", "--help", ".", "..", "a b", "a;b", "a&b", "a|b", "a\"b", "caf\u00e9", "a/b", "a\\b", "x\n", "$(x)", "%PATH%"]) {
    assert.equal(isSafeSessionName(bad), false, JSON.stringify(bad));
  }
});

/** Attach options with a recording launcher; `fail` makes the launch reject with it. */
function attachOpts(fail?: Error, command: AttachOptions["command"] = "auto", platform: NodeJS.Platform = "win32"): { attach: AttachOptions; launched: string[][] } {
  const launched: string[][] = [];
  return {
    launched,
    attach: {
      command,
      platform,
      herdr: "herdr",
      launch: async (argv) => {
        launched.push([...argv]);
        if (fail) throw fail;
      },
    },
  };
}

const WT = (name: string): string[] => ["wt.exe", "-w", "0", "new-tab", "herdr", "session", "attach", name];

test("session, other (running or stopped): opens a terminal tab, ok with no message and no notification", async () => {
  for (const running of ["true", "false"]) {
    const { client, calls } = fake();
    const { attach, launched } = attachOpts();
    const r = await runAction(item("session", { session: "work", running, current: "false" }), client, attach);
    assert.deepEqual(r, { ok: true }, running);
    assert.deepEqual(launched, [WT("work")]);
    assert.deepEqual(calls, []);
  }
});

test("session, other: launch failure falls back to the notification with the reason", async () => {
  const { client, calls } = fake();
  const enoent = Object.assign(new Error("spawn wt.exe ENOENT"), { code: "ENOENT" });
  const { attach, launched } = attachOpts(enoent);
  const r = await runAction(item("session", { session: "work", running: "true", current: "false" }), client, attach);
  const msg = "could not open a terminal tab (spawn wt.exe ENOENT); run: herdr session attach work";
  assert.deepEqual(r, { ok: true, message: msg });
  assert.equal(launched.length, 1);
  assert.deepEqual(calls, [[null, "notify", msg]]);
});

test("session, other: off, or auto outside Windows, shows the attach notification as before", async () => {
  for (const [command, platform] of [["off", "win32"], ["auto", "linux"], ["auto", "darwin"]] as const) {
    const { client, calls } = fake();
    const { attach, launched } = attachOpts(undefined, command, platform);
    const r = await runAction(item("session", { session: "work", current: "false" }), client, attach);
    assert.deepEqual(r, { ok: true, message: "Run: herdr session attach work" });
    assert.deepEqual(launched, []);
    assert.deepEqual(calls, [[null, "notify", "Run: herdr session attach work"]]);
  }
});

test("session, other: a template is launched with the name as one argv element", async () => {
  const { client, calls } = fake();
  const { attach, launched } = attachOpts(undefined, ["wezterm", "cli", "spawn", "--", "{herdr}", "session", "attach", "{session}"], "linux");
  assert.deepEqual(await runAction(item("session", { session: "work.2", current: "false" }), client, attach), { ok: true });
  assert.deepEqual(launched, [["wezterm", "cli", "spawn", "--", "herdr", "session", "attach", "work.2"]]);
  assert.deepEqual(calls, []);
});

test("session names that are not safe are refused: no launch, no notification, ok false", async () => {
  for (const bad of ["-x", "a b", "a&calc", "..", "caf\u00e9"]) {
    const { client, calls } = fake();
    const { attach, launched } = attachOpts();
    const r = await runAction(item("session", { session: bad, current: "false" }), client, attach);
    assert.equal(r.ok, false, bad);
    assert.match(r.message ?? "", /not opening a terminal tab for session name/);
    assert.deepEqual(launched, [], bad);
    assert.deepEqual(calls, [], bad);
    // an item of that session: refused before any focus call
    const other = fake();
    const o = attachOpts();
    const ri = await runAction(item("workspace", { workspace_id: "w1", session: bad }), other.client, o.attach);
    assert.equal(ri.ok, false, bad);
    assert.deepEqual(other.calls, [], bad);
    assert.deepEqual(o.launched, [], bad);
  }
  // with nothing to launch the name is only shown, as before
  const off = fake();
  const o = attachOpts(undefined, "off");
  assert.equal((await runAction(item("session", { session: "a b", current: "false" }), off.client, o.attach)).ok, true);
});

test("items of another session: focus in that session first, then open the terminal tab", async () => {
  const cases: Array<[Kind, Record<string, string>, Call]> = [
    ["workspace", { workspace_id: "w1", session: "other" }, ["other", "focusWorkspace", "w1"]],
    ["tab", { workspace_id: "w1", tab_id: "w1:t2", session: "other" }, ["other", "focusTab", "w1:t2"]],
    ["pane", { ...PANE, session: "other" }, ["other", "focusTab", "w1:t1"]],
    ["agent", { ...AGENT, session: "other" }, ["other", "focusAgent", "reviewer"]],
  ];
  for (const [kind, target, call] of cases) {
    const order: string[] = [];
    const { client, calls } = fake();
    const recorded: ActionClient = {
      ...client,
      withSession: (name) => {
        const remote = client.withSession(name);
        return { ...remote, focusWorkspace: async (id) => { order.push("focus"); await remote.focusWorkspace(id); }, focusTab: async (id) => { order.push("focus"); await remote.focusTab(id); }, focusAgent: async (t) => { order.push("focus"); await remote.focusAgent(t); } };
      },
    };
    const { attach, launched } = attachOpts();
    const wrapped: AttachOptions = { ...attach, launch: async (argv) => { order.push("launch"); await attach.launch(argv); } };
    const r = await runAction(item(kind, target), recorded, wrapped);
    assert.deepEqual(r, { ok: true }, kind);
    assert.deepEqual(calls, [call], kind);
    assert.deepEqual(launched, [WT("other")], kind);
    assert.deepEqual(order, ["focus", "launch"], kind);
  }
});

test("item of another session: a failed focus stops before the launch", async () => {
  const { client } = fake({ "other:focusTab": herdrErr("server_not_running", "no herdr server is running") });
  const { attach, launched } = attachOpts();
  const r = await runAction(item("tab", { tab_id: "w1:t1", session: "other" }), client, attach);
  assert.deepEqual(r, { ok: false, message: "server_not_running: no herdr server is running" });
  assert.deepEqual(launched, []);
});

test("item of another session: launch failure notifies with the reason", async () => {
  const { client, calls } = fake();
  const { attach } = attachOpts(new Error("spawn wt.exe ENOENT"));
  const r = await runAction(item("workspace", { workspace_id: "w1", session: "other" }), client, attach);
  const msg = "could not open a terminal tab (spawn wt.exe ENOENT); run: herdr session attach other";
  assert.deepEqual(r, { ok: true, message: msg });
  assert.deepEqual(calls, [["other", "focusWorkspace", "w1"], [null, "notify", msg]]);
});

test("current session row: no launch; stayOpenMessage keeps the picker open", async () => {
  const { client, calls } = fake();
  const { attach, launched } = attachOpts();
  const cur = item("session", { session: "work", running: "true", current: "true" });
  assert.deepEqual(await runAction(cur, client, attach), { ok: true, message: "already in session work" });
  assert.deepEqual(launched, []);
  assert.deepEqual(calls, []);
  assert.equal(stayOpenMessage(cur), "already in session work");
  assert.equal(stayOpenMessage(item("session", { session: "b", current: "false" })), null);
  assert.equal(stayOpenMessage(item("workspace", { workspace_id: "w1", current: "true" })), null);
});
