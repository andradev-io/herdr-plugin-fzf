// Fuzzy subsequence scorer (fzf v2 style): pure functions, no I/O.
//
// Per term, a dynamic-programming pass finds the best-scoring alignment of the
// term's characters in the text. Weights, strongest first:
//   - each matched char: SCORE_MATCH
//   - consecutive matched char: max(BONUS_CONSECUTIVE, boundary bonus of that char)
//   - char at text start or after a separator: BONUS_BOUNDARY (x2 on a term's first char)
//   - char at a lower-to-upper camelCase boundary: BONUS_CAMEL (x2 on a term's first char)
//   - gap between matched chars: GAP_START, then GAP_EXTENSION per extra skipped char
//   - term starting later in the text: small leading penalty, capped
//   - a term matched as one contiguous substring: BONUS_EXACT (so it beats any scattered match)
// `rank` breaks equal scores by shorter key, then by input order.

export interface FuzzyMatch {
  score: number;
  positions: number[];
}

export interface Ranked<T> {
  item: T;
  score: number;
  positions: number[];
}

const SCORE_MATCH = 16;
const BONUS_CONSECUTIVE = 12;
const BONUS_BOUNDARY = 8;
const BONUS_CAMEL = 7;
const FIRST_CHAR_MULTIPLIER = 2;
const GAP_START = -3;
const GAP_EXTENSION = -1;
const BONUS_EXACT = 24;
const LEADING_CAP = 24;
const DP_MAX_TEXT = 500;
const NEG = -1_000_000_000;

interface Term {
  /** Term as typed (case-sensitive) or lower-cased (case-insensitive). */
  readonly chars: string;
  readonly caseSensitive: boolean;
}

// Reusable scratch buffers, grown on demand, to avoid per-call allocation.
let scoreBuf = new Int32Array(1024);
let backBuf = new Int32Array(1024);
let bonusBuf = new Int8Array(256);
let loBuf = new Int32Array(32);
let hiBuf = new Int32Array(32);

function parseQuery(query: string): Term[] {
  const terms: Term[] = [];
  for (const raw of query.split(/\s+/)) {
    if (raw.length === 0) continue;
    const lower = raw.toLowerCase();
    const caseSensitive = lower !== raw;
    terms.push({ chars: caseSensitive ? raw : lower, caseSensitive });
  }
  return terms;
}

function isSeparator(c: number): boolean {
  // space, tab, / \ - _ . :
  return c === 32 || c === 9 || c === 47 || c === 92 || c === 45 || c === 95 || c === 46 || c === 58;
}

function isLower(c: number): boolean {
  if (c >= 97 && c <= 122) return true;
  if (c < 128) return false;
  const s = String.fromCharCode(c);
  return s !== s.toUpperCase() && s === s.toLowerCase();
}

function isUpper(c: number): boolean {
  if (c >= 65 && c <= 90) return true;
  if (c < 128) return false;
  const s = String.fromCharCode(c);
  return s !== s.toLowerCase() && s === s.toUpperCase();
}

/** Lower-cases text keeping a 1:1 UTF-16 index mapping with the original. */
function foldCase(text: string): string {
  const lower = text.toLowerCase();
  if (lower.length === text.length) return lower;
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    const l = ch.toLowerCase();
    out += l.length === 1 ? l : ch;
  }
  return out;
}

function fillBonus(text: string): Int8Array {
  const n = text.length;
  if (bonusBuf.length < n) bonusBuf = new Int8Array(n * 2);
  const bonus = bonusBuf;
  let prev = -1;
  for (let j = 0; j < n; j++) {
    const c = text.charCodeAt(j);
    let b = 0;
    if (j === 0 || isSeparator(prev)) {
      b = isSeparator(c) ? 0 : BONUS_BOUNDARY;
    } else if (isUpper(c) && isLower(prev)) {
      b = BONUS_CAMEL;
    }
    bonus[j] = b;
    prev = c;
  }
  return bonus;
}

function leadingPenalty(start: number): number {
  return -(Math.min(start, LEADING_CAP) >> 2);
}

function ensureMatrix(size: number): void {
  if (scoreBuf.length < size) {
    scoreBuf = new Int32Array(size * 2);
    backBuf = new Int32Array(size * 2);
  }
}

