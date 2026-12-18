# Herdr API notes (live spike)

Observed on 2026-12-17, Windows 11, `herdr 0.9.5-preview.2026-12-05-47171967debc`, protocol 22, in an isolated named session `fzf-test` (since stopped and deleted). The user's sessions `default`, `another` and `repos` were not running and were not touched. Raw output is under `fixtures/herdr/`; the Windows user name and home path are replaced with `USER` and `C:\Users\USER`.

Test layout used for the fixtures:

| Id | What |
| --- | --- |
| `w1` "fzf-alpha" | `--cwd E:\repos\github\andradev-io\herdr-plugin-fzf`, tab `w1:t1` split into `w1:p1` and `w1:p2` |
| `w2` "beta proj" | `--cwd <temp>\proj-beta`, tabs `w2:t1` (`w2:p1`) and `w2:t2` "logs" (`w2:p2`) |
| agent `reviewer` | synthetic: `pane report-agent w2:p2 --source fzf-probe --agent claude --state idle`, then `agent rename w2:p2 reviewer` |

Session lifecycle used:

```sh
herdr --session fzf-test server            # headless server, stays in the foreground: run it in the background
herdr --session fzf-test status            # server: running
herdr session stop fzf-test --json         # {"session":{...,"running":false},"stopped":true}
herdr session delete fzf-test --json       # {"deleted":true,"session":{...}}
```

## General CLI behaviour

- Socket-backed commands print one JSON line on stdout and exit 0: `{"id":"cli:<group>:<cmd>","result":{"type":"<kind>", ...}}`.
- Server errors go to **stderr** as JSON and exit 1: `{"error":{"code":"pane_not_found","message":"pane w9:p9 not found"},"id":"cli:pane:get"}`. stdout is empty.
- CLI syntax errors exit 2 with plain clap text on stderr.
- `herdr session list --json` is a local command: **no envelope** (`{"sessions":[...]}`) and it needs no running server.
- `herdr pane read` prints plain text, not JSON (`fixtures/herdr/pane-read.txt`). It contains whatever the shell draws, including Nerd Font private-use glyphs.
- Installed and linked plugins are global to the user, so they run in every session. The installed `herdr-allow-once` plugin was active in `fzf-test` and put `"tokens":{"allow_once":"● on"}` on every workspace. Expect `tokens` to hold other plugins' data.

## 1. JSON shapes

Fixtures (all from `fzf-test`, pretty-printed):

| File | Command |
| --- | --- |
| `session-list.json` | `herdr session list --json` |
| `workspace-list.json` | `herdr --session fzf-test workspace list` |
| `tab-list.json` | `herdr --session fzf-test tab list` |
| `pane-list.json` | `herdr --session fzf-test pane list` |
| `agent-list.json` | `herdr --session fzf-test agent list` |
| `api-snapshot.json` | `herdr --session fzf-test api snapshot` |
| `pane-read.txt` | `herdr --session fzf-test pane read w1:p2 --source visible` |
| `plugin-env-action.json`, `plugin-env-pane-popup.json`, `plugin-env-pane-overlay.json` | `HERDR_*` env seen by a probe plugin (question 6) |

Type sketches. Field optionality follows `herdr api schema --json` (`required` lists); `?` means the field can be absent, `| null` that the schema allows null.

