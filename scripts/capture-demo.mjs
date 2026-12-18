#!/usr/bin/env node
// capture-demo: regenerates the README demo images in docs/assets/ from the real picker
// running in an isolated, headless Herdr session filled with invented demo data.
// Maintainer tool: plain Node ESM, no dependencies, not part of the build.
//
// Usage (from the repository root, after `npm run build`):
//   node scripts/capture-demo.mjs [--root <demo folder>] [--out <assets folder>] [--keep-frames <dir>]
//
// Defaults: --root $HERDR_FZF_DEMO_ROOT or E:\herdr-fzf-demo (on Linux/macOS: /tmp/herdr-fzf-demo),
// --out docs/assets. The demo root must not exist yet and no Herdr session named `fzf-demo` may
// exist; the script refuses to run otherwise. It never touches other sessions or the real Herdr
// config: the server gets its own config through HERDR_CONFIG_PATH. Everything it created (the
// `fzf-demo` session and the demo root) is removed at the end, also on failure.
//
// What it does: creates demo project folders and synthetic Claude conversations under the demo
// root, starts `herdr --session fzf-demo server` at 101x28 (Node inside a Windows pane reports
// one column less than the pane, and the picker shows its preview column from 100), builds a
// small layout whose panes run fake programs (no shell prompt is ever visible), runs the picker
// in a zoomed pane, drives it with `pane send-text` / `pane send-keys` and captures each screen
// with `pane read --source visible --ansi`. Then it does the same at 72x20 for the compact still.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderSvg } from "./ansi-to-svg.mjs";

const SESSION = "fzf-demo";
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PICKER = path.join(REPO, "dist", "picker.js");

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const defaultRoot = process.platform === "win32" ? "E:\\herdr-fzf-demo" : "/tmp/herdr-fzf-demo";
const ROOT = path.resolve(argValue("--root") ?? process.env.HERDR_FZF_DEMO_ROOT ?? defaultRoot);
const OUT = path.resolve(argValue("--out") ?? path.join(REPO, "docs", "assets"));
const KEEP_FRAMES = argValue("--keep-frames");
const HIDDEN = path.join(ROOT, ".demo"); // starts with "." so the project scan skips it

// Strings that must never appear in a captured frame: the user name, the home folder and
// Windows profile folders. Split literals keep this file itself clean for the same search.
const FORBIDDEN = [os.userInfo().username, process.env.USERNAME, "App" + "Data", "Te" + "mp\\", "Us" + "ers\\", os.homedir()]
  .filter((s) => typeof s === "string" && s.length >= 3);

// ---------------------------------------------------------------------------
// Herdr helpers (every server call carries --session fzf-demo)
// ---------------------------------------------------------------------------

function herdrRaw(args, opts = {}) {
  return execFileSync("herdr", args, { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], ...opts });
}

function herdr(...args) {
  return herdrRaw(["--session", SESSION, ...args]);
}

function herdrJson(...args) {
  const out = herdr(...args);
  return JSON.parse(out).result;
}

