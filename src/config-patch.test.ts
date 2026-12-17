import { test } from "node:test";
import assert from "node:assert/strict";
import { ACTION, bindingBlock, KEY, normalizeKey, patchConfig } from "./config-patch.js";

const BLOCK = bindingBlock();

const EXAMPLE = `onboarding = false
[update]
channel = "preview"

[ui]
show_agent_labels_on_pane_borders = true

[[keys.command]]
key = "prefix+a"
type = "plugin_action"
command = "dev-vinicius-andrade.herdr-allow-once.toggle"
description = "toggle herdr-allow-once"

[ui.sidebar.spaces]
rows = [
    ["state_icon", "workspace", { token = "$allow_once", fg = "#a6e3a1" }],
]

[[keys.command]]
key = "prefix+e"
type = "shell"
command = "herdr plugin pane open --plugin x --entrypoint config"
description = "edit rules"
`;

function added(text: string): string {
  const r = patchConfig(text);
  assert.equal(r.status, "added");
  return r.status === "added" ? r.text : "";
}

test("block text is the documented one", () => {
  assert.equal(
    BLOCK,
    '[[keys.command]]\nkey = "prefix+shift+f"\ntype = "plugin_action"\ncommand = "andradev-io.herdr-fzf.open"\ndescription = "herdr-fzf: open picker"\n',
  );
  assert.equal(ACTION, "andradev-io.herdr-fzf.open");
  assert.equal(KEY, "prefix+shift+f");
});

test("empty and whitespace-only text yield just the block", () => {
  assert.equal(added(""), BLOCK);
  assert.equal(added("  \n\t\n"), BLOCK);
  assert.equal(added("\r\n"), BLOCK);
});

test("example config: block appended after one blank line, prefix byte-identical", () => {
  const out = added(EXAMPLE);
  assert.ok(out.startsWith(EXAMPLE));
  assert.equal(out, EXAMPLE + "\n" + BLOCK);
});

test("CRLF line endings are preserved", () => {
  const crlf = EXAMPLE.replace(/\n/g, "\r\n");
  const out = added(crlf);
  assert.equal(out, crlf + "\r\n" + BLOCK.replace(/\n/g, "\r\n"));
  assert.ok(!/[^\r]\n/.test(out), "no bare LF");
});

test("file without trailing newline", () => {
  assert.equal(added("onboarding = false"), "onboarding = false\n\n" + BLOCK);
  assert.equal(added("a = 1\r\nb = 2"), "a = 1\r\nb = 2\r\n\r\n" + BLOCK.replace(/\n/g, "\r\n"));
});

test("file already ending with a blank line gets no extra blank line", () => {
  assert.equal(added("a = 1\n\n"), "a = 1\n\n" + BLOCK);
  assert.equal(added("a = 1\n\n\n"), "a = 1\n\n\n" + BLOCK);
});

test("already-bound on the same key", () => {
  assert.deepEqual(patchConfig(EXAMPLE + "\n" + BLOCK), { status: "already-bound" });
});

test("already-bound on a different key (user moved it)", () => {
  const text = `[[keys.command]]
key = "prefix+o"
type = "plugin_action"
command = "andradev-io.herdr-fzf.open"
`;
  assert.deepEqual(patchConfig(text), { status: "already-bound" });
});

test("already-bound with single quotes, spaces and trailing comment", () => {
  const text = `[[ keys.command ]]   # mine
key   =   'prefix+o'
command='andradev-io.herdr-fzf.open'   # moved
`;
  assert.deepEqual(patchConfig(text), { status: "already-bound" });
});

test("key-taken by another [[keys.command]] block", () => {
  const text = `[[keys.command]]
key = "prefix+shift+f"
type = "shell"
command = "echo hi"
`;
  const r = patchConfig(text);
  assert.equal(r.status, "key-taken");
  assert.ok(r.status === "key-taken" && r.by.includes("keys.command") && r.by.includes("echo hi"), JSON.stringify(r));
});

