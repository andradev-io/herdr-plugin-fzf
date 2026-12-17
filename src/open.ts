// `open` / `open-projects` action: asks Herdr to open the picker pane as a popup. Runs with no TTY.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Herdr, HerdrError } from "./herdr.js";

/** Argv for `herdr plugin pane open`; `mode` is the action's first argument (`projects` for open-projects). */
export function openArgs(pluginId: string, mode?: string): string[] {
  const args = ["plugin", "pane", "open", "--plugin", pluginId, "--entrypoint", "picker", "--focus"];
  if (mode === "projects") args.push("--env", "HERDR_FZF_SCOPE=project");
  return args;
}

export interface OpenDeps {
  exec(args: readonly string[]): Promise<unknown>;
  stderr(text: string): void;
}

/** Returns the exit code. `ui_busy` (a popup or modal already open) is not a failure. */
export async function runOpen(argv: readonly string[], env: NodeJS.ProcessEnv, deps: OpenDeps): Promise<number> {
  const pluginId = env.HERDR_PLUGIN_ID;
  if (!pluginId) {
    deps.stderr("herdr-fzf: HERDR_PLUGIN_ID is not set; run this through the Herdr action (andradev-io.herdr-fzf.open)\n");
    return 1;
  }
  try {
    await deps.exec(openArgs(pluginId, argv[0]));
    return 0;
  } catch (err) {
    if (err instanceof HerdrError && err.code === "ui_busy") return 0;
    const text = err instanceof HerdrError && err.code ? `${err.code}: ${err.message}` : err instanceof Error ? err.message : String(err);
    deps.stderr(`herdr-fzf: cannot open the picker: ${text}\n`);
    return 1;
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

if (isEntrypoint(import.meta.url, process.argv[1])) {
  const herdr = new Herdr();
  runOpen(process.argv.slice(2), process.env, {
    exec: (args) => herdr.exec(args),
    stderr: (text) => process.stderr.write(text),
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`herdr-fzf: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
