// All data here is synthetic: invented prompts and paths in temp folders. Never reads the real ~/.claude.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  claudeItems,
  claudePreviewLines,
  claudeProjectsDir,
  cleanPrompt,
  formatAge,
  isSessionId,
  listClaudeSessions,
  readClaudeSession,
  TITLE_MAX,
  UNTITLED,
  userPromptText,
  type ClaudeSession,
} from "./claude.js";
import { itemPreviewSource } from "./preview.js";

let tmp = "";
let n = 0;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-fzf-claude-"));
});
after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function freshDir(name = "d"): string {
  n += 1;
  const d = path.join(tmp, `${name}${n}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function uuid(i: number): string {
  return `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
}

const CWD = path.join("C:", "work", "demo-proj");

interface UserOpts {
  sessionId?: string;
  cwd?: string;
  branch?: string;
  sidechain?: boolean;
  meta?: boolean;
}

function user(content: unknown, o: UserOpts = {}): string {
  return JSON.stringify({
    parentUuid: null,
    isSidechain: o.sidechain ?? false,
    type: "user",
    message: { role: "user", content },
    uuid: "u",
    timestamp: "2026-12-01T10:00:00.000Z",
    cwd: o.cwd ?? CWD,
    sessionId: o.sessionId ?? "s",
    gitBranch: o.branch ?? "main",
    ...(o.meta ? { isMeta: true } : {}),
  });
}

function assistant(text: string, o: UserOpts = {}): string {
  return JSON.stringify({
    isSidechain: o.sidechain ?? false,
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text }] },
    cwd: o.cwd ?? CWD,
    sessionId: o.sessionId ?? "s",
    gitBranch: o.branch ?? "main",
  });
}

const queue = JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: "2026-12-01T10:00:00.000Z", sessionId: "s" });
const title = (t: string): string => JSON.stringify({ type: "custom-title", customTitle: t, sessionId: "s" });
const lastPrompt = (t: string): string => JSON.stringify({ type: "last-prompt", lastPrompt: t, sessionId: "s" });

function writeSession(dir: string, id: string, lines: string[], mtime?: Date): string {
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, lines.join("\n") + "\n");
  if (mtime) fs.utimesSync(file, mtime, mtime);
  return file;
}

// ---- paths and ids ----

test("claudeProjectsDir: CLAUDE_CONFIG_DIR override, else <home>/.claude", () => {
  assert.equal(claudeProjectsDir({}, path.join("H", "me")), path.join("H", "me", ".claude", "projects"));
  assert.equal(claudeProjectsDir({ CLAUDE_CONFIG_DIR: path.join("X", "cfg") }, "H"), path.join("X", "cfg", "projects"));
  assert.equal(claudeProjectsDir({ CLAUDE_CONFIG_DIR: "  " }, "H"), path.join("H", ".claude", "projects"));
});

test("isSessionId accepts UUIDs only", () => {
  assert.ok(isSessionId(uuid(1)));
  assert.ok(isSessionId("ABCDEF01-2345-6789-abcd-ef0123456789"));
  for (const bad of ["", "abc", `${uuid(1)} `, `${uuid(1)};rm -rf /`, "--help", uuid(1).replace(/-/g, "")]) assert.ok(!isSessionId(bad), bad);
});

// ---- prompt cleaning ----

