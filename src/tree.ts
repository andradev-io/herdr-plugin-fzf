// Display rows: the loaded items as a tree grouped by workspace (scope `all`) or as a flat
// list of one kind (any other scope). Pure, no I/O.
//
// Highlight invariant: a row is ranked on `rowParts(row)` and drawn from the same three
// strings (label, badge, detail), so match positions index into `rowKey(row)` and `render`
// in tui.ts maps them back with `rowOffsets`. Change both or neither.
import { partsKey, rankItems, type ItemParts } from "./fuzzy.js";
import { DETAIL_SEP, pathKey } from "./sources.js";
import type { ViewRow } from "./tui.js";
import type { Item, Scope } from "./types.js";

/** One display row. `item` is null for a section header. */
export interface Row extends ViewRow {
  /** Parent row in the tree (workspace of a tab, tab or workspace of a pane, session of another session's workspace); null at top level. */
  parent: Row | null;
}

export interface BuiltRows {
  rows: Row[];
  /** Index of the row to select first: the best-ranked match, else the first selectable row; -1 when none. */
  best: number;
}

/** Separator between label, badge and detail in the match key (same as `partsKey`). */
const GAP = "  ";

/** The ranking parts of a row: the badge, when there is one, leads the detail. */
export function rowParts(row: Pick<ViewRow, "label" | "badge" | "detail">): ItemParts {
  const badge = row.badge ?? "";
  const detail = badge !== "" && row.detail !== "" ? badge + GAP + row.detail : badge + row.detail;
  return { label: row.label, detail };
}

/** The string match positions index into: `label`, then `badge` and `detail` after two spaces each when present. */
export function rowKey(row: Pick<ViewRow, "label" | "badge" | "detail">): string {
  return partsKey(rowParts(row));
}

/** Where the badge and the detail start inside `rowKey(row)` (-1 when empty). */
export function rowOffsets(row: Pick<ViewRow, "label" | "badge" | "detail">): { badge: number; detail: number } {
  const badge = row.badge ?? "";
  const afterLabel = row.label.length + GAP.length;
  const badgeAt = badge === "" ? -1 : afterLabel;
  const detailAt = row.detail === "" ? -1 : badge === "" ? afterLabel : afterLabel + badge.length + GAP.length;
  return { badge: badgeAt, detail: detailAt };
}

function makeRow(item: Item | null, depth: number, label: string, detail: string, parent: Row | null, badge?: string): Row {
  const row: Row = { item, depth, label, detail, selectable: item !== null, dim: false, positions: [], parent };
  if (badge !== undefined && badge !== "") row.badge = badge;
  return row;
}

function header(label: string): Row {
  return makeRow(null, 0, label, "", null);
}

const sessionOf = (it: Item): string => it.target.session ?? "";
const key = (session: string, id: string | undefined): string => `${session}\u0000${id ?? ""}`;

/** The item's own id without the `<session>/` prefix that other sessions' items carry. */
function shortId(it: Item): string {
  switch (it.kind) {
    case "workspace":
      return it.target.workspace_id ?? it.id;
    case "tab":
      return it.target.tab_id ?? it.id;
    case "pane":
    case "agent":
      return it.target.pane_id ?? it.id;
    default:
      return it.id;
  }
}

function sameDir(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  return pathKey(a) === pathKey(b);
}

/** Claude detail in the tree: folder, age, branch (the full path, last in the item detail, is dropped). */
function claudeDetail(it: Item): string {
  const cwd = it.target.cwd;
  if (cwd !== undefined && cwd !== "" && it.detail.endsWith(DETAIL_SEP + cwd)) {
    return it.detail.slice(0, it.detail.length - DETAIL_SEP.length - cwd.length);
  }
  return it.detail;
}

/** Siblings with the same label get their id in front of the detail. */
function markDuplicateLabels(siblings: Row[]): void {
  const counts = new Map<string, number>();
  for (const r of siblings) counts.set(r.label, (counts.get(r.label) ?? 0) + 1);
  for (const r of siblings) {
    if ((counts.get(r.label) ?? 0) < 2 || r.item === null) continue;
    const id = shortId(r.item);
    r.detail = r.detail === "" ? id : id + DETAIL_SEP + r.detail;
  }
}