function ensureRows(m: number): void {
  if (loBuf.length < m) {
    loBuf = new Int32Array(m * 2);
    hiBuf = new Int32Array(m * 2);
  }
}

/** Score of a contiguous occurrence of an m-char term at `start`. */
function contiguousScore(start: number, m: number, bonus: Int8Array): number {
  let s = SCORE_MATCH + (bonus[start] ?? 0) * FIRST_CHAR_MULTIPLIER + leadingPenalty(start);
  for (let t = 1; t < m; t++) {
    s += SCORE_MATCH + Math.max(BONUS_CONSECUTIVE, bonus[start + t] ?? 0);
  }
  return s;
}

/** Score of a fixed alignment (used by the greedy fallback). */
function pathScore(pos: Int32Array, m: number, bonus: Int8Array): number {
  const first = pos[0] ?? 0;
  let s = SCORE_MATCH + (bonus[first] ?? 0) * FIRST_CHAR_MULTIPLIER + leadingPenalty(first);
  for (let i = 1; i < m; i++) {
    const j = pos[i] ?? 0;
    const p = pos[i - 1] ?? 0;
    const b = bonus[j] ?? 0;
    if (j === p + 1) {
      s += SCORE_MATCH + Math.max(BONUS_CONSECUTIVE, b);
    } else {
      s += SCORE_MATCH + b + GAP_START + GAP_EXTENSION * (j - p - 2);
    }
  }
  return s;
}

/** Best match of one term; pushes positions into `out`. Returns score or null. */
function matchTerm(term: Term, text: string, folded: string, bonus: Int8Array, out: number[]): number | null {
  const hay = term.caseSensitive ? text : folded;
  const pat = term.chars;
  const m = pat.length;
  const n = hay.length;
  if (m > n) return null;
  ensureRows(m);
  const lo = loBuf;
  const hi = hiBuf;

  // Forward greedy: earliest feasible position per term char (also the subsequence check).
  let j = 0;
  for (let i = 0; i < m; i++) {
    const c = pat.charCodeAt(i);
    while (j < n && hay.charCodeAt(j) !== c) j++;
    if (j === n) return null;
    lo[i] = j++;
  }
  // Backward greedy: latest feasible position per term char.
  j = n - 1;
  for (let i = m - 1; i >= 0; i--) {
    const c = pat.charCodeAt(i);
    while (hay.charCodeAt(j) !== c) j--;
    hi[i] = j--;
  }

  // Best contiguous (exact substring) occurrence.
  let exactScore = NEG;
  let exactStart = -1;
  if (m > 1) {
    let at = hay.indexOf(pat);
    while (at !== -1) {
      const s = contiguousScore(at, m, bonus) + BONUS_EXACT;
      if (s > exactScore) {
        exactScore = s;
        exactStart = at;
      }
      at = hay.indexOf(pat, at + 1);
    }
  }

  let fuzzyScore: number;
  if (n > DP_MAX_TEXT) {
    // Cheap fallback: the forward greedy alignment.
    ensureMatrix(m);
    const fuzzyPos = backBuf; // scratch path
    for (let i = 0; i < m; i++) fuzzyPos[i] = lo[i] ?? 0;
    fuzzyScore = pathScore(fuzzyPos, m, bonus);
    if (exactScore > fuzzyScore) return emitExact(exactStart, m, exactScore, out);
    for (let i = 0; i < m; i++) out.push(fuzzyPos[i] ?? 0);
    return fuzzyScore;
  }

  ensureMatrix(m * n);
  const H = scoreBuf;
  const P = backBuf;

  // Row 0.
  const c0 = pat.charCodeAt(0);
  for (let k = lo[0] ?? 0, end = hi[0] ?? 0; k <= end; k++) {
    H[k] = hay.charCodeAt(k) === c0 ? SCORE_MATCH + (bonus[k] ?? 0) * FIRST_CHAR_MULTIPLIER + leadingPenalty(k) : NEG;
    P[k] = -1;
  }

  for (let i = 1; i < m; i++) {
    const c = pat.charCodeAt(i);
    const row = i * n;
    const prow = row - n;
    const plo = lo[i - 1] ?? 0;
    const phi = hi[i - 1] ?? 0;
    const rlo = lo[i] ?? 0;
    const rhi = hi[i] ?? 0;
    let gap = NEG; // best H[i-1][k] + gap penalty for a jump to the current column
    let gapFrom = -1;
    for (let k = plo + 1; k <= rhi; k++) {
      // Extend the gap window with column k-2 of the previous row.
      if (gap > NEG) gap += GAP_EXTENSION;
      const src = k - 2;
      if (src >= plo && src <= phi) {
        const h = H[prow + src] ?? NEG;
        if (h > NEG && h + GAP_START >= gap) {
          gap = h + GAP_START;
          gapFrom = src;
        }
      }
      if (k < rlo) continue;
      const idx = row + k;
      if (hay.charCodeAt(k) !== c) {
        H[idx] = NEG;
        continue;
      }
      const b = bonus[k] ?? 0;
      let best = NEG;
      let from = -1;
      if (gap > NEG) {
        best = gap + SCORE_MATCH + b;
        from = gapFrom;
      }
      const pk = k - 1;
      if (pk >= plo && pk <= phi) {
        const h = H[prow + pk] ?? NEG;
        if (h > NEG) {
          const s = h + SCORE_MATCH + Math.max(BONUS_CONSECUTIVE, b);
          if (s >= best) {
            best = s;
            from = pk;
          }
        }
      }
      H[idx] = best;
      P[idx] = from;
    }
  }

  // Pick the best end column (earliest on ties) and trace back.
  const lastRow = (m - 1) * n;
  let endCol = -1;
  fuzzyScore = NEG;
  for (let k = lo[m - 1] ?? 0, end = hi[m - 1] ?? 0; k <= end; k++) {
    const h = H[lastRow + k] ?? NEG;
    if (h > fuzzyScore) {
      fuzzyScore = h;
      endCol = k;
    }
  }
  if (endCol < 0) return null; // unreachable: the greedy pass proved a match exists
  if (exactScore > fuzzyScore) return emitExact(exactStart, m, exactScore, out);

  const base = out.length;
  for (let i = 0; i < m; i++) out.push(0);
  let col = endCol;
  for (let i = m - 1; i >= 0; i--) {
    out[base + i] = col;
    col = P[i * n + col] ?? -1;
  }
  return fuzzyScore;
}

