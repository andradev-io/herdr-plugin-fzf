// Saved Claude Code conversations: <config>/projects/<project-slug>/<session-uuid>.jsonl.
// Files can be hundreds of MB, so only a bounded chunk from the start and one from the end are read.
import fs from "node:fs/promises";
import path from "node:path";
import type { Item } from "./types.js";

export interface ClaudeSession {
  id: string;
  cwd: string;
  title: string;
  modified: Date;
  gitBranch?: string;
  file: string;
}

/** Bytes read from the start of a file: cwd, session id, first user prompts. */
export const HEAD_BYTES = 256 * 1024;
/** Bytes read from the end of a file: the latest title line. */
export const TAIL_BYTES = 64 * 1024;
/** Bytes read from the end of a file for the preview's recent prompts. */
export const PREVIEW_TAIL_BYTES = 256 * 1024;
export const TITLE_MAX = 80;
export const UNTITLED = "(untitled)";

const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for a canonical UUID, the only thing ever put on a `claude --resume` command line. */
export function isSessionId(s: string): boolean {
  return SESSION_ID_RE.test(s);
}

/** `<CLAUDE_CONFIG_DIR>/projects` when set, else `<home>/.claude/projects`. */
export function claudeProjectsDir(env: NodeJS.ProcessEnv, home: string): string {
  const base = env.CLAUDE_CONFIG_DIR;
  return path.join(base !== undefined && base.trim() !== "" ? base : path.join(home, ".claude"), "projects");
}

// ---------------------------------------------------------------------------
// Prompt text
// ---------------------------------------------------------------------------

/** Wrapper blocks whose whole content is dropped: system text, command output. */
const DROP_BLOCKS = [
  "system-reminder",
  "local-command-stdout",
  "local-command-stderr",
  "local-command-caveat",
  "command-stdout",
  "command-stderr",
  "bash-stdout",
  "bash-stderr",
  "recent-project-folders",
  "user-prompt-submit-hook",
];
const DROP_RE = new RegExp(`<(${DROP_BLOCKS.join("|")})\\b[^>]*>[\\s\\S]*?</\\1\\s*>`, "gi");
const TAG_RE = /<\/?[A-Za-z][\w:-]*(?:\s[^<>]*)?\/?>/g;

function truncate(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return chars.slice(0, Math.max(1, max - 1)).join("").trimEnd() + "\u2026";
}

/**
 * One-line form of a prompt: system and command-output blocks dropped, a slash command
 * reduced to `/name args`, other tags stripped (their text kept), whitespace collapsed,
 * cut to `max` characters. "" when nothing usable is left (a bare slash command, a wrapper).
 */