```ts
type AgentStatus = "idle" | "working" | "blocked" | "done" | "unknown";

interface CliOk<T> { id: string; result: T }
interface CliError { id: string; error: { code: string; message: string } } // stderr, exit 1

// herdr session list --json (no envelope)
interface SessionList { sessions: SessionEntry[] }
interface SessionEntry {
  name: string;            // "default", "another", "fzf-test", ...
  default: boolean;        // true only for "default"
  running: boolean;
  session_dir: string;     // C:\Users\USER\AppData\Roaming\herdr[\sessions\<name>]
  socket_path: string;     // <session_dir>\herdr.sock
}

interface WorkspaceInfo {
  workspace_id: string;    // "w1"
  number: number;          // 1-based sidebar order
  label: string;
  focused: boolean;        // true for exactly one workspace: the server-focused one
  pane_count: number;
  tab_count: number;
  active_tab_id: string;   // "w1:t1"
  agent_status: AgentStatus; // rollup
  tokens?: Record<string, string>; // plugin metadata tokens
  worktree?: { repo_key: string; repo_name: string; repo_root: string; checkout_path: string; is_linked_worktree: boolean } | null;
  // NOTE: no cwd field (see question 7)
}

interface TabInfo {
  tab_id: string;          // "w2:t2"
  workspace_id: string;
  number: number;          // 1-based within the workspace
  label: string;           // default label is the number as a string, e.g. "1"
  focused: boolean;        // true for exactly one tab in the whole session
  pane_count: number;
  agent_status: AgentStatus;
}

interface PaneInfo {
  pane_id: string;         // "w1:p2"
  terminal_id: string;     // "term_662d9b56c45f64"
  workspace_id: string;
  tab_id: string;
  focused: boolean;        // true for exactly one pane in the whole session
  agent_status: AgentStatus;
  revision: number;
  cwd?: string | null;     // live, follows `cd`; no trailing separator in lists
  foreground_cwd?: string | null;
  label?: string | null;   // plugin panes get their manifest title here
  title?: string | null;
  terminal_title?: string | null;
  terminal_title_stripped?: string | null;
  agent?: string | null;   // agent kind, e.g. "claude", present when an agent holds the pane
  display_agent?: string | null;
  scroll?: { offset_from_bottom: number; max_offset_from_bottom: number; viewport_rows: number } | null;
  tokens?: Record<string, string>;
  state_labels?: Record<string, string>;
  agent_session?: object | null;
  restore_error?: string | null;
}

interface AgentInfo extends Omit<PaneInfo, "label" | "scroll" | "restore_error"> {
  name?: string | null;    // unique live name, e.g. "reviewer"; absent when unnamed
  state_change_seq: number;
  completion_seq?: number | null;
  interactive_ready?: boolean;
  launch_pending?: boolean;
  screen_detection_skipped?: boolean;
}

interface Rect { x: number; y: number; width: number; height: number }
interface TabLayout {
  workspace_id: string;
  tab_id: string;
  focused_pane_id: string; // the pane that gets focus when this tab is focused
  zoomed: boolean;
  area: Rect;
  panes: { pane_id: string; focused: boolean; rect: Rect }[];
  splits: { id: string; direction: "right" | "down"; ratio: number; rect: Rect }[];
}

interface SessionSnapshot {
  version: string;
  protocol: number;
  workspaces: WorkspaceInfo[];
  tabs: TabInfo[];
  panes: PaneInfo[];
  agents: AgentInfo[];
  layouts: TabLayout[];    // one per tab
  focused_workspace_id?: string | null;
  focused_tab_id?: string | null;
  focused_pane_id?: string | null;
}

// result payloads
type WorkspaceListResult = { type: "workspace_list"; workspaces: WorkspaceInfo[] };
type TabListResult       = { type: "tab_list"; tabs: TabInfo[] };
type PaneListResult      = { type: "pane_list"; panes: PaneInfo[] };
type AgentListResult     = { type: "agent_list"; agents: AgentInfo[] };
type SnapshotResult      = { type: "session_snapshot"; snapshot: SessionSnapshot };
type WorkspaceCreated    = { type: "workspace_created"; workspace: WorkspaceInfo; tab: TabInfo; root_pane: PaneInfo };
```

Per-tab focus is `layouts[].focused_pane_id`; per-workspace focus is `workspaces[].active_tab_id`. The `focused` booleans only mark the single session-wide focus.

## 2. One call or several, and how fast

`herdr api snapshot` is enough: one call returns workspaces, tabs, panes, agents, per-tab layouts and the focused ids. Sessions are not in it; `herdr session list --json` is a second, local call.

Timings, 7 runs each from Node `spawnSync` (process spawn included), 4 workspaces/tabs/panes scale:

| Command | min ms | median ms | bytes |
| --- | --- | --- | --- |
| `herdr session list --json` | 36 | 39 | 840 |
| `herdr --session fzf-test workspace list` | 36 | 37 | 434 |
| `... tab list` | 36 | 38 | 413 |
| `... pane list` | 36 | 37 | 1584 |
| `... agent list` | 37 | 39 | 428 |
| `... api snapshot` | 37 | 38 | 3727 |
| `... pane read w1:p2 --source visible` | 37 | 39 | 327 |

Every call costs about 38 ms, almost all process start. Picker load: `session list` + `api snapshot` in parallel is about 40 ms; four list calls instead of the snapshot would cost about 150 ms sequentially.