function sessionExists() {
  const list = JSON.parse(herdrRaw(["session", "list", "--json"]));
  return list.sessions.some((s) => s.name === SESSION);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readPane(pane, ansi = true) {
  return herdr("pane", "read", pane, "--source", "visible", ...(ansi ? ["--ansi"] : []));
}

/** Reads a pane until it stops changing: 3 identical reads in a row, after an initial delay. */
async function settle(pane, { delay = 250, timeout = 5000 } = {}) {
  await sleep(delay);
  const end = Date.now() + timeout;
  let last = readPane(pane);
  let same = 0;
  while (Date.now() < end) {
    await sleep(120);
    const now = readPane(pane);
    if (now === last) {
      if (++same >= 2) return now;
    } else {
      same = 0;
      last = now;
    }
  }
  return last;
}

async function waitFor(pane, test, what, timeout = 15000) {
  const end = Date.now() + timeout;
  let text = "";
  while (Date.now() < end) {
    text = readPane(pane, false);
    if (test(text)) return text;
    await sleep(200);
  }
  if (process.env.DEMO_DEBUG) process.stderr.write(`--- ${pane}:\n${scrub(text)}\n---\n`);
  throw new Error(`timed out waiting for ${what} in ${pane}`);
}

/** Debug output only: private strings replaced. */
function scrub(text) {
  let t = text;
  for (const s of FORBIDDEN) t = t.split(s).join("<private>");
  return t;
}

function assertClean(text, where) {
  for (const s of FORBIDDEN) {
    if (text.toLowerCase().includes(s.toLowerCase())) throw new Error(`private text found in ${where}; refusing to use it`);
  }
}

// ---------------------------------------------------------------------------
// Demo data
// ---------------------------------------------------------------------------

const PROJECTS = ["shop-api", "shop-web", "docs", "infra", "mobile-app"];

const README = `# shop-api

Orders, carts and payments for the demo shop.

- \`npm run dev\` starts the API on port 4000
- \`npm test\` runs the test suite
- OpenAPI spec in \`openapi.yaml\`
`;

const DOCS_README = `# docs

Guides for the demo shop: setup, deployment, API reference.

Build the site with \`npm run docs\`.
`;

const CONVERSATIONS = [
  { title: "Add pagination to the orders endpoint", project: "shop-api", branch: "feat/orders-pagination", ageMin: 25,
    prompts: ["Add pagination to the orders endpoint", "Use cursor pagination, not offsets", "Return nextCursor in the response body", "Add tests for an empty page and for the last page"] },
  { title: "Fix the flaky checkout test", project: "shop-web", branch: "fix/checkout-test", ageMin: 140,
    prompts: ["Fix the flaky checkout test", "It fails about one run in five on CI", "Wait for the payment iframe instead of sleeping"] },
  { title: "Write the deployment guide", project: "docs", branch: "main", ageMin: 320,
    prompts: ["Write the deployment guide", "Cover staging and production", "Add a rollback section"] },
  { title: "Move the cart state to a store", project: "shop-web", branch: "refactor/cart-store", ageMin: 1500,
    prompts: ["Move the cart state to a store", "Keep the public hooks the same", "Persist the cart in localStorage"] },
  { title: "Rate limit the login route", project: "shop-api", branch: "feat/rate-limit", ageMin: 2900,
    prompts: ["Rate limit the login route", "Five attempts per minute per IP", "Return 429 with a Retry-After header"] },
  { title: "Terraform module for the queue", project: "infra", branch: "main", ageMin: 4400,
    prompts: ["Terraform module for the queue", "One queue per environment", "Add a dead-letter queue with 5 retries"] },
  { title: "Dark mode for the product page", project: "mobile-app", branch: "feat/dark-mode", ageMin: 5800,
    prompts: ["Dark mode for the product page", "Follow the system setting", "Check the contrast of the price label"] },
  { title: "Explain the refund flow", project: "shop-api", branch: "main", ageMin: 7300,
    prompts: ["Explain the refund flow", "Where is a partial refund handled?"] },
  { title: "Upgrade the web app to the new router", project: "shop-web", branch: "chore/router-upgrade", ageMin: 8700,
    prompts: ["Upgrade the web app to the new router", "List the breaking changes first", "Update the route tests"] },
  { title: "Add a changelog page", project: "docs", branch: "main", ageMin: 10100,
    prompts: ["Add a changelog page", "Generate it from the release tags"] },
  { title: "Push notifications for shipped orders", project: "mobile-app", branch: "feat/push", ageMin: 11600,
    prompts: ["Push notifications for shipped orders", "Only when the user opted in"] },
  { title: "Speed up the CI pipeline", project: "infra", branch: "ci/cache", ageMin: 13000,
    prompts: ["Speed up the CI pipeline", "Cache the node modules between jobs", "Run the lint and test jobs in parallel"] },
];

function uuid(i) {
  return `5d1e0c2a-7b3f-4c9e-9a1d-${String(i + 1).padStart(12, "0")}`;
}

function writeConversations(claudeDir) {
  const now = Date.now();
  CONVERSATIONS.forEach((c, i) => {
    const cwd = path.join(ROOT, c.project);
    const slug = cwd.replace(/[^A-Za-z0-9]/g, "-");
    const dir = path.join(claudeDir, "projects", slug);
    fs.mkdirSync(dir, { recursive: true });
    const id = uuid(i);
    const end = now - c.ageMin * 60_000;
    const lines = [];
    c.prompts.forEach((p, k) => {
      const ts = new Date(end - (c.prompts.length - k) * 4 * 60_000).toISOString();
      lines.push(JSON.stringify({ parentUuid: null, isSidechain: false, type: "user", message: { role: "user", content: p }, uuid: `u${k}`, timestamp: ts, cwd, sessionId: id, gitBranch: c.branch }));
      lines.push(JSON.stringify({ isSidechain: false, type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Done." }] }, uuid: `a${k}`, timestamp: ts, cwd, sessionId: id, gitBranch: c.branch }));
    });
    const file = path.join(dir, `${id}.jsonl`);
    fs.writeFileSync(file, lines.join("\n") + "\n");
    const t = new Date(end);
    fs.utimesSync(file, t, t);
  });
}

// Fake programs shown in the demo panes. Each clears the screen, prints invented output and keeps
// running, so the shell prompt never comes back.
const ESC = "\\x1b";
const PROGRAMS = {
  "api-server": [
    `${ESC}[1mshop-api${ESC}[0m dev server`,
    "",
    `${ESC}[32m✓${ESC}[0m compiled in 812 ms`,
    `${ESC}[36minfo${ESC}[0m  listening on http://localhost:4000`,
    `${ESC}[36minfo${ESC}[0m  GET  /orders?limit=20          200  14 ms`,
    `${ESC}[36minfo${ESC}[0m  GET  /orders?cursor=b3JkLTIw   200  11 ms`,
    `${ESC}[36minfo${ESC}[0m  POST /cart/items               201  23 ms`,
    `${ESC}[33mwarn${ESC}[0m  slow query: orders.list (148 ms)`,
    `${ESC}[36minfo${ESC}[0m  GET  /health                   200   1 ms`,
  ],
  "api-tests": [
    `${ESC}[2m$ npm test${ESC}[0m`,
    "",
    ` ${ESC}[32m✓${ESC}[0m orders › lists the first page ${ESC}[2m(18 ms)${ESC}[0m`,
    ` ${ESC}[32m✓${ESC}[0m orders › follows nextCursor ${ESC}[2m(12 ms)${ESC}[0m`,
    ` ${ESC}[32m✓${ESC}[0m orders › empty page has no cursor ${ESC}[2m(4 ms)${ESC}[0m`,
    ` ${ESC}[32m✓${ESC}[0m cart › adds an item ${ESC}[2m(9 ms)${ESC}[0m`,
    ` ${ESC}[32m✓${ESC}[0m cart › merges duplicates ${ESC}[2m(6 ms)${ESC}[0m`,
    ` ${ESC}[32m✓${ESC}[0m auth › rejects a bad token ${ESC}[2m(3 ms)${ESC}[0m`,
    "",
    `${ESC}[1mTests:${ESC}[0m  ${ESC}[32m42 passed${ESC}[0m, 42 total`,
    `${ESC}[1mTime:${ESC}[0m   2.31 s`,
    "",
    `${ESC}[2mwatching for changes…${ESC}[0m`,
  ],
  "web-dev": [
    `${ESC}[32m${ESC}[1mVITE${ESC}[0m ready in 431 ms`,
    "",
    `  ${ESC}[32m➜${ESC}[0m  Local:   ${ESC}[36mhttp://localhost:5173/${ESC}[0m`,
    `  ${ESC}[2m➜  Network: use --host to expose${ESC}[0m`,
    "",
    `${ESC}[2m10:42:07${ESC}[0m ${ESC}[36m[hmr]${ESC}[0m update /src/cart/CartPanel.tsx`,
    `${ESC}[2m10:42:31${ESC}[0m ${ESC}[36m[hmr]${ESC}[0m update /src/checkout/Pay.tsx`,
  ],
  agent: [
    `${ESC}[1m> Fix the flaky checkout test${ESC}[0m`,
    "",
    `${ESC}[35m●${ESC}[0m Reading src/checkout/Pay.test.tsx`,
    `${ESC}[35m●${ESC}[0m The test sleeps 500 ms before clicking Pay.`,
    `  Waiting for the payment frame instead.`,
    "",
    `${ESC}[35m●${ESC}[0m Update(src/checkout/Pay.test.tsx)`,
    `  ${ESC}[31m- await sleep(500)${ESC}[0m`,
    `  ${ESC}[32m+ await screen.findByTitle("payment")${ESC}[0m`,
    "",
    `${ESC}[33m✻ Running the test 20 times…${ESC}[0m`,
  ],
  "docs-log": [
    `${ESC}[33m4f2a9c1${ESC}[0m ${ESC}[36m(HEAD -> main)${ESC}[0m Add the deployment guide`,
    `${ESC}[33m9b81e07${ESC}[0m Describe staging and production`,
    `${ESC}[33m31c6d52${ESC}[0m Add a rollback section`,
    `${ESC}[33me07a3b8${ESC}[0m Fix broken links in the API page`,
    `${ESC}[33m6d4f210${ESC}[0m Add the changelog page`,
    `${ESC}[33ma13c9e4${ESC}[0m First version of the docs site`,
  ],
};

function writePrograms() {
  for (const [name, lines] of Object.entries(PROGRAMS)) {
    const body = lines.map((l) => JSON.stringify(l).replace(/\\\\x1b/g, "\\x1b")).join(",\n  ");
    const src =
      `process.stdout.write("\\x1b[?25l\\x1b[2J\\x1b[3J\\x1b[H");\n` +
      `const lines = [\n  ${body}\n];\n` +
      `process.stdout.write(lines.join("\\n") + "\\n");\n` +
      `setInterval(() => {}, 1 << 30);\n`;
    fs.writeFileSync(path.join(HIDDEN, `${name}.js`), src);
  }
}

function firstLine(name) {
  return PROGRAMS[name][0].replace(/\\x1b\[[0-9;]*m/g, "");
}

function setupRoot() {
  fs.mkdirSync(ROOT);
  for (const p of PROJECTS) fs.mkdirSync(path.join(ROOT, p));
  fs.writeFileSync(path.join(ROOT, "shop-api", "README.md"), README);
  fs.writeFileSync(path.join(ROOT, "docs", "README.md"), DOCS_README);
  fs.mkdirSync(HIDDEN);
  const pluginConfig = path.join(HIDDEN, "fzf-config");
  fs.mkdirSync(pluginConfig);
  fs.writeFileSync(
    path.join(pluginConfig, "config.json"),
    JSON.stringify({ projectRoots: [ROOT], projectDepth: 1, preview: true, otherSessions: true, claudeSessions: true, claudeSessionsMax: 50, startMode: "normal", popupSize: "auto" }, null, 2),
  );
  writeConversations(path.join(HIDDEN, "claude"));
  writePrograms();
}

// ---------------------------------------------------------------------------
// Server and layout
// ---------------------------------------------------------------------------

let server = null;

async function startServer(cols, rows) {
  const cfg = path.join(HIDDEN, `herdr-${cols}x${rows}.toml`);
  fs.writeFileSync(cfg, `[server]\nheadless_cols = ${cols}\nheadless_rows = ${rows}\n`);
  server = spawn("herdr", ["--session", SESSION, "server"], {
    env: { ...process.env, HERDR_CONFIG_PATH: cfg },
    stdio: "ignore",
    windowsHide: true,
  });
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    await sleep(300);
    try {
      if (/status:\s*running/.test(herdr("status"))) return;
    } catch {
      // not up yet
    }
  }
  throw new Error("the fzf-demo server did not start");
}

async function stopServer() {
  try {
    if (sessionExists()) {
      try { herdrRaw(["session", "stop", SESSION, "--json"]); } catch { /* not running */ }
      await sleep(1000);
      try { herdrRaw(["session", "delete", SESSION, "--json"]); } catch { /* already gone */ }
    }
  } catch {
    // session list failed: nothing more to do here
  }
  if (server && server.exitCode === null) server.kill();
  server = null;
}

async function runIn(pane, program) {
  // wait for the shell to draw something, then replace it with the fake program
  await waitFor(pane, (t) => t.trim() !== "", "a shell", 20000);
  await sleep(800);
  herdr("pane", "run", pane, `node "${path.join(HIDDEN, `${program}.js`)}"`);
}

/** Builds the demo layout and returns the picker's pane id. */
async function buildLayout() {
  const api = herdrJson("workspace", "create", "--cwd", path.join(ROOT, "shop-api"), "--label", "shop-api", "--no-focus");
  const apiServer = api.root_pane.pane_id;
  herdr("tab", "rename", api.tab.tab_id, "server");
  const tests = herdrJson("tab", "create", "--workspace", api.workspace.workspace_id, "--cwd", path.join(ROOT, "shop-api"), "--label", "tests", "--no-focus");
  const apiTests = tests.root_pane.pane_id;

  const web = herdrJson("workspace", "create", "--cwd", path.join(ROOT, "shop-web"), "--label", "shop-web", "--no-focus");
  const webDev = web.root_pane.pane_id;
  const split = herdrJson("pane", "split", webDev, "--direction", "right", "--cwd", path.join(ROOT, "shop-web"), "--no-focus");
  const webAgent = (split.pane ?? split.root_pane ?? split).pane_id;

  herdr("pane", "rename", apiServer, "api server");
  herdr("pane", "rename", apiTests, "test runner");
  herdr("pane", "rename", webDev, "dev server");
  herdr("pane", "rename", webAgent, "agent");

  const docs = herdrJson("workspace", "create", "--cwd", path.join(ROOT, "docs"), "--label", "docs", "--no-focus");
  const docsPane = docs.root_pane.pane_id;

  const scratch = herdrJson(
    "workspace", "create", "--cwd", ROOT, "--label", "scratch", "--focus",
    "--env", `HERDR_PLUGIN_CONFIG_DIR=${path.join(HIDDEN, "fzf-config")}`,
    "--env", `CLAUDE_CONFIG_DIR=${path.join(HIDDEN, "claude")}`,
  );
  const pickerPane = scratch.root_pane.pane_id;

  const runs = [
    [apiServer, "api-server"],
    [apiTests, "api-tests"],
    [webDev, "web-dev"],
    [webAgent, "agent"],
    [docsPane, "docs-log"],
  ];
  for (const [pane, program] of runs) await runIn(pane, program);
  for (const [pane, program] of runs) {
    const want = firstLine(program);
    const text = await waitFor(pane, (t) => t.split(/\r?\n/)[0].trim() === want.trim(), `the ${program} output`);
    assertClean(text, `pane ${pane}`);
  }
  herdr("pane", "report-agent", webAgent, "--source", "herdr-fzf-demo", "--agent", "claude", "--state", "working");
  return pickerPane;
}

async function startPicker(pane) {
  await waitFor(pane, (t) => t.trim() !== "", "a shell", 20000);
  await sleep(800);
  try { herdr("pane", "zoom", pane, "--on"); } catch { /* single pane: nothing to zoom */ }
  herdr("pane", "run", pane, `node "${PICKER}"`);
  await waitFor(pane, (t) => t.includes("Sessions"), "the picker");
  return settle(pane, { delay: 600 });
}

// ---------------------------------------------------------------------------
// The story
// ---------------------------------------------------------------------------

async function key(pane, k) {
  if (k.length === 1) herdr("pane", "send-text", pane, k);
  else herdr("pane", "send-keys", pane, k);
  return settle(pane);
}

async function captureMain() {
  await startServer(101, 28);
  const pane = await buildLayout();
  const frames = [];
  const shot = (text, duration, name) => {
    assertClean(text, `frame ${frames.length + 1}`);
    frames.push({ text, duration, name });
    return text;
  };

  const stills = {};
  stills.tree = shot(await startPicker(pane), 1.6, "tree");
  for (let i = 0; i < 3; i++) shot(await key(pane, "j"), 1.1, "j");
  shot(await key(pane, "/"), 0.8, "filter mode");
  const query = "shop";
  for (let i = 0; i < query.length; i++) {
    const t = shot(await key(pane, query[i]), i === query.length - 1 ? 1.8 : 0.3, `type ${query[i]}`);
    if (i === query.length - 1) stills.filter = t;
  }
  shot(await key(pane, "esc"), 1.0, "esc keeps query");
  shot(await key(pane, "esc"), 1.0, "esc clears");
  shot(await key(pane, "c"), 1.3, "scope c");
  stills.claude = shot(await key(pane, "j"), 1.5, "c: j");
  shot(await key(pane, "d"), 1.5, "scope d");
  shot(await key(pane, "0"), 1.2, "scope 0");
  await stopServer();
  return { frames, stills };
}

async function captureSmall() {
  await startServer(72, 20);
  const pane = await buildLayout();
  const text = await startPicker(pane);
  assertClean(text, "small frame");
  await stopServer();
  return text;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  if (!fs.existsSync(PICKER)) throw new Error("dist/picker.js not found: run `npm run build` first");
  if (sessionExists()) throw new Error(`a Herdr session named ${SESSION} already exists; delete it first`);
  if (fs.existsSync(ROOT)) throw new Error(`the demo root ${ROOT} already exists; remove it or pass --root`);

  let createdRoot = false;
  const onSignal = () => {
    cleanup(createdRoot).finally(() => process.exit(130));
  };
  process.on("SIGINT", onSignal);
  try {
    setupRoot();
    createdRoot = true;
    const { frames, stills } = await captureMain();
    const small = await captureSmall();

    fs.mkdirSync(OUT, { recursive: true });
    const main = { cols: 100, rows: 28 };
    fs.writeFileSync(path.join(OUT, "demo.svg"), renderSvg(frames, main));
    fs.writeFileSync(path.join(OUT, "tree.svg"), renderSvg([{ text: stills.tree }], main));
    fs.writeFileSync(path.join(OUT, "filter.svg"), renderSvg([{ text: stills.filter }], main));
    fs.writeFileSync(path.join(OUT, "claude.svg"), renderSvg([{ text: stills.claude }], main));
    fs.writeFileSync(path.join(OUT, "small.svg"), renderSvg([{ text: small }], { cols: 71, rows: 20 }));

    if (KEEP_FRAMES) {
      fs.mkdirSync(KEEP_FRAMES, { recursive: true });
      const manifest = { frames: [] };
      frames.forEach((f, i) => {
        const file = `${String(i + 1).padStart(2, "0")}.ans`;
        fs.writeFileSync(path.join(KEEP_FRAMES, file), f.text);
        manifest.frames.push({ file, duration: f.duration, name: f.name });
      });
      fs.writeFileSync(path.join(KEEP_FRAMES, "small.ans"), small);
      fs.writeFileSync(path.join(KEEP_FRAMES, "manifest.json"), JSON.stringify(manifest, null, 2));
    }
    const total = frames.reduce((s, f) => s + f.duration, 0);
    process.stdout.write(`captured ${frames.length} frames (${total.toFixed(1)} s) into ${OUT}\n`);
  } finally {
    process.off("SIGINT", onSignal);
    await cleanup(createdRoot);
  }
}

async function cleanup(createdRoot) {
  await stopServer();
  if (createdRoot) {
    for (let i = 0; i < 5; i++) {
      try {
        fs.rmSync(ROOT, { recursive: true, force: true });
        break;
      } catch {
        await sleep(1000); // a pane process may still hold a file for a moment
      }
    }
  }
}

main().catch((err) => {
  process.stderr.write(`capture-demo: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
