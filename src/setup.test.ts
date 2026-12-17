import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bindingBlock } from "./config-patch.js";
import { resolveConfigPath, runSetup } from "./setup.js";

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(path.join(tmpdir(), "herdr-fzf-setup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function backups(dir: string): string[] {
  return readdirSync(dir).filter((f) => f.startsWith("config.toml.bak-"));
}

test("missing file is created with parent directory and no backup", (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, "nested", "herdr", "config.toml");
  const r = runSetup({ configPath });
  assert.deepEqual(r, { status: "added", configPath });
  assert.equal(readFileSync(configPath, "utf8"), bindingBlock());
  assert.deepEqual(backups(path.dirname(configPath)), []);
  assert.deepEqual(readdirSync(path.dirname(configPath)), ["config.toml"], "no temp file left");
});

test("existing file: backup holds the original, file holds the patch; second run writes nothing", (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, "config.toml");
  const original = "onboarding = false\r\n[ui]\r\nshow = true\r\n";
  writeFileSync(configPath, original);

  const now = new Date("2026-12-17T18:26:42.251Z");
  const r = runSetup({ configPath, now });
  const backupPath = path.join(dir, "config.toml.bak-2026-12-17T18-26-42-251Z");
  assert.deepEqual(r, { status: "added", configPath, backupPath });
  assert.equal(readFileSync(backupPath, "utf8"), original);
  assert.equal(readFileSync(configPath, "utf8"), original + "\r\n" + bindingBlock(undefined, "\r\n"));
  assert.deepEqual(readdirSync(dir).sort(), ["config.toml", "config.toml.bak-2026-12-17T18-26-42-251Z"]);

  const patched = readFileSync(configPath);
  const r2 = runSetup({ configPath, now: new Date("2026-12-17T19:00:00.000Z") });
  assert.deepEqual(r2, { status: "already-bound", configPath });
  assert.deepEqual(readFileSync(configPath), patched);
  assert.deepEqual(backups(dir), ["config.toml.bak-2026-12-17T18-26-42-251Z"]);
});

test("key-taken writes nothing", (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, "config.toml");
  const original = '[keys]\nfind = "prefix+shift+f"\n';
  writeFileSync(configPath, original);
  assert.deepEqual(runSetup({ configPath }), { status: "key-taken", configPath, by: "keys.find" });
  assert.equal(readFileSync(configPath, "utf8"), original);
  assert.deepEqual(readdirSync(dir), ["config.toml"]);
});

test("non-UTF-8 bytes in the original are kept byte for byte", (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, "config.toml");
  const original = Buffer.from([0x61, 0x20, 0x3d, 0x20, 0x22, 0xff, 0xfe, 0x22, 0x0a]); // a = "\xff\xfe"\n
  writeFileSync(configPath, original);
  runSetup({ configPath });
  const out = readFileSync(configPath);
  assert.deepEqual(out.subarray(0, original.length), original);
});

test("resolveConfigPath: HERDR_CONFIG_PATH wins on every platform", () => {
  for (const platform of ["win32", "linux", "darwin"] as const) {
    assert.equal(
      resolveConfigPath({ HERDR_CONFIG_PATH: "/tmp/x/config.toml", APPDATA: "C:\\A", XDG_CONFIG_HOME: "/x" }, platform, "/home/u"),
      "/tmp/x/config.toml",
    );
  }
});

test("resolveConfigPath: win32 uses APPDATA, falls back to the home profile", () => {
  assert.equal(
    resolveConfigPath({ APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, "win32", "C:\\Users\\u"),
    "C:\\Users\\u\\AppData\\Roaming\\herdr\\config.toml",
  );
  assert.equal(resolveConfigPath({}, "win32", "C:\\Users\\u"), "C:\\Users\\u\\AppData\\Roaming\\herdr\\config.toml");
});

test("resolveConfigPath: linux and darwin use XDG_CONFIG_HOME or ~/.config", () => {
  for (const platform of ["linux", "darwin"] as const) {
    assert.equal(resolveConfigPath({ XDG_CONFIG_HOME: "/xdg" }, platform, "/home/u"), "/xdg/herdr/config.toml");
    assert.equal(resolveConfigPath({}, platform, "/home/u"), "/home/u/.config/herdr/config.toml");
    assert.equal(resolveConfigPath({ XDG_CONFIG_HOME: "", HERDR_CONFIG_PATH: "" }, platform, "/home/u"), "/home/u/.config/herdr/config.toml");
  }
});

// Runs the compiled entrypoint, always against a temp config and a herdr
// binary path that does not exist, so no real config or server is touched.
const SETUP_JS = path.join(path.dirname(fileURLToPath(import.meta.url)), "setup.js");

function runEntrypoint(configPath: string, dir: string) {
  return spawnSync(process.execPath, [SETUP_JS], {
    encoding: "utf8",
    env: { ...process.env, HERDR_CONFIG_PATH: configPath, HERDR_BIN_PATH: path.join(dir, "no-such-herdr") },
  });
}

test("entrypoint: prints one line per outcome and exits 0", (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, "config.toml");

  const first = runEntrypoint(configPath, dir);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /added prefix\+shift\+f binding/);
  assert.ok(existsSync(configPath));

  const second = runEntrypoint(configPath, dir);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /already present/);

  const taken = path.join(dir, "taken.toml");
  writeFileSync(taken, '[keys]\nfind = "prefix+shift+f"\n');
  const third = runEntrypoint(taken, dir);
  assert.equal(third.status, 0, third.stderr);
  assert.match(third.stdout, /already used by keys\.find/);
  assert.match(third.stdout, /command = "andradev-io\.herdr-fzf\.open"/);
});

test("entrypoint: exits 0 on unexpected errors and reports them on stderr", (t) => {
  const dir = tempDir(t);
  const asDir = path.join(dir, "config.toml");
  mkdirSync(asDir); // reading a directory fails with EISDIR
  const r = runEntrypoint(asDir, dir);
  assert.equal(r.status, 0);
  assert.match(r.stderr, /setup failed/);
});
