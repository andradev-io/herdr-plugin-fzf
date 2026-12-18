import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG, expandHome, isAttachTemplate, loadConfig } from "./config.js";

let tmp = "";
let n = 0;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-fzf-config-"));
});
after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function freshDir(content?: string): string {
  n += 1;
  const d = path.join(tmp, `c${n}`);
  fs.mkdirSync(d);
  if (content !== undefined) fs.writeFileSync(path.join(d, "config.json"), content);
  return d;
}

const HOME = "/home/u";

test("no directory gives defaults and no path", () => {
  const r = loadConfig(undefined, HOME);
  assert.deepEqual(r, { config: { ...DEFAULT_CONFIG }, path: null, warning: null });
  assert.deepEqual(loadConfig("", HOME).path, null);
});

test("missing file writes a pretty starter config with the defaults", () => {
  const d = path.join(tmp, "nested", "plugin-id");
  const r = loadConfig(d, HOME);
  assert.equal(r.warning, null);
  assert.equal(r.path, path.join(d, "config.json"));
  assert.deepEqual(r.config, { projectRoots: [], projectDepth: 1, preview: true, otherSessions: true, claudeSessions: true, claudeSessionsMax: 50, startMode: "normal", popupSize: "auto", attachCommand: "auto" });
  const text = fs.readFileSync(path.join(d, "config.json"), "utf8");
  assert.match(text, /\n {2}"projectDepth": 1/);
  assert.deepEqual(JSON.parse(text), { projectRoots: [], projectDepth: 1, preview: true, otherSessions: true, claudeSessions: true, claudeSessionsMax: 50, startMode: "normal", popupSize: "auto", attachCommand: "auto" });
  // second load reads it back
  assert.deepEqual(loadConfig(d, HOME), r);
});

test("a starter write failure is a warning", () => {
  const blocker = path.join(tmp, "blocker-file");
  fs.writeFileSync(blocker, "x");
  const r = loadConfig(path.join(blocker, "sub"), HOME);
  assert.deepEqual(r.config, { ...DEFAULT_CONFIG });
  assert.ok(r.warning);
  assert.match(r.warning, /cannot create starter config/);
});

test("invalid JSON falls back to defaults with a one-line warning", () => {
  const d = freshDir("{ projectRoots: [");
  const r = loadConfig(d, HOME);
  assert.deepEqual(r.config, { ...DEFAULT_CONFIG });
  assert.ok(r.warning);
  assert.match(r.warning, /invalid JSON/);
  assert.ok(r.warning.includes(path.join(d, "config.json")));
  assert.ok(!r.warning.includes("\n"));
});

test("wrong types fall back per field", () => {
  const d = freshDir(JSON.stringify({ projectRoots: "~/src", projectDepth: "2", preview: "no", otherSessions: false, extra: 1 }));
  const r = loadConfig(d, HOME);
  assert.deepEqual(r.config, { projectRoots: [], projectDepth: 1, preview: true, otherSessions: false, claudeSessions: true, claudeSessionsMax: 50, startMode: "normal", popupSize: "auto", attachCommand: "auto" });
  assert.ok(r.warning);
  assert.match(r.warning, /projectRoots/);
  assert.match(r.warning, /projectDepth/);
  assert.match(r.warning, /preview/);
  assert.doesNotMatch(r.warning, /otherSessions|extra/);
  const mixed = loadConfig(freshDir(JSON.stringify({ projectRoots: ["a", 3] })), HOME);
  assert.deepEqual(mixed.config.projectRoots, []);
  assert.match(mixed.warning ?? "", /projectRoots/);
  const arr = loadConfig(freshDir("[1,2]"), HOME);
  assert.deepEqual(arr.config, { ...DEFAULT_CONFIG });
  assert.match(arr.warning ?? "", /not an object/);
});

test("valid config is read, roots expanded, unknown keys ignored", () => {
  const d = freshDir(JSON.stringify({ projectRoots: ["~/src", "~", "D:\\work", ""], projectDepth: 2, preview: false, foo: "bar" }));
  const r = loadConfig(d, HOME);
  assert.equal(r.warning, null);
  assert.deepEqual(r.config, { projectRoots: ["/home/u/src", "/home/u", "D:\\work"], projectDepth: 2, preview: false, otherSessions: true, claudeSessions: true, claudeSessionsMax: 50, startMode: "normal", popupSize: "auto", attachCommand: "auto" });
});

test("projectDepth is clamped to 1..4", () => {
  assert.equal(loadConfig(freshDir('{"projectDepth": 0}'), HOME).config.projectDepth, 1);
  assert.equal(loadConfig(freshDir('{"projectDepth": -3}'), HOME).config.projectDepth, 1);
  assert.equal(loadConfig(freshDir('{"projectDepth": 9}'), HOME).config.projectDepth, 4);
  assert.equal(loadConfig(freshDir('{"projectDepth": 2.7}'), HOME).config.projectDepth, 2);
  assert.equal(loadConfig(freshDir('{"projectDepth": 9}'), HOME).warning, null);
});

test("expandHome forms", () => {
  assert.equal(expandHome("~", "/home/u"), "/home/u");
  assert.equal(expandHome("~/src", "/home/u"), "/home/u/src");
  assert.equal(expandHome("~\\src", "C:\\Users\\U"), "C:\\Users\\U\\src");
  assert.equal(expandHome("~/src", "C:\\Users\\U\\"), "C:\\Users\\U/src");
  assert.equal(expandHome("~user/src", "/home/u"), "~user/src");
  assert.equal(expandHome("/abs/~/x", "/home/u"), "/abs/~/x");
  assert.equal(expandHome("rel", "/home/u"), "rel");
});