test("cleanPrompt: wrappers, commands, whitespace and length", () => {
  const cmd = (name: string, args: string): string =>
    `<command-message>${name.slice(1)}</command-message>\n<command-name>${name}</command-name>\n<command-args>${args}</command-args>`;
  assert.equal(cleanPrompt(cmd("/clear", "")), "");
  assert.equal(cleanPrompt(cmd("/review", "  check the parser ")), "/review check the parser");
  assert.equal(cleanPrompt("<system-reminder>\ninjected text\n</system-reminder>\n  Rename   the\n\nwidget  "), "Rename the widget");
  assert.equal(cleanPrompt("<local-command-stdout>output</local-command-stdout>"), "");
  assert.equal(cleanPrompt("<local-command-caveat>Caveat: generated</local-command-caveat>"), "");
  assert.equal(cleanPrompt("/compact"), "");
  assert.equal(cleanPrompt("[Request interrupted by user]"), "");
  assert.equal(cleanPrompt("<pasted_content>a b</pasted_content> please sort it"), "a b please sort it");
  assert.equal(cleanPrompt("<bash-input>ls -la</bash-input>"), "ls -la");
  const long = cleanPrompt("word ".repeat(60));
  assert.equal(Array.from(long).length, TITLE_MAX);
  assert.ok(long.endsWith("\u2026"));
  assert.equal(Array.from(cleanPrompt("x".repeat(300), 20)).length, 20);
});

test("userPromptText: typed text only", () => {
  assert.equal(userPromptText(JSON.parse(user("hello"))), "hello");
  assert.equal(userPromptText(JSON.parse(user([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }]))), "a\nb");
  assert.equal(userPromptText(JSON.parse(user([{ type: "tool_result", content: "x" }]))), undefined);
  assert.equal(userPromptText(JSON.parse(user("hi", { meta: true }))), undefined);
  assert.equal(userPromptText(JSON.parse(user("hi", { sidechain: true }))), undefined);
  assert.equal(userPromptText(JSON.parse(assistant("hi"))), undefined);
  assert.equal(userPromptText({ type: "user", message: null }), undefined);
});

// ---- one file ----

test("readClaudeSession: fields, explicit title, branch from the newest line", async () => {
  const dir = freshDir();
  const file = writeSession(dir, uuid(1), [
    queue,
    user("first invented prompt", { sessionId: "parent-id", branch: "old" }),
    assistant("reply", { branch: "feature/x" }),
    title("Invented session title"),
  ]);
  const s = await readClaudeSession(file);
  assert.ok(s);
  assert.equal(s.id, uuid(1), "id comes from the file name");
  assert.equal(s.cwd, CWD);
  assert.equal(s.title, "Invented session title");
  assert.equal(s.gitBranch, "feature/x");
  assert.equal(s.file, file);
  assert.ok(s.modified instanceof Date);
});

test("readClaudeSession: title fallbacks", async () => {
  const dir = freshDir();
  const cmdOnly = "<command-name>/init</command-name><command-message>init</command-message><command-args></command-args>";
  const a = await readClaudeSession(writeSession(dir, uuid(1), [user(cmdOnly), user([{ type: "tool_result", content: "r" }]), user("the real question")]));
  assert.equal(a?.title, "the real question");
  const b = await readClaudeSession(writeSession(dir, uuid(2), [user(cmdOnly), user("<system-reminder>only this</system-reminder>")]));
  assert.equal(b?.title, UNTITLED);
  const c = await readClaudeSession(writeSession(dir, uuid(3), [user("first ask"), JSON.stringify({ type: "summary", summary: "Invented summary", leafUuid: "l" })]));
  assert.equal(c?.title, "Invented summary");
  const d = await readClaudeSession(writeSession(dir, uuid(4), [user(cmdOnly), lastPrompt("prompt from the last-prompt line")]));
  assert.equal(d?.title, "prompt from the last-prompt line");
  const e = await readClaudeSession(writeSession(dir, uuid(5), [user("ask"), title("   ")]));
  assert.equal(e?.title, "ask", "a blank custom title is ignored");
});

test("readClaudeSession: sidechain, empty, no user, unreadable and corrupt files", async () => {
  const dir = freshDir();
  assert.equal(await readClaudeSession(writeSession(dir, uuid(1), [user("sub task", { sidechain: true }), assistant("x", { sidechain: true })])), null);
  fs.writeFileSync(path.join(dir, `${uuid(2)}.jsonl`), "");
  assert.equal(await readClaudeSession(path.join(dir, `${uuid(2)}.jsonl`)), null);
  assert.equal(await readClaudeSession(writeSession(dir, uuid(3), [queue, assistant("no user here")])), null);
  assert.equal(await readClaudeSession(path.join(dir, "missing.jsonl")), null);
  const corrupt = await readClaudeSession(writeSession(dir, uuid(4), ["{not json", "garbage", "[1,2]", user("survives corruption"), '{"type":"user","cut']));
  assert.equal(corrupt?.title, "survives corruption");
});

