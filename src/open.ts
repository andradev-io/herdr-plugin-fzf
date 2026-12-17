// `open` / `open-projects` action: asks Herdr to open the picker pane as a popup. Runs with no TTY.
//
// The popup size is chosen here: full screen on a small terminal, 80% otherwise (config
// `popupSize`). The terminal area comes from `herdr api snapshot`; when it cannot be read the
// popup opens without size flags and the manifest's 80% applies. Sizing never makes opening fail.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadConfig, type PopupSize } from "./config.js";
import { Herdr, HerdrError, type SessionSnapshot } from "./herdr.js";

/** Below either of these the popup takes the whole terminal (`popupSize` "auto"). */
export const FULL_BELOW_COLS = 120;
export const FULL_BELOW_ROWS = 36;

export interface Area {
  width: number;
  height: number;
}

/**
 * The terminal area from a snapshot: the focused tab's `layouts[].area` (the snapshot's
 * `focused_tab_id`, else `tabId`, else the first layout). Null when there is no usable area.
 */
export function terminalArea(snapshot: unknown, tabId?: string): Area | null {
  if (snapshot === null || typeof snapshot !== "object") return null;
  const snap = snapshot as Partial<SessionSnapshot>;
  const layouts = Array.isArray(snap.layouts) ? snap.layouts : [];
  const wanted = [snap.focused_tab_id, tabId].filter((t): t is string => typeof t === "string" && t !== "");
  let layout = undefined as (typeof layouts)[number] | undefined;
  for (const id of wanted) {
    layout = layouts.find((l) => l?.tab_id === id);
    if (layout) break;
  }
  layout ??= layouts[0];
  const area = layout?.area;
  if (!area) return null;
  const { width, height } = area;
  if (typeof width !== "number" || typeof height !== "number") return null;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { width, height };
}

/**
 * The `--placement popup --width --height` flags for a popup size setting, or [] when the
 * size is "auto" and the area is unknown (the manifest default then applies).
 */
export function popupSizeFlags(setting: PopupSize, area: Area | null): string[] {
  let pct: string;
  if (setting === "full") pct = "100%";
  else if (setting === "normal") pct = "80%";
  else if (area === null) return [];
  else pct = area.width < FULL_BELOW_COLS || area.height < FULL_BELOW_ROWS ? "100%" : "80%";
  return ["--placement", "popup", "--width", pct, "--height", pct];
}

/** Argv for `herdr plugin pane open`; `mode` is the action's first argument (`projects` for open-projects). */
export function openArgs(pluginId: string, mode?: string, sizeFlags: readonly string[] = []): string[] {
  const args = ["plugin", "pane", "open", "--plugin", pluginId, "--entrypoint", "picker", ...sizeFlags, "--focus"];
  if (mode === "projects") args.push("--env", "HERDR_FZF_SCOPE=project");
  return args;
}

export interface OpenDeps {
  exec(args: readonly string[]): Promise<unknown>;
  stderr(text: string): void;
  /** The `popupSize` setting; "auto" when not given. */
  popupSize?(): PopupSize;
  /** `herdr api snapshot` (the snapshot object); only called for "auto". */
  snapshot?(): Promise<unknown>;
}

async function sizeFlags(env: NodeJS.ProcessEnv, deps: OpenDeps): Promise<string[]> {
  try {
    const setting = deps.popupSize?.() ?? "auto";
    if (setting !== "auto") return popupSizeFlags(setting, null);
    if (!deps.snapshot) return [];
    return popupSizeFlags("auto", terminalArea(await deps.snapshot(), env.HERDR_TAB_ID));
  } catch {
    return [];
  }
}

function busy(err: unknown): boolean {
  return err instanceof HerdrError && err.code === "ui_busy";
}

/**
 * Returns the exit code. `ui_busy` (a popup or modal already open) is not a failure. When the
 * open with size flags fails for another reason, it is tried once more without them.
 */
export async function runOpen(argv: readonly string[], env: NodeJS.ProcessEnv, deps: OpenDeps): Promise<number> {
  const pluginId = env.HERDR_PLUGIN_ID;
  if (!pluginId) {
    deps.stderr("herdr-fzf: HERDR_PLUGIN_ID is not set; run this through the Herdr action (andradev-io.herdr-fzf.open)\n");
    return 1;
  }
  const flags = await sizeFlags(env, deps);
  try {
    try {
      await deps.exec(openArgs(pluginId, argv[0], flags));
    } catch (err) {
      if (flags.length === 0 || busy(err)) throw err;
      await deps.exec(openArgs(pluginId, argv[0]));
    }
    return 0;
  } catch (err) {
    if (busy(err)) return 0;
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
    popupSize: () => loadConfig(process.env.HERDR_PLUGIN_CONFIG_DIR).config.popupSize,
    snapshot: async () => (await herdr.json<{ snapshot?: unknown }>(["api", "snapshot"], { timeoutMs: 2000 })).snapshot,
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
