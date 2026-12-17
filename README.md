# herdr-fzf

A fuzzy picker for the [Herdr](https://github.com/herdrdev/herdr) terminal multiplexer. One key opens a floating popup where you type to filter the sessions, workspaces, tabs, panes and agents of the current session, plus project folders you configure, and Enter jumps to the selected one.

It is inspired by `andrewchng/herdr-sessionizer`, but it has no fzf or Bun dependency (the picker is built in, written in TypeScript on Node) and it runs on Windows.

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

## Using the picker

| Key | Action |
| --- | --- |
| typing | filter the list (fuzzy match, matched letters highlighted) |
| Up / Down, Ctrl+P / Ctrl+N | move the selection (wraps around) |
| PageUp / PageDown | move by one page |
| Home / End | first / last item |
| Tab / Shift+Tab | cycle the scope: all, session, workspace, tab, pane, agent, project |
| Backspace | delete one character |
| Ctrl+U | clear the query |
| Ctrl+W | delete the last word |
| Enter | jump to the selected item |
| Esc, Ctrl+C | close without doing anything |

The scope shows at the right of the prompt. The footer shows `matches/total` and any warning, for example a config problem.

When the popup is at least 80 columns wide, a preview column shows the visible screen of the selected pane (for a workspace or tab, its focused pane) or the first lines of a project's `README.md`.

### Scope prefixes

Start the query with one of these letters and a space to narrow the list while the prefix is there. It overrides the Tab scope.

| Prefix | Scope |
| --- | --- |
| `s ` | sessions |
| `w ` | workspaces |
| `t ` | tabs |
| `p ` | panes |
| `a ` | agents |
| `d ` | project directories |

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
| current session | nothing |
| another session | shows a notification with `herdr session attach <name>` |

### Other sessions

Herdr has no way to move an attached client to another session. The picker lists every session; stopped sessions are listed but not read. Items inside other running sessions are listed too (`otherSessions`), marked with `@<session>`. For those, Enter focuses the target inside that session and then shows the `herdr session attach <name>` command; you have to run that command yourself. This cross-session path is covered by unit tests but was not run against a second live session.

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
  "otherSessions": true
}
```

| Field | Default | Meaning |
| --- | --- | --- |
| `projectRoots` | `[]` | Folders whose subfolders are listed as projects. A leading `~` is your home folder. |
| `projectDepth` | `1` | How many levels below each root to list, 1 to 4. Folders starting with `.` and `node_modules` are skipped. |
| `preview` | `true` | Show the preview column. |
| `otherSessions` | `true` | List the contents of other running sessions. |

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

## Platform status

- Windows 11: tested with Herdr 0.9.5-preview. The picker was driven in a Herdr pane (filtering, scopes, every key above, preview, every Enter action, Esc and Ctrl+C), and the popup was opened through the `open` action with a client attached and drew the list. Typing into the popup itself and pressing the `prefix+shift+f` key were not tested.
- Linux and macOS: covered by unit tests and platform-neutral code only. Not run.

## Known limits

- East Asian wide characters and emoji take two columns in a terminal but are counted as one, so rows that contain them may misalign.
- If your `config.toml` defines `keys.command` as an inline TOML array (`keys.command = [ ... ]`) instead of `[[keys.command]]` blocks, setup does not handle it: it would append a `[[keys.command]]` block, which TOML does not allow next to an inline array. Add the binding to your inline array by hand instead.

## License

MIT