test("readClaudeSession: bounded reads on a large file stay fast", async (t) => {
  const dir = freshDir();
  const filler = assistant("f".repeat(2000));
  const lines = [queue, user("invented opening prompt", { branch: "dev" })];
  let size = 0;
  while (size < 12 * 1024 * 1024) {
    lines.push(filler);
    size += filler.length + 1;
  }
  const withTitle = writeSession(dir, uuid(1), [...lines, title("Invented title at the end")]);
  const noTitle = writeSession(dir, uuid(2), lines);
  // a 3 MB last line: the tail chunk starts inside it and must ignore the cut part
  const hugeLast = writeSession(dir, uuid(3), [...lines.slice(0, 50), assistant("z".repeat(3 * 1024 * 1024))]);
  assert.ok(fs.statSync(withTitle).size > 12 * 1024 * 1024);

  const t0 = performance.now();
  const a = await readClaudeSession(withTitle);
  const ms = performance.now() - t0;
  t.diagnostic(`12 MB file read in ${ms.toFixed(1)} ms`);
  assert.equal(a?.title, "Invented title at the end");
  assert.ok(ms < 1000, `took ${ms} ms`);
  assert.equal((await readClaudeSession(noTitle))?.title, "invented opening prompt");
  const h = await readClaudeSession(hugeLast);
  assert.equal(h?.title, "invented opening prompt");
  assert.equal(h?.gitBranch, "main", "the tail chunk has no complete line, so the branch comes from the head");
});

// ---- listing ----

test("listClaudeSessions: newest first, max, skips bad files and replaces them", async () => {
  const root = freshDir("projects");
  const p1 = path.join(root, "C--work-one");
  const p2 = path.join(root, "C--work-two");
  fs.mkdirSync(p1);
  fs.mkdirSync(p2);
  const at = (minutesAgo: number): Date => new Date(Date.now() - minutesAgo * 60_000);
  writeSession(p1, uuid(1), [user("oldest")], at(50));
  writeSession(p2, uuid(2), [user("middle")], at(30));
  writeSession(p1, uuid(3), [user("newer")], at(20));
  writeSession(p2, uuid(4), [user("sub", { sidechain: true })], at(10)); // sidechain, skipped
  fs.writeFileSync(path.join(p1, `${uuid(5)}.jsonl`), ""); // empty, skipped
  fs.utimesSync(path.join(p1, `${uuid(5)}.jsonl`), at(5), at(5));
  writeSession(p2, uuid(6), [user("newest")], at(1));
  fs.writeFileSync(path.join(p1, "notes.txt"), "not a session");
  fs.mkdirSync(path.join(p1, uuid(7))); // per-session subfolder, not a file
  fs.writeFileSync(path.join(root, `${uuid(8)}.jsonl`), user("top-level file, not in a project folder"));

  const all = await listClaudeSessions(root, { max: 50 });
  assert.deepEqual(all.map((s) => s.title), ["newest", "newer", "middle", "oldest"]);
  const top2 = await listClaudeSessions(root, { max: 2 });
  assert.deepEqual(top2.map((s) => s.title), ["newest", "newer"], "skipped files are replaced by older ones");
  const recent = await listClaudeSessions(root, { max: 50, maxAgeDays: 25 / 1440 });
  assert.deepEqual(recent.map((s) => s.title), ["newest", "newer"]);
  assert.deepEqual(await listClaudeSessions(root, { max: 0 }), []);
  assert.deepEqual(await listClaudeSessions(path.join(root, "nope"), { max: 5 }), []);
});

// ---- items ----

