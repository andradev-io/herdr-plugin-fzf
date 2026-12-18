#!/usr/bin/env node
// ansi-to-svg: turns terminal frames (text with ANSI SGR escapes, as printed by
// `herdr pane read <id> --source visible --ansi`) into standalone SVG images for the README.
// Maintainer tool: plain Node ESM, no dependencies, not part of the build.
//
// Usage:
//   node scripts/ansi-to-svg.mjs still <frame.ans> <out.svg> [--cols N] [--rows N]
//   node scripts/ansi-to-svg.mjs anim <manifest.json> <out.svg> [--cols N] [--rows N]
//
// manifest.json: { "frames": [ { "file": "01.ans", "duration": 1.5 }, ... ] }
// (file paths relative to the manifest, duration in seconds). The animation loops forever.
//
// Drawing: a fixed character grid. Each run of same-styled characters is one <text> at
// x = column * CELL_W with textLength = length * CELL_W, so columns stay aligned whatever
// monospace font the viewer has. Backgrounds are <rect>s. Every distinct row is defined once
// in <defs> and placed with <use>, so frames that share rows cost little. Animation frames
// are <g> elements shown in turn by CSS @keyframes; identical consecutive frames are merged.
// No scripts, no external references (GitHub's image proxy strips those).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CELL_W = 8.4;
export const CELL_H = 18;
export const FONT_SIZE = 14;
const BASELINE = 13.5;
const PAD = 16;
const TITLE_H = 30;
const RADIUS = 8;

export const THEME = {
  bg: "#0d1117",
  fg: "#c9d1d9",
  window: "#161b22",
  border: "#30363d",
  title: "#8b949e",
};

/** 16-colour palette (GitHub-dark-like), indexes 0-7 normal, 8-15 bright. */
export const PALETTE = [
  "#484f58", "#ff7b72", "#3fb950", "#d29922", "#58a6ff", "#bc8cff", "#39c5cf", "#b1bac4",
  "#6e7681", "#ffa198", "#56d364", "#e3b341", "#79c0ff", "#d2a8ff", "#56d4dd", "#f0f6fc",
];

const FONT = `ui-monospace, "Cascadia Mono", "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", monospace`;

function hex2(n) {
  return Math.max(0, Math.min(255, n | 0)).toString(16).padStart(2, "0");
}

/** xterm 256-colour index to #rrggbb. */
export function color256(n) {
  if (n < 16) return PALETTE[n];
  if (n < 232) {
    const i = n - 16;
    const v = [0, 95, 135, 175, 215, 255];
    return `#${hex2(v[Math.floor(i / 36)])}${hex2(v[Math.floor(i / 6) % 6])}${hex2(v[i % 6])}`;
  }
  const g = 8 + (n - 232) * 10;
  return `#${hex2(g)}${hex2(g)}${hex2(g)}`;
}

const PLAIN = Object.freeze({ fg: null, bg: null, bold: false, dim: false, reverse: false });

function applySgr(style, params) {
  let s = { ...style };
  const p = params === "" ? [0] : params.split(/[;:]/).map((x) => (x === "" ? 0 : Number(x)));
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === 0) s = { ...PLAIN };
    else if (c === 1) s.bold = true;
    else if (c === 2) s.dim = true;
    else if (c === 7) s.reverse = true;
    else if (c === 22) { s.bold = false; s.dim = false; }
    else if (c === 27) s.reverse = false;
    else if (c >= 30 && c <= 37) s.fg = PALETTE[c - 30];
    else if (c === 39) s.fg = null;
    else if (c >= 40 && c <= 47) s.bg = PALETTE[c - 40];
    else if (c === 49) s.bg = null;
    else if (c >= 90 && c <= 97) s.fg = PALETTE[c - 90 + 8];
    else if (c >= 100 && c <= 107) s.bg = PALETTE[c - 100 + 8];
    else if (c === 38 || c === 48) {
      let col = null;
      if (p[i + 1] === 5 && i + 2 < p.length) { col = color256(p[i + 2]); i += 2; }
      else if (p[i + 1] === 2 && i + 4 < p.length) { col = `#${hex2(p[i + 2])}${hex2(p[i + 3])}${hex2(p[i + 4])}`; i += 4; }
      if (c === 38) s.fg = col; else s.bg = col;
    }
  }
  return s;
}

/**
 * Parses one frame into rows of cells `{ ch, style }`. SGR sequences change the style;
 * every other escape sequence (CSI, OSC, single-character) is ignored. One column per code point.
 */
