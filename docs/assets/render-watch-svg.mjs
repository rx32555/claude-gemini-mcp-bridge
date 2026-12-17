#!/usr/bin/env node
// Generates docs/assets/watch.svg from docs/assets/watch-sample.txt.
// Zero dependencies, deterministic output, no external fonts or scripts.
//
//   node docs/assets/render-watch-svg.mjs

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const INPUT_PATH = path.join(DIR, "watch-sample.txt");
const OUTPUT_PATH = path.join(DIR, "watch.svg");

const TITLE = "node tools/watch.mjs T-0001";
const MAX_COLS = 110;
const FONT_SIZE = 13;
const LINE_HEIGHT = 21;
const CHAR_WIDTH = 7.8;
const PAD_X = 20;
const TITLE_BAR_H = 36;
const PAD_TOP = 16;
const PAD_BOTTOM = 18;

const COLORS = {
  bg: "#0d1117",
  titleBar: "#161b22",
  border: "#30363d",
  titleText: "#8b949e",
  dotRed: "#ff5f56",
  dotYellow: "#ffbd2e",
  dotGreen: "#27c93f",
  time: "#6e7681",
  header: "#79c0ff",
  narration: "#f2cc60",
  thought: "#8b949e",
  tool: "#e6edf3",
  done: "#8b949e",
  end: "#3fb950",
};

function escapeXml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// Approximate monospace column width for a single Unicode code point.
function charCols(ch) {
  const cp = ch.codePointAt(0);
  // Emoji and wide symbols occupy ~2 columns in most terminals.
  if (cp >= 0x1f300 && cp <= 0x1faff) return 2;
  return 1;
}

function truncateLine(line, maxCols) {
  const chars = Array.from(line);
  let cols = 0;
  for (const ch of chars) cols += charCols(ch);
  if (cols <= maxCols) return line;

  let out = "";
  let used = 0;
  for (const ch of chars) {
    const w = charCols(ch);
    if (used + w > maxCols - 1) break;
    out += ch;
    used += w;
  }
  return `${out}\u2026`;
}

function classifyLine(line, index) {
  if (index === 0) return "header";
  const m = /^(\d{2}:\d{2}:\d{2}\s{2})(.*)$/.exec(line);
  const body = m ? m[2] : line;
  if (body.startsWith("💬")) return "narration";
  if (body.startsWith("· thought")) return "thought";
  if (body.startsWith("> ")) return "tool";
  if (body.startsWith("  done")) return "done";
  if (body.startsWith("■ END")) return "end";
  return "tool";
}

function renderLine(rawLine, index, y) {
  const line = truncateLine(rawLine, MAX_COLS);
  const kind = classifyLine(line, index);

  if (kind === "header") {
    return `    <text x="${PAD_X}" y="${y}" fill="${COLORS.header}" font-weight="600" xml:space="preserve">${escapeXml(line)}</text>`;
  }

  const m = /^(\d{2}:\d{2}:\d{2}\s{2})(.*)$/.exec(line);
  if (m) {
    const [, timePart, rest] = m;
    const fill = COLORS[kind] || COLORS.tool;
    const weight = kind === "narration" || kind === "end" ? ' font-weight="600"' : "";
    return `    <text x="${PAD_X}" y="${y}" xml:space="preserve"><tspan fill="${COLORS.time}">${escapeXml(timePart)}</tspan><tspan fill="${fill}"${weight}>${escapeXml(rest)}</tspan></text>`;
  }

  const fill = COLORS[kind] || COLORS.tool;
  const weight = kind === "narration" || kind === "end" ? ' font-weight="600"' : "";
  return `    <text x="${PAD_X}" y="${y}" fill="${fill}"${weight} xml:space="preserve">${escapeXml(line)}</text>`;
}

const raw = fs.readFileSync(INPUT_PATH, "utf8");
const lines = raw.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");

const width = Math.ceil(PAD_X * 2 + MAX_COLS * CHAR_WIDTH + 16);
const height = TITLE_BAR_H + PAD_TOP + lines.length * LINE_HEIGHT + PAD_BOTTOM;

const renderedLines = lines
  .map((line, i) => {
    const y = TITLE_BAR_H + PAD_TOP + i * LINE_HEIGHT + FONT_SIZE;
    return renderLine(line, i, y);
  })
  .join("\n");

const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="watch-title watch-desc">
  <title id="watch-title">${escapeXml(TITLE)}</title>
  <desc id="watch-desc">Live terminal output from watch.mjs showing Gemini narrating steps, tool calls with durations, and the final completion summary.</desc>
  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="10" ry="10" fill="${COLORS.bg}" stroke="${COLORS.border}" stroke-width="1"/>
  <path d="M 10.5 0.5 H ${width - 10.5} A 10 10 0 0 1 ${width - 0.5} 10.5 V ${TITLE_BAR_H} H 0.5 V 10.5 A 10 10 0 0 1 10.5 0.5 Z" fill="${COLORS.titleBar}"/>
  <line x1="0.5" y1="${TITLE_BAR_H}" x2="${width - 0.5}" y2="${TITLE_BAR_H}" stroke="${COLORS.border}" stroke-width="1"/>
  <circle cx="20" cy="${TITLE_BAR_H / 2}" r="5.5" fill="${COLORS.dotRed}"/>
  <circle cx="38" cy="${TITLE_BAR_H / 2}" r="5.5" fill="${COLORS.dotYellow}"/>
  <circle cx="56" cy="${TITLE_BAR_H / 2}" r="5.5" fill="${COLORS.dotGreen}"/>
  <text x="${width / 2}" y="${TITLE_BAR_H / 2 + 4}" text-anchor="middle" fill="${COLORS.titleText}" font-family="ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, &quot;Liberation Mono&quot;, &quot;Courier New&quot;, monospace" font-size="12" font-weight="500">${escapeXml(TITLE)}</text>
  <g font-family="ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, &quot;Liberation Mono&quot;, &quot;Courier New&quot;, monospace" font-size="${FONT_SIZE}">
${renderedLines}
  </g>
</svg>
`;

fs.writeFileSync(OUTPUT_PATH, svg, "utf8");
console.log(`Wrote ${path.relative(process.cwd(), OUTPUT_PATH)} (${lines.length} lines, ${width}x${height})`);
