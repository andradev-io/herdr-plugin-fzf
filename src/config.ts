// Plugin config: config.json in HERDR_PLUGIN_CONFIG_DIR. Never throws; problems become one warning line.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface Config {
  projectRoots: string[];
  projectDepth: number;
  preview: boolean;
  otherSessions: boolean;
  claudeSessions: boolean;
  claudeSessionsMax: number;
  /** Mode the picker opens in: "normal" (keys move and pick) or "filter" (typing filters). */
  startMode: "normal" | "filter";
  /** Popup size: "auto" (full screen on small terminals, 80% otherwise), "full" (100%) or "normal" (80%). */
  popupSize: PopupSize;
  /**
   * How Enter opens another session: "auto" (a Windows Terminal tab on Windows, a notification
   * elsewhere), "off" (notification only) or an argv template with `{session}` and `{herdr}`.
   */
  attachCommand: AttachCommand;
}

export type PopupSize = "auto" | "full" | "normal";

export type AttachCommand = "auto" | "off" | readonly string[];

export const DEFAULT_CONFIG: Readonly<Config> = Object.freeze({
  projectRoots: [],
  projectDepth: 1,
  preview: true,
  otherSessions: true,
  claudeSessions: true,
  claudeSessionsMax: 50,
  startMode: "normal",
  popupSize: "auto",
  attachCommand: "auto",
});

export const MIN_DEPTH = 1;
export const MAX_DEPTH = 4;
export const MIN_CLAUDE_MAX = 1;
export const MAX_CLAUDE_MAX = 500;

export interface LoadedConfig {
  config: Config;
  path: string | null;
  warning: string | null;
}

function defaults(): Config {
  return { ...DEFAULT_CONFIG, projectRoots: [] };
}

/** Turns a leading `~`, `~/` or `~\` into `home`. Other paths are returned unchanged. */
export function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return home.replace(/[\\/]+$/, "") + p.slice(1);
  }
  return p;
}

export function clampDepth(n: number): number {
  return Math.min(MAX_DEPTH, Math.max(MIN_DEPTH, Math.trunc(n)));
}

export function clampClaudeMax(n: number): number {
  return Math.min(MAX_CLAUDE_MAX, Math.max(MIN_CLAUDE_MAX, Math.trunc(n)));
}

/** A non-empty array of strings where at least one element mentions `{session}`. */
export function isAttachTemplate(v: unknown): v is string[] {
  return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string") && v.some((x: string) => x.includes("{session}"));
}

/** Validates a parsed config value field by field; wrong fields fall back to their default. */
export function parseConfig(raw: unknown, home: string): { config: Config; problems: string[] } {
  const config = defaults();
  const problems: string[] = [];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    problems.push("top level is not an object");
    return { config, problems };
  }
  const o = raw as Record<string, unknown>;
  if ("projectRoots" in o) {
    const v = o.projectRoots;
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
      config.projectRoots = (v as string[]).filter((x) => x.trim() !== "").map((x) => expandHome(x, home));
    } else {
      problems.push("projectRoots must be an array of strings");
    }
  }
  if ("projectDepth" in o) {
    const v = o.projectDepth;
    if (typeof v === "number" && Number.isFinite(v)) config.projectDepth = clampDepth(v);
    else problems.push("projectDepth must be a number");
  }
  if ("preview" in o) {
    if (typeof o.preview === "boolean") config.preview = o.preview;
    else problems.push("preview must be true or false");
  }
  if ("otherSessions" in o) {
    if (typeof o.otherSessions === "boolean") config.otherSessions = o.otherSessions;
    else problems.push("otherSessions must be true or false");
  }
  if ("claudeSessions" in o) {
    if (typeof o.claudeSessions === "boolean") config.claudeSessions = o.claudeSessions;
    else problems.push("claudeSessions must be true or false");
  }
  if ("claudeSessionsMax" in o) {
    const v = o.claudeSessionsMax;
    if (typeof v === "number" && Number.isFinite(v)) config.claudeSessionsMax = clampClaudeMax(v);
    else problems.push("claudeSessionsMax must be a number");
  }
  if ("startMode" in o) {
    const v = o.startMode;
    if (v === "normal" || v === "filter") config.startMode = v;
    else problems.push('startMode must be "normal" or "filter"');
  }
  if ("popupSize" in o) {
    const v = o.popupSize;
    if (v === "auto" || v === "full" || v === "normal") config.popupSize = v;
    else problems.push('popupSize must be "auto", "full" or "normal"');
  }
  if ("attachCommand" in o) {
    const v = o.attachCommand;
    if (v === "auto" || v === "off") config.attachCommand = v;
    else if (isAttachTemplate(v)) config.attachCommand = [...v];
    else problems.push('attachCommand must be "auto", "off" or an array of strings that contains {session}');
  }
  return { config, problems };
}

export function loadConfig(dir: string | undefined, home: string = os.homedir()): LoadedConfig {
  if (!dir) return { config: defaults(), path: null, warning: null };
  const file = path.join(dir, "config.json");
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      return { config: defaults(), path: file, warning: `${file}: cannot read (${code ?? String(err)}); using defaults` };
    }
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n", { flag: "wx" });
      return { config: defaults(), path: file, warning: null };
    } catch (werr) {
      const wcode = (werr as NodeJS.ErrnoException).code ?? String(werr);
      return { config: defaults(), path: file, warning: `${file}: cannot create starter config (${wcode}); using defaults` };
    }
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (err) {
    const msg = err instanceof Error ? err.message.split(/\r?\n/)[0] : String(err);
    return { config: defaults(), path: file, warning: `${file}: invalid JSON (${msg}); using defaults` };
  }
  const { config, problems } = parseConfig(raw, home);
  const warning = problems.length === 0 ? null : `${file}: ${problems.join("; ")}; using defaults for those`;
  return { config, path: file, warning };
}
