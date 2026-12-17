// Build step and `setup` action: adds the herdr-fzf keybinding to the user's
// Herdr config.toml. Thin I/O wrapper around the pure `patchConfig`.
// As an install build step it must ALWAYS exit 0: a non-zero exit aborts the
// user's plugin install.

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  constants as fsConstants,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { bindingBlock, KEY, patchConfig, type PatchResult } from "./config-patch.js";

export interface SetupResult {
  status: PatchResult["status"];
  configPath: string;
  backupPath?: string;
  /** For "key-taken": what already uses the key. */
  by?: string;
}

/** Where Herdr reads its config.toml. */
export function resolveConfigPath(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  home: string,
): string {
  const override = env["HERDR_CONFIG_PATH"];
  if (override !== undefined && override !== "") return override;
  if (platform === "win32") {
    const appData = env["APPDATA"];
    const base = appData !== undefined && appData !== "" ? appData : path.win32.join(home, "AppData", "Roaming");
    return path.win32.join(base, "herdr", "config.toml");
  }
  const xdg = env["XDG_CONFIG_HOME"];
  const base = xdg !== undefined && xdg !== "" ? xdg : path.posix.join(home, ".config");
  return path.posix.join(base, "herdr", "config.toml");
}

export function runSetup(opts: { configPath: string; now?: Date }): SetupResult {
  const { configPath } = opts;
  const now = opts.now ?? new Date();

  let original: Buffer;
  let existed = true;
  try {
    original = readFileSync(configPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    original = Buffer.alloc(0);
    existed = false;
  }

  const text = original.toString("utf8");
  const result = patchConfig(text);
  if (result.status === "already-bound") return { status: result.status, configPath };
  if (result.status === "key-taken") return { status: result.status, configPath, by: result.by };

  // Append the new bytes to the original bytes so nothing already in the file
  // is re-encoded, even if it is not valid UTF-8.
  const suffix = result.text.slice(text.length);
  const next = Buffer.concat([original, Buffer.from(suffix, "utf8")]);

  const dir = path.dirname(configPath);
  mkdirSync(dir, { recursive: true });

  let backupPath: string | undefined;
  if (existed) {
    const stamp = now.toISOString().replace(/[:.]/g, "-");
    backupPath = path.join(dir, `${path.basename(configPath)}.bak-${stamp}`);
    copyFileSync(configPath, backupPath, fsConstants.COPYFILE_EXCL);
  }

  // A symlinked config (dotfile managers) is written through, not replaced.
  const target = existed ? realpathSync(configPath) : configPath;
  writeAtomic(target, next);

  return backupPath !== undefined
    ? { status: "added", configPath, backupPath }
    : { status: "added", configPath };
}

/** Writes via a temp file in the same directory, then renames over the target. */
function writeAtomic(target: string, data: Buffer): void {
  const dir = path.dirname(target);
  const tmp = path.join(dir, `.${path.basename(target)}.tmp-${process.pid}-${Date.now()}`);
  writeFileSync(tmp, data, { flag: "wx" });
  try {
    try {
      chmodSync(tmp, statSync(target).mode & 0o777);
    } catch {
      // New file or a platform without POSIX modes: keep the default.
    }
    renameWithRetry(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** On Windows a rename can briefly fail while another process reads the file. */
function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 4 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

function main(): void {
  try {
    const configPath = resolveConfigPath(process.env, process.platform, homedir());
    const r = runSetup({ configPath });
    switch (r.status) {
      case "added":
        process.stdout.write(
          `herdr-fzf: added ${KEY} binding to ${r.configPath}` +
            (r.backupPath !== undefined ? ` (backup: ${r.backupPath})` : "") +
            "\n",
        );
        reloadConfig();
        break;
      case "already-bound":
        process.stdout.write(`herdr-fzf: keybinding already present in ${r.configPath}, nothing changed\n`);
        break;
      case "key-taken":
        process.stdout.write(
          `herdr-fzf: ${KEY} is already used by ${r.by ?? "another binding"} in ${r.configPath}, nothing changed. ` +
            "To bind the picker to another key, add this block and set its key:\n\n" +
            bindingBlock("prefix+<key>") +
            "\n",
        );
        break;
    }
  } catch (err) {
    process.stderr.write(`herdr-fzf: setup failed: ${err instanceof Error ? err.message : String(err)}\n`);
  }
  process.exitCode = 0;
}

/** Best effort: the server may not be running during install. */
function reloadConfig(): void {
  try {
    spawnSync(process.env["HERDR_BIN_PATH"] ?? "herdr", ["server", "reload-config"], {
      stdio: "ignore",
      timeout: 5000,
      windowsHide: true,
    });
  } catch {
    // ignored
  }
}

function isEntrypoint(metaUrl: string, argv1: string | undefined): boolean {
  if (argv1 === undefined) return false;
  const candidates = [argv1];
  try {
    candidates.push(realpathSync(argv1));
  } catch {
    // keep the raw path only
  }
  const norm = (u: string): string => (process.platform === "win32" ? u.toLowerCase() : u);
  return candidates.some((p) => norm(pathToFileURL(p).href) === norm(metaUrl));
}

if (isEntrypoint(import.meta.url, process.argv[1])) main();