Raw socket from Node (`net.connect`) is slower on Windows: every request took 100-103 ms (ping, `session.snapshot`, `workspace.list`), whether the line was written before connect, on connect, or with `end()`. Connect itself takes 1.5 ms, so the delay is on the server side. The server also closes the connection after one response (a second request on the same connection fails with `EPIPE`). Use the CLI for everything it covers.

## 3. Focusing

| Target | Command | Observed |
| --- | --- | --- |
| workspace | `herdr workspace focus <workspace_id>` | focuses the workspace's `active_tab_id` and that tab's `focused_pane_id` |
| tab | `herdr tab focus <tab_id>` | works across workspaces (`w2` → `tab focus w1:t1` moved to `w1`) |
| agent | `herdr agent focus <name or pane_id>` | `agent focus reviewer` → `w2:t2` / `w2:p2`; on a non-agent pane: `agent_not_found`, exit 1 |
| any pane | **raw socket only**: `{"id":"f","method":"pane.focus","params":{"pane_id":"w1:p2"}}` | works within a tab and across workspaces (`w2:p1` from `w1`); result `{"type":"pane_info","pane":{...,"focused":true}}` |

Not possible from the CLI:

- `herdr pane focus` requires `--direction` (`--pane w1:p2` alone exits 2; a positional id is rejected). With `--pane X --direction left` it moves relative to X.
- `herdr plugin pane focus <id>` only works for plugin-owned panes: `plugin_pane_not_found` for `w1:p2`.

Raw socket transport, as verified on Windows:

```ts
// HERDR_SOCKET_PATH is injected into plugin commands, e.g. C:\Users\USER\AppData\Roaming\herdr\sessions\fzf-test\herdr.sock
const path = process.platform === "win32" ? "\\\\.\\pipe\\" + socketPath : socketPath;
// net.connect(path); write one NDJSON line; read one line; the server closes the connection afterwards.
```