test("key-taken by a [keys] built-in binding", () => {
  const text = `[keys]
new_tab = "prefix+c"
find = "prefix+shift+f"
`;
  assert.deepEqual(patchConfig(text), { status: "key-taken", by: "keys.find" });
});

test("key-taken by a dotted root key and a [keys.x] subtable", () => {
  assert.deepEqual(patchConfig('keys.find = "prefix+shift+f"\n'), { status: "key-taken", by: "keys.find" });
  assert.deepEqual(patchConfig('[keys.pane]\nfind = "prefix+shift+f"\n'), { status: "key-taken", by: "keys.pane.find" });
});

test("key-taken with different case, spacing and modifier order", () => {
  for (const k of ["Prefix+Shift+F", "prefix + shift + f", " PREFIX+SHIFT+F ", "shift+prefix+f"]) {
    const text = `[[keys.command]]\nkey = "${k}"\ncommand = "other"\n`;
    assert.equal(patchConfig(text).status, "key-taken", k);
    assert.equal(patchConfig(`[keys]\nfoo = "${k}"\n`).status, "key-taken", k);
  }
  assert.equal(normalizeKey("Prefix + Shift+F"), normalizeKey(KEY));
});

test("a different key does not count as taken", () => {
  const text = `[keys]\nfoo = "prefix+f"\nbar = "prefix+shift+g"\n`;
  assert.equal(patchConfig(text).status, "added");
});

test("commented-out block does not count", () => {
  const text = `a = 1
# [[keys.command]]
# key = "prefix+shift+f"
# command = "andradev-io.herdr-fzf.open"
    # key = "prefix+shift+f"
`;
  assert.equal(added(text), text + "\n" + BLOCK);
});

test("shell command string containing the key text does not count", () => {
  const text = `[[keys.command]]
key = "prefix+e"
type = "shell"
command = "herdr notify 'press prefix+shift+f' andradev-io.herdr-fzf.open"
description = "key = \\"prefix+shift+f\\""
`;
  assert.equal(patchConfig(text).status, "added");
});

test("words inside a multi-line array or string are not bindings", () => {
  const text = `[ui.sidebar.spaces]
rows = [
    ["state_icon", "workspace"],
[keys]
    { key = "prefix+shift+f", command = "andradev-io.herdr-fzf.open" },
]
notes = """
[[keys.command]]
key = "prefix+shift+f"
command = "andradev-io.herdr-fzf.open"
"""
lit = '''
[keys]
find = "prefix+shift+f"
'''
`;
  assert.equal(patchConfig(text).status, "added");
});

test("a block ends at the next table header", () => {
  const text = `[[keys.command]]
key = "prefix+e"
command = "x"

[ui]
key = "prefix+shift+f"
command = "andradev-io.herdr-fzf.open"
`;
  assert.equal(patchConfig(text).status, "added");
});

test("inline keys.command array is understood", () => {
  assert.equal(
    patchConfig('[keys]\ncommand = [ { key = "prefix+o", command = "andradev-io.herdr-fzf.open" } ]\n').status,
    "already-bound",
  );
  assert.equal(patchConfig('[keys]\ncommand = [ { key = "prefix+shift+f", command = "x" } ]\n').status, "key-taken");
});

test("idempotence: patching the added output yields already-bound", () => {
  for (const t of ["", EXAMPLE, EXAMPLE.replace(/\n/g, "\r\n"), "a = 1"]) {
    assert.deepEqual(patchConfig(added(t)), { status: "already-bound" });
  }
});

test("malformed input does not throw or hang", () => {
  for (const t of ['a = "unterminated\n', "[[keys.command\nkey = 1", "rows = [\n1,\n", "= = =", '"""', "[", "x = {", "\uFEFFa = 1\n"]) {
    assert.doesNotThrow(() => patchConfig(t), t);
  }
});