function emitExact(start: number, m: number, score: number, out: number[]): number {
  for (let t = 0; t < m; t++) out.push(start + t);
  return score;
}

function matchTerms(terms: readonly Term[], text: string): FuzzyMatch | null {
  if (terms.length === 0) return { score: 0, positions: [] };
  // Quick reject before any per-text setup.
  for (const term of terms) {
    if (term.chars.length > text.length) return null;
  }
  const needsFold = terms.some((t) => !t.caseSensitive);
  const folded = needsFold ? foldCase(text) : text;
  const bonus = fillBonus(text);
  const raw: number[] = [];
  let total = 0;
  for (const term of terms) {
    const s = matchTerm(term, text, folded, bonus, raw);
    if (s === null) return null;
    total += s;
  }
  if (terms.length === 1) return { score: total, positions: raw };
  raw.sort((a, b) => a - b);
  const positions: number[] = [];
  let last = -1;
  for (const p of raw) {
    if (p !== last) positions.push(p);
    last = p;
  }
  return { score: total, positions };
}

export function fuzzyMatch(query: string, text: string): FuzzyMatch | null {
  return matchTerms(parseQuery(query), text);
}

export function rank<T>(query: string, items: readonly T[], key: (item: T) => string): Ranked<T>[] {
  const terms = parseQuery(query);
  if (terms.length === 0) {
    return items.map((item) => ({ item, score: 0, positions: [] }));
  }
  const hits: { r: Ranked<T>; len: number; index: number }[] = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index] as T;
    const text = key(item);
    const m = matchTerms(terms, text);
    if (m !== null) hits.push({ r: { item, score: m.score, positions: m.positions }, len: text.length, index });
  }
  hits.sort((a, b) => b.r.score - a.r.score || a.len - b.len || a.index - b.index);
  return hits.map((h) => h.r);
}