The Windows pipe name is `\\.\pipe\` followed by the full socket path (Herdr uses `interprocess` `GenericNamespaced` with the path string, `src/ipc.rs`). The Unix form, the socket path itself, comes from the docs and was not run here.

Pane item fallback without the raw socket: `tab focus <tab_id>` lands on that tab's `layouts[].focused_pane_id`, which is exact only when the wanted pane is already the tab's focused pane.

With a TUI client attached, `agent focus` and raw `pane.focus` moved the client's visible view to the target tab. Focus changes made from inside a plugin pane stick after the pane exits: a popup running `tab focus w2:t2` and an overlay running `tab focus w1:t1` both left focus on their target, so the overlay's restore-on-close does not undo them.

## 4. Session switching

No API moves an attached client to another session. The schema has 102 request methods; the only client or session ones are `client.window_title.set`, `client.window_title.clear`, `client_shell.surface.set` and `session.snapshot`. There is no attach, switch or detach method, the CLI `session` group has only `list`, `attach`, `stop` and `delete`, and `session attach` is the interactive TUI. Each named session is a separate server with its own socket. Herdr's own `prefix+g` navigator covers only the current session.

What a plugin can do about other sessions:

- List them without any server: `herdr session list --json` → `name`, `running`, `socket_path`.
- Read a running session from anywhere: `herdr --session <name> api snapshot` (or `workspace list` and so on). This works from a plain shell outside Herdr, and `--session` wins over `HERDR_SOCKET_PATH` and `HERDR_SESSION`, which were checked with a bogus `HERDR_SOCKET_PATH`, so it also works from inside a plugin running in another session.
- For a stopped session, the call exits 1 with `{"error":{"code":"server_not_running","message":"no herdr server is running at ...; run `herdr session attach fzf-test` to start or attach it"}}` on stderr, and it does **not** start the server (`session list` still showed `running:false`). Skip sessions with `running:false` instead of calling them.
- Find the current session: plugin commands get `HERDR_SESSION` (`"fzf-test"`, not in the docs) and `HERDR_SOCKET_PATH`. Matching `HERDR_SOCKET_PATH` against `session list` `socket_path` also works for the default session.
- On Enter for another session's item, the plugin can only show the command, for example with `herdr notification show "Run: herdr session attach <name>"`. It cannot move the user. Another option, not tested, is `herdr --session <name> workspace focus <id>` before the user attaches, so the attach lands there.

## 5. Popup placement on Windows

**Popup works on this Windows build.**

- `herdr plugin link` accepted a probe manifest with `[[panes]] placement = "popup"`, `width = "80%"`, `height = "80%"` and no item-level `platforms`. The link response echoes `"placement":"popup","width":"80%","height":"80%"`.
- No TUI client attached: `herdr --session fzf-test plugin pane open --plugin andradev-io.herdr-fzf-probe --entrypoint popup --focus` → stdout `{"id":"cli:plugin","result":{"type":"ok"}}`, exit 0. The command really ran: a TTY of 93x30, which is 80% of the headless 120x40 virtual terminal minus the border. While it is open, a second open → exit 1, `{"error":{"code":"ui_busy","message":"a popup pane is already open"}}`.
- With a TUI client attached (`herdr session attach fzf-test` in a terminal tab, screen read back as text): the popup drew as a centred bordered box titled "Probe popup" over the tiled panes. The process saw 72x21, and the box disappeared when the command exited. The same happened when an **action** opened it through `HERDR_BIN_PATH plugin pane open ...`; that open call took 63 ms.
- The CLI hides some values: `--placement popup` is accepted although `--help` lists only `overlay, split, tab, zoomed` (an invalid value such as `bogus` is rejected). `--width` and `--height` are hidden flags too: `--placement popup --width 50% --height 12` gave a 57x10 interior. With a non-popup placement they fail with `invalid_params` "width and height are only supported when placement is popup".
- Raw `{"method":"popup.close","params":{}}` → `{"type":"ok"}` when a popup is open, `popup_not_open` otherwise.
- A popup is not a pane: it never appears in `pane list`. An **overlay** plugin pane does appear while open (it became `w2:p3`, labelled "Probe overlay"), and the open returns `{"type":"plugin_pane_opened","plugin_pane":{"entrypoint":"overlay","pane":{...},"plugin_id":"..."}}`. After the command exits the pane disappears and focus returns to the previous pane. So a picker in an overlay has to filter its own pane, `HERDR_PANE_ID`, out of the lists.

Use `placement = "popup"` in the manifest. Overlay is not needed as a fallback on Windows.

## 6. Injected `HERDR_*` environment

| Variable | action | popup pane | overlay pane |
| --- | --- | --- | --- |
| `HERDR_BIN_PATH` | yes | yes | yes |
| `HERDR_ENV` (`1`) | yes | yes | yes |
| `HERDR_SOCKET_PATH` | yes | yes | yes |
| `HERDR_SESSION` (undocumented) | yes | yes | yes |
| `HERDR_PLUGIN_ID` | yes | yes | yes |
| `HERDR_PLUGIN_ROOT` | yes | yes | yes |
| `HERDR_PLUGIN_CONFIG_DIR` | yes | yes | yes |
| `HERDR_PLUGIN_STATE_DIR` | yes | yes | yes |
| `HERDR_PLUGIN_CONTEXT_JSON` | yes | yes | yes |
| `HERDR_PLUGIN_ACTION_ID` | yes | no | no |
| `HERDR_PLUGIN_ENTRYPOINT_ID` | no | yes | yes |
| `HERDR_WORKSPACE_ID` | yes (focused) | **no** | yes (its own) |
| `HERDR_TAB_ID` | yes (focused) | **no** | yes (its own) |
| `HERDR_PANE_ID` | yes (the focused pane) | **no** | yes (its own new pane) |

- The working directory of both actions and pane commands is the plugin root. Actions get no TTY; panes get one.
- `HERDR_PLUGIN_CONFIG_DIR` is `%APPDATA%\herdr\plugins\config\<id>`, and `HERDR_PLUGIN_STATE_DIR` is `%LOCALAPPDATA%\herdr\plugins\<id>`.
- `--env KEY=VALUE` on `plugin pane open` reaches the pane process. This is the way to pass the start scope from `open` to `picker`.
- `HERDR_PLUGIN_CONTEXT_JSON` keys (all values are strings): `workspace_id`, `workspace_label`, `workspace_cwd`, `tab_id`, `tab_label`, `focused_pane_id`, `focused_pane_cwd`, `focused_pane_agent`, `focused_pane_status`, `invocation_source`, `correlation_id`. Agent keys appear only when the focused pane holds an agent. `invocation_source` was `"cli"` for `plugin action invoke` and `"api"` for the pane opened through `plugin pane open`; `correlation_id` was `"cli:plugin"` and `"plugin-pane"`.
- In a popup, the workspace, tab and pane ids that existed when it opened come only from `HERDR_PLUGIN_CONTEXT_JSON` (`workspace_id`, `tab_id`, `focused_pane_id`).

## 7. Workspace cwd

`workspace list`, `workspace get` and the `WorkspaceInfo` schema have **no cwd**. The `--cwd` given at creation is not stored on the workspace in any output seen. Where a cwd can come from:

1. Pane `cwd` in `pane list` or `api snapshot`. It is **live**: after `pane run w1:p1 "cd .."` its cwd changed from `...\herdr-plugin-fzf` to `E:\repos\github\andradev-io`. Creation responses add a trailing backslash (`"...\\herdr-plugin-fzf\\"`); list output has none.
2. `workspace_cwd` in `HERDR_PLUGIN_CONTEXT_JSON`, for the current workspace only. It equals the cwd of the workspace's focused pane: it changed when focus moved from `w1:p1`, after `cd ..`, to `w1:p2`.
3. `worktree.repo_root` / `checkout_path` on workspaces created as git worktrees (schema only, not exercised).

To match a project folder to an open workspace, compare the folder with the `cwd` of every pane in that workspace. Normalise both sides: drop trailing separators, and compare case-insensitively on Windows. A workspace whose panes have all left the folder will not match. The open question is whether "inside the folder" should count; that is a design choice.

## Unverified

1. Keyboard input to a popup on Windows (Esc, arrows, Ctrl+C, Tab, Shift+Tab, typing). The docs say it receives all keys including Esc. **Human check:** run `npm run build` first, because `plugin link` does not build. Start a test session with `herdr --session fzf-test`, link the plugin with `herdr plugin link E:\repos\github\andradev-io\herdr-plugin-fzf`, then from another shell run `herdr --session fzf-test plugin action invoke andradev-io.herdr-fzf.open`. Then press Esc, the arrows, Tab and Ctrl+C in the popup.
2. The `prefix+shift+f` keybinding path (`[[keys.command]] type = "plugin_action"`), and the `invocation_source` value it sets. Needs the same human session; press the key.
3. Whether the popup's `ui_busy` also happens while Settings, copy mode or another modal is open. Only "popup already open" was seen.
4. The value of `HERDR_SESSION` when the plugin runs in the default session. Only a named session was tested; the `socket_path` match in question 4 is the safe way.
5. `herdr --session B workspace focus ...` issued while the client is attached to session A. Inferred to change only B's server focus; not run, because no second test session was created.
6. Real agents: the agent in `agent-list.json` is synthetic (`pane report-agent`). Real Claude or Codex panes may add `agent_session`, `display_agent`, `foreground_cwd` and other fields, which the types above allow for.
7. The `worktree` field on workspaces, and the session-list shape for "unavailable" sessions from elevated servers (from the changelog). Neither was seen.
8. The cause of the about 100 ms raw-socket latency on Windows, and the raw socket on Linux and macOS (not runnable here).
9. More than one client attached to the same session.

## Pane width seen by a program

Measured on Windows, Herdr 0.9.5-preview, headless session at 100x28, one pane: `api snapshot` reports the pane rect as 100 wide, and `process.stdout.columns` inside the pane is 99 (rows match: 28). Zooming the pane changes nothing. A popup loses two more columns to its border (80% of 120 columns gave a 93-column TTY). So the picker gets `terminal - 1` columns in a pane and `terminal - 3` in a full-screen popup; `PREVIEW_MIN_COLS` in `src/tui.ts` is 96 for that reason. Not measured on Linux or macOS.

## Opening another session from the picker

Since Herdr cannot move an attached client, Enter on another session launches `wt.exe -w 0 new-tab <herdr> session attach <name>` on Windows (or the `attachCommand` template from the plugin config), detached and without a shell. On Windows 11 the spawn of `wt.exe` was seen to succeed. Whether the new tab really attached is NOT confirmed: `api snapshot` lists no clients and the headless layout size did not change afterwards. Also unverified: launching from the real popup (does Herdr end the detached child when the popup closes), and an elevated server.
