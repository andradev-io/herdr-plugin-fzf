import { test } from "node:test";
import assert from "node:assert/strict";
import { nextScope, parseQuery } from "./query.js";
import { SCOPES } from "./types.js";

test("parseQuery: each scope letter selects its scope", () => {
  assert.deepEqual(parseQuery("s foo"), { scope: "session", query: "foo" });
  assert.deepEqual(parseQuery("w foo"), { scope: "workspace", query: "foo" });
  assert.deepEqual(parseQuery("t foo"), { scope: "tab", query: "foo" });
  assert.deepEqual(parseQuery("p foo"), { scope: "pane", query: "foo" });
  assert.deepEqual(parseQuery("a foo"), { scope: "agent", query: "foo" });
  assert.deepEqual(parseQuery("d foo"), { scope: "project", query: "foo" });
  assert.deepEqual(parseQuery("c foo"), { scope: "claude", query: "foo" });
  assert.deepEqual(parseQuery("c "), { scope: "claude", query: "" });
});

test("parseQuery: letter plus space gives empty query", () => {
  assert.deepEqual(parseQuery("s "), { scope: "session", query: "" });
  assert.deepEqual(parseQuery("d "), { scope: "project", query: "" });
});

test("parseQuery: only the first space is consumed", () => {
  assert.deepEqual(parseQuery("w  bar baz"), { scope: "workspace", query: " bar baz" });
});

test("parseQuery: non-matching inputs are plain queries", () => {
  for (const raw of ["", "s", "tab", "S foo", " s foo", "x foo", "sfoo", "C foo", "cfoo", "foo s bar", "1 foo"]) {
    assert.deepEqual(parseQuery(raw), { scope: null, query: raw }, raw);
  }
});

test("nextScope: forward cycles through SCOPES with wraparound", () => {
  assert.equal(nextScope("all", 1), "session");
  assert.equal(nextScope("agent", 1), "project");
  assert.equal(nextScope("project", 1), "claude");
  assert.equal(nextScope("claude", 1), "all");
  let s = SCOPES[0]!;
  for (let i = 0; i < SCOPES.length; i++) s = nextScope(s, 1);
  assert.equal(s, SCOPES[0]);
});

test("nextScope: backward cycles with wraparound", () => {
  assert.equal(nextScope("all", -1), "claude");
  assert.equal(nextScope("session", -1), "all");
  assert.equal(nextScope("project", -1), "agent");
});
