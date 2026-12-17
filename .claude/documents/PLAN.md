# herdr-plugin-fzf: cross-platform fuzzy navigator for Herdr

## Context

`andrewchng/herdr-sessionizer` gives Herdr a fuzzy picker, but it is macOS/Linux only: its manifest declares `platforms = ["macos", "linux"]`, its build uses `mkdir -p`, `uname` and `codesign`, it compiles with Bun, and it shells out to `fzf` (not installed here). This repo (`E:\repos\github\andradev-io\herdr-plugin-fzf`, empty, no commits) will hold a new plugin that does the same job on Windows, Linux and macOS: one key opens a floating pane where the user fuzzy-searches Herdr sessions, workspaces, tabs, panes and agents, telescope style, and can also open a project folder as a workspace.

Decisions from the user:
- Trigger: `prefix+shift+f` (user wrote `prefix+F`, shift confirmed). Herdr bindings take a single key after the prefix, so `prefix+ps` is not possible. Unused by Herdr defaults.
- Engine: built-in fuzzy TUI, no fzf dependency.
- Scope v1: navigate + open projects. No worktrees, close flow or layouts.

## Facts established (herdr 0.9.5-preview on this machine)

- Plugin = directory with `herdr-plugin.toml`; `command` is an argv array, not run through a shell. Windows resolves `npm.cmd` shims for build/action commands.
- Plugins call Herdr through `HERDR_BIN_PATH`; this avoids the Unix socket vs named pipe difference.
- Panes support `placement = "popup"` with `width`/`height` in the manifest (session-modal, receives all keys including Esc, closes when the command exits). The installed CLI's `--placement` flag lists only `overlay, split, tab, zoomed`, so popup must come from the manifest.
- Data sources, all JSON: `herdr session list --json`, `workspace list`, `tab list`, `pane list`, `agent list`, `pane read <id> --source visible` (preview), `api snapshot`.
- Focus commands: `workspace focus`, `tab focus`, `agent focus`. Workspace create: `workspace create --cwd --label --focus`.
- Keybinding: `[[keys.command]] type = "plugin_action" command = "<plugin-id>.open"`.
- `herdr plugin link` does not run build steps. GitHub install does.
- Marketplace listing = public repo with topic `herdr-plugin` and a parseable manifest on the default branch.
- Reference for layout and conventions: the user's own plugin at `%APPDATA%\herdr\plugins\github-installations\dev-vinicius-andrade.herdr-allow-once-*\58756-0\checkout\plugins\herdr-allow-once` (Node + TypeScript, `dist/` built by `npm run build`, `setup.js` patches `config.toml`).

## Approach

TypeScript on Node, compiled with `tsc` to `dist/`, zero runtime dependencies. Same toolchain as herdr-allow-once.

### Files

- `herdr-plugin.toml`: id `andradev-io.herdr-fzf`, `platforms = ["linux", "macos", "windows"]`, `min_herdr_version = "0.9.0"`.
  - `[[build]]` `npm ci`, `npm run build`, `node dist/setup.js`
  - `[[actions]] id = "open"` runs `node dist/open.js`; also `open-projects` (starts in project scope) and `setup`
  - `[[panes]] id = "picker"`, `placement = "popup"`, `width = "80%"`, `height = "80%"`, `command = ["node", "dist/picker.js"]`
- `src/herdr.ts`: `spawnSync(HERDR_BIN_PATH ?? "herdr", args)` wrapper with `json<T>()`; typed results.
- `src/open.ts`: action body; runs `herdr plugin pane open --plugin $HERDR_PLUGIN_ID --entrypoint picker --focus`, passing the start scope through `--env`.
- `src/sources.ts`: builds the item list. Each item: `{ kind, id, label, detail, target }` for session, workspace, tab, pane, agent, project. Projects come from folders one level under configured roots.
- `src/fuzzy.ts`: subsequence scorer (bonus for consecutive, word-start and path-separator matches), returns score plus matched positions for highlighting. Pure function.
- `src/tui.ts`: raw-mode renderer. Alternate screen, prompt line, scrolling result list with highlighted matches, right-hand preview, footer with keys. Pure `parseKey(buffer)` and `render(state)` split from I/O so they are testable.
- `src/picker.ts`: pane body; wires sources, fuzzy and tui, then runs the chosen action and exits.
- `src/actions.ts`: what Enter does per kind (table below).
- `src/config.ts`: reads `config.json` from `HERDR_PLUGIN_CONFIG_DIR`; creates a starter file with `projectRoots: []`, `projectDepth: 1`, `preview: true`.
- `src/setup.ts`: adds the `prefix+shift+f` `[[keys.command]]` block to `config.toml` only when no binding for that key or action exists, writes a timestamped backup first, then `herdr server reload-config` if a server is running. Idempotent.
- `package.json`, `tsconfig.json`, `.gitignore`, `README.md`, `CLAUDE.md`, `LICENSE`.

