// Preview loading for the selected item: debounced, cached per source key, stale results dropped.
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { claudePreviewLines } from "./claude.js";
import type { Item } from "./types.js";

/** Where an item's preview comes from. Items with the same `key` share one cache entry. */
export interface PreviewSource {
  key: string;
  load(): Promise<string[]>;
}

export interface PreviewTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const DEFAULT_TIMERS: PreviewTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export const PREVIEW_DELAY_MS = 120;

export interface PreviewLoaderOptions {
  /** The preview source of an item, or null when it has none. */
  resolve(item: Item): PreviewSource | null;
  /**
   * Called when the preview to show changes. `item` undefined: nothing selected.
   * `lines` null: still loading; `[]`: no preview for this item.
   */
  onUpdate(item: Item | undefined, lines: string[] | null): void;
  delayMs?: number;
  timers?: PreviewTimers;
}

function identity(item: Item | undefined): string | undefined {
  return item === undefined ? undefined : `${item.kind}\u0000${item.id}`;
}

/**
 * Call `select` after every state change with the selected item. A read starts once the
 * selection has stayed on an item for `delayMs`; successful reads are cached for the life
 * of the loader; a result that arrives after the selection moved on is ignored. Reads are
 * plain promises, so a slow or failed read never blocks the caller.
 */
export class PreviewLoader {
  private readonly opts: PreviewLoaderOptions;
  private readonly timers: PreviewTimers;
  private readonly delayMs: number;
  private readonly cache = new Map<string, string[]>();
  private readonly inflight = new Map<string, Promise<string[]>>();
  private current: string | undefined = undefined;
  private currentItem: Item | undefined = undefined;
  private generation = 0;
  private timer: unknown = undefined;
  private started = false;
  private disposed = false;

  constructor(opts: PreviewLoaderOptions) {
    this.opts = opts;
    this.timers = opts.timers ?? DEFAULT_TIMERS;
    this.delayMs = opts.delayMs ?? PREVIEW_DELAY_MS;
  }

  select(item: Item | undefined): void {
    if (this.disposed) return;
    const id = identity(item);
    if (this.started && id === this.current) {
      this.currentItem = item;
      return;
    }
    this.started = true;
    this.cancelTimer();
    this.generation++;
    this.current = id;
    this.currentItem = item;
    if (item === undefined) {
      this.opts.onUpdate(undefined, null);
      return;
    }
    const src = this.opts.resolve(item);
    if (src === null) {
      this.opts.onUpdate(item, []);
      return;
    }
    const cached = this.cache.get(src.key);
    if (cached !== undefined) {
      this.opts.onUpdate(item, cached);
      return;
    }
    this.opts.onUpdate(item, null);
    const gen = this.generation;
    this.timer = this.timers.setTimeout(() => {
      this.timer = undefined;
      this.start(src, gen);
    }, this.delayMs);
  }

  /** Cached lines for the current selection, if any (e.g. to re-fit after a resize). */
  cached(): string[] | undefined {
    const item = this.currentItem;
    if (item === undefined) return undefined;
    const src = this.opts.resolve(item);
    return src === null ? [] : this.cache.get(src.key);
  }

  dispose(): void {
    this.disposed = true;
    this.cancelTimer();
    this.generation++;
  }

  private start(src: PreviewSource, gen: number): void {
    let p = this.inflight.get(src.key);
    if (p === undefined) {
      p = Promise.resolve().then(() => src.load());
      this.inflight.set(src.key, p);
      const key = src.key;
      p.then(
        (lines) => {
          this.inflight.delete(key);
          this.cache.set(key, lines);
        },
        () => {
          this.inflight.delete(key);
        },
      );
    }
    p.then(
      (lines) => this.deliver(gen, lines),
      (err: unknown) => this.deliver(gen, [`(no preview: ${err instanceof Error ? err.message : String(err)})`]),
    );
  }

  private deliver(gen: number, lines: string[]): void {
    if (this.disposed || gen !== this.generation) return;
    this.opts.onUpdate(this.currentItem, lines);
  }

  private cancelTimer(): void {
    if (this.timer !== undefined) {
      this.timers.clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}

/**
 * Splits screen text into lines, one per source line: trailing spaces of each line and trailing
 * blank lines are dropped. Lines are never wrapped here; `render` cuts long ones with `…`.
 */
export function screenLines(text: string): string[] {
  const lines = text.split(/\r?\n/).map((l) => l.trimEnd());
  return trimTrailingBlank(lines);
}

function trimTrailingBlank(lines: readonly string[]): string[] {
  let n = lines.length;
  while (n > 0 && (lines[n - 1] ?? "").trim() === "") n--;
  return lines.slice(0, n);
}

const README_NAMES = ["README.md", "readme.md", "Readme.md"];
const README_MAX_BYTES = 16 * 1024;
const README_MAX_LINES = 200;

/** First lines of a folder's README.md; [] when there is none. */
export async function readmeLines(dir: string): Promise<string[]> {
  for (const name of README_NAMES) {
    let handle: FileHandle | undefined;
    try {
      handle = await fs.open(path.join(dir, name), "r");
    } catch {
      continue;
    }
    try {
      const buf = Buffer.alloc(README_MAX_BYTES);
      const { bytesRead } = await handle.read(buf, 0, README_MAX_BYTES, 0);
      const text = buf.subarray(0, bytesRead).toString("utf8").replace(/^\uFEFF/, "");
      return screenLines(text).slice(0, README_MAX_LINES);
    } finally {
      await handle.close();
    }
  }
  return [];
}

/** The part of the Herdr client previews need; `Herdr` satisfies it. */
export interface PreviewClient {
  readPane(paneId: string): Promise<string>;
  withSession(name: string): PreviewClient;
}

/**
 * Preview source of an item: the visible screen of `target.preview_pane_id` (read through
 * the item's own session when it has one), the README of a project folder, or the last
 * user prompts of a saved Claude conversation (bounded tail read of `target.file`).
 */
export function itemPreviewSource(item: Item, client: PreviewClient): PreviewSource | null {
  if (item.kind === "claude") {
    const file = item.target.file;
    if (!file) return null;
    return { key: `claude:${file}`, load: () => claudePreviewLines(file) };
  }
  if (item.kind === "project") {
    const dir = item.target.path;
    if (!dir) return null;
    return { key: `readme:${dir}`, load: () => readmeLines(dir) };
  }
  const pane = item.target.preview_pane_id;
  if (!pane) return null;
  const session = item.target.session || undefined;
  return {
    key: `pane:${session ?? ""}:${pane}`,
    load: async () => {
      const c = session === undefined ? client : client.withSession(session);
      return screenLines(await c.readPane(pane));
    },
  };
}

/**
 * Lines that fit `rows` preview rows: the top of a README, the last non-blank lines of a pane
 * screen (or of any other preview). Trailing blank lines never take a row.
 */
export function fitPreview(item: Item, lines: readonly string[], rows: number): string[] {
  const n = Math.max(0, Math.floor(rows));
  if (n === 0) return [];
  const kept = trimTrailingBlank(lines);
  return item.kind === "project" ? kept.slice(0, n) : kept.slice(Math.max(0, kept.length - n));
}
