// Terminal UI: pure key parsing and frame rendering, plus a thin raw-mode Terminal wrapper.
//
// Width model: every code point counts as one column. Control characters and ANSI
// sequences are stripped from item text and preview lines, tabs expand to spaces
// (tab stops every 8 columns). East Asian wide characters and emoji take two columns
// in a real terminal, so rows that contain them may misalign; there is deliberately no
// width table here.

import { writeSync } from "node:fs";
import type { Item, Kind, Scope } from "./types.js";

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

export type NamedKey =
  | "enter"
  | "escape"
  | "backspace"
  | "delete"
  | "tab"
  | "shift-tab"
  | "up"
  | "down"
  | "left"
  | "right"
  | "home"
  | "end"
  | "pageup"
  | "pagedown"
  | "ctrl-c"
  | "ctrl-n"
  | "ctrl-p"
  | "ctrl-u"
  | "ctrl-w";

/**
 * One key press. Printable input is grouped: a run of consecutive printable
 * characters (typing fast, or a paste) becomes ONE `char` event holding the whole run.
 */
export type KeyEvent = { type: "char"; text: string } | { type: NamedKey };

const CONTROL_KEYS: Readonly<Record<number, NamedKey>> = {
  0x03: "ctrl-c",
  0x08: "backspace",
  0x09: "tab",
  0x0a: "enter",
  0x0e: "ctrl-n",
  0x10: "ctrl-p",
  0x15: "ctrl-u",
  0x17: "ctrl-w",
  0x7f: "backspace",
};

function isControl(c: number): boolean {
  return c < 0x20 || c === 0x7f || (c >= 0x80 && c <= 0x9f);
}

function arrowKey(final: string): NamedKey | undefined {
  switch (final) {
    case "A": return "up";
    case "B": return "down";
    case "C": return "right";
    case "D": return "left";
    case "H": return "home";
    case "F": return "end";
    default: return undefined;
  }
}

function csiKey(params: string, final: string): NamedKey | undefined {
  if (final === "Z") return "shift-tab";
  if (final === "~") {
    switch (params.split(";")[0]) {
      case "1": case "7": return "home";
      case "4": case "8": return "end";
      case "3": return "delete";
      case "5": return "pageup";
      case "6": return "pagedown";
      default: return undefined;
    }
  }
  // Modifier parameters (`1;5A` = ctrl+up) are ignored: treated as the plain key.
  return arrowKey(final);
}

function ss3Key(final: string): NamedKey | undefined {
  if (final === "M") return "enter"; // keypad enter in application mode
  return arrowKey(final);
}

/**
 * Turns one decoded stdin chunk into key events.
 *
 * - `\r`, `\n` and `\r\n` are each ONE enter (a CRLF pair does not accept twice).
 * - A lone `\x1b` is escape; `\x1b` + a character that does not start a sequence is
 *   escape followed by that character (so alt+x gives escape, then `x`).
 * - CSI (`\x1b[`) and SS3 (`\x1bO`) sequences map to named keys; unknown ones are dropped.
 *   An escape immediately followed by a complete CSI/SS3 sequence (`\x1b\x1b[A`, alt+arrow
 *   on some terminals) is that sequence's key, not escape.
 *   An incomplete sequence at the end of the input is dropped, never leaked as text.
 *   `KeyReader` keeps such a tail and completes it with the next chunk.
 * - Other control bytes are ignored.
 */
export function parseKeys(input: string): KeyEvent[] {
  const out: KeyEvent[] = [];
  const n = input.length;
  let text = "";
  const key = (type: NamedKey): void => {
    if (text) {
      out.push({ type: "char", text });
      text = "";
    }
    out.push({ type });
  };

  let i = 0;
  while (i < n) {
    const c = input.charCodeAt(i);
    if (c === 0x1b) {
      i = parseEscape(input, i, key);
      continue;
    }
    if (c === 0x0d) {
      key("enter");
      i += input.charCodeAt(i + 1) === 0x0a ? 2 : 1;
      continue;
    }
    if (isControl(c)) {
      const name = CONTROL_KEYS[c];
      if (name) key(name);
      i++;
      continue;
    }
    text += input[i];
    i++;
  }
  if (text) out.push({ type: "char", text });
  return out;
}

