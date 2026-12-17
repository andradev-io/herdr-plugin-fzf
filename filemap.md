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
- `src/setup.ts` — build step / `setup` action, keybinding setup (stub, must exit 0)
- `src/smoke.test.ts` — trivial node:test smoke test
- `dist/` — build output (gitignored); manifest commands run from here