/** The whole tree for scope `all`. `hide` drops the redundant tab and pane rows. */
function treeRows(items: readonly Item[], hide: boolean): Row[] {
  const tabsByWs = new Map<string, Item[]>();
  const panesByTab = new Map<string, Item[]>();
  const agentByPane = new Map<string, Item>();
  const push = (m: Map<string, Item[]>, k: string, it: Item): void => {
    const list = m.get(k);
    if (list) list.push(it);
    else m.set(k, [it]);
  };
  for (const it of items) {
    // Items without the parent id they need are not attached anywhere: they are listed flat below.
    if (it.kind === "tab" && it.target.workspace_id) push(tabsByWs, key(sessionOf(it), it.target.workspace_id), it);
    else if (it.kind === "pane" && it.target.tab_id) push(panesByTab, key(sessionOf(it), it.target.tab_id), it);
    else if (it.kind === "agent" && it.target.pane_id) {
      const k = key(sessionOf(it), it.target.pane_id);
      if (!agentByPane.has(k)) agentByPane.set(k, it);
    }
  }
  const placed = new Set<Item>();

  const badgeOf = (pane: Item): string | undefined => {
    const agent = agentByPane.get(key(sessionOf(pane), pane.target.pane_id));
    if (agent === undefined) return undefined;
    placed.add(agent);
    const name = agent.target.agent_badge ?? agent.label;
    const status = agent.target.agent_status;
    return status ? `${name} ${status}` : name;
  };

  /** Rows of one workspace and everything under it, appended to `out`. */
  const workspace = (w: Item, depth: number, parent: Row | null, out: Row[]): Row => {
    placed.add(w);
    const s = sessionOf(w);
    const tabs = tabsByWs.get(key(s, w.target.workspace_id)) ?? [];
    const wsCwd = w.target.cwd;
    const detail = [tabs.length > 1 ? `${tabs.length} tabs` : undefined, wsCwd].filter((x): x is string => !!x).join(DETAIL_SEP);
    const wRow = makeRow(w, depth, w.label, detail, parent);
    out.push(wRow);

    const panesUnder = (tab: Item, d: number, p: Row): void => {
      const panes = panesByTab.get(key(s, tab.target.tab_id)) ?? [];
      const siblings: Row[] = [];
      for (const pane of panes) {
        placed.add(pane);
        const badge = badgeOf(pane);
        if (hide && panes.length === 1 && badge === undefined) continue;
        const cwd = pane.target.cwd;
        const paneDetail = cwd !== undefined && cwd !== "" && !sameDir(cwd, wsCwd) ? cwd : "";
        const r = makeRow(pane, d, pane.label, paneDetail, p, badge);
        siblings.push(r);
        out.push(r);
      }
      markDuplicateLabels(siblings);
    };

    if (hide && tabs.length === 1) {
      const only = tabs[0] as Item;
      placed.add(only);
      panesUnder(only, depth + 1, wRow);
    } else {
      const tabRows: Row[] = [];
      for (const t of tabs) {
        placed.add(t);
        // A tab named only by its number reads "tab 1": the word is part of the label, so it is ranked and drawn alike.
        const label = /^\d+$/.test(t.label.trim()) ? `tab ${t.label.trim()}` : t.label;
        const tRow = makeRow(t, depth + 1, label, "", wRow);
        tabRows.push(tRow);
        out.push(tRow);
        panesUnder(t, depth + 2, tRow);
      }
      markDuplicateLabels(tabRows);
    }
    return wRow;
  };

  const workspacesOf = (session: string): Item[] => items.filter((i) => i.kind === "workspace" && sessionOf(i) === session);

  // 1. The current session's workspaces.
  const out: Row[] = [];
  const top: Row[] = [];
  for (const w of workspacesOf("")) top.push(workspace(w, 0, null, out));
  markDuplicateLabels(top);

  // 2. Sessions, with the workspaces of other running sessions nested under them.
  const sessions = items.filter((i) => i.kind === "session");
  const sessionBlock: Row[] = [];
  for (const sItem of sessions) {
    placed.add(sItem);
    const sRow = makeRow(sItem, 1, sItem.label, sItem.detail, null);
    sessionBlock.push(sRow);
    if (sItem.target.current === "true") continue;
    const nested: Row[] = [];
    for (const w of workspacesOf(sItem.id)) nested.push(workspace(w, 2, sRow, sessionBlock));
    markDuplicateLabels(nested);
  }

  // Anything the tree could not place (an orphan tab, pane or agent, a workspace of an unlisted
  // session) is still listed, flat, after the current session's tree.
  for (const it of items) {
    if (placed.has(it) || it.kind === "project" || it.kind === "claude" || it.kind === "session") continue;
    out.push(makeRow(it, 0, it.label, it.detail, null));
  }

  if (sessionBlock.length > 0) out.push(header("Sessions"), ...sessionBlock);

  // 3. Projects, 4. saved Claude conversations.
  const projects = items.filter((i) => i.kind === "project");
  if (projects.length > 0) {
    out.push(header("Projects"));
    for (const p of projects) out.push(makeRow(p, 1, p.label, p.detail, null));
  }
  const claude = items.filter((i) => i.kind === "claude");
  if (claude.length > 0) {
    out.push(header("Claude"));
    for (const c of claude) out.push(makeRow(c, 1, c.label, claudeDetail(c), null));
  }
  return out;
}

