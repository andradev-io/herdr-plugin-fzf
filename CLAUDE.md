# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Herdr plugin: a floating fuzzy picker (telescope + fzf style) to jump between Herdr sessions, workspaces, tabs, panes and agents, and to open project folders as workspaces. It must work on Windows, Linux and macOS; `andrewchng/herdr-sessionizer` is the reference and is macOS/Linux only.

The build plan is `.claude/documents/PLAN.md`. Read it before any implementation work and keep it current when a decision changes. The repository has no code yet; add build, test and architecture notes to this file once they exist.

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