/** Parses the escape sequence starting at `i` (an ESC); returns the index to resume at. */
function parseEscape(s: string, i: number, key: (k: NamedKey) => void): number {
  const n = s.length;
  if (i + 1 >= n) {
    key("escape");
    return n;
  }
  const intro = s[i + 1];
  if (intro === "[" || intro === "O") {
    let j = i + 2;
    while (j < n && s.charCodeAt(j) >= 0x30 && s.charCodeAt(j) <= 0x3f) j++; // parameters
    const params = s.slice(i + 2, j);
    while (j < n && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x2f) j++; // intermediates
    if (j >= n) return n; // incomplete: drop
    const f = s.charCodeAt(j);
    if (f === 0x1b) return j; // broken sequence: restart at the new ESC
    if (f < 0x40 || f > 0x7e) return j + 1; // malformed final byte: drop it with the sequence
    const final = s[j] ?? "";
    const name = intro === "[" ? csiKey(params, final) : ss3Key(final);
    if (name) key(name);
    return j + 1;
  }
  if (intro === "\x1b" && (s[i + 2] === "[" || s[i + 2] === "O")) {
    // ESC + complete CSI/SS3 (alt+key on some terminals): the sequence's own key.
    const j = sequenceEnd(s, i + 1);
    const f = j < n ? s.charCodeAt(j) : -1;
    if (f >= 0x40 && f <= 0x7e) return parseEscape(s, i + 1, key);
  }
  // ESC + anything else (including another ESC): escape, then parse the rest normally.
  key("escape");
  return i + 1;
}

/** Index of the final byte of the CSI/SS3 sequence starting at `i` (an ESC), or `s.length` when it is missing. */
function sequenceEnd(s: string, i: number): number {
  const n = s.length;
  let j = i + 2;
  while (j < n && s.charCodeAt(j) >= 0x30 && s.charCodeAt(j) <= 0x3f) j++; // parameters
  while (j < n && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x2f) j++; // intermediates
  return j;
}

/**
 * Splits input into the part that can be parsed now and an incomplete escape sequence at
 * its end (`\x1b`, `\x1b\x1b`, `\x1b[`, `\x1b[1;`, `\x1bO`, `\x1b\x1b[`, ...) that may be
 * completed by the next chunk.
 */
export function splitPendingEscape(input: string): { complete: string; pending: string } {
  const i = input.lastIndexOf("\x1b");
  if (i < 0) return { complete: input, pending: "" };
  const n = input.length;
  if (i + 1 < n) {
    const intro = input[i + 1];
    if (intro !== "[" && intro !== "O") return { complete: input, pending: "" };
    if (sequenceEnd(input, i) < n) return { complete: input, pending: "" }; // has its final byte
  }
  const start = i > 0 && input[i - 1] === "\x1b" ? i - 1 : i;
  return { complete: input.slice(0, start), pending: input.slice(start) };
}

/** Timer functions used by KeyReader; injectable for tests. */
export interface KeyTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const DEFAULT_TIMERS: KeyTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** How long an incomplete escape sequence waits for the rest before it is flushed (a lone ESC = escape). */
export const ESCAPE_TIMEOUT_MS = 30;

/**
 * Stateful wrapper around `parseKeys` for a stream of stdin chunks: an escape sequence split
 * across chunks is buffered and completed by the next chunk; when nothing arrives within
 * `timeoutMs`, the buffered tail is parsed alone (a lone `\x1b` becomes the escape key).
 */
export class KeyReader {
  private pending = "";
  private timer: unknown = undefined;
  private disposed = false;
  private readonly onKeys: (keys: KeyEvent[]) => void;
  private readonly timeoutMs: number;
  private readonly timers: KeyTimers;

  constructor(onKeys: (keys: KeyEvent[]) => void, opts: { timeoutMs?: number; timers?: KeyTimers } = {}) {
    this.onKeys = onKeys;
    this.timeoutMs = opts.timeoutMs ?? ESCAPE_TIMEOUT_MS;
    this.timers = opts.timers ?? DEFAULT_TIMERS;
  }

  push(chunk: string): void {
    if (this.disposed) return;
    this.cancelTimer();
    const { complete, pending } = splitPendingEscape(this.pending + chunk);
    this.pending = pending;
    this.emit(complete);
    if (this.pending) this.timer = this.timers.setTimeout(() => this.flush(), this.timeoutMs);
  }

