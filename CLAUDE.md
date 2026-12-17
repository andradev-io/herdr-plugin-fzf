# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Herdr plugin: a floating fuzzy picker (telescope + fzf style) to jump between Herdr sessions, workspaces, tabs, panes and agents, and to open project folders as workspaces. It must work on Windows, Linux and macOS; `andrewchng/herdr-sessionizer` is the reference and is macOS/Linux only.

The build plan is `.claude/documents/PLAN.md` and observed Herdr behaviour (JSON shapes, focus commands, env vars, limits) is `.claude/documents/API-NOTES.md`. Read both before implementation work and keep them current when a decision or a fact changes. `filemap.md` lists every file and what it is for; update it when files are added or moved.

## Commands

TypeScript on Node 22+, ESM (`NodeNext`: relative imports end in `.js`), zero runtime dependencies.

- Build: `npm run build` (tsc, `src` to `dist`)
- Typecheck: `npm run typecheck`
- Test: `npm test` (builds, then `node --test` on every `dist/**/*.test.js`)
- Single test file: `npm run build && node --test dist/fuzzy.test.js`

Tests sit next to their module as `src/*.test.ts` and read recorded Herdr output from `fixtures/herdr/` relative to the repo root, so run them from the root.

## Architecture

Flow: key binding -> Herdr runs the `open` action (`src/open.ts`, no TTY) -> it asks Herdr to open the `picker` pane as a popup -> the popup runs `src/picker.ts` -> on Enter the action runs and the process exits, which closes the popup.

- Pure, unit-tested: `fuzzy.ts` (scoring), `query.ts` (scope prefixes), `state.ts` (reducer: key event in, new state and effect out), `tui.ts` `parseKeys`/`render`/`frameSequence`, `config-patch.ts`, the builders in `sources.ts`.
- I/O edges, kept thin: `herdr.ts` (CLI through `HERDR_BIN_PATH`; raw socket only for `pane.focus`), `tui.ts` `Terminal`, `picker.ts`, `preview.ts`, `setup.ts`.
- Highlight positions index into `item.label + "  " + item.detail`. `state.ts` builds that key and `tui.ts` `render` assumes it; change both or neither.
- `setup.ts` runs as an install `[[build]]` step and edits the user's Herdr `config.toml`: it must always exit 0, back up before writing, and stay idempotent.

## Testing against Herdr

- Never test in the user's sessions. Use a named session (`herdr --session fzf-test ...`), stop and delete it afterwards, and `herdr plugin unlink andradev-io.herdr-fzf` (unlink needs a running server).
- Never run `dist/setup.js` or the `setup` action without `HERDR_CONFIG_PATH` pointing at a temp copy; the same variable gives a test server its own config with the binding.
- A popup is not a pane and cannot receive `pane send-keys`. To drive the picker headless, open the entrypoint with `plugin pane open ... --placement overlay` and use `pane send-text` / `pane read` on the returned pane id.
- Not yet verified by anyone: typing inside the real popup and the `prefix+shift+f` key path; Linux and macOS.

## Session start

At the start of every session, before other work, invoke these skills:

1. `/caveman:caveman`
2. `/savvy-flow:savvy-flow`

## Orchestration

- The main session is the orchestrator. It is the only one allowed to run on Fable 5.2.
- Subagents never run on Fable: set `model` explicitly on every Agent call (`opus`, `sonnet` or `haiku`), never use `subagent_type: "fork"` (a fork inherits the orchestrator's model) and never use the `savvy-flow:savvy-fable` agent.
- Use `/orchestrate:team` to run the work as a team of subagents. Split work into independent packages and launch them in parallel, in one message, whenever no package needs another's result.

## Task tracking in the ai-vault

Every delegated task is recorded in the Obsidian ai-vault (`$VAULT_DIR`; read `<vault>/CLAUDE.md` before writing notes). Put this in each subagent brief:

1. Before starting: record the task in the vault as a pending task, then run `/save`.
2. When finished: tick that task as done, then run `/save`.

## Herdr plugin facts

- A plugin is a directory with `herdr-plugin.toml`. `command` values are argv arrays; Herdr does not run them through a shell.
- Call Herdr through `HERDR_BIN_PATH`, not the raw socket: the socket is a Unix socket on Linux/macOS and a named pipe on Windows.
- `herdr plugin link <dir>` does not run `[[build]]` steps; build first. `herdr plugin install owner/repo` does run them.
- Never run bare `herdr` to explore (it opens the TUI) and never run `herdr server stop` on the user's sessions. Test in a named session: `herdr --session <test-name>`.
- Marketplace listing: public GitHub repo with topic `herdr-plugin` and a valid manifest on the default branch.