test("formatAge with an injected now", () => {
  const now = new Date("2026-12-17T12:00:00Z");
  const ago = (ms: number): Date => new Date(now.getTime() - ms);
  assert.equal(formatAge(ago(30_000), now), "now");
  assert.equal(formatAge(ago(5 * 60_000 + 10_000), now), "5m");
  assert.equal(formatAge(ago(59 * 60_000), now), "59m");
  assert.equal(formatAge(ago(3 * 3_600_000), now), "3h");
  assert.equal(formatAge(ago(2 * 86_400_000 + 5), now), "2d");
  assert.equal(formatAge(ago(400 * 86_400_000), now), "400d");
  assert.equal(formatAge(new Date(now.getTime() + 60_000), now), "now");
});

test("claudeItems: item shape", () => {
  const now = new Date("2026-12-17T12:00:00Z");
  const sessions: ClaudeSession[] = [
    { id: uuid(1), cwd: "/home/u/code/app", title: "Invented title", modified: new Date(now.getTime() - 3 * 3_600_000), gitBranch: "main", file: "/f/1.jsonl" },
    { id: uuid(2), cwd: "D:\\work\\tool\\", title: UNTITLED, modified: now, file: "/f/2.jsonl" },
  ];
  assert.deepEqual(claudeItems(sessions, now), [
    {
      kind: "claude",
      id: uuid(1),
      label: "Invented title",
      detail: "app · 3h · main · /home/u/code/app",
      target: { session_id: uuid(1), cwd: "/home/u/code/app", file: "/f/1.jsonl" },
    },
    {
      kind: "claude",
      id: uuid(2),
      label: UNTITLED,
      detail: "tool · now · D:\\work\\tool\\",
      target: { session_id: uuid(2), cwd: "D:\\work\\tool\\", file: "/f/2.jsonl" },
    },
  ]);
});

// ---- preview ----

test("claudePreviewLines: last prompts, one line each, wrappers skipped", async () => {
  const dir = freshDir();
  const lines: string[] = [];
  for (let i = 1; i <= 15; i++) {
    lines.push(user(`invented prompt ${i}\nsecond line`), assistant(`answer ${i}`));
  }
  lines.push(user("<command-name>/clear</command-name><command-args></command-args>"), user([{ type: "tool_result", content: "r" }]));
  const file = writeSession(dir, uuid(1), lines);
  assert.deepEqual(await claudePreviewLines(file, 3), [
    "> invented prompt 13 second line",
    "> invented prompt 14 second line",
    "> invented prompt 15 second line",
  ]);
  assert.equal((await claudePreviewLines(file)).length, 12);

  const big = [user("opening")];
  for (let i = 0; i < 3000; i++) big.push(assistant("b".repeat(2000)));
  big.push(user("late invented prompt"), lastPrompt("late invented prompt"));
  assert.deepEqual(await claudePreviewLines(writeSession(dir, uuid(2), big)), ["> late invented prompt"]);

  const onlyLast = writeSession(dir, uuid(3), [assistant("x"), lastPrompt("from last-prompt")]);
  assert.deepEqual(await claudePreviewLines(onlyLast), ["> from last-prompt"]);
  await assert.rejects(claudePreviewLines(path.join(dir, "missing.jsonl")));
});

test("itemPreviewSource: claude items preview their file", async () => {
  const dir = freshDir();
  const file = writeSession(dir, uuid(1), [user("invented preview prompt")]);
  const [it] = claudeItems([{ id: uuid(1), cwd: CWD, title: "t", modified: new Date(), file }], new Date());
  assert.ok(it);
  const client = {
    readPane: async (): Promise<string> => {
      throw new Error("must not read a pane");
    },
    withSession() {
      return client;
    },
  };
  const src = itemPreviewSource(it, client);
  assert.equal(src?.key, `claude:${file}`);
  assert.deepEqual(await src?.load(), ["> invented preview prompt"]);
  assert.equal(itemPreviewSource({ ...it, target: { session_id: uuid(1) } }, client), null);
});