export function cleanPrompt(raw: string, max: number = TITLE_MAX): string {
  let t = raw.replace(DROP_RE, " ");
  const cmd = /<command-name>([\s\S]*?)<\/command-name>/i.exec(t);
  if (cmd) {
    const args = (/<command-args>([\s\S]*?)<\/command-args>/i.exec(t)?.[1] ?? "").trim();
    if (args === "") return "";
    t = `${(cmd[1] ?? "").trim()} ${args}`;
  }
  t = t.replace(TAG_RE, " ").replace(/\s+/g, " ").trim();
  if (t === "" || /^\/\S+$/.test(t) || /^\[Request interrupted/i.test(t)) return "";
  return truncate(t, max);
}

type Line = Record<string, unknown>;

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

/** Raw text a person typed, for a `user` line; undefined for tool results, meta and compaction lines. */
export function userPromptText(o: Line): string | undefined {
  if (o.type !== "user" || o.isMeta === true || o.isCompactSummary === true || o.isSidechain === true) return undefined;
  const msg = o.message;
  if (msg === null || typeof msg !== "object") return undefined;
  const content = (msg as { content?: unknown }).content;
  if (typeof content === "string") return str(content);
  if (!Array.isArray(content)) return undefined;
  const texts: string[] = [];
  for (const c of content) {
    if (c && typeof c === "object" && (c as { type?: unknown }).type === "text") {
      const t = (c as { text?: unknown }).text;
      if (typeof t === "string") texts.push(t);
    }
  }
  return str(texts.join("\n"));
}

// ---------------------------------------------------------------------------
// Bounded reads
// ---------------------------------------------------------------------------

interface Chunks {
  head: Line[];
  tail: Line[];
}

function parseLines(text: string): Line[] {
  const out: Line[] = [];
  for (const raw of text.split("\n")) {
    const s = raw.trim();
    if (s === "" || s[0] !== "{") continue;
    try {
      const v: unknown = JSON.parse(s);
      if (v !== null && typeof v === "object" && !Array.isArray(v)) out.push(v as Line);
    } catch {
      // corrupt or cut line: skipped
    }
  }
  return out;
}

/** Complete lines of the first `bytes` of a file. */
async function readHead(handle: fs.FileHandle, size: number, bytes: number): Promise<Line[]> {
  const len = Math.min(size, bytes);
  if (len <= 0) return [];
  const buf = Buffer.alloc(len);
  const { bytesRead } = await handle.read(buf, 0, len, 0);
  let text = buf.subarray(0, bytesRead).toString("utf8").replace(/^\uFEFF/, "");
  if (bytesRead < size) {
    const nl = text.lastIndexOf("\n");
    text = nl < 0 ? "" : text.slice(0, nl);
  }
  return parseLines(text);
}

/** Complete lines of the last `bytes` of a file. */
async function readTail(handle: fs.FileHandle, size: number, bytes: number): Promise<Line[]> {
  if (size <= 0) return [];
  // Start one byte early: if that byte is a newline the first line in range is complete.
  const start = Math.max(0, size - bytes - 1);
  const len = size - start;
  const buf = Buffer.alloc(len);
  const { bytesRead } = await handle.read(buf, 0, len, start);
  let text = buf.subarray(0, bytesRead).toString("utf8");
  if (start > 0) {
    const nl = text.indexOf("\n");
    text = nl < 0 ? "" : text.slice(nl + 1);
  }
  return parseLines(text);
}

async function readChunks(file: string, tailBytes: number, headBytes: number): Promise<Chunks & { size: number }> {
  const handle = await fs.open(file, "r");
  try {
    const { size } = await handle.stat();
    if (size <= headBytes + tailBytes) {
      const all = await readHead(handle, size, size);
      return { head: all, tail: all, size };
    }
    const [head, tail] = [await readHead(handle, size, headBytes), await readTail(handle, size, tailBytes)];
    return { head, tail, size };
  } finally {
    await handle.close();
  }
}

function lastOf(lines: Line[], type: string, field: string): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const o = lines[i];
    if (o?.type === type) {
      const v = str(o[field]);
      if (v !== undefined) return v;
    }
  }
  return undefined;
}

/**
 * Reads one session file with bounded reads. null when it cannot be read, is a sidechain
 * (subagent) transcript, has no user message, or has no cwd.
 */
export async function readClaudeSession(file: string, modified?: Date): Promise<ClaudeSession | null> {
  let chunks: Chunks;
  let mtime = modified;
  try {
    chunks = await readChunks(file, TAIL_BYTES, HEAD_BYTES);
    if (mtime === undefined) mtime = (await fs.stat(file)).mtime;
  } catch {
    return null;
  }
  const { head, tail } = chunks;

  const firstConv = head.find((o) => o.type === "user" || o.type === "assistant");
  if (firstConv?.isSidechain === true) return null;
  const hasUser = head.some((o) => o.type === "user") || tail.some((o) => o.type === "user") || lastOf(tail, "last-prompt", "lastPrompt") !== undefined;
  if (!hasUser) return null;

  const cwd = head.map((o) => str(o.cwd)).find((c) => c !== undefined) ?? tail.map((o) => str(o.cwd)).find((c) => c !== undefined);
  if (cwd === undefined) return null;

  const stem = path.basename(file, ".jsonl");
  const id = isSessionId(stem) ? stem : (head.map((o) => str(o.sessionId)).find((s) => s !== undefined) ?? stem);

  let gitBranch: string | undefined;
  for (const lines of [tail, head]) {
    for (let i = lines.length - 1; i >= 0 && gitBranch === undefined; i--) gitBranch = str(lines[i]?.gitBranch);
    if (gitBranch !== undefined) break;
  }

  const explicit =
    lastOf(tail, "custom-title", "customTitle") ??
    lastOf(tail, "summary", "summary") ??
    lastOf(head, "custom-title", "customTitle") ??
    lastOf(head, "summary", "summary");
  let title = explicit === undefined ? "" : cleanPrompt(explicit);
  if (title === "") {
    for (const o of head) {
      const raw = userPromptText(o);
      if (raw === undefined) continue;
      title = cleanPrompt(raw);
      if (title !== "") break;
    }
  }
  if (title === "") {
    const last = lastOf(tail, "last-prompt", "lastPrompt");
    if (last !== undefined) title = cleanPrompt(last);
  }
  if (title === "") title = UNTITLED;

  const session: ClaudeSession = { id, cwd, title, modified: mtime ?? new Date(0), file };
  if (gitBranch !== undefined) session.gitBranch = gitBranch;
  return session;
}

