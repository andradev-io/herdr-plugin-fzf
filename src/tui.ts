// Terminal UI: pure key parsing and frame rendering, plus a thin raw-mode Terminal wrapper.
//
// Width model: every code point counts as one column. Control characters and ANSI
// sequences are stripped from item text and preview lines, tabs expand to spaces
// (tab stops every 8 columns). East Asian wide characters and emoji take two columns
// in a real terminal, so rows that contain them may misalign; there is deliberately no
// width table here.

import { writeSync } from "node:fs";
import { rowOffsets } from "./tree.js";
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
  | "ctrl-o"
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
  0x0f: "ctrl-o",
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

export type Mode = "normal" | "filter";

/**
 * Preview toggle. "auto": the right-hand column when the screen is wide enough, nothing below
 * that. "shown": a preview at any width (right column when wide, else the lower half of the list
 * area). "hidden": no preview at any width.
 */
export type PreviewMode = "auto" | "shown" | "hidden";

/** One list row as `render` draws it. `item` is null for a section header. */
export interface ViewRow {
  item: Item | null;
  /** Indent level: two columns per level. */
  depth: number;
  label: string;
  detail: string;
  /** Extra text drawn after the label (a pane's agent and its status). */
  badge?: string;
  selectable: boolean;
  /** Shown only as the ancestor of a match: drawn dimmed. */
  dim: boolean;
  /** Indexes (JS string indexes) into `rowKey(row)` from tree.ts: label, badge, detail joined by two spaces. */
  positions: number[];
}

export interface ViewState {
  query: string;
  mode: Mode;
  /** Effective scope: the one highlighted in the scope bar. */
  scope: Scope;
  /** Tree layout (scope `all`): no kind tag column. */
  tree: boolean;
  rows: ViewRow[];
  selected: number;
  offset: number;
  /** Preview toggle; whether a preview is drawn also depends on the width, see `previewWanted`. */
  previewMode: PreviewMode;
  /** Preview text, or null when none is loaded (nothing is drawn for it then). */
  preview: { title: string; lines: string[] } | null;
  message: string | null;
}

export interface Size {
  cols: number;
  rows: number;
}

/**
 * Minimum columns for the side-by-side preview (and for the automatic preview).
 * Herdr keeps one column of a pane for itself and two more for a popup border, so a popup
 * filling a 100-column terminal gives the picker 97 columns: 96 keeps the preview there.
 */
export const PREVIEW_MIN_COLS = 96;
/** Minimum rows for the footer. */
export const FOOTER_MIN_ROWS = 14;
/** Minimum rows for the scope bar. */
export const SCOPE_MIN_ROWS = 10;
/** Minimum rows for the blank row between the scope bar and the list. */
export const GAP_MIN_ROWS = 20;

/** Whether the toggle asks for a preview at this width. */
export function previewWanted(mode: PreviewMode, cols: number): boolean {
  if (mode === "hidden") return false;
  if (mode === "shown") return true;
  return Math.floor(cols) >= PREVIEW_MIN_COLS;
}

export interface Layout {
  scopeBar: boolean;
  /** Blank row between the scope bar and the list. */
  gap: boolean;
  footer: boolean;
  /** Rows between the chrome: the list plus a bottom preview. */
  body: number;
  /** Rows of the list. */
  list: number;
  /** Where the preview goes, or null when there is none or it does not fit. */
  preview: "right" | "bottom" | null;
  /** Rows of preview text below its title (the title row or the rule line). */
  previewLines: number;
}

/**
 * Screen layout, top to bottom: prompt, scope bar (`rows >= 10`), a blank row (`rows >= 20`),
 * the body, footer (`rows >= 14`). The prompt and at least one body row remain when `rows >= 2`.
 * With `showPreview`: a right-hand column when `cols >= 96`, else the lower half of the body
 * under a rule line, when that half has room for the rule and one line of text.
 */
export function layout(size: Size, showPreview: boolean): Layout {
  const rows = Math.max(0, Math.floor(size.rows) || 0);
  const cols = Math.max(0, Math.floor(size.cols) || 0);
  if (rows <= 1) return { scopeBar: false, gap: false, footer: false, body: 0, list: 0, preview: null, previewLines: 0 };
  const scopeBar = rows >= SCOPE_MIN_ROWS;
  const gap = rows >= GAP_MIN_ROWS;
  const footer = rows >= FOOTER_MIN_ROWS;
  const body = rows - 1 - Number(scopeBar) - Number(gap) - Number(footer);
  const base = { scopeBar, gap, footer, body };
  if (!showPreview) return { ...base, list: body, preview: null, previewLines: 0 };
  if (cols >= PREVIEW_MIN_COLS) return { ...base, list: body, preview: "right", previewLines: Math.max(0, body - 1) };
  const h = Math.floor(body / 2);
  if (h >= 2) return { ...base, list: body - h, preview: "bottom", previewLines: h - 1 };
  return { ...base, list: body, preview: null, previewLines: 0 };
}