  /** Parses whatever is buffered now. */
  flush(): void {
    this.cancelTimer();
    const rest = this.pending;
    this.pending = "";
    if (!this.disposed) this.emit(rest);
  }

  dispose(): void {
    this.disposed = true;
    this.cancelTimer();
    this.pending = "";
  }

  private emit(text: string): void {
    if (!text) return;
    const keys = parseKeys(text);
    if (keys.length > 0) this.onKeys(keys);
  }

  private cancelTimer(): void {
    if (this.timer !== undefined) {
      this.timers.clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}

// ---------------------------------------------------------------------------
// View state and layout helpers
// ---------------------------------------------------------------------------

export interface ViewState {
  query: string;
  scope: Scope;
  /** `positions` index (JS string indexes) into `item.label + (item.detail ? "  " + item.detail : "")`. */
  results: Array<{ item: Item; positions: number[] }>;
  total: number;
  selected: number;
  offset: number;
  preview: { title: string; lines: string[] } | null;
  message: string | null;
}

export interface Size {
  cols: number;
  rows: number;
}

/** Number of result rows that fit: everything except the prompt row and the footer row. */
export function listRows(size: Size): number {
  return Math.max(0, Math.floor(size.rows) - 2);
}

/** Returns an offset that keeps `selected` inside the visible window and wastes no rows at the bottom. */
export function clampOffset(selected: number, offset: number, visibleRows: number, count: number): number {
  if (count <= 0 || visibleRows <= 0) return 0;
  const sel = clamp(selected, 0, count - 1);
  let off = clamp(offset, 0, Math.max(0, count - visibleRows));
  if (sel < off) off = sel;
  if (sel >= off + visibleRows) off = sel - visibleRows + 1;
  return off;
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.min(hi, Math.max(lo, Math.trunc(v)));
}

/** Removes ANSI escape sequences (SGR, CSI, OSC, other ESC forms). */
export function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b[\]PX^_][\s\S]*?(?:\x07|\x1b\\)|\x1b[ -/]*[0-~]/g, "");
}

/** Visible columns of a rendered line: ANSI removed, one column per code point. */
export function visibleWidth(s: string): number {
  let w = 0;
  for (const _ of stripAnsi(s)) w++;
  return w;
}

// ---------------------------------------------------------------------------
// Cells: one entry per screen column, with a style bitmask
// ---------------------------------------------------------------------------

const ST_SEL = 1; // selected row (reverse video)
const ST_MATCH = 2; // fuzzy-matched character
const ST_DIM = 4; // secondary text
const ST_BOLD = 8;
const ST_ACCENT = 16; // marker, prompt sign, kind tag

interface Cell {
  ch: string;
  st: number;
  /** Index of the source character in the original string (for match positions), -1 for synthetic cells. */
  src: number;
}

function plainCells(text: string, st = 0): Cell[] {
  const cells: Cell[] = [];
  for (const ch of text) cells.push({ ch, st, src: -1 });
  return cells;
}

/** Sanitises `s` into cells: drops ANSI and control characters, expands tabs. */
function textCells(s: string, st = 0): Cell[] {
  const cells: Cell[] = [];
  const n = s.length;
  let i = 0;
  while (i < n) {
    const c = s.charCodeAt(i);
    if (c === 0x1b) {
      i = skipEscape(s, i);
      continue;
    }
    if (c === 0x09) {
      const w = 8 - (cells.length % 8);
      for (let k = 0; k < w; k++) cells.push({ ch: " ", st, src: i });
      i++;
      continue;
    }
    if (isControl(c)) {
      i++;
      continue;
    }
    const cp = s.codePointAt(i) ?? c;
    const ch = String.fromCodePoint(cp);
    cells.push({ ch, st, src: i });
    i += ch.length;
  }
  return cells;
}

function skipEscape(s: string, i: number): number {
  const n = s.length;
  const intro = s[i + 1];
  if (intro === undefined) return n;
  if (intro === "[") {
    let j = i + 2;
    while (j < n && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x3f) j++;
    return j < n ? j + 1 : n;
  }
  if (intro === "]" || intro === "P" || intro === "X" || intro === "^" || intro === "_") {
    for (let j = i + 2; j < n; j++) {
      if (s[j] === "\x07") return j + 1;
      if (s[j] === "\x1b" && s[j + 1] === "\\") return j + 2;
    }
    return n;
  }
  let j = i + 1;
  while (j < n && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x2f) j++;
  return Math.min(n, j + 1);
}

