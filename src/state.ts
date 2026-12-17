// Picker state: a pure reducer over key events. No I/O.
//
// Two modes. Normal: single keys move, change scope, open and quit (vim style). Filter: typed
// text edits the query. Rows come from tree.ts; `selected` indexes them and always points at a
// selectable row when there is one (section headers are skipped).
import { nextScope, parseQuery } from "./query.js";
import { buildRows, type Row } from "./tree.js";
import { clampOffset, listRows, previewShown, previewWanted, type KeyEvent, type Mode, type PreviewMode, type Size, type ViewState } from "./tui.js";
import { SCOPES, type Item, type Scope } from "./types.js";

export type { Mode, PreviewMode } from "./tui.js";

export interface Preview {
  title: string;
  lines: string[];
}

export interface PickerState {
  readonly items: readonly Item[];
  /** Raw prompt text, scope prefix included. */
  readonly query: string;
  /** Scope chosen with a scope key or Tab / shift-Tab. */
  readonly tabScope: Scope;
  readonly mode: Mode;
  /** Rows for the effective scope and query. */
  readonly rows: readonly Row[];
  readonly selected: number;
  readonly offset: number;
  readonly message: string | null;
  /** Preview text for the selection; null when none is loaded or none is shown. */
  readonly preview: Preview | null;
  /** Preview toggle (`v`, Ctrl+O); see `PreviewMode` in tui.ts. */
  readonly previewMode: PreviewMode;
  /** False when the preview is turned off in the config: the toggle does nothing. */
  readonly previewAllowed: boolean;
}

export type Effect = { type: "none" } | { type: "cancel" } | { type: "accept"; item: Item };

const NONE: Effect = { type: "none" };

/** Scope keys in normal mode (`0` = all; `d` = directory, i.e. project). */
const SCOPE_KEYS: Readonly<Record<string, Scope>> = {
  "0": "all",
  s: "session",
  w: "workspace",
  t: "tab",
  p: "pane",
  a: "agent",
  d: "project",
  c: "claude",
};

/** Identity of an item across reloads. */
function identity(item: Item): string {
  return `${item.kind}\u0000${item.id}`;
}

/** `value` as a Scope, or null when it is not one. */
export function parseScope(value: string | undefined): Scope | null {
  return value !== undefined && (SCOPES as readonly string[]).includes(value) ? (value as Scope) : null;
}

/** `value` as a Mode, or null when it is not one. */
export function parseMode(value: string | undefined): Mode | null {
  return value === "normal" || value === "filter" ? value : null;
}

/** A scope prefix typed in the query wins over the chosen scope while it is present. */
export function effectiveScope(state: Pick<PickerState, "query" | "tabScope">): Scope {
  return parseQuery(state.query).scope ?? state.tabScope;
}

/** First warning, with `+N` when there are more; null when there are none. */
export function warningMessage(warnings: readonly string[]): string | null {
  const first = warnings[0];
  if (first === undefined) return null;
  return warnings.length > 1 ? `${first} +${warnings.length - 1}` : first;
}

function compute(items: readonly Item[], query: string, tabScope: Scope): { rows: Row[]; best: number } {
  const parsed = parseQuery(query);
  return buildRows(items, { scope: parsed.scope ?? tabScope, query: parsed.query });
}

/** Whether a preview takes room on screen at this size (wanted by the toggle and loaded). */
function shows(state: Pick<PickerState, "preview" | "previewMode">, size: Size | undefined): boolean {
  return size !== undefined && previewShown(state, size.cols);
}

function visible(state: Pick<PickerState, "preview" | "previewMode">, size: Size): number {
  return listRows(size, shows(state, size));
}

/** Offset that shows `sel`, and the section header right above it when `sel` is the first row in view. */
function offsetFor(rows: readonly Row[], sel: number, offset: number, size: Size | undefined, hasPreview: boolean): number {
  if (size === undefined) return Math.max(0, Math.min(offset, sel));
  const n = listRows(size, hasPreview);
  let off = clampOffset(sel, offset, n, rows.length);
  if (off === sel && sel > 0 && n >= 2 && rows[sel - 1]?.item === null) off = sel - 1;
  return off;
}

export function initState(
  opts: { items?: readonly Item[]; scope?: Scope; query?: string; message?: string | null; mode?: Mode; preview?: boolean } = {},
): PickerState {
  const items = opts.items ?? [];
  const query = opts.query ?? "";
  const tabScope = opts.scope ?? "all";
  const { rows, best } = compute(items, query, tabScope);
  return {
    items,
    query,
    tabScope,
    mode: opts.mode ?? "normal",
    rows,
    selected: Math.max(0, best),
    offset: 0,
    message: opts.message ?? null,
    preview: null,
    previewMode: opts.preview === false ? "hidden" : "auto",
    previewAllowed: opts.preview !== false,
  };
}