/** Whether a preview is drawn for this view at this width (wanted by the toggle and loaded). */
export function previewShown(view: Pick<ViewState, "previewMode" | "preview">, cols: number): boolean {
  return view.preview !== null && previewWanted(view.previewMode, cols);
}

/** Number of list rows that fit. */
export function listRows(size: Size, hasPreview = false): number {
  return layout(size, hasPreview).list;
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

/** Scope bar entries: key and word, in SCOPES order. */
const SCOPE_BAR: ReadonlyArray<{ scope: Scope; key: string; word: string }> = [
  { scope: "all", key: "0", word: "all" },
  { scope: "session", key: "s", word: "sessions" },
  { scope: "workspace", key: "w", word: "workspaces" },
  { scope: "tab", key: "t", word: "tabs" },
  { scope: "pane", key: "p", word: "panes" },
  { scope: "agent", key: "a", word: "agents" },
  { scope: "project", key: "d", word: "projects" },
  { scope: "claude", key: "c", word: "claude" },
];

/** Key hints per mode, in priority order; the footer drops them from the end when space is short. */
const HINTS: Readonly<Record<Mode, readonly string[]>> = {
  normal: ["j/k move", "/ filter", "enter open", "v preview", "q quit"],
  filter: ["↑↓ move", "esc normal", "enter open", "tab scope", "ctrl-o preview"],
};

const NORMAL_HINT = "/ to filter";

/** Cells of `s` (sanitised) whose `src` indexes are shifted by `at`, the start of `s` in the row key. */
function keyCells(s: string, at: number, st: number, matched: ReadonlySet<number>): Cell[] {
  const cells = textCells(s, st);
  for (const cell of cells) {
    cell.src += at;
    if (matched.has(cell.src)) cell.st |= ST_MATCH;
  }
  return cells;
}

/** 1-based position of the selection among the selectable rows, and their count. */
function selectionCount(state: ViewState, selected: number): { pos: number; count: number } {
  let pos = 0;
  let count = 0;
  state.rows.forEach((r, i) => {
    if (!r.selectable) return;
    count++;
    if (i === selected) pos = count;
  });
  return { pos, count };
}

function promptLayout(state: ViewState, cols: number): { cells: Cell[]; cursor: number | null } {
  const count = state.rows.length;
  const { pos, count: total } = selectionCount(state, count > 0 ? clamp(state.selected, 0, count - 1) : -1);
  const tag = plainCells(`${pos}/${total}`, ST_DIM);
  const tagW = tag.length + 1;
  const showTag = cols - tagW >= 3;
  const area = showTag ? cols - tagW : cols;

  let left: Cell[];
  let cursor: number | null = null;
  if (state.mode === "normal") {
    left = fit(state.query === "" ? plainCells(NORMAL_HINT, ST_DIM) : textCells(state.query, ST_DIM), area);
  } else {
    const sign = plainCells(">", ST_ACCENT | ST_BOLD).concat(plainCells(" "));
    const query = textCells(state.query);
    const avail = area - sign.length;
    if (avail <= 0) left = sign.slice(0, Math.max(0, area));
    else if (query.length <= avail) left = sign.concat(query);
    else left = sign.concat(plainCells("…"), query.slice(query.length - (avail - 1))); // show the tail being typed
    cursor = Math.max(0, Math.min(left.length, cols - 1));
  }
  if (!showTag) return { cells: left, cursor };
  return { cells: pad(left, area).concat(plainCells(" "), tag), cursor };
}

/** 0-based column where the terminal cursor belongs (the end of the query), or null to hide it (normal mode). */
export function promptCursor(state: ViewState, size: Size): number | null {
  return promptLayout(state, Math.max(0, Math.floor(size.cols))).cursor;
}

function scopeEntry(e: { key: string; word: string }, active: boolean, color: boolean): Cell[] {
  const text = `${e.key} ${e.word}`;
  if (!active) return plainCells(text).map((c, i) => (i === 0 ? { ...c, st: ST_ACCENT } : c));
  if (color) return plainCells(text, ST_SEL | ST_BOLD);
  return plainCells(`[${text}]`, ST_BOLD);
}

/**
 * Every scope with its key and word, two spaces apart; when that does not fit, one space apart
 * (the coloured keys still separate the entries); when that does not fit either, one line naming
 * the active scope.
 */
function scopeBarCells(scope: Scope, cols: number, color: boolean): Cell[] {
  for (const gap of ["  ", " "]) {
    let bar: Cell[] = [];
    SCOPE_BAR.forEach((e, i) => {
      if (i > 0) bar = bar.concat(plainCells(gap));
      bar = bar.concat(scopeEntry(e, e.scope === scope, color));
    });
    if (bar.length <= cols) return bar;
  }
  const word = SCOPE_BAR.find((e) => e.scope === scope)?.word ?? scope;
  const short = plainCells("scope: ", ST_DIM).concat(plainCells(word, ST_ACCENT | ST_BOLD), plainCells("  ·  tab to change", ST_DIM));
  return fit(short, cols);
}

function headerCells(row: ViewRow, width: number): Cell[] {
  const indent = plainCells(" " + "  ".repeat(Math.max(0, row.depth)));
  return fit(indent.concat(textCells(row.label, ST_DIM | ST_BOLD)), width);
}

/**
 * One list row: marker, indent, (kind tag), label, then badge and detail after two spaces each.
 * When the row is too wide the tail (detail first, then the badge) is cut with `…`; the label is
 * cut only when it alone does not fit.
 */
function rowCells(row: ViewRow, selected: boolean, width: number, color: boolean, tree: boolean): Cell[] {
  if (row.item === null) return headerCells(row, width);
  const sel = selected ? ST_SEL : 0;
  const base = row.dim ? ST_DIM : 0;
  const matched = new Set(row.positions);
  const offsets = rowOffsets(row);

  let label = keyCells(row.label, 0, base, matched);
  let badge = row.badge ? keyCells(row.badge, offsets.badge, ST_ACCENT | base, matched) : [];
  let detail = row.detail ? keyCells(row.detail, offsets.detail, ST_DIM, matched) : [];
  if (!color) {
    label = bracketMatches(label);
    badge = bracketMatches(badge);
    detail = bracketMatches(detail);
  }

  let prefix: Cell[] = [{ ch: selected ? "▌" : " ", st: ST_ACCENT, src: -1 }];
  prefix = prefix.concat(plainCells("  ".repeat(Math.max(0, row.depth))));
  if (!tree) prefix = prefix.concat(plainCells(KIND_TAGS[row.item.kind] ?? "???", ST_ACCENT), plainCells(" "));

  let cells: Cell[];
  const rest = width - prefix.length - label.length;
  if (rest < 0) {
    cells = fit(prefix.concat(label), width);
  } else {
    let tail: Cell[] = [];
    if (badge.length > 0) tail = tail.concat(plainCells("  "), badge);
    if (detail.length > 0) tail = tail.concat(plainCells("  "), detail);
    if (tail.length > rest) tail = rest >= 3 ? fit(tail, rest) : [];
    cells = prefix.concat(label, tail);
  }
  for (const cell of cells) cell.st |= sel;
  return selected && color ? pad(cells, width, sel) : cells;
}

function footerCells(state: ViewState, cols: number): Cell[] {
  const left = state.message ? textCells(state.message, ST_BOLD) : [];
  const hints = HINTS[state.mode];
  for (let k = hints.length; k > 0; k--) {
    const text = plainCells((left.length > 0 ? "  " : "") + hints.slice(0, k).join("  "), ST_DIM);
    if (left.length + text.length <= cols) return left.concat(text);
  }
  return fit(left, cols);
}

/** The line above the bottom preview: `─ title ─────…` across the screen. */
function separatorCells(title: string, cols: number): Cell[] {
  const text = textCells(title, ST_BOLD);
  const head = text.length === 0 ? [] : plainCells("─ ", ST_DIM).concat(text, plainCells(" ", ST_DIM));
  return fit(head.concat(plainCells("─".repeat(Math.max(0, cols - head.length)), ST_DIM)), cols);
}

/**
 * The row index drawn on each list line (null: a blank line). When every row fits, including one
 * blank line before each section header that is not the first row, those blank lines are added;
 * otherwise the rows from the scroll offset, with no blank lines.
 */
function listLines(state: ViewState, selected: number, height: number): Array<number | null> {
  const count = state.rows.length;
  const lines: Array<number | null> = [];
  const blanks = state.rows.reduce((n, r, i) => (i > 0 && r.item === null ? n + 1 : n), 0);
  if (count > 0 && count + blanks <= height) {
    state.rows.forEach((r, i) => {
      if (i > 0 && r.item === null) lines.push(null);
      lines.push(i);
    });
    return lines;
  }
  const offset = clampOffset(selected, state.offset, height, count);
  for (let r = 0; r < height && offset + r < count; r++) lines.push(offset + r);
  return lines;
}

/**
 * Renders a full frame: exactly `size.rows` strings, each at most `size.cols` visible columns.
 * Rows follow `layout`: prompt (selection count at the right), scope bar, a blank row, the list
 * with the preview at the right (`cols >= 96`) or in the lower half (toggled on below that), the
 * footer with key hints. With `color: false` no escape sequence is emitted: the selected row keeps
 * its `▌` marker, the active scope is wrapped in `[` `]` and matched runs too.
 */
export function render(state: ViewState, size: Size, opts?: { color?: boolean }): string[] {
  const rows = Math.max(0, Math.floor(size.rows) || 0);
  const cols = Math.max(0, Math.floor(size.cols) || 0);
  const color = opts?.color ?? true;
  const lines: string[] = [];
  if (rows === 0) return lines;

  lines.push(paint(promptLayout(state, cols).cells, color));
  if (rows === 1) return lines;

  const count = state.rows.length;
  const selected = count > 0 ? clamp(state.selected, 0, count - 1) : -1;
  const lay = layout({ cols, rows }, previewShown(state, cols));
  if (lay.scopeBar) lines.push(paint(scopeBarCells(state.scope, cols, color), color));
  if (lay.gap) lines.push("");

  const side = lay.preview === "right" ? state.preview : null;
  const listW = side ? Math.floor((cols - 1) / 2) : cols;
  const previewW = side ? cols - 1 - listW : 0;
  const emptyRow = count === 0 ? Math.floor((lay.list - 1) / 2) : -1;
  const shown = listLines(state, selected, lay.list);

  for (let r = 0; r < lay.list; r++) {
    let list: Cell[] = [];
    const idx = shown[r];
    const row = idx === undefined || idx === null ? undefined : state.rows[idx];
    if (row && idx !== undefined && idx !== null) {
      list = rowCells(row, idx === selected && row.selectable, listW, color, state.tree);
    } else if (r === emptyRow) {
      const msg = "no matches";
      list = fit(plainCells(" ".repeat(Math.max(0, Math.floor((listW - msg.length) / 2))) + msg, ST_DIM), listW);
    }
    if (!side) {
      lines.push(paint(list, color));
      continue;
    }
    const right = r === 0 ? textCells(side.title, ST_BOLD) : textCells(side.lines[r - 1] ?? "");
    lines.push(paint(pad(list, listW).concat({ ch: "│", st: ST_DIM, src: -1 }, fit(right, previewW)), color));
  }

  if (lay.preview === "bottom") {
    const p = state.preview;
    lines.push(paint(separatorCells(p?.title ?? "", cols), color));
    for (let r = 0; r < lay.previewLines; r++) lines.push(paint(fit(textCells(p?.lines[r] ?? ""), cols), color));
  }

  if (lay.footer) lines.push(paint(footerCells(state, cols), color));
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
   * `cursorCol` (0-based, see promptCursor) overrides the guess made from line 0; null keeps
   * the cursor hidden.
   */
  draw(lines: string[], cursorCol?: number | null): void {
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
 * to that row, and the clear would erase it (the footer). `cursorCol` null leaves the cursor hidden.
 */
export function frameSequence(lines: readonly string[], size: Size, cursorCol?: number | null): string {
  const { cols, rows } = size;
  let out = "\x1b[?2026h\x1b[?25l"; // synchronized update (ignored where unsupported)
  lines.forEach((line, i) => {
    out += `\x1b[${i + 1};1H${line}\x1b[0m`;
    if (visibleWidth(line) < cols) out += "\x1b[K";
  });
  if (lines.length < rows) out += `\x1b[${lines.length + 1};1H\x1b[J`;
  if (cursorCol === null) return out + "\x1b[?2026l";
  const col = cursorCol ?? guessPromptEnd(lines[0] ?? "");
  out += `\x1b[1;${Math.max(1, Math.min(cols, col + 1))}H\x1b[?25h\x1b[?2026l`;
  return out;
}

/** Column after the prompt text in a rendered prompt row, ignoring the `selected/total` count at the right. */
function guessPromptEnd(line: string): number {
  const text = stripAnsi(line).trimEnd().replace(/\s+\d+\/\d+$/, "");
  if (text === ">") return 2;
  return visibleWidth(text);
}
