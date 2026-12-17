// Picker state: a pure reducer over key events. No I/O.
import { partsKey, rankItems } from "./fuzzy.js";
import { nextScope, parseQuery } from "./query.js";
import { clampOffset, listRows, type KeyEvent, type Size, type ViewState } from "./tui.js";
import { SCOPES, type Item, type Scope } from "./types.js";

export interface Preview {
  title: string;
  lines: string[];
}

export interface Result {
  item: Item;
  positions: number[];
}

export interface PickerState {
  readonly items: readonly Item[];
  /** Raw prompt text, scope prefix included. */
  readonly query: string;
  /** Scope chosen with Tab / shift-Tab. */
  readonly tabScope: Scope;
  /** Ranked results for the effective scope and query. */
  readonly results: readonly Result[];
  /** Number of items in the effective scope (the footer's total). */
  readonly total: number;
  readonly selected: number;
  readonly offset: number;
  readonly message: string | null;
  readonly preview: Preview | null;
}

export type Effect = { type: "none" } | { type: "cancel" } | { type: "accept"; item: Item };

const NONE: Effect = { type: "none" };

/**
 * The fuzzy key of an item: `label`, plus two spaces and `detail` when there is one. Match
 * positions index into it and `render` in tui.ts assumes exactly this string.
 */
export function itemKey(item: Item): string {
  return partsKey(item);
}

/** Identity of an item across reloads. */
function identity(item: Item): string {
  return `${item.kind}\u0000${item.id}`;
}

/** `value` as a Scope, or null when it is not one. */
export function parseScope(value: string | undefined): Scope | null {
  return value !== undefined && (SCOPES as readonly string[]).includes(value) ? (value as Scope) : null;
}

/** A scope prefix typed in the query wins over the Tab scope while it is present. */
export function effectiveScope(state: Pick<PickerState, "query" | "tabScope">): Scope {
  return parseQuery(state.query).scope ?? state.tabScope;
}

/** First warning, with `+N` when there are more; null when there are none. */
export function warningMessage(warnings: readonly string[]): string | null {
  const first = warnings[0];
  if (first === undefined) return null;
  return warnings.length > 1 ? `${first} +${warnings.length - 1}` : first;
}

function compute(items: readonly Item[], query: string, tabScope: Scope): { results: Result[]; total: number } {
  const parsed = parseQuery(query);
  const scope = parsed.scope ?? tabScope;
  const scoped = scope === "all" ? items : items.filter((i) => i.kind === scope);
  // Names first: a term in the label outranks the same term found only in the detail.
  const ranked = rankItems(parsed.query, scoped, (i) => i);
  return { results: ranked.map((r) => ({ item: r.item, positions: r.positions })), total: scoped.length };
}

export function initState(opts: { items?: readonly Item[]; scope?: Scope; query?: string; message?: string | null } = {}): PickerState {
  const items = opts.items ?? [];
  const query = opts.query ?? "";
  const tabScope = opts.scope ?? "all";
  const { results, total } = compute(items, query, tabScope);
  return { items, query, tabScope, results, total, selected: 0, offset: 0, message: opts.message ?? null, preview: null };
}

/** New query and/or Tab scope: recompute results, selection back to the first row. */
function refilter(state: PickerState, query: string, tabScope: Scope): PickerState {
  const { results, total } = compute(state.items, query, tabScope);
  return { ...state, query, tabScope, results, total, selected: 0, offset: 0 };
}

function select(state: PickerState, selected: number, size: Size): PickerState {
  const count = state.results.length;
  if (count === 0) return { ...state, selected: 0, offset: 0 };
  const sel = Math.min(count - 1, Math.max(0, selected));
  return { ...state, selected: sel, offset: clampOffset(sel, state.offset, listRows(size), count) };
}

function wrap(i: number, count: number): number {
  return ((i % count) + count) % count;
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
  return state.results[state.selected]?.item;
}

export function step(state: PickerState, event: KeyEvent, size: Size): { state: PickerState; effect: Effect } {
  const count = state.results.length;
  const page = Math.max(1, listRows(size));
  const same = (s: PickerState): { state: PickerState; effect: Effect } => ({ state: s, effect: NONE });
  const query = (q: string): { state: PickerState; effect: Effect } =>
    same(q === state.query ? state : refilter(state, q, state.tabScope));

  switch (event.type) {
    case "char":
      return query(state.query + event.text);
    case "backspace":
      return query(dropLastCodePoint(state.query));
    case "ctrl-u":
      return query("");
    case "ctrl-w":
      return query(dropLastWord(state.query));
    case "up":
    case "ctrl-p":
      return same(count === 0 ? state : select(state, wrap(state.selected - 1, count), size));
    case "down":
    case "ctrl-n":
      return same(count === 0 ? state : select(state, wrap(state.selected + 1, count), size));
    case "pageup":
      return same(select(state, state.selected - page, size));
    case "pagedown":
      return same(select(state, state.selected + page, size));
    case "home":
      return same(select(state, 0, size));
    case "end":
      return same(select(state, count - 1, size));
    case "tab":
      return same(refilter(state, state.query, nextScope(state.tabScope, 1)));
    case "shift-tab":
      return same(refilter(state, state.query, nextScope(state.tabScope, -1)));
    case "enter": {
      const item = selectedItem(state);
      return item === undefined ? same(state) : { state, effect: { type: "accept", item } };
    }
    case "escape":
    case "ctrl-c":
      return { state, effect: { type: "cancel" } };
    default:
      return same(state);
  }
}

/**
 * Replaces the item list (e.g. after loading). Keeps the query and Tab scope; when the
 * previously selected item is still in the results it stays selected, otherwise the first row is.
 */
export function setItems(state: PickerState, items: readonly Item[], size?: Size): PickerState {
  const prev = selectedItem(state);
  const { results, total } = compute(items, state.query, state.tabScope);
  let selected = 0;
  if (prev !== undefined) {
    const id = identity(prev);
    const at = results.findIndex((r) => identity(r.item) === id);
    if (at >= 0) selected = at;
  }
  const offset =
    size === undefined ? Math.min(state.offset, selected) : clampOffset(selected, state.offset, listRows(size), results.length);
  return { ...state, items, results, total, selected, offset };
}

/** Keeps the selection visible after a terminal resize. */
export function resize(state: PickerState, size: Size): PickerState {
  return { ...state, offset: clampOffset(state.selected, state.offset, listRows(size), state.results.length) };
}

export function setMessage(state: PickerState, message: string | null): PickerState {
  return state.message === message ? state : { ...state, message };
}

export function setPreview(state: PickerState, preview: Preview | null): PickerState {
  return { ...state, preview };
}

export function toView(state: PickerState): ViewState {
  return {
    query: state.query,
    scope: effectiveScope(state),
    results: state.results.map((r) => ({ item: r.item, positions: r.positions })),
    total: state.total,
    selected: state.selected,
    offset: state.offset,
    preview: state.preview,
    message: state.message,
  };
}
