import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Herdr, HerdrError, NOTIFY_COMMAND, socketConnectPath } from "./herdr.js";

// A fake herdr: a Node script run through process.execPath, no shell involved.
const FAKE = `
const args = process.argv.slice(2);
const cmd = args.filter((a, i) => !(a === "--session" || args[i - 1] === "--session"));
if (cmd[0] === "fail") {
  process.stderr.write(JSON.stringify({ error: { code: "server_not_running", message: "no herdr server is running" }, id: "cli:x" }) + "\\n");
  process.exit(1);
}
if (cmd[0] === "crash") { process.stderr.write("plain failure\\n"); process.exit(2); }
if (cmd[0] === "sleep") { setTimeout(() => {}, 10000); }
else if (cmd[0] === "session") { process.stdout.write(JSON.stringify({ sessions: [{ name: "a", running: true }] }) + "\\n"); }
else if (cmd[0] === "pane" && cmd[1] === "read") { process.stdout.write("l1\\nl2\\nl3\\n"); }
else if (cmd[0] === "api") { process.stdout.write(JSON.stringify({ id: "cli:api:snapshot", result: { type: "session_snapshot", snapshot: { workspaces: [], tabs: [], panes: [], agents: [], argv: args } } }) + "\\n"); }
else { process.stdout.write(JSON.stringify({ id: "cli:fake", result: { argv: args } }) + "\\n"); }
`;

let dir = "";
let script = "";

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-fzf-herdr-"));
  script = path.join(dir, "fake-herdr.mjs");
  fs.writeFileSync(script, FAKE);
});

after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function fake(opts: { session?: string } = {}): Herdr {
  return new Herdr({ bin: process.execPath, binArgs: [script], env: { PATH: process.env.PATH }, ...opts });
}

test("bin defaults to HERDR_BIN_PATH, then herdr", () => {
  assert.equal(new Herdr({ env: { HERDR_BIN_PATH: "/x/herdr" } }).bin, "/x/herdr");
  assert.equal(new Herdr({ env: {} }).bin, "herdr");
  assert.equal(new Herdr({ bin: "b", env: { HERDR_BIN_PATH: "/x" } }).bin, "b");
});

test("exec passes arguments unchanged and json unwraps { id, result }", async () => {
  const r = await fake().json<{ argv: string[] }>(["workspace", "create", "--label", "a b \"c\"", "--cwd", "C:\\x y"]);
  assert.deepEqual(r.argv, ["workspace", "create", "--label", "a b \"c\"", "--cwd", "C:\\x y"]);
});

test("session prefixes every call with --session", async () => {
  const h = fake().withSession("other");
  assert.equal(h.session, "other");
  const r = await h.json<{ argv: string[] }>(["tab", "focus", "w1:t1"]);
  assert.deepEqual(r.argv, ["--session", "other", "tab", "focus", "w1:t1"]);
  const s = await fake({ session: "x" }).snapshot();
  assert.deepEqual((s as unknown as { argv: string[] }).argv, ["--session", "x", "api", "snapshot"]);
});

test("json returns the value itself when there is no wrapper", async () => {
  const list = await fake().sessionList();
  assert.deepEqual(list, { sessions: [{ name: "a", running: true }] });
});

test("non-zero exit maps to HerdrError with the parsed code", async () => {
  await assert.rejects(fake({ session: "s" }).exec(["fail"]), (err: unknown) => {
    assert.ok(err instanceof HerdrError);
    assert.equal(err.code, "server_not_running");
    assert.equal(err.exitCode, 1);
    assert.deepEqual(err.args, ["--session", "s", "fail"]);
    assert.match(err.message, /no herdr server/);
    return true;
  });
  await assert.rejects(fake().exec(["crash"]), (err: unknown) => {
    assert.ok(err instanceof HerdrError);
    assert.equal(err.code, undefined);
    assert.equal(err.exitCode, 2);
    assert.match(err.message, /plain failure/);
    return true;
  });
});

test("missing binary is a HerdrError", async () => {
  const h = new Herdr({ bin: path.join(dir, "does-not-exist.exe"), env: {} });
  await assert.rejects(h.exec(["x"]), (err: unknown) => err instanceof HerdrError && err.code === "ENOENT");
});

test("exec times out", async () => {
  await assert.rejects(fake().exec(["sleep"], { timeoutMs: 300 }), (err: unknown) => {
    assert.ok(err instanceof HerdrError);
    assert.equal(err.code, "timeout");
    return true;
  });
});