/** New query and/or scope: recompute rows, select the best match (or the first selectable row). */
function refilter(state: PickerState, query: string, tabScope: Scope, size?: Size): PickerState {
  const { rows, best } = compute(state.items, query, tabScope);
  const selected = Math.max(0, best);
  return { ...state, query, tabScope, rows, selected, offset: offsetFor(rows, selected, 0, size, shows(state, size)) };
}

function select(state: PickerState, selected: number, size: Size): PickerState {
  const count = state.rows.length;
  if (count === 0) return { ...state, selected: 0, offset: 0 };
  const sel = Math.min(count - 1, Math.max(0, selected));
  return { ...state, selected: sel, offset: offsetFor(state.rows, sel, state.offset, size, shows(state, size)) };
}

function isSelectable(rows: readonly Row[], i: number): boolean {
  return rows[i]?.selectable === true;
}

/** Next selectable row from `from` in `dir`, wrapping around; `from` itself when there is none. */
function stepWrap(rows: readonly Row[], from: number, dir: 1 | -1): number {
  const n = rows.length;
  for (let k = 1; k <= n; k++) {
    const i = (((from + dir * k) % n) + n) % n;
    if (isSelectable(rows, i)) return i;
  }
  return from;
}

/** The selectable row nearest to `target` (clamped), looking in `dir` first; -1 when none. */
function nearestSelectable(rows: readonly Row[], target: number, dir: 1 | -1): number {
  const n = rows.length;
  const t = Math.min(n - 1, Math.max(0, target));
  for (let i = t; i >= 0 && i < n; i += dir) if (isSelectable(rows, i)) return i;
  for (let i = t; i >= 0 && i < n; i -= dir) if (isSelectable(rows, i)) return i;
  return -1;
}

function dropLastCodePoint(s: string): string {
  const cps = Array.from(s);
  cps.pop();
  return cps.join("");
}

/** Readline `unix-word-rubout`: trailing whitespace, then the word before it. */
function dropLastWord(s: string): string {
  return s.replace(/\S*\s*$/u, "");
}

export function selectedItem(state: PickerState): Item | undefined {
  const row = state.rows[state.selected];
  return row?.selectable ? (row.item ?? undefined) : undefined;
}

type Step = { state: PickerState; effect: Effect };

function same(s: PickerState): Step {
  return { state: s, effect: NONE };
}

/** Movement shared by both modes; null when `event` is not a movement key. */
function move(state: PickerState, event: KeyEvent, size: Size): PickerState | null {
  const rows = state.rows;
  const n = rows.length;
  const page = Math.max(1, visible(state, size));
  const to = (i: number): PickerState => (i < 0 ? state : select(state, i, size));
  switch (event.type) {
    case "up":
    case "ctrl-p":
      return n === 0 ? state : to(stepWrap(rows, state.selected, -1));
    case "down":
    case "ctrl-n":
      return n === 0 ? state : to(stepWrap(rows, state.selected, 1));
    case "pageup":
      return n === 0 ? state : to(nearestSelectable(rows, state.selected - page, -1));
    case "pagedown":
      return n === 0 ? state : to(nearestSelectable(rows, state.selected + page, 1));
    default:
      return null;
  }
}

function first(state: PickerState, size: Size): PickerState {
  const i = nearestSelectable(state.rows, 0, 1);
  return i < 0 ? state : select(state, i, size);
}

function last(state: PickerState, size: Size): PickerState {
  const i = nearestSelectable(state.rows, state.rows.length - 1, -1);
  return i < 0 ? state : select(state, i, size);
}

function parent(state: PickerState, size: Size): PickerState {
  const p = state.rows[state.selected]?.parent;
  if (!p) return state;
  const i = state.rows.indexOf(p);
  return i >= 0 && isSelectable(state.rows, i) ? select(state, i, size) : state;
}

function child(state: PickerState, size: Size): PickerState {
  const cur = state.rows[state.selected];
  const next = state.rows[state.selected + 1];
  return cur !== undefined && next !== undefined && next.parent === cur && next.selectable ? select(state, state.selected + 1, size) : state;
}

function accept(state: PickerState): Step {
  const item = selectedItem(state);
  return item === undefined ? same(state) : { state, effect: { type: "accept", item } };
}

/** Flips what the user sees: a visible preview is hidden, a hidden one is shown (at any width). */
function togglePreview(state: PickerState, size: Size): PickerState {
  if (!state.previewAllowed) return state;
  const next: PickerState = { ...state, previewMode: previewWanted(state.previewMode, size.cols) ? "hidden" : "shown" };
  return { ...next, offset: offsetFor(next.rows, next.selected, next.offset, size, shows(next, size)) };
}

function setScope(state: PickerState, scope: Scope, size: Size): PickerState {
  return scope === state.tabScope ? state : refilter(state, state.query, scope, size);
}

/** One printable key in normal mode. */
function normalChar(state: PickerState, c: string, size: Size): Step {
  if (Object.hasOwn(SCOPE_KEYS, c)) return same(setScope(state, SCOPE_KEYS[c] as Scope, size));
  switch (c) {
    case "j":
      return same(move(state, { type: "down" }, size) ?? state);
    case "k":
      return same(move(state, { type: "up" }, size) ?? state);
    case "h":
      return same(parent(state, size));
    case "l":
      return same(child(state, size));
    case "g":
      return same(first(state, size));
    case "G":
      return same(last(state, size));
    case "/":
      return same({ ...state, mode: "filter" });
    case "v":
      return same(togglePreview(state, size));
    case "q":
      return { state, effect: { type: "cancel" } };
    default:
      return same(state);
  }
}

