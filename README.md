<div align="center">

<a href="https://buymeacoffee.com/andradev.io"><img src="https://img.shields.io/badge/Buy%20Me%20a%20Coffee-ffdd00?style=for-the-badge&logo=buymeacoffee&logoColor=black" alt="Buy Me a Coffee"></a>

If you support my work and want to keep me motivated to continue developing useful open source tools, consider [buying me a coffee](https://buymeacoffee.com/andradev.io) and also leave a GitHub star. ⭐

</div>

# herdr-fzf

A fuzzy picker for the [Herdr](https://github.com/herdrdev/herdr) terminal multiplexer. One key opens a floating popup listing the sessions, workspaces, tabs, panes and agents of the current session as a tree, plus project folders you configure and saved Claude Code conversations. Move with vim-style keys or press `/` and type to filter; Enter jumps to the selected one.

It is inspired by `andrewchng/herdr-sessionizer`, but it has no fzf or Bun dependency: the picker is built in, written in TypeScript on Node.

<img src="docs/assets/demo.svg" alt="herdr-fzf: moving in the tree, filtering, and switching scopes" width="820">

The images on this page are captured from the picker running in Herdr with demo data.

It is made to work on every platform Herdr supports: Windows, Linux and macOS. The code has no platform-specific dependency and the plugin manifest declares all three. So far it has been run on Windows 11 only; see [Platform status](#platform-status). Reports from Linux and macOS are welcome.

## Requirements

- Herdr 0.9.0 or later
- Node.js 22 or later on `PATH`

## Install

```sh
herdr plugin install andradev-io/herdr-plugin-fzf
```

The install builds the plugin and then runs its setup step, which edits your Herdr `config.toml`:

- It adds a `prefix+shift+f` binding that opens the picker.
- Before writing, it copies the file to `config.toml.bak-<timestamp>` next to it.
- It changes nothing if the `open` action is already bound to some key, or if `prefix+shift+f` is already used by another binding. In that case it prints the block to add yourself.
- After adding the binding it runs `herdr server reload-config`, which only has an effect if a server is running.

You can run the same step later with the `setup` action.

### Manual keybinding

Add this to `config.toml` (set `key` to whatever you like), then run `herdr server reload-config`:

```toml
[[keys.command]]
key = "prefix+shift+f"
type = "plugin_action"
command = "andradev-io.herdr-fzf.open"
description = "herdr-fzf: open picker"
```

To start the picker in the projects list, bind `andradev-io.herdr-fzf.open-projects` the same way.

## Actions

| Action | What it does |
| --- | --- |
| `andradev-io.herdr-fzf.open` | Opens the picker with everything listed. |
| `andradev-io.herdr-fzf.open-projects` | Opens the picker showing only project folders. |
| `andradev-io.herdr-fzf.setup` | Adds the keybinding to `config.toml` (see Install). |

Run one from a shell with `herdr plugin action invoke <action>`. If a popup is already open, `open` does nothing and exits quietly.

The popup sizes itself: on a terminal narrower than 120 columns or shorter than 36 rows it fills the whole screen, otherwise it takes 80% of each side. Set `popupSize` (see Configuration) to always use one or the other. If the terminal size cannot be read, the popup opens at 80%.

## Using the picker

The picker has two modes. It opens in normal mode (see `startMode` below to change that): single keys move, pick a scope, open and quit. Press `/` to switch to filter mode, where what you type filters the list.

### Normal mode

| Key | Action |
| --- | --- |
| `j` / Down, `k` / Up | move the selection (wraps around) |
| `h` / Left | select the parent row (a pane's tab or workspace, a tab's workspace) |
| `l` / Right | select the first row under the selected one |
| `g` / Home, `G` / End | first / last row |
| PageUp / PageDown, Ctrl+P / Ctrl+N | move by one page / one row |
| `/` | filter mode; the query is kept and you keep editing it |
| `v`, Ctrl+O | show or hide the preview |
| `0` `s` `w` `t` `p` `a` `d` `c` | scope: all, sessions, workspaces, tabs, panes, agents, project directories, Claude sessions |
| Tab / Shift+Tab | cycle the scope |
| Enter | jump to the selected item |
| Esc | clear the query; with no query, close |
| `q`, Ctrl+C | close without doing anything |

Other letters do nothing in normal mode.

### Filter mode

| Key | Action |
| --- | --- |
| typing | add to the query (fuzzy match, matched letters highlighted) |
| Backspace | delete one character; on an empty query, back to normal mode |
| Ctrl+U, Ctrl+W | clear the query, delete the last word |
| Up / Down, Ctrl+P / Ctrl+N, PageUp / PageDown | move the selection |
| Tab / Shift+Tab | cycle the scope |
| Ctrl+O | show or hide the preview |
| Enter | jump to the selected item |
| Esc | back to normal mode, keeping the query |
| Ctrl+C | close without doing anything |

### The screen

The top row is the prompt: in filter mode `> ` and the query, in normal mode the query dimmed (or `/ to filter`). At its right is the position of the selection and the number of rows, `selected/count`. The second row lists every scope with its key and word and marks the active one; when that does not fit it puts the entries one space apart (73 columns are enough), and below that it shows only `scope: <active>  ·  tab to change`. The bottom row shows any warning (for example a config problem) and the keys of the current mode.

On a short popup the chrome gives way to the list: below 14 rows there is no bottom row, below 10 rows no scope row either. The prompt and the list always stay.

In the `all` scope the list is a tree of the current session:

```
 alex  2 tabs · C:\Users\alex
   tab 1
     pwsh
     vim  C:\Users\alex\src
   tab 2
     claude  claude working

 Sessions
   default  current
   another  stopped

 Claude
   fix the footer row  invented-app · 2h · main
```

<img src="docs/assets/tree.svg" alt="The picker in normal mode: the tree of workspaces, tabs and panes, then the Sessions, Projects and Claude sections, with a preview of the selected pane at the right" width="820">

- Workspaces, with their tabs under them and the panes under the tabs.
- A workspace with one tab shows no tab row: its panes sit directly under it. A tab (or such a workspace) with one pane shows no pane row, unless an agent runs in it. A workspace with one tab and one pane is a single row.
- An agent is shown on its pane as a badge: its name (or kind) and status.
- The detail follows the name, dimmed. When a row is too long, the detail is cut first.
- Details are not repeated: a workspace shows its tab count (when more than one) and the folder of its focused pane, a pane shows its folder only when it differs from the workspace's. A tab whose name is only a number reads `tab 1`. Ids such as `w1:p2` appear only when two rows side by side have the same name.
- Then the sections `Sessions` (every session; the workspaces of other running sessions are nested under them), `Projects` and `Claude`. A section with nothing in it is left out. Section titles cannot be selected. When the whole list fits, a blank line separates the sections; when it has to scroll, there are no blank lines.

When you type a query in the `all` scope, nothing is hidden: every matching row is shown in tree order with the rows above it (those are dimmed when they do not match themselves), and the selection starts on the best match.

The other scopes are flat lists of one kind, each row tagged with its kind (`wks`, `tab`, `pan`, `agt`, `ses`, `dir`, `cld`) and with its workspace and tab in the detail. Running agents are listed as rows in the `agents` scope.

The preview shows the visible screen of the selected pane (for a workspace or tab, its focused pane; its last lines that fit), the first lines of a project's `README.md`, or the last prompts of a Claude session. Long lines are cut with `…`, not wrapped.

When the popup is at least 96 columns wide, the preview is a column at the right. Herdr uses three columns of the terminal for the popup border and its own margin, so that is a terminal of 99 columns or more. On a narrower popup there is no preview, so the list gets the whole width. `v` (normal mode) or Ctrl+O (both modes) shows or hides it at any width; below 100 columns it then takes the lower half of the list area, under a line with its title.

<img src="docs/assets/small.svg" alt="The picker in a 72 by 20 terminal: no preview and a one-line scope row">

### Query syntax

Words separated by spaces must all match. Matching ignores case unless the word has an uppercase letter.

<img src="docs/assets/filter.svg" alt="Filter mode with the query shop: only matching rows are left, with the matched letters highlighted" width="820">

| Word | Matches |
| --- | --- |
| `abc` | fuzzy: the letters in order, with gaps allowed |
| `'abc` | contains `abc` exactly |
| `^abc` | starts with `abc` |
| `abc$` | ends with `abc` |
| `^abc$` | is exactly `abc` |
| `!abc` | does not contain `abc` |
| `!^abc`, `!abc$` | does not start / end with `abc` |

An operator typed alone (`'`, `^`, `!`) is ignored until text follows it. A word found in an item's name ranks it above items where the word only appears in the detail.

### Scope prefixes

In filter mode, start the query with one of these letters and a space to narrow the list while the prefix is there. It overrides the scope chosen with a key or Tab.

| Prefix | Scope |
| --- | --- |
| `s ` | sessions |
| `w ` | workspaces |
| `t ` | tabs |
| `p ` | panes |
| `a ` | agents |
| `d ` | project directories |
| `c ` | Claude sessions |

Example: `w api` lists only workspaces matching "api".

### What Enter does

| Item | Result |
| --- | --- |
| workspace | focuses the workspace |
| tab | focuses the tab, also in another workspace |
| pane | focuses that exact pane, even when it is not its tab's focused pane |
| agent | focuses the agent's pane |
| project, already open | focuses the workspace that has a pane in that folder |
| project, not open | creates a workspace in that folder, labelled with the folder name, and focuses it |
| Claude session | resumes it (see Claude sessions) |
| current session | nothing; the picker stays open and says `already in session <name>` |
| another session, running or stopped | opens a new terminal tab running `herdr session attach <name>` (see Other sessions) |

### Other sessions

Herdr cannot switch an attached client to another session. So Enter on another session opens a new terminal tab that runs `herdr session attach <name>`; the session you came from stays open in its own tab. A stopped session is started by that command.

Only Windows Terminal is automatic (`attachCommand` `"auto"` on Windows). On Linux and macOS, or when the tab cannot be opened, the picker shows a notification with the `herdr session attach <name>` command (plus the reason when a launch failed) and you run it yourself. Set `attachCommand` to the command of your terminal to get a tab there too (see Configuration).

The picker lists every session; stopped sessions are listed but not read. Items inside other running sessions are listed too (`otherSessions`): nested under their session in the tree, marked with `@<session>` in the flat scopes. For those, Enter first focuses the target inside that session, then opens the tab, so the attach lands on it. This cross-session path is covered by unit tests but was not run against a second live session.

### Claude sessions

Saved Claude Code conversations are listed newest first (scope key `c`, prefix `c `). They are read from `~/.claude/projects`, or `$CLAUDE_CONFIG_DIR/projects` when that variable is set; only the start and the end of each file are read. A row shows the conversation's title, its folder, its age and its git branch, and the preview shows its last prompts.

<img src="docs/assets/claude.svg" alt="The Claude scope: saved conversations newest first, with the last prompts of the selected one in the preview" width="820">

Enter resumes the conversation with `claude --resume <id>` in its original folder: in a new tab of a workspace that already has a pane in that folder, otherwise in a new workspace. Resuming a real conversation from the picker has not been tested yet.

Set `claudeSessions` to `false` to hide them, and `claudeSessionsMax` to change how many are listed.

## Configuration

The plugin reads `config.json` from its config directory. Find it with:

```sh
herdr plugin config-dir andradev-io.herdr-fzf
```

On Windows it is `%APPDATA%\herdr\plugins\config\andradev-io.herdr-fzf`. A starter file is created on first use.

```json
{
  "projectRoots": ["~/code", "D:\\work"],
  "projectDepth": 1,
  "preview": true,
  "otherSessions": true,
  "claudeSessions": true,
  "claudeSessionsMax": 50,
  "startMode": "normal",
  "popupSize": "auto",
  "attachCommand": "auto"
}
```

| Field | Default | Meaning |
| --- | --- | --- |
| `projectRoots` | `[]` | Folders whose subfolders are listed as projects. A leading `~` is your home folder. |
| `projectDepth` | `1` | How many levels below each root to list, 1 to 4. Folders starting with `.` and `node_modules` are skipped. |
| `preview` | `true` | Allow the preview. With `false` there is never a preview and `v` / Ctrl+O do nothing. |
| `otherSessions` | `true` | List the contents of other running sessions. |
| `claudeSessions` | `true` | List saved Claude Code conversations. |
| `claudeSessionsMax` | `50` | How many conversations to list, 1 to 500. |
| `startMode` | `"normal"` | Mode the picker opens in: `"normal"` (keys move and pick) or `"filter"` (typing filters right away). |
| `popupSize` | `"auto"` | Popup size: `"auto"` (whole screen below 120 columns or 36 rows, 80% otherwise), `"full"` (always the whole screen) or `"normal"` (always 80%). |
| `attachCommand` | `"auto"` | How Enter opens another session. `"auto"`: a new Windows Terminal tab on Windows (`wt.exe -w 0 new-tab herdr session attach <name>`), a notification on Linux and macOS. `"off"`: always the notification. An array: the command to run, with `{session}` and `{herdr}` (the Herdr binary) replaced in every element; it must contain `{session}`. |

`attachCommand` examples. The command runs as is, without a shell; session names with characters other than letters, digits, `.`, `_` and `-` are not passed to it. Use one of:

```text
"attachCommand": ["kitty", "@", "launch", "--type=tab", "{herdr}", "session", "attach", "{session}"]
"attachCommand": ["tmux", "new-window", "{herdr} session attach {session}"]
"attachCommand": ["wezterm", "cli", "spawn", "--", "{herdr}", "session", "attach", "{session}"]
```

A field with a wrong type falls back to its default and the picker shows a one-line warning; invalid JSON means all defaults.

## Local development

```sh
npm install
npm run build        # tsc, src -> dist
npm run typecheck
npm test             # builds, then runs node --test on dist/*.test.js
npm run build && node --test dist/fuzzy.test.js   # a single test file
```

To try a working copy in Herdr, build first and then link it. `herdr plugin link` does not run the build steps, and it does not run setup either, so add the keybinding by hand or run the `setup` action.

```sh
npm run build
herdr plugin link /path/to/herdr-plugin-fzf
herdr plugin unlink andradev-io.herdr-fzf   # when done
```

Use a named test session (`herdr --session <name>`) so your own sessions are not affected.

### Regenerating the demo images

The images in `docs/assets/` are made by `node scripts/capture-demo.mjs` (run `npm run build` first). It creates demo folders and invented Claude conversations under `E:\herdr-fzf-demo` (change it with `--root` or `HERDR_FZF_DEMO_ROOT`), runs the picker in a headless Herdr session named `fzf-demo`, captures its screens with `herdr pane read --ansi` and converts them to SVG with `scripts/ansi-to-svg.mjs`. It refuses to run if that session or folder already exists, and removes both when it ends.

## Platform status

- Windows 11: tested with Herdr 0.9.5-preview. The picker was driven in a Herdr pane: the tree and its hidden rows, the scope bar, normal-mode movement (`j`, `k`, `h`, `l`, `G`), `/` and typing, both Esc steps, scope keys and Tab, the right-hand preview, and Enter on a nested pane. The current layout was checked at 80x24 and 160x45: both scope bar forms, the `v` toggle (right column off, lower-half preview on), filtering and the `c` scope. Herdr accepted the explicit popup size the `open` action passes; the action choosing it from a live terminal was covered by unit tests only. An earlier version was also checked for every Enter action and for opening the popup through the `open` action with a client attached. Typing into the popup itself and pressing the `prefix+shift+f` key were not tested.
- Linux and macOS: supported by design. The same code runs everywhere (Node standard library only, Herdr called through its CLI, Unix socket instead of the Windows named pipe for pane focus), and the unit tests cover the platform-dependent parts (config paths, socket paths, path matching) for both. It has not been run on either yet.

## Known limits

- Herdr cannot switch an attached client to another session. The plugin opens a new terminal tab attached to the other session instead; the previous session stays open in its own tab. Only Windows Terminal is automatic; elsewhere set `attachCommand` or run the command from the notification.
- East Asian wide characters and emoji take two columns in a terminal but are counted as one, so rows that contain them may misalign.
- If your `config.toml` defines `keys.command` as an inline TOML array (`keys.command = [ ... ]`) instead of `[[keys.command]]` blocks, setup does not handle it: it would append a `[[keys.command]]` block, which TOML does not allow next to an inline array. Add the binding to your inline array by hand instead.

## Support

If this plugin is useful to you, you can buy me a coffee.

<a href="https://buymeacoffee.com/andradev.io"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me A Coffee" height="45"></a>

## License

MIT