test("claudeSessions and claudeSessionsMax: read, per-field fallback, clamp 1..500", () => {
  const ok = loadConfig(freshDir(JSON.stringify({ claudeSessions: false, claudeSessionsMax: 20 })), HOME);
  assert.equal(ok.warning, null);
  assert.equal(ok.config.claudeSessions, false);
  assert.equal(ok.config.claudeSessionsMax, 20);
  const bad = loadConfig(freshDir(JSON.stringify({ claudeSessions: "yes", claudeSessionsMax: "9", preview: false })), HOME);
  assert.equal(bad.config.claudeSessions, true);
  assert.equal(bad.config.claudeSessionsMax, 50);
  assert.equal(bad.config.preview, false);
  assert.match(bad.warning ?? "", /claudeSessions must be true or false/);
  assert.match(bad.warning ?? "", /claudeSessionsMax must be a number/);
  const clamp = (v: number): number => loadConfig(freshDir(JSON.stringify({ claudeSessionsMax: v })), HOME).config.claudeSessionsMax;
  assert.equal(clamp(0), 1);
  assert.equal(clamp(-5), 1);
  assert.equal(clamp(9999), 500);
  assert.equal(clamp(12.9), 12);
  assert.equal(loadConfig(freshDir('{"claudeSessionsMax": 1e9}'), HOME).warning, null);
});

test("startMode: normal by default, filter accepted, anything else falls back with a warning", () => {
  assert.equal(DEFAULT_CONFIG.startMode, "normal");
  const ok = loadConfig(freshDir(JSON.stringify({ startMode: "filter" })), HOME);
  assert.equal(ok.warning, null);
  assert.equal(ok.config.startMode, "filter");
  const bad = loadConfig(freshDir(JSON.stringify({ startMode: "insert", preview: false })), HOME);
  assert.equal(bad.config.startMode, "normal");
  assert.equal(bad.config.preview, false);
  assert.match(bad.warning ?? "", /startMode must be "normal" or "filter"/);
  const num = loadConfig(freshDir(JSON.stringify({ startMode: 1 })), HOME);
  assert.equal(num.config.startMode, "normal");
  assert.match(num.warning ?? "", /startMode/);
});

test("popupSize: auto by default and in the starter file; full and normal accepted; anything else falls back", () => {
  assert.equal(DEFAULT_CONFIG.popupSize, "auto");
  for (const v of ["auto", "full", "normal"] as const) {
    const r = loadConfig(freshDir(JSON.stringify({ popupSize: v })), HOME);
    assert.equal(r.warning, null, v);
    assert.equal(r.config.popupSize, v);
  }
  const bad = loadConfig(freshDir(JSON.stringify({ popupSize: "80%", startMode: "filter" })), HOME);
  assert.equal(bad.config.popupSize, "auto");
  assert.equal(bad.config.startMode, "filter", "other fields keep their values");
  assert.match(bad.warning ?? "", /popupSize must be "auto", "full" or "normal"/);
  const num = loadConfig(freshDir(JSON.stringify({ popupSize: 100 })), HOME);
  assert.equal(num.config.popupSize, "auto");
  assert.match(num.warning ?? "", /popupSize/);
});

test("attachCommand: auto by default and in the starter file; off and argv templates accepted", () => {
  assert.equal(DEFAULT_CONFIG.attachCommand, "auto");
  const d = path.join(tmp, "starter-attach");
  loadConfig(d, HOME);
  assert.equal(JSON.parse(fs.readFileSync(path.join(d, "config.json"), "utf8")).attachCommand, "auto");
  for (const v of ["auto", "off"] as const) {
    const r = loadConfig(freshDir(JSON.stringify({ attachCommand: v })), HOME);
    assert.equal(r.warning, null, v);
    assert.equal(r.config.attachCommand, v);
  }
  const kitty = ["kitty", "@", "launch", "--type=tab", "{herdr}", "session", "attach", "{session}"];
  const tmux = ["tmux", "new-window", "{herdr} session attach {session}"];
  for (const v of [kitty, tmux]) {
    const r = loadConfig(freshDir(JSON.stringify({ attachCommand: v })), HOME);
    assert.equal(r.warning, null);
    assert.deepEqual(r.config.attachCommand, v);
  }
});

test("attachCommand: invalid values fall back to auto with a warning, other fields kept", () => {
  const bad: unknown[] = [[], ["wt.exe", 3, "{session}"], ["wt.exe", "new-tab", "{herdr}"], "wt", 1, null, { cmd: "{session}" }];
  for (const v of bad) {
    const r = loadConfig(freshDir(JSON.stringify({ attachCommand: v, startMode: "filter" })), HOME);
    assert.equal(r.config.attachCommand, "auto", JSON.stringify(v));
    assert.equal(r.config.startMode, "filter");
    assert.match(r.warning ?? "", /attachCommand must be "auto", "off" or an array of strings that contains \{session\}/, JSON.stringify(v));
  }
  assert.equal(isAttachTemplate(["x", "a{session}b"]), true);
  assert.equal(isAttachTemplate(["{herdr}"]), false);
});
