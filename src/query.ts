import { SCOPES, type Scope } from "./types.js";

/** Scope shortcut letters, telescope style: a leading `<letter> ` narrows the scope. */
const SCOPE_LETTERS: Readonly<Record<string, Scope>> = {
  s: "session",
  w: "workspace",
  t: "tab",
  p: "pane",
  a: "agent",
  d: "project", // d = directory
  c: "claude",
};

/**
 * Splits a raw prompt into an optional scope and the remaining query.
 * Only a lowercase scope letter at the very start, followed by a space, counts:
 * `s foo` -> session / `foo`, `s ` -> session / ``, `s` or `tab` -> no scope.
 */
export function parseQuery(raw: string): { scope: Scope | null; query: string } {
  if (raw.length >= 2 && raw[1] === " ") {
    const letter = raw[0];
    const scope = letter !== undefined && Object.hasOwn(SCOPE_LETTERS, letter) ? SCOPE_LETTERS[letter] : undefined;
    if (scope !== undefined) return { scope, query: raw.slice(2) };
  }
  return { scope: null, query: raw };
}

/** Next (direction 1) or previous (direction -1) scope in SCOPES, wrapping around. */
export function nextScope(scope: Scope, direction: 1 | -1): Scope {
  const n = SCOPES.length;
  const i = SCOPES.indexOf(scope);
  const from = i < 0 ? 0 : i;
  const next = SCOPES[(((from + direction) % n) + n) % n];
  return next ?? "all";
}