/** Cuts `cells` to `width` columns, replacing the last kept column with `…` when text is cut. */
function fit(cells: Cell[], width: number): Cell[] {
  if (width <= 0) return [];
  if (cells.length <= width) return cells;
  const kept = cells.slice(0, width - 1);
  const last = cells[width - 1];
  kept.push({ ch: "…", st: last ? last.st & ~ST_MATCH : 0, src: -1 });
  return kept;
}

function pad(cells: Cell[], width: number, st = 0): Cell[] {
  const out = cells.slice();
  while (out.length < width) out.push({ ch: " ", st, src: -1 });
  return out;
}

/** Without colour, matched runs are wrapped in `[` `]` so they stay visible. */
function bracketMatches(cells: Cell[]): Cell[] {
  const out: Cell[] = [];
  let inRun = false;
  for (const cell of cells) {
    const m = (cell.st & ST_MATCH) !== 0;
    if (m && !inRun) out.push({ ch: "[", st: cell.st & ~ST_MATCH, src: -1 });
    if (!m && inRun) out.push({ ch: "]", st: cell.st, src: -1 });
    out.push(cell);
    inRun = m;
  }
  if (inRun) {
    const last = cells[cells.length - 1];
    out.push({ ch: "]", st: last ? last.st & ~ST_MATCH : 0, src: -1 });
  }
  return out;
}

function sgr(st: number): string {
  const p = ["0"];
  if (st & ST_SEL) p.push("7");
  if (st & ST_MATCH) p.push("1", "32");
  else {
    if (st & ST_BOLD) p.push("1");
    if (st & ST_DIM) p.push("2");
    if (st & ST_ACCENT) p.push("36");
  }
  return `\x1b[${p.join(";")}m`;
}