### Picker behaviour

- Keys: type to filter, Up/Down or ctrl+p/ctrl+n to move, Enter to accept, Esc or ctrl+c to cancel, Tab / shift+Tab to cycle scope (all, sessions, workspaces, tabs, panes, agents, projects).
- Scope shortcut in the query, telescope style: a leading `s `, `w `, `t `, `p `, `a ` or `d ` (directory) narrows the scope. This is what replaces the `prefix+ps` idea.
- Preview: for pane, tab, workspace and agent items, `herdr pane read <pane> --source visible`, debounced and cached per item. For projects, the first lines of `README.md`.

| Kind | Enter does |
| --- | --- |
| workspace | `workspace focus <id>` |
| tab | `tab focus <id>` |
| pane | focus its tab, then the pane |
| agent | `agent focus <target>` |
| project | focus the workspace whose cwd matches, else `workspace create --cwd <dir> --label <name> --focus` |
| session | see open point below |

### Open points, settled by the live spike (details and evidence in `API-NOTES.md`)

1. Session switching: not possible. No CLI or socket method moves an attached client to another session. Session items list running sessions' contents through `herdr --session <name> api snapshot`; Enter on another session's item shows the `herdr session attach <name>` command as a notification. Stopped sessions are listed but not queried.
2. Popup on Windows: works. Keep `placement = "popup"`; no overlay fallback needed.
3. Pane focus: raw socket only (`pane.focus` with `pane_id`; Windows pipe is `\\.\pipe\` + `HERDR_SOCKET_PATH`). Workspace, tab and agent focus use the CLI.
4. Data loading: one `herdr api snapshot` plus `herdr session list --json`, in parallel, about 40 ms.
5. Workspace JSON has no cwd. A project folder matches an open workspace when one of that workspace's panes has that cwd (trailing separators dropped, case-insensitive on Windows).
6. Popup panes get no `HERDR_PANE_ID` / `HERDR_TAB_ID` / `HERDR_WORKSPACE_ID`; use `HERDR_PLUGIN_CONTEXT_JSON`. Start scope goes from `open` to `picker` through `plugin pane open --env`.

## Verification

- Unit tests with `node --test` (built-in runner): fuzzy scoring and ranking, `parseKey` for Windows and Unix escape sequences, scope-prefix parsing, item building from recorded JSON fixtures, `setup` config patching (idempotent, keeps existing bindings).
- `npm run build` and `npm run typecheck` clean.
- End to end on Windows, in an isolated named session so the user's sessions are untouched:
  1. `herdr plugin link E:\repos\github\andradev-io\herdr-plugin-fzf`
  2. start `herdr --session fzf-test`, create two workspaces and extra tabs
  3. `herdr plugin action invoke andradev-io.herdr-fzf.open`, confirm the popup opens, filter, Enter focuses the right target, Esc closes with focus restored
  4. `herdr plugin log list --plugin andradev-io.herdr-fzf` shows no errors
  5. press `prefix+shift+f` in the TUI
- Linux and macOS are covered by tests and platform-neutral code only; I cannot run them here and will say so in the README.

## After the code works

- `CLAUDE.md` (the `/init` request): build, test and single-test commands, the link-vs-install build rule, the action → pane → picker flow, the env vars Herdr injects, and the Windows constraints above.
- `README.md`: install (`herdr plugin install andradev-io/herdr-plugin-fzf`), keybinding, config, keys.
- Marketplace: needs the repo public on GitHub with topic `herdr-plugin`. Commit, push and adding the topic are outward-facing, so I will ask before doing them.