export function parseFrame(text) {
  const rows = [];
  let style = { ...PLAIN };
  for (const line of text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n")) {
    const cells = [];
    for (let i = 0; i < line.length; ) {
      const ch = line[i];
      if (ch === "\x1b") {
        const next = line[i + 1];
        if (next === "[") {
          let j = i + 2;
          while (j < line.length && !/[\x40-\x7e]/.test(line[j])) j++;
          if (line[j] === "m") style = applySgr(style, line.slice(i + 2, j));
          i = j + 1;
        } else if (next === "]") {
          let j = i + 2;
          while (j < line.length && line[j] !== "\x07" && !(line[j] === "\x1b" && line[j + 1] === "\\")) j++;
          i = line[j] === "\x07" ? j + 1 : j + 2;
        } else {
          i += 2;
        }
        continue;
      }
      const cp = line.codePointAt(i);
      const s = String.fromCodePoint(cp);
      i += s.length;
      if (cp < 0x20 || cp === 0x7f) {
        if (s === "\t") for (let k = 8 - (cells.length % 8); k > 0; k--) cells.push({ ch: " ", style });
        continue;
      }
      cells.push({ ch: s, style });
    }
    rows.push(cells);
  }
  return rows;
}

/** Effective colours and flags of a cell style, reverse video resolved. */
function resolve(style) {
  let fg = style.fg ?? THEME.fg;
  let bg = style.bg;
  if (style.reverse) {
    const f = fg;
    fg = style.bg ?? THEME.bg;
    bg = f;
  }
  return { fg, bg, bold: style.bold, dim: style.dim };
}