function paint(cells: Cell[], color: boolean): string {
  if (!color) return cells.map((c) => c.ch).join("");
  let out = "";
  let cur = 0;
  for (const cell of cells) {
    if (cell.st !== cur) {
      out += sgr(cell.st);
      cur = cell.st;
    }
    out += cell.ch;
  }
  if (cur !== 0) out += "\x1b[0m";
  return out;
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

const KIND_TAGS: Readonly<Record<Kind, string>> = {
  session: "ses",
  workspace: "wks",
  tab: "tab",
  pane: "pan",
  agent: "agt",
  project: "dir",
  claude: "cld",
};

/** Key hints in priority order; the footer drops them from the end when space is short. */
const HINTS = ["enter open", "esc quit", "tab scope", "↑↓ move"];

/** Minimum columns for the side-by-side preview. */
const PREVIEW_MIN_COLS = 80;

function promptLayout(state: ViewState, cols: number): { cells: Cell[]; cursor: number } {
  const tag = plainCells(`[${state.scope}]`, ST_DIM);
  const tagW = tag.length + 1;
  const showTag = cols - tagW >= 3;
  const area = showTag ? cols - tagW : cols;

  const sign = plainCells(">", ST_ACCENT | ST_BOLD).concat(plainCells(" "));
  const query = textCells(state.query);
  const avail = area - sign.length;
  let left: Cell[];
  if (avail <= 0) left = sign.slice(0, Math.max(0, area));
  else if (query.length <= avail) left = sign.concat(query);
  else left = sign.concat(plainCells("…"), query.slice(query.length - (avail - 1))); // show the tail being typed

  const cursor = Math.max(0, Math.min(left.length, cols - 1));
  if (!showTag) return { cells: left, cursor };
  return { cells: pad(left, area).concat(plainCells(" "), tag), cursor };
}

/** 0-based column where the terminal cursor belongs: the end of the typed query. */
export function promptCursor(state: ViewState, size: Size): number {
  return promptLayout(state, Math.max(0, Math.floor(size.cols))).cursor;
}

function resultCells(
  entry: { item: Item; positions: number[] },
  selected: boolean,
  width: number,
  color: boolean,
): Cell[] {
  const { item } = entry;
  const sel = selected ? ST_SEL : 0;
  const combined = item.label + (item.detail ? "  " + item.detail : "");
  const labelEnd = item.label.length;
  const matched = new Set(entry.positions);

  let text = textCells(combined);
  for (const cell of text) {
    if (cell.src >= labelEnd) cell.st |= ST_DIM;
    if (matched.has(cell.src)) cell.st |= ST_MATCH;
    cell.st |= sel;
  }
  if (!color) text = bracketMatches(text);

  const marker: Cell = { ch: selected ? "▌" : " ", st: ST_ACCENT, src: -1 };
  const tag = plainCells(KIND_TAGS[item.kind] ?? "???", ST_ACCENT | sel);
  const row = [marker, ...tag, { ch: " ", st: sel, src: -1 }, ...text];
  const cut = fit(row, width);
  return selected && color ? pad(cut, width, sel) : cut;
}

function footerCells(state: ViewState, cols: number): Cell[] {
  let left = plainCells(`${state.results.length}/${Math.max(0, state.total)}`);
  if (state.message) left = left.concat(plainCells("  "), textCells(state.message, ST_BOLD));
  for (let k = HINTS.length; k > 0; k--) {
    const hints = plainCells(HINTS.slice(0, k).join("  "), ST_DIM);
    if (left.length + 2 + hints.length <= cols) {
      return pad(left, cols - hints.length).concat(hints);
    }
  }
  return fit(left, cols);
}

/**
 * Renders a full frame: exactly `size.rows` strings, each at most `size.cols` visible columns.
 * Row 0 is the prompt, the last row the footer, the rows between hold results (and the
 * preview at the right when `cols >= 80`). With `color: false` no escape sequence is emitted:
 * the selected row keeps its `▌` marker and matched runs are wrapped in `[` `]`.
 */
export function render(state: ViewState, size: Size, opts?: { color?: boolean }): string[] {
  const rows = Math.max(0, Math.floor(size.rows) || 0);
  const cols = Math.max(0, Math.floor(size.cols) || 0);
  const color = opts?.color ?? true;
  const lines: string[] = [];
  if (rows === 0) return lines;

  lines.push(paint(promptLayout(state, cols).cells, color));
  if (rows === 1) return lines;

  const body = listRows({ cols, rows });
  const count = state.results.length;
  const selected = count > 0 ? clamp(state.selected, 0, count - 1) : -1;
  const offset = clampOffset(selected, state.offset, body, count);

  const preview = state.preview !== null && cols >= PREVIEW_MIN_COLS ? state.preview : null;
  const listW = preview ? Math.floor((cols - 1) / 2) : cols;
  const previewW = preview ? cols - 1 - listW : 0;
  const emptyRow = count === 0 ? Math.floor((body - 1) / 2) : -1;

  for (let r = 0; r < body; r++) {
    let list: Cell[];
    const idx = offset + r;
    const entry = state.results[idx];
    if (entry) {
      list = resultCells(entry, idx === selected, listW, color);
    } else if (r === emptyRow) {
      const msg = "no matches";
      list = fit(plainCells(" ".repeat(Math.max(0, Math.floor((listW - msg.length) / 2))) + msg, ST_DIM), listW);
    } else {
      list = [];
    }

    if (!preview) {
      lines.push(paint(list, color));
      continue;
    }
    let right: Cell[];
    if (r === 0) right = textCells(preview.title, ST_BOLD);
    else right = textCells(preview.lines[r - 1] ?? "");
    const row = pad(list, listW).concat({ ch: "│", st: ST_DIM, src: -1 }, fit(right, previewW));
    lines.push(paint(row, color));
  }

  lines.push(paint(footerCells(state, cols), color));
  return lines;
}

// ---------------------------------------------------------------------------
// Terminal I/O (thin, not unit tested)
// ---------------------------------------------------------------------------

const ENTER_ALT = "\x1b[?1049h\x1b[?25l";
const LEAVE_ALT = "\x1b[0m\x1b[?25h\x1b[?1049l";

/** Raw-mode, alternate-screen terminal on process.stdin / process.stdout. */
export class Terminal {
  private started = false;
  private stopped = false;
  private readonly input: NodeJS.ReadStream;
  private readonly output: NodeJS.WriteStream;
  private readonly listeners: Array<() => void> = [];

  constructor(input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stdout) {
    this.input = input;
    this.output = output;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    process.on("exit", this.onExit);
    // Monitor listeners run before Node's default crash handling without changing it,
    // so the error is still printed (on the normal screen) and the process still exits.
    process.on("uncaughtExceptionMonitor", this.onExit);
    process.on("SIGTERM", this.onSignal);
    process.on("SIGHUP", this.onSignal);
    if (this.input.isTTY) this.input.setRawMode(true);
    this.input.setEncoding("utf8");
    this.input.resume();
    this.output.write(ENTER_ALT);
  }

  /** Restores the terminal. Safe to call more than once and from exit handlers. */
  stop(): void {
    if (!this.started || this.stopped) return;
    this.stopped = true;
    this.writeNow(LEAVE_ALT);
    try {
      if (this.input.isTTY) this.input.setRawMode(false);
    } catch {
      // stdin may already be closed
    }
    try {
      this.input.pause();
    } catch {
      // ignore
    }
    for (const off of this.listeners.splice(0)) off();
    process.off("exit", this.onExit);
    process.off("uncaughtExceptionMonitor", this.onExit);
    process.off("SIGTERM", this.onSignal);
    process.off("SIGHUP", this.onSignal);
  }

  size(): Size {
    return { cols: this.output.columns || 80, rows: this.output.rows || 24 };
  }

  onKeys(handler: (keys: KeyEvent[]) => void): void {
    const reader = new KeyReader(handler);
    const listener = (chunk: string | Buffer): void => {
      reader.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    };
    this.input.on("data", listener);
    this.listeners.push(() => {
      this.input.off("data", listener);
      reader.dispose();
    });
  }

  onResize(handler: (size: Size) => void): void {
    const listener = (): void => handler(this.size());
    this.output.on("resize", listener);
    this.listeners.push(() => this.output.off("resize", listener));
  }

  /**
   * Repaints in one write: each line at an absolute row, erase-to-end-of-line only when the
   * line is shorter than the screen (erasing after a full-width line would clear its last
   * column), rows below the frame cleared, then the cursor placed at the end of the prompt.
   * `cursorCol` (0-based, see promptCursor) overrides the guess made from line 0.
   */
  draw(lines: string[], cursorCol?: number): void {
    if (!this.started || this.stopped) return;
    this.output.write(frameSequence(lines, this.size(), cursorCol));
  }

  private writeNow(s: string): void {
    try {
      const fd = (this.output as { fd?: unknown }).fd;
      if (typeof fd === "number") writeSync(fd, s);
      else this.output.write(s);
    } catch {
      try {
        this.output.write(s);
      } catch {
        // nothing left to do
      }
    }
  }

  private readonly onExit = (): void => this.stop();

  private readonly onSignal = (signal: NodeJS.Signals): void => {
    this.stop();
    process.exit(signal === "SIGHUP" ? 129 : 143);
  };
}

/**
 * The bytes `Terminal.draw` writes for a frame. Rows below the frame are cleared only when the
 * frame is shorter than the screen: on a full frame the cursor move past the last row is clamped
 * to that row, and the clear would erase it (the footer).
 */
export function frameSequence(lines: readonly string[], size: Size, cursorCol?: number): string {
  const { cols, rows } = size;
  let out = "\x1b[?2026h\x1b[?25l"; // synchronized update (ignored where unsupported)
  lines.forEach((line, i) => {
    out += `\x1b[${i + 1};1H${line}\x1b[0m`;
    if (visibleWidth(line) < cols) out += "\x1b[K";
  });
  if (lines.length < rows) out += `\x1b[${lines.length + 1};1H\x1b[J`;
  const col = cursorCol ?? guessPromptEnd(lines[0] ?? "");
  out += `\x1b[1;${Math.max(1, Math.min(cols, col + 1))}H\x1b[?25h\x1b[?2026l`;
  return out;
}

/** Column after the prompt text in a rendered prompt row, ignoring the `[scope]` tag at the right. */
function guessPromptEnd(line: string): number {
  let text = stripAnsi(line).trimEnd();
  const tag = text.lastIndexOf(" [");
  if (tag >= 0 && text.endsWith("]")) text = text.slice(0, tag).trimEnd();
  if (text === ">") return 2;
  return visibleWidth(text);
}
