// Shared line classification, color palette, and ANSI formatting for live task output.
// Used by docs/assets/render-watch-svg.mjs, tools/live-server.mjs, and tools/watch.mjs.

export const COLORS = {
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
  error: "#f85149",
  end: "#3fb950",
};

export const TIMESTAMP_RE = /^(\d{2}:\d{2}:\d{2}\s{2})(.*)$/;

export function splitLiveLine(line) {
  const m = TIMESTAMP_RE.exec(line);
  return m ? { time: m[1], body: m[2] } : { time: "", body: line };
}

export function classifyLine(line, index) {
  if (index === 0 || (index === undefined && line.startsWith("Gemini · "))) return "header";
  const { body } = splitLiveLine(line);
  if (body.startsWith("💬")) return "narration";
  if (body.startsWith("· thought")) return "thought";
  if (body.startsWith("> ")) return "tool";
  if (body.startsWith("  done")) return "done";
  if (body.startsWith("  ERROR") || body.startsWith("ERROR")) return "error";
  if (body.startsWith("■ END")) return "end";
  return "tool";
}

export function isBoldKind(kind) {
  return kind === "header" || kind === "narration" || kind === "end" || kind === "error";
}

export function shouldUseColor(stream = process.stdout, env = process.env) {
  if (env && env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (!stream || !stream.isTTY) return false;
  if (env && env.TERM === "dumb") return false;
  return true;
}

const ANSI_RESET = "\x1b[0m";
const ANSI_BOLD = "\x1b[1m";

const ANSI_16_BY_KIND = {
  time: "\x1b[90m",
  header: "\x1b[94m",
  narration: "\x1b[93m",
  thought: "\x1b[90m",
  tool: "\x1b[97m",
  done: "\x1b[90m",
  error: "\x1b[91m",
  end: "\x1b[92m",
};

function parseHex(hex) {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex ?? "");
  if (!m) return null;
  return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
}

function rgbToAnsi256(r, g, b) {
  const toCube = (v) => (v < 48 ? 0 : v < 115 ? 1 : Math.min(5, Math.floor((v - 35) / 40)));
  const cr = toCube(r);
  const cg = toCube(g);
  const cb = toCube(b);
  const cubeVal = [0, 95, 135, 175, 215, 255];
  const cubeIdx = 16 + 36 * cr + 6 * cg + cb;
  const cubeDist =
    (r - cubeVal[cr]) ** 2 + (g - cubeVal[cg]) ** 2 + (b - cubeVal[cb]) ** 2;

  const avg = Math.round((r + g + b) / 3);
  const grayStep = avg < 4 ? 0 : avg > 243 ? 23 : Math.round((avg - 8) / 10);
  const grayVal = 8 + grayStep * 10;
  const grayIdx = 232 + grayStep;
  const grayDist = (r - grayVal) ** 2 + (g - grayVal) ** 2 + (b - grayVal) ** 2;

  return grayDist < cubeDist ? grayIdx : cubeIdx;
}

function ansiFg(kind, depth = 24) {
  if (depth < 8) return ANSI_16_BY_KIND[kind] ?? ANSI_16_BY_KIND.tool;
  const rgb = parseHex(COLORS[kind] ?? COLORS.tool);
  if (!rgb) return "";
  if (depth >= 24) return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
  return `\x1b[38;5;${rgbToAnsi256(rgb[0], rgb[1], rgb[2])}m`;
}

export function formatAnsiLine(line, index, { color = true, depth } = {}) {
  if (!color || !line) return line;
  const d = depth ?? 24;
  if (d <= 1) return line;
  const kind = classifyLine(line, index);
  const bold = isBoldKind(kind) ? ANSI_BOLD : "";

  if (kind === "header") {
    return `${bold}${ansiFg("header", d)}${line}${ANSI_RESET}`;
  }

  const { time, body } = splitLiveLine(line);
  const bodyColor = ansiFg(kind, d);
  if (time) {
    return `${ansiFg("time", d)}${time}${ANSI_RESET}${bold}${bodyColor}${body}${ANSI_RESET}`;
  }
  return `${bold}${bodyColor}${body}${ANSI_RESET}`;
}
