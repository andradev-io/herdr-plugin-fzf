// What Enter does for each item kind. Never throws: failures come back as { ok: false, message }.
import { HerdrError } from "./herdr.js";
import { lastSegment } from "./sources.js";
import type { Item } from "./types.js";

/** The part of the Herdr client the actions need; `Herdr` satisfies it. */
export interface ActionClient {
  focusWorkspace(workspaceId: string): Promise<void>;
  focusTab(tabId: string): Promise<void>;
  focusAgent(target: string): Promise<void>;
  focusPane(paneId: string): Promise<void>;
  createWorkspace(opts: { cwd: string; label: string }): Promise<unknown>;
  notify(text: string): Promise<void>;
  withSession(name: string): ActionClient;
}

export interface ActionResult {
  ok: boolean;
  message?: string;
}

/** The command shown for items of another session: Herdr cannot move an attached client there. */
export function attachHint(session: string): string {
  return `Run: herdr session attach ${session}`;
}

/** `code: message` for a HerdrError, the message for anything else. */
export function errorText(err: unknown): string {
  if (err instanceof HerdrError) return err.code ? `${err.code}: ${err.message}` : err.message;
  return err instanceof Error ? err.message : String(err);
}

class MissingField extends Error {}

function need(item: Item, field: string): string {
  const v = item.target[field];
  if (v === undefined || v === "") throw new MissingField(`${item.kind} item ${item.id} has no ${field}`);
  return v;
}

/** Raw-socket pane focus, falling back to the pane's tab when that fails. */
async function focusPaneOrTab(item: Item, client: ActionClient): Promise<ActionResult> {
  const paneId = need(item, "pane_id");
  const tabId = need(item, "tab_id");
  try {
    await client.focusPane(paneId);
    return { ok: true };
  } catch (err) {
    await client.focusTab(tabId);
    return { ok: true, message: `could not focus pane ${paneId} directly (${errorText(err)}); focused its tab ${tabId}` };
  }
}

/** Item of another running session: set that session's focus with CLI-only calls, then show the attach command. */
async function otherSession(item: Item, session: string, client: ActionClient): Promise<ActionResult> {
  const remote = client.withSession(session);
  switch (item.kind) {
    case "workspace":
      await remote.focusWorkspace(need(item, "workspace_id"));
      break;
    case "tab":
    case "pane": // the raw socket of another session is not available
      await remote.focusTab(need(item, "tab_id"));
      break;
    case "agent":
      try {
        await remote.focusAgent(need(item, "agent"));
      } catch (err) {
        if (err instanceof MissingField) throw err;
        await remote.focusTab(need(item, "tab_id"));
      }
      break;
    case "project":
      await remote.focusWorkspace(need(item, "workspace_id"));
      break;
    case "session":
      break;
  }
  const hint = attachHint(session);
  await client.notify(hint);
  return { ok: true, message: hint };
}

async function act(item: Item, client: ActionClient): Promise<ActionResult> {
  if (item.kind === "session") {
    const name = need(item, "session");
    if (item.target.current === "true") return { ok: true, message: `already in session ${name}` };
    const hint = attachHint(name);
    await client.notify(hint);
    return { ok: true, message: hint };
  }

  const session = item.target.session;
  if (session !== undefined && session !== "") return otherSession(item, session, client);

  switch (item.kind) {
    case "workspace":
      await client.focusWorkspace(need(item, "workspace_id"));
      return { ok: true };
    case "tab":
      await client.focusTab(need(item, "tab_id"));
      return { ok: true };
    case "pane":
      return focusPaneOrTab(item, client);
    case "agent":
      try {
        await client.focusAgent(need(item, "agent"));
        return { ok: true };
      } catch (err) {
        if (err instanceof MissingField) throw err;
        return focusPaneOrTab(item, client);
      }
    case "project": {
      const ws = item.target.workspace_id;
      if (ws !== undefined && ws !== "") {
        await client.focusWorkspace(ws);
        return { ok: true };
      }
      const dir = need(item, "path");
      await client.createWorkspace({ cwd: dir, label: lastSegment(dir) });
      return { ok: true };
    }
  }
}

export async function runAction(item: Item, client: ActionClient): Promise<ActionResult> {
  try {
    return await act(item, client);
  } catch (err) {
    return { ok: false, message: errorText(err) };
  }
}