test("helpers use the documented commands", async () => {
  const h = fake();
  const created = await h.createWorkspace({ cwd: "C:\\p", label: "p" });
  assert.deepEqual((created as unknown as { argv: string[] }).argv, ["workspace", "create", "--cwd", "C:\\p", "--label", "p", "--focus"]);
  assert.equal(await h.readPane("w1:p1"), "l1\nl2\nl3\n");
  assert.equal(await h.readPane("w1:p1", 2), "l2\nl3");
  await h.focusWorkspace("w1");
  await h.focusTab("w1:t1");
  await h.focusAgent("reviewer");
  await h.notify("hi");
  assert.deepEqual(NOTIFY_COMMAND, ["notification", "show"]);
});

test("socketConnectPath maps to a named pipe on win32 only", () => {
  assert.equal(socketConnectPath("C:\\a\\herdr.sock", "win32"), "\\\\.\\pipe\\C:\\a\\herdr.sock");
  assert.equal(socketConnectPath("\\\\.\\pipe\\x", "win32"), "\\\\.\\pipe\\x");
  assert.equal(socketConnectPath("/run/user/1/herdr.sock", "linux"), "/run/user/1/herdr.sock");
  assert.equal(socketConnectPath("/tmp/h.sock", "darwin"), "/tmp/h.sock");
});

// ---- raw socket ----

let seq = 0;
function socketPathFor(): string {
  seq += 1;
  return path.join(dir, `s${process.pid}-${seq}.sock`);
}

async function serve(reply: (req: { id: string; method: string; params: unknown }) => string | null): Promise<{ socketPath: string; close: () => Promise<void>; requests: unknown[] }> {
  const socketPath = socketPathFor();
  const requests: unknown[] = [];
  const server = net.createServer((conn) => {
    let buf = "";
    conn.setEncoding("utf8");
    conn.on("data", (c: string) => {
      buf += c;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl)) as { id: string; method: string; params: unknown };
      requests.push(req);
      const out = reply(req);
      if (out !== null) conn.end(out + "\n");
    });
    conn.on("error", () => {});
  });
  await new Promise<void>((res) => server.listen(socketConnectPath(socketPath), res));
  return {
    socketPath,
    requests,
    close: () => new Promise<void>((res) => server.close(() => res())),
  };
}

test("request resolves the result and sends one NDJSON line", async () => {
  const srv = await serve((req) => JSON.stringify({ id: req.id, result: { type: "pane_info", pane: { pane_id: "w1:p2" } } }));
  try {
    const h = new Herdr({ env: { HERDR_SOCKET_PATH: srv.socketPath } });
    const r = await h.request<{ type: string }>("pane.focus", { pane_id: "w1:p2" });
    assert.equal(r.type, "pane_info");
    await h.focusPane("w1:p2");
    const first = srv.requests[0] as { method: string; params: unknown; id: string };
    assert.equal(first.method, "pane.focus");
    assert.deepEqual(first.params, { pane_id: "w1:p2" });
    assert.equal(typeof first.id, "string");
  } finally {
    await srv.close();
  }
});

test("request rejects on an error member", async () => {
  const srv = await serve((req) => JSON.stringify({ id: req.id, error: { code: "pane_not_found", message: "pane w9:p9 not found" } }));
  try {
    const h = new Herdr({ env: { HERDR_SOCKET_PATH: srv.socketPath } });
    await assert.rejects(h.focusPane("w9:p9"), (err: unknown) => err instanceof HerdrError && err.code === "pane_not_found" && /w9:p9/.test(err.message));
  } finally {
    await srv.close();
  }
});

test("request times out when no answer comes", async () => {
  const srv = await serve(() => null);
  try {
    const h = new Herdr({ env: { HERDR_SOCKET_PATH: srv.socketPath } });
    await assert.rejects(h.request("x", {}, { timeoutMs: 200 }), (err: unknown) => err instanceof HerdrError && err.code === "timeout");
  } finally {
    await srv.close();
  }
});

test("request rejects without a socket path or when nothing listens", async () => {
  await assert.rejects(new Herdr({ env: {} }).request("x", {}), (err: unknown) => err instanceof HerdrError && err.code === "no_socket_path");
  // a session-bound client does not reuse the current session's socket
  await assert.rejects(new Herdr({ env: { HERDR_SOCKET_PATH: "x" } }).withSession("o").request("x", {}), (err: unknown) => err instanceof HerdrError && err.code === "no_socket_path");
  const h = new Herdr({ env: { HERDR_SOCKET_PATH: socketPathFor() } });
  await assert.rejects(h.request("x", {}, { timeoutMs: 2000 }), (err: unknown) => err instanceof HerdrError && err.code !== "timeout");
});