function esc(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const num = (n) => String(Math.round(n * 100) / 100);

/** Assigns short CSS class names to text styles (fill, weight, opacity). */
class Classes {
  constructor() {
    this.map = new Map();
  }
  get(fg, bold, dim) {
    const key = `${fg}|${bold ? 1 : 0}|${dim ? 1 : 0}`;
    let c = this.map.get(key);
    if (c === undefined) {
      c = `c${this.map.size.toString(36)}`;
      this.map.set(key, c);
    }
    return c;
  }
  css() {
    let out = "";
    for (const [key, c] of this.map) {
      const [fg, bold, dim] = key.split("|");
      out += `.${c}{fill:${fg}${bold === "1" ? ";font-weight:700" : ""}${dim === "1" ? ";opacity:.55" : ""}}`;
    }
    return out;
  }
}

/** SVG markup of one row at y = 0 (background rects, then text runs). "" for a blank row. */
function rowMarkup(cells, classes) {
  let rects = "";
  let texts = "";
  // backgrounds
  for (let i = 0; i < cells.length; ) {
    const bg = resolve(cells[i].style).bg;
    let j = i + 1;
    while (j < cells.length && resolve(cells[j].style).bg === bg) j++;
    if (bg !== null && bg !== undefined) {
      rects += `<rect x="${num(i * CELL_W)}" width="${num((j - i) * CELL_W)}" height="${CELL_H}" fill="${bg}"/>`;
    }
    i = j;
  }
  // text runs: same resolved fg/bold/dim, leading and trailing spaces dropped
  for (let i = 0; i < cells.length; ) {
    const r = resolve(cells[i].style);
    const key = `${r.fg}|${r.bold}|${r.dim}`;
    let j = i + 1;
    while (j < cells.length) {
      const q = resolve(cells[j].style);
      if (`${q.fg}|${q.bold}|${q.dim}` !== key) break;
      j++;
    }
    let a = i;
    let b = j;
    while (a < b && cells[a].ch === " ") a++;
    while (b > a && cells[b - 1].ch === " ") b--;
    if (b > a) {
      const text = cells.slice(a, b).map((c) => c.ch).join("");
      texts += `<text x="${num(a * CELL_W)}" y="${BASELINE}" textLength="${num((b - a) * CELL_W)}" class="${classes.get(r.fg, r.bold, r.dim)}">${esc(text)}</text>`;
    }
    i = j;
  }
  return rects + texts;
}

function gridSize(frames, opts) {
  let cols = opts.cols ?? 0;
  let rows = opts.rows ?? 0;
  if (!opts.cols) for (const f of frames) for (const r of f.rows) cols = Math.max(cols, r.length);
  if (!opts.rows) for (const f of frames) rows = Math.max(rows, f.rows.length);
  return { cols, rows };
}

/**
 * Renders frames into one SVG string. `frames`: [{ text, duration? }]. One frame gives a still
 * image; several give a looping animation (durations in seconds, default 1).
 * `opts`: { cols?, rows?, title? }.
 */
export function renderSvg(inputFrames, opts = {}) {
  const parsed = inputFrames.map((f) => ({ rows: parseFrame(f.text), duration: f.duration ?? 1, text: f.text }));
  // merge identical consecutive frames
  const frames = [];
  for (const f of parsed) {
    const last = frames[frames.length - 1];
    if (last && last.text === f.text) last.duration += f.duration;
    else frames.push(f);
  }
  const { cols, rows } = gridSize(frames, opts);
  const title = opts.title ?? "herdr-fzf";
  const gridW = cols * CELL_W;
  const gridH = rows * CELL_H;
  const width = Math.ceil(gridW + PAD * 2);
  const height = Math.ceil(gridH + PAD * 2 + TITLE_H);

  const classes = new Classes();
  const rowIds = new Map(); // markup -> id
  let defs = "";
  const frameUses = frames.map((f) => {
    let uses = "";
    for (let r = 0; r < Math.min(rows, f.rows.length); r++) {
      const cells = f.rows[r].slice(0, cols);
      const markup = rowMarkup(cells, classes);
      if (markup === "") continue;
      let id = rowIds.get(markup);
      if (id === undefined) {
        id = `r${rowIds.size.toString(36)}`;
        rowIds.set(markup, id);
        defs += `<g id="${id}">${markup}</g>`;
      }
      uses += `<use xlink:href="#${id}" y="${r * CELL_H}"/>`;
    }
    return uses;
  });

  let anim = "";
  let body = "";
  if (frames.length === 1) {
    body = `<g>${frameUses[0]}</g>`;
  } else {
    const total = frames.reduce((s, f) => s + f.duration, 0);
    let t = 0;
    frames.forEach((f, i) => {
      const start = (t / total) * 100;
      const end = ((t + f.duration) / total) * 100;
      t += f.duration;
      const kf =
        i === 0
          ? `0%{opacity:1}${num(end)}%{opacity:0}100%{opacity:0}`
          : `0%{opacity:0}${num(start)}%{opacity:1}${num(end)}%{opacity:0}100%{opacity:0}`;
      anim += `@keyframes k${i}{${kf}}.f${i}{opacity:${i === 0 ? 1 : 0};animation:k${i} ${num(total)}s steps(1,end) infinite}`;
      body += `<g class="f${i}">${frameUses[i]}</g>`;
    });
  }

  const css =
    `text{font-family:${FONT};font-size:${FONT_SIZE}px;white-space:pre}` + classes.css() + anim;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ` +
    `width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xml:space="preserve" role="img" aria-label="${esc(title)}">` +
    `<style>${esc(css).replace(/&quot;/g, '"')}</style>` +
    `<defs>${defs}</defs>` +
    `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="${RADIUS}" fill="${THEME.bg}" stroke="${THEME.border}"/>` +
    `<path d="M0.5 ${TITLE_H}H${width - 0.5}" stroke="${THEME.border}"/>` +
    `<text x="${num(width / 2)}" y="${num(TITLE_H / 2 + 4.5)}" text-anchor="middle" style="fill:${THEME.title};font-size:12px">${esc(title)}</text>` +
    `<g transform="translate(${PAD} ${TITLE_H + PAD})">${body}</g>` +
    `</svg>\n`
  );
}

function parseOpts(args) {
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--cols") opts.cols = Number(args[++i]);
    else if (args[i] === "--rows") opts.rows = Number(args[++i]);
    else if (args[i] === "--title") opts.title = args[++i];
  }
  return opts;
}

function main(argv) {
  const [mode, input, output, ...rest] = argv;
  if ((mode !== "still" && mode !== "anim") || !input || !output) {
    process.stderr.write("usage: ansi-to-svg.mjs still <frame.ans> <out.svg> | anim <manifest.json> <out.svg> [--cols N] [--rows N]\n");
    return 2;
  }
  const opts = parseOpts(rest);
  let frames;
  if (mode === "still") {
    frames = [{ text: fs.readFileSync(input, "utf8") }];
  } else {
    const manifest = JSON.parse(fs.readFileSync(input, "utf8"));
    const dir = path.dirname(input);
    frames = manifest.frames.map((f) => ({ text: fs.readFileSync(path.resolve(dir, f.file), "utf8"), duration: Number(f.duration) || 1 }));
  }
  fs.writeFileSync(output, renderSvg(frames, opts));
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