function firstSelectable(rows: readonly Row[]): number {
  return rows.findIndex((r) => r.selectable);
}

/**
 * Rows to show for a scope and a query (scope prefix already removed).
 *
 * - Scope `all`, empty query: the tree with redundant rows hidden.
 * - Scope `all` with a query: the full tree (nothing hidden) ranked on each row's display text;
 *   matching rows are kept in tree order with their ancestors (non-matching ancestors dimmed)
 *   and section headers that still have rows.
 * - Other scopes: the items of that kind, flat, ranked when there is a query.
 */
export function buildRows(items: readonly Item[], opts: { scope: Scope; query: string }): BuiltRows {
  const hasQuery = opts.query.trim() !== "";

  if (opts.scope !== "all") {
    const flat = items.filter((i) => i.kind === opts.scope).map((i) => makeRow(i, 0, i.label, i.detail, null));
    if (!hasQuery) return { rows: flat, best: flat.length > 0 ? 0 : -1 };
    const ranked = rankItems(opts.query, flat, rowParts);
    const rows = ranked.map((r) => ({ ...r.item, positions: r.positions }));
    return { rows, best: rows.length > 0 ? 0 : -1 };
  }

  if (!hasQuery) {
    const rows = treeRows(items, true);
    return { rows, best: firstSelectable(rows) };
  }

  const full = treeRows(items, false);
  const ranked = rankItems(
    opts.query,
    full.filter((r) => r.selectable),
    rowParts,
  );
  const matched = new Map<Row, number[]>();
  for (const r of ranked) matched.set(r.item, r.positions);
  const keep = new Set<Row>();
  for (const r of matched.keys()) {
    for (let a: Row | null = r; a !== null && !keep.has(a); a = a.parent) keep.add(a);
  }

  const rows: Row[] = [];
  const copyOf = new Map<Row, Row>();
  let pendingHeader: Row | null = null;
  for (const r of full) {
    if (r.item === null) {
      pendingHeader = r;
      continue;
    }
    if (!keep.has(r)) continue;
    if (pendingHeader !== null) {
      rows.push({ ...pendingHeader });
      pendingHeader = null;
    }
    const positions = matched.get(r);
    const copy: Row = {
      ...r,
      parent: r.parent === null ? null : (copyOf.get(r.parent) ?? null),
      positions: positions ?? [],
      dim: positions === undefined,
    };
    copyOf.set(r, copy);
    rows.push(copy);
  }
  const top = ranked[0];
  const best = top === undefined ? -1 : rows.indexOf(copyOf.get(top.item) as Row);
  return { rows, best: best >= 0 ? best : firstSelectable(rows) };
}