function stepNormal(state: PickerState, event: KeyEvent, size: Size): Step {
  if (event.type === "char") {
    // A run of printable input (fast typing, a paste) is handled key by key; after `/` the rest is query text.
    const cps = Array.from(event.text);
    let s = state;
    for (let i = 0; i < cps.length; i++) {
      if (s.mode === "filter") return same(refilter(s, s.query + cps.slice(i).join(""), s.tabScope, size));
      const r = normalChar(s, cps[i] as string, size);
      if (r.effect.type !== "none") return r;
      s = r.state;
    }
    return same(s);
  }
  const moved = move(state, event, size);
  if (moved !== null) return same(moved);
  switch (event.type) {
    case "left":
      return same(parent(state, size));
    case "right":
      return same(child(state, size));
    case "home":
      return same(first(state, size));
    case "end":
      return same(last(state, size));
    case "tab":
      return same(refilter(state, state.query, nextScope(state.tabScope, 1), size));
    case "shift-tab":
      return same(refilter(state, state.query, nextScope(state.tabScope, -1), size));
    case "ctrl-o":
      return same(togglePreview(state, size));
    case "enter":
      return accept(state);
    case "escape":
      return state.query !== "" ? same(refilter(state, "", state.tabScope, size)) : { state, effect: { type: "cancel" } };
    case "ctrl-c":
      return { state, effect: { type: "cancel" } };
    default:
      return same(state);
  }
}

function stepFilter(state: PickerState, event: KeyEvent, size: Size): Step {
  const query = (q: string): Step => same(q === state.query ? state : refilter(state, q, state.tabScope, size));
  const moved = move(state, event, size);
  if (moved !== null) return same(moved);
  switch (event.type) {
    case "char":
      return query(state.query + event.text);
    case "backspace":
      return state.query === "" ? same({ ...state, mode: "normal" }) : query(dropLastCodePoint(state.query));
    case "ctrl-u":
      return query("");
    case "ctrl-w":
      return query(dropLastWord(state.query));
    case "tab":
      return same(refilter(state, state.query, nextScope(state.tabScope, 1), size));
    case "shift-tab":
      return same(refilter(state, state.query, nextScope(state.tabScope, -1), size));
    case "ctrl-o":
      return same(togglePreview(state, size));
    case "enter":
      return accept(state);
    case "escape":
      return same({ ...state, mode: "normal" });
    case "ctrl-c":
      return { state, effect: { type: "cancel" } };
    default:
      return same(state);
  }
}

export function step(state: PickerState, event: KeyEvent, size: Size): Step {
  return state.mode === "filter" ? stepFilter(state, event, size) : stepNormal(state, event, size);
}

/**
 * Replaces the item list (e.g. after loading). Keeps the query, scope and mode; when the
 * previously selected item is still listed it stays selected, otherwise the best match is.
 */
export function setItems(state: PickerState, items: readonly Item[], size?: Size): PickerState {
  const prev = selectedItem(state);
  const { rows, best } = compute(items, state.query, state.tabScope);
  let selected = Math.max(0, best);
  if (prev !== undefined) {
    const id = identity(prev);
    const at = rows.findIndex((r) => r.item !== null && identity(r.item) === id);
    if (at >= 0) selected = at;
  }
  return { ...state, items, rows, selected, offset: offsetFor(rows, selected, state.offset, size, shows(state, size)) };
}

/** Keeps the selection visible after a terminal resize. */
export function resize(state: PickerState, size: Size): PickerState {
  return { ...state, offset: offsetFor(state.rows, state.selected, state.offset, size, shows(state, size)) };
}

export function setMessage(state: PickerState, message: string | null): PickerState {
  return state.message === message ? state : { ...state, message };
}

/** New preview text; with `size`, the scroll offset is fitted to the list height the preview leaves. */
export function setPreview(state: PickerState, preview: Preview | null, size?: Size): PickerState {
  const next = { ...state, preview };
  if (size === undefined) return next;
  return { ...next, offset: offsetFor(next.rows, next.selected, next.offset, size, shows(next, size)) };
}

/** Whether the toggle and the width ask for a preview (the picker loads one only then). */
export function previewRequested(state: Pick<PickerState, "previewMode">, size: Size): boolean {
  return previewWanted(state.previewMode, size.cols);
}

export function toView(state: PickerState): ViewState {
  const scope = effectiveScope(state);
  return {
    query: state.query,
    mode: state.mode,
    scope,
    tree: scope === "all",
    rows: state.rows as Row[],
    selected: state.selected,
    offset: state.offset,
    previewMode: state.previewMode,
    preview: state.preview,
    message: state.message,
  };
}
