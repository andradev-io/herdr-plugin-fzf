// What Enter does for each item kind. Never throws: failures come back as { ok: false, message }.
import fs from "node:fs/promises";
import { isSessionId } from "./claude.js";
import type { AttachCommand } from "./config.js";
import { HerdrError } from "./herdr.js";
import { lastSegment } from "./sources.js";
import type { Item } from "./types.js";

/** The part of the Herdr client the actions need; `Herdr` satisfies it. */
export interface ActionClient {
  focusWorkspace(workspaceId: string): Promise<void>;
  focusTab(tabId: string): Promise<void>;
  focusAgent(target: string): Promise<void>;
  focusPane(paneId: string): Promise<void>;
  /** Resolves to the `workspace_created` result; `root_pane.pane_id` is read from it when needed. */
  createWorkspace(opts: { cwd: string; label: string }): Promise<unknown>;
  /** Resolves to the `tab create` result, which carries `root_pane.pane_id`. */
  createTab(opts: { workspaceId: string; cwd: string; label: string }): Promise<unknown>;
  runInPane(paneId: string, command: string): Promise<void>;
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

/** Starts a program detached; `launch.ts` `launchDetached` is the real one. Rejects when it cannot start. */
export type Launcher = (argv: readonly string[]) => Promise<void>;

/** How Enter reaches another session. Without it, runAction only shows the attach notification. */
export interface AttachOptions {
  command: AttachCommand;
  platform: NodeJS.Platform;
  /** The Herdr binary for `{herdr}`: `HERDR_BIN_PATH`, else `herdr` (what `Herdr.bin` holds). */
  herdr: string;
  launch: Launcher;
}

/**
 * Session names passed to a launched program: letters, digits, `.`, `_` and `-`, not starting
 * with `-` (it would read as an option) and not `.` or `..`.
 */
export function isSafeSessionName(name: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(name) && !name.startsWith("-") && name !== "." && name !== "..";
}

/**
 * The argv that opens a terminal tab attached to `session`, or null when nothing is launched:
 * "off", or "auto" outside Windows. "auto" on Windows uses Windows Terminal; a template has
 * `{session}` and `{herdr}` replaced inside every element. Callers check the name first.
 */
export function attachArgv(command: AttachCommand, platform: NodeJS.Platform, herdr: string, session: string): string[] | null {
  if (command === "off") return null;
  if (command === "auto") {
    return platform === "win32" ? ["wt.exe", "-w", "0", "new-tab", herdr, "session", "attach", session] : null;
  }
  return command.map((arg) => arg.replace(/\{session\}|\{herdr\}/g, (token) => (token === "{session}" ? session : herdr)));
}

type AttachPlan = { type: "notify" } | { type: "launch"; argv: string[]; launch: Launcher } | { type: "refuse"; message: string };

function planAttach(session: string, attach: AttachOptions | undefined): AttachPlan {
  const argv = attach === undefined ? null : attachArgv(attach.command, attach.platform, attach.herdr, session);
  if (attach === undefined || argv === null) return { type: "notify" };
  if (!isSafeSessionName(session)) {
    return { type: "refuse", message: `not opening a terminal tab for session name ${JSON.stringify(session.slice(0, 64))}` };
  }
  return { type: "launch", argv, launch: attach.launch };
}

/** Opens the terminal tab; when there is none to open, or it fails, shows the attach command instead. */
async function attachOrNotify(session: string, plan: AttachPlan, client: ActionClient): Promise<ActionResult> {
  if (plan.type === "refuse") return { ok: false, message: plan.message };
  if (plan.type === "launch") {
    try {
      await plan.launch(plan.argv);
      return { ok: true };
    } catch (err) {
      const message = `could not open a terminal tab (${errorText(err)}); run: herdr session attach ${session}`;
      await client.notify(message);
      return { ok: true, message };
    }
  }
  const hint = attachHint(session);
  await client.notify(hint);
  return { ok: true, message: hint };
}

/** Message for an Enter that should leave the picker open (the current session's row), else null. */
export function stayOpenMessage(item: Item): string | null {
  if (item.kind !== "session" || item.target.current !== "true") return null;
  return `already in session ${item.target.session ?? item.label}`;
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

/** `root_pane.pane_id` of a create result, if present. */
export function rootPaneId(result: unknown): string | undefined {
  if (result === null || typeof result !== "object") return undefined;
  const pane = (result as { root_pane?: unknown }).root_pane;
  if (pane === null || typeof pane !== "object") return undefined;
  const id = (pane as { pane_id?: unknown }).pane_id;
  return typeof id === "string" && id !== "" ? id : undefined;
}

/** Label of the tab a Claude session is resumed in, when its folder already has a workspace. */
export const CLAUDE_TAB_LABEL = "claude";

/** The command typed into the new pane. Only ever called with a validated UUID. */
export function resumeCommand(sessionId: string): string {
  return `claude --resume ${sessionId}`;
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resume a saved Claude Code conversation in its original folder: a new tab in the workspace
 * that already has a pane there (`target.workspace_id`), else a new workspace named after the
 * folder; then `claude --resume <id>` is typed into the new pane.
 */
async function resumeClaude(item: Item, client: ActionClient): Promise<ActionResult> {
  const id = need(item, "session_id");
  if (!isSessionId(id)) return { ok: false, message: `not a Claude session id: ${JSON.stringify(id.slice(0, 64))}` };
  const cwd = need(item, "cwd");
  if (!(await isDirectory(cwd))) return { ok: false, message: `folder no longer exists: ${cwd}` };
  const ws = item.target.workspace_id;
  const created =
    ws !== undefined && ws !== ""
      ? await client.createTab({ workspaceId: ws, cwd, label: CLAUDE_TAB_LABEL })
      : await client.createWorkspace({ cwd, label: lastSegment(cwd) });
  const pane = rootPaneId(created);
  if (pane === undefined) {
    return { ok: false, message: `Herdr returned no pane id for the new ${ws ? "tab" : "workspace"}; run there: ${resumeCommand(id)}` };
  }
  await client.runInPane(pane, resumeCommand(id));
  return { ok: true };
}

/** Item of another running session: set that session's focus with CLI-only calls, then open or show the attach. */
async function otherSession(item: Item, session: string, client: ActionClient, attach: AttachOptions | undefined): Promise<ActionResult> {
  const plan = planAttach(session, attach);
  if (plan.type === "refuse") return { ok: false, message: plan.message };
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
    case "claude": // never carries a session
      break;
  }
  return attachOrNotify(session, plan, client);
}

async function act(item: Item, client: ActionClient, attach: AttachOptions | undefined): Promise<ActionResult> {
  if (item.kind === "session") {
    const name = need(item, "session");
    if (item.target.current === "true") return { ok: true, message: `already in session ${name}` };
    return attachOrNotify(name, planAttach(name, attach), client);
  }

  const session = item.target.session;
  if (session !== undefined && session !== "") return otherSession(item, session, client, attach);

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
    case "claude":
      return resumeClaude(item, client);
  }
}

/**
 * Runs Enter for `item`. `attach` says how another session is opened (a terminal tab); without
 * it, sessions get the attach notification only.
 */
export async function runAction(item: Item, client: ActionClient, attach?: AttachOptions): Promise<ActionResult> {
  try {
    return await act(item, client, attach);
  } catch (err) {
    return { ok: false, message: errorText(err) };
  }
}
