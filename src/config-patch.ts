// Pure patcher for the user's Herdr config.toml: adds the herdr-fzf keybinding
// block unless the action is already bound or the key is already in use.
// No TOML library (zero runtime deps): a small tolerant scanner reads just
// enough structure (table headers, keys, string/array/inline-table values) to
// tell real bindings from comments, multi-line arrays and unrelated strings.
// The original text is never rewritten; the block is only appended.

export const ACTION = "andradev-io.herdr-fzf.open";
export const KEY = "prefix+shift+f";

export type PatchResult =
  | { status: "added"; text: string }
  | { status: "already-bound" }
  | { status: "key-taken"; by: string };

/** The TOML block this plugin appends, with the given key and line ending. */
export function bindingBlock(key: string = KEY, eol: string = "\n"): string {
  return [
    "[[keys.command]]",
    `key = "${key}"`,
    'type = "plugin_action"',
    `command = "${ACTION}"`,
    'description = "herdr-fzf: open picker"',
  ]
    .map((line) => line + eol)
    .join("");
}

/** Case-insensitive, whitespace-free, modifier-order-free form of a key spec. */
export function normalizeKey(spec: string): string {
  return spec.toLowerCase().replace(/\s+/g, "").split("+").sort().join("+");
}

export function patchConfig(text: string): PatchResult {
  const { blocks, bindings } = scanBindings(text);

  if (blocks.some((b) => b.command !== undefined && b.command.trim() === ACTION)) {
    return { status: "already-bound" };
  }

  const wanted = normalizeKey(KEY);
  for (const b of blocks) {
    if (b.keys.some((k) => normalizeKey(k) === wanted)) {
      const what = b.command !== undefined ? ` running "${b.command}"` : "";
      return { status: "key-taken", by: `[[${b.table}]] block${what}` };
    }
  }
  for (const b of bindings) {
    if (b.keys.some((k) => normalizeKey(k) === wanted)) {
      return { status: "key-taken", by: b.name };
    }
  }

  if (text.trim() === "") return { status: "added", text: bindingBlock(KEY, "\n") };

  const eol = detectEol(text);
  let sep: string;
  if (/\n[ \t]*\r?\n[ \t\r\n]*$/.test(text)) {
    // Already ends with a blank line: add at most a line break, never strip bytes.
    sep = /\n$/.test(text) ? "" : eol;
  } else if (/\n$/.test(text)) {
    sep = eol;
  } else {
    sep = eol + eol;
  }
  return { status: "added", text: text + sep + bindingBlock(KEY, eol) };
}

function detectEol(text: string): string {
  const i = text.indexOf("\n");
  return i > 0 && text[i - 1] === "\r" ? "\r\n" : "\n";
}

// ---------------------------------------------------------------------------
// Scanner

type TomlValue = string | null | TomlValue[] | { [key: string]: TomlValue };

interface CommandBlock {
  table: string; // e.g. "keys.command"
  keys: string[];
  command?: string;
}

interface Binding {
  name: string; // e.g. "keys.new_tab"
  keys: string[];
}

