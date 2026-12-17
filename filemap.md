# filemap

- build: `npm run build`
- typecheck: `npm run typecheck`
- test (builds first): `npm test`
- single test: `npm run build && node --test dist/smoke.test.js`

- `herdr-plugin.toml` — plugin manifest (build steps, actions, picker pane); touch when adding actions/panes
- `package.json` — scripts and dev deps (typescript, @types/node); no runtime deps
- `package-lock.json` — npm lockfile, used by `npm ci` in plugin builds; regenerate via `npm install`
- `tsconfig.json` — compiler settings (strict, NodeNext, src -> dist)
- `.gitignore` — ignores node_modules, dist, logs
- `LICENSE` — MIT license
- `src/` — TypeScript sources, compiled to `dist/`
- `src/open.ts` — `open` / `open-projects` action entrypoint (stub)
- `src/picker.ts` — picker pane entrypoint (stub)
- `src/setup.ts` — build step / `setup` action: resolves config path, backs up, appends binding atomically, reloads config; always exits 0
- `src/config-patch.ts` — pure `patchConfig(text)`: TOML scan for existing binding/key, appends `[[keys.command]]` block
- `src/types.ts` — shared Item / Kind / Scope / SCOPES contract
- `src/query.ts` — scope-prefix query parsing (`s `/`w `/`t `/`p `/`a `/`d `), scope cycling
- `src/fuzzy.ts` — pure fuzzy scorer: `fuzzyMatch(query, text)` gives score and matched positions; `rank(query, items, key)` gives matches sorted by score
- `src/tui.ts` — pure key parser + frame renderer, thin raw-mode `Terminal` (alt screen, restore on exit)
- `src/herdr.ts` — Herdr client: async CLI exec/json with --session, HerdrError, raw socket request (named pipe on win32), typed helpers and snapshot types
- `src/config.ts` — loadConfig(HERDR_PLUGIN_CONFIG_DIR): starter config.json, per-field fallback with one-line warning, depth clamp 1..4, expandHome
- `src/sources.ts` — Item builders (snapshot, sessions, projects), findProjects folder scan, loadItems parallel loader with warnings
- `src/*.test.ts` — node:test files next to their module; setup tests use temp dirs only
- `fixtures/herdr/` — real Herdr CLI output recorded from a test session (JSON shapes, plugin env); read by tests
- `.claude/documents/PLAN.md` — build plan
- `.claude/documents/API-NOTES.md` — observed Herdr API facts: JSON shapes, focus commands, session limits, popup, env vars
- `dist/` — build output (gitignored); manifest commands run from here