/** Runs `fn` over `items` with at most `limit` calls in flight; results keep the input order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

interface Candidate {
  file: string;
  mtime: Date;
}

async function candidates(dir: string): Promise<Candidate[]> {
  let projects: import("node:fs").Dirent[];
  try {
    projects = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  await mapLimit(
    projects.filter((d) => d.isDirectory()),
    16,
    async (d) => {
      const p = path.join(dir, String(d.name));
      try {
        for (const f of await fs.readdir(p, { withFileTypes: true })) {
          if (f.isFile() && String(f.name).endsWith(".jsonl")) files.push(path.join(p, String(f.name)));
        }
      } catch {
        // unreadable project folder: skipped
      }
    },
  );
  const stats = await mapLimit(files, 32, async (file) => {
    try {
      return { file, mtime: (await fs.stat(file)).mtime };
    } catch {
      return null;
    }
  });
  return stats.filter((c): c is Candidate => c !== null);
}

/**
 * The most recently modified sessions first, at most `max`. Candidates are found by
 * modification time (stat only); files are read newest first, `max` at a time, until
 * `max` sessions are found or `2 * max` files were tried (skipped files are replaced).
 */
export async function listClaudeSessions(
  dir: string,
  opts: { max: number; maxAgeDays?: number; now?: Date },
): Promise<ClaudeSession[]> {
  const max = Math.max(0, Math.trunc(opts.max));
  if (max === 0) return [];
  let all = await candidates(dir);
  if (opts.maxAgeDays !== undefined && Number.isFinite(opts.maxAgeDays)) {
    const cutoff = (opts.now ?? new Date()).getTime() - opts.maxAgeDays * 86_400_000;
    all = all.filter((c) => c.mtime.getTime() >= cutoff);
  }
  all.sort((a, b) => b.mtime.getTime() - a.mtime.getTime() || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

  const found: ClaudeSession[] = [];
  const seen = new Set<string>();
  const budget = Math.min(all.length, max * 2);
  let pos = 0;
  while (found.length < max && pos < budget) {
    const batch = all.slice(pos, Math.min(budget, pos + (max - found.length)));
    pos += batch.length;
    const read = await mapLimit(batch, 8, (c) => readClaudeSession(c.file, c.mtime));
    for (const s of read) {
      if (s === null || seen.has(s.id) || found.length >= max) continue;
      seen.add(s.id);
      found.push(s);
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Items and preview
// ---------------------------------------------------------------------------

/** Compact age: `now`, `5m`, `3h`, `2d`. A time in the future counts as now. */
export function formatAge(then: Date, now: Date): string {
  const s = Math.floor((now.getTime() - then.getTime()) / 1000);
  if (!Number.isFinite(s) || s < 60) return "now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

function folderName(p: string): string {
  const parts = p.split(/[\\/]+/).filter((x) => x !== "");
  return parts[parts.length - 1] ?? p;
}

export function claudeItems(sessions: readonly ClaudeSession[], now: Date): Item[] {
  return sessions.map((s) => ({
    kind: "claude" as const,
    id: s.id,
    label: s.title,
    detail: [folderName(s.cwd), formatAge(s.modified, now), s.gitBranch, s.cwd]
      .filter((x): x is string => x !== undefined && x !== "")
      .join(" \u00b7 "),
    target: { session_id: s.id, cwd: s.cwd, file: s.file },
  }));
}

export const PREVIEW_PROMPTS = 12;
const PREVIEW_LINE_MAX = 400;

/** The last user prompts of a conversation, oldest first, each as one `> ` line. */
export async function claudePreviewLines(file: string, count: number = PREVIEW_PROMPTS): Promise<string[]> {
  const handle = await fs.open(file, "r");
  let lines: Line[];
  try {
    const { size } = await handle.stat();
    lines = await readTail(handle, size, PREVIEW_TAIL_BYTES);
  } finally {
    await handle.close();
  }
  const prompts: string[] = [];
  for (const o of lines) {
    const raw = userPromptText(o);
    if (raw === undefined) continue;
    const t = cleanPrompt(raw, PREVIEW_LINE_MAX);
    if (t !== "" && prompts[prompts.length - 1] !== t) prompts.push(t);
  }
  if (prompts.length === 0) {
    const last = lastOf(lines, "last-prompt", "lastPrompt");
    const t = last === undefined ? "" : cleanPrompt(last, PREVIEW_LINE_MAX);
    if (t !== "") prompts.push(t);
  }
  return prompts.slice(Math.max(0, prompts.length - count)).map((p) => `> ${p}`);
}