function isTable(v: TomlValue): v is { [key: string]: TomlValue } {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function strings(v: TomlValue | undefined): string[] {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.flatMap((x) => strings(x));
  if (v !== undefined && isTable(v)) return Object.values(v).flatMap((x) => strings(x));
  return [];
}

/**
 * Finds every keybinding-like definition under `keys`:
 * - blocks: `[[keys.*]]` array-of-tables entries (and inline `keys.command = [{...}]`)
 * - bindings: string values anywhere else under `keys` (`[keys]`, `[keys.x]`, `keys.x = ...`)
 */
function scanBindings(text: string): { blocks: CommandBlock[]; bindings: Binding[] } {
  const blocks: CommandBlock[] = [];
  const bindings: Binding[] = [];
  const p = new Parser(text);

  let table: string[] = [];
  let inArrayTable = false;
  let block: CommandBlock | null = null;
  let valid = true; // false after a malformed header: ignore its entries

  const visit = (path: string[], value: TomlValue): void => {
    if (path[0] !== "keys" || path.length < 2) {
      if (path.length === 1 && path[0] === "keys" && isTable(value)) {
        for (const [k, v] of Object.entries(value)) visit([...path, k], v);
      }
      return;
    }
    if (isTable(value)) {
      for (const [k, v] of Object.entries(value)) visit([...path, k], v);
      return;
    }
    if (path.length === 2 && path[1] === "command" && Array.isArray(value)) {
      for (const el of value) {
        if (!isTable(el)) continue;
        const cmd = el["command"];
        blocks.push({
          table: "keys.command",
          keys: strings(el["key"]),
          ...(typeof cmd === "string" ? { command: cmd } : {}),
        });
      }
      return;
    }
    bindings.push({ name: path.join("."), keys: strings(value) });
  };

  for (const ev of p.events()) {
    if (ev.kind === "header") {
      valid = ev.path !== null;
      table = ev.path ?? [];
      inArrayTable = ev.array;
      block = null;
      if (valid && ev.array && table[0] === "keys" && table.length >= 2) {
        block = { table: table.join("."), keys: [] };
        blocks.push(block);
      }
      continue;
    }
    if (!valid) continue;
    if (inArrayTable) {
      if (block === null) continue;
      const name = ev.key.join(".");
      if (name === "key") block.keys = strings(ev.value);
      else if (name === "command" && typeof ev.value === "string") block.command = ev.value;
      continue;
    }
    visit([...table, ...ev.key], ev.value);
  }
  return { blocks, bindings };
}

type ScanEvent =
  | { kind: "header"; path: string[] | null; array: boolean }
  | { kind: "entry"; key: string[]; value: TomlValue };

class Parser {
  private pos = 0;
  constructor(private readonly s: string) {}

  *events(): Generator<ScanEvent> {
    const s = this.s;
    while (this.pos < s.length) {
      this.skipSpace(true);
      if (this.pos >= s.length) break;
      if (s[this.pos] === "[") {
        const array = s[this.pos + 1] === "[";
        this.pos += array ? 2 : 1;
        let path = this.keyPath();
        this.skipSpace(false);
        if (path !== null && s.startsWith(array ? "]]" : "]", this.pos)) {
          this.pos += array ? 2 : 1;
        } else {
          path = null;
        }
        yield { kind: "header", path, array };
        this.skipLine();
        continue;
      }
      const key = this.keyPath();
      this.skipSpace(false);
      if (key !== null && s[this.pos] === "=") {
        this.pos++;
        this.skipSpace(false);
        const value = this.value();
        yield { kind: "entry", key, value };
      }
      this.skipLine();
    }
  }

  /** Skips blanks and comments; newlines too when `lines` is set. */
  private skipSpace(lines: boolean): void {
    const s = this.s;
    while (this.pos < s.length) {
      const c = s[this.pos];
      if (c === " " || c === "\t" || c === "\uFEFF") this.pos++;
      else if (lines && (c === "\r" || c === "\n")) this.pos++;
      else if (c === "#") {
        while (this.pos < s.length && s[this.pos] !== "\n") this.pos++;
        if (!lines) return;
      } else return;
    }
  }

  /** Moves past the end of the current line (rest of line is ignored). */
  private skipLine(): void {
    const i = this.s.indexOf("\n", this.pos);
    this.pos = i === -1 ? this.s.length : i + 1;
  }

  private keyPath(): string[] | null {
    const s = this.s;
    const parts: string[] = [];
    for (;;) {
      this.skipSpace(false);
      const c = s[this.pos];
      if (c === '"' && !s.startsWith('"""', this.pos)) parts.push(this.basicString());
      else if (c === "'" && !s.startsWith("'''", this.pos)) parts.push(this.literalString());
      else {
        const m = /^[A-Za-z0-9_-]+/.exec(s.slice(this.pos, this.pos + 256));
        if (m === null) return null;
        parts.push(m[0]);
        this.pos += m[0].length;
      }
      this.skipSpace(false);
      if (s[this.pos] !== ".") return parts;
      this.pos++;
    }
  }

  private value(): TomlValue {
    const s = this.s;
    const c = s[this.pos];
    if (c === '"') return s.startsWith('"""', this.pos) ? this.multiline('"""') : this.basicString();
    if (c === "'") return s.startsWith("'''", this.pos) ? this.multiline("'''") : this.literalString();
    if (c === "[") {
      this.pos++;
      const arr: TomlValue[] = [];
      while (this.pos < s.length) {
        this.skipSpace(true);
        const d = s[this.pos];
        if (d === undefined) break;
        if (d === "]") {
          this.pos++;
          break;
        }
        if (d === ",") {
          this.pos++;
          continue;
        }
        const before = this.pos;
        arr.push(this.value());
        if (this.pos === before) this.pos++;
      }
      return arr;
    }
    if (c === "{") {
      this.pos++;
      const obj: { [key: string]: TomlValue } = {};
      while (this.pos < s.length) {
        this.skipSpace(true);
        const d = s[this.pos];
        if (d === undefined) break;
        if (d === "}") {
          this.pos++;
          break;
        }
        if (d === ",") {
          this.pos++;
          continue;
        }
        const before = this.pos;
        const key = this.keyPath();
        this.skipSpace(false);
        if (key !== null && s[this.pos] === "=") {
          this.pos++;
          this.skipSpace(false);
          setPath(obj, key, this.value());
        }
        if (this.pos === before) this.pos++;
      }
      return obj;
    }
    // Bare scalar (number, bool, date): not a string, value irrelevant here.
    while (this.pos < s.length && !" \t\r\n,]}#".includes(s[this.pos] ?? "")) this.pos++;
    return null;
  }

  /** `"..."` on one line, with escapes. Stops at an unterminated line end. */
  private basicString(): string {
    const s = this.s;
    this.pos++;
    let out = "";
    while (this.pos < s.length) {
      const c = s[this.pos] ?? "";
      if (c === '"') {
        this.pos++;
        return out;
      }
      if (c === "\n" || c === "\r") return out;
      if (c === "\\") {
        const [text, len] = unescape(s, this.pos);
        out += text;
        this.pos += len;
        continue;
      }
      out += c;
      this.pos++;
    }
    return out;
  }

  /** `'...'` on one line, no escapes. */
  private literalString(): string {
    const s = this.s;
    this.pos++;
    let out = "";
    while (this.pos < s.length) {
      const c = s[this.pos] ?? "";
      if (c === "'") {
        this.pos++;
        return out;
      }
      if (c === "\n" || c === "\r") return out;
      out += c;
      this.pos++;
    }
    return out;
  }

  /** `"""..."""` or `'''...'''`, possibly over several lines. */
  private multiline(delim: '"""' | "'''"): string {
    const s = this.s;
    this.pos += 3;
    const start = this.pos;
    let i = this.pos;
    for (;;) {
      const j = s.indexOf(delim, i);
      if (j === -1) {
        this.pos = s.length;
        return s.slice(start);
      }
      if (delim === '"""') {
        // A quote preceded by an odd number of backslashes is escaped.
        let k = j - 1;
        let n = 0;
        while (k >= start && s[k] === "\\") {
          n++;
          k--;
        }
        if (n % 2 === 1) {
          i = j + 1;
          continue;
        }
      }
      let end = j + 3;
      while (s[end] === delim[0] && end - j < 5) end++; // up to two extra quotes belong to the content
      this.pos = end;
      return s.slice(start, end - 3).replace(/^\r?\n/, "");
    }
  }
}

function setPath(obj: { [key: string]: TomlValue }, path: string[], value: TomlValue): void {
  let cur = obj;
  for (let i = 0; i < path.length - 1; i++) {
    const k = path[i] ?? "";
    const next = cur[k];
    if (next !== undefined && isTable(next)) cur = next;
    else {
      const fresh: { [key: string]: TomlValue } = {};
      cur[k] = fresh;
      cur = fresh;
    }
  }
  cur[path[path.length - 1] ?? ""] = value;
}

/** Decodes the escape at `s[at]` (a backslash). Returns the text and length consumed. */
function unescape(s: string, at: number): [string, number] {
  const c = s[at + 1];
  switch (c) {
    case "n":
      return ["\n", 2];
    case "t":
      return ["\t", 2];
    case "r":
      return ["\r", 2];
    case "b":
      return ["\b", 2];
    case "f":
      return ["\f", 2];
    case "e":
      return ["\x1b", 2];
    case '"':
      return ['"', 2];
    case "\\":
      return ["\\", 2];
    case "u":
    case "U": {
      const len = c === "u" ? 4 : 8;
      const hex = s.slice(at + 2, at + 2 + len);
      if (/^[0-9A-Fa-f]+$/.test(hex) && hex.length === len) {
        try {
          return [String.fromCodePoint(parseInt(hex, 16)), 2 + len];
        } catch {
          return ["", 2 + len];
        }
      }
      return ["\\", 1];
    }
    case undefined:
      return ["\\", 1];
    default:
      return [c, 2];
  }
}
