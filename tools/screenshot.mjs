#!/usr/bin/env node
// Captures a PNG screenshot of a web page (http(s):// URL or local HTML file) using an installed
// Chromium-based browser (Chrome, Edge, Chromium) in headless mode with an isolated temporary profile.
//
//   node tools/screenshot.mjs <url|file.html> [--out <png>] [--width 1280] [--height 800] [--wait <ms>] [--timeout <ms>]

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_WIDTH = 1280;
export const DEFAULT_HEIGHT = 800;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const LINUX_BROWSER_COMMANDS = [
  "google-chrome",
  "google-chrome-stable",
  "chromium",
  "chromium-browser",
  "microsoft-edge",
];

function getEnvInsensitive(env, name) {
  if (!env || typeof env !== "object") return "";
  if (Object.prototype.hasOwnProperty.call(env, name) && env[name] != null) return String(env[name]);
  const lower = name.toLowerCase();
  const key = Object.keys(env).find((k) => k.toLowerCase() === lower);
  return key && env[key] != null ? String(env[key]) : "";
}

function defaultExists(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

// Returns the ordered list of candidate browser executable paths for a given OS and environment.
export function browserCandidates({ platform = process.platform, env = process.env } = {}) {
  const candidates = [];
  const seen = new Set();
  const add = (p) => {
    if (!p) return;
    const key = platform === "win32" ? p.toLowerCase() : p;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(p);
  };

  if (platform === "win32") {
    const pf = getEnvInsensitive(env, "PROGRAMFILES") || "C:\\Program Files";
    const pf86 = getEnvInsensitive(env, "PROGRAMFILES(X86)") || "C:\\Program Files (x86)";
    const local = getEnvInsensitive(env, "LOCALAPPDATA");
    const roots = [pf, pf86, ...(local ? [local] : [])];

    // Chrome, then Edge, then Chromium across standard Windows install roots.
    for (const r of roots) add(path.win32.join(r, "Google", "Chrome", "Application", "chrome.exe"));
    for (const r of [pf86, pf, ...(local ? [local] : [])]) add(path.win32.join(r, "Microsoft", "Edge", "Application", "msedge.exe"));
    for (const r of roots) add(path.win32.join(r, "Chromium", "Application", "chrome.exe"));
    return candidates;
  }

  if (platform === "darwin") {
    const home = getEnvInsensitive(env, "HOME");
    const appBases = ["/Applications", ...(home ? [path.posix.join(home, "Applications")] : [])];
    const rels = [
      "Google Chrome.app/Contents/MacOS/Google Chrome",
      "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "Chromium.app/Contents/MacOS/Chromium",
    ];
    for (const base of appBases) {
      for (const rel of rels) add(path.posix.join(base, rel));
    }
    return candidates;
  }

  // Linux / other POSIX: search PATH for known Chromium-based browser binaries.
  const rawPath = getEnvInsensitive(env, "PATH");
  const dirs = rawPath
    ? rawPath.split(":").map((d) => d.trim()).filter(Boolean)
    : ["/usr/bin", "/usr/local/bin", "/snap/bin"];
  for (const cmd of LINUX_BROWSER_COMMANDS) {
    for (const dir of dirs) {
      add(path.posix.join(dir, cmd));
    }
  }
  return candidates;
}

// Finds an available Chromium-based browser executable.
// Priority: BRIDGE_BROWSER env var first, then standard platform candidates.
export function findBrowser({ platform = process.platform, env = process.env, exists = defaultExists } = {}) {
  const override = getEnvInsensitive(env, "BRIDGE_BROWSER").trim();
  if (override) {
    if (exists(override)) {
      return { browser: override, source: "BRIDGE_BROWSER", checked: [override] };
    }
    return {
      browser: null,
      source: "BRIDGE_BROWSER",
      checked: [override],
      error: `BRIDGE_BROWSER is set to "${override}", but that executable was not found. Point BRIDGE_BROWSER to a valid Chrome, Edge, or Chromium binary, or unset it to auto-detect.`,
    };
  }

  const checked = browserCandidates({ platform, env });
  for (const candidate of checked) {
    if (exists(candidate)) {
      return { browser: candidate, source: "auto", checked };
    }
  }

  const searchedSummary =
    platform === "linux"
      ? `PATH commands (${LINUX_BROWSER_COMMANDS.join(", ")})`
      : checked.join(", ");
  return {
    browser: null,
    source: "auto",
    checked,
    error: `No supported headless browser (Chrome, Edge, or Chromium) was found on ${platform}. Searched: ${searchedSummary}. Install one of them or set BRIDGE_BROWSER to the browser executable path.`,
  };
}

// Converts an http(s):// URL, file:// URL, or local file path to a browser-ready URL.
// Supports injecting platform and cwd for deterministic cross-platform tests.
export function toTargetUrl(target, { platform = process.platform, cwd = process.cwd() } = {}) {
  const raw = String(target ?? "").trim();
  if (!raw) throw new Error("Target URL or local HTML file path is required.");
  if (/^https?:\/\//i.test(raw) || /^file:\/\//i.test(raw)) {
    try {
      return new URL(raw).href;
    } catch (e) {
      throw new Error(`Invalid URL "${raw}": ${e.message}`);
    }
  }

  const encodeSegment = (seg) =>
    encodeURIComponent(seg).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

  if (platform === "win32") {
    const resolved = path.win32.resolve(cwd, raw);
    // UNC path: \\server\share\path
    if (resolved.startsWith("\\\\")) {
      const parts = resolved.slice(2).split("\\").filter(Boolean);
      if (parts.length === 0) throw new Error(`Invalid UNC path: "${raw}"`);
      const [host, ...rest] = parts;
      return `file://${host}/${rest.map(encodeSegment).join("/")}`;
    }
    const parts = resolved.split("\\");
    const drive = parts[0]; // e.g. "C:"
    const rest = parts.slice(1).filter((p) => p.length > 0);
    return `file:///${drive}/${rest.map(encodeSegment).join("/")}`;
  }

  const resolved = path.posix.resolve(cwd, raw);
  const parts = resolved.split("/").filter((p) => p.length > 0);
  return `file:///${parts.map(encodeSegment).join("/")}`;
}

// Builds headless browser CLI arguments. Pure function for easy testing.
export function buildBrowserArgs({
  targetUrl,
  outPath,
  profileDir,
  width = DEFAULT_WIDTH,
  height = DEFAULT_HEIGHT,
  waitMs = null,
}) {
  if (!targetUrl) throw new Error("targetUrl is required.");
  if (!outPath) throw new Error("outPath is required.");
  if (!profileDir) throw new Error("profileDir is required.");
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--hide-scrollbars",
    "--no-first-run",
    "--no-default-browser-check",
    "--force-device-scale-factor=1",
    `--user-data-dir=${profileDir}`,
    `--window-size=${width},${height}`,
    `--screenshot=${outPath}`,
  ];
  if (waitMs !== null && waitMs !== undefined && waitMs > 0) {
    args.push(`--virtual-time-budget=${waitMs}`);
  }
  args.push(targetUrl);
  return args;
}

// Validates PNG signature and IHDR chunk from a Buffer/Uint8Array, returning { width, height }.
export function parsePngDimensions(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (buf.length < 24) {
    throw new Error(`Invalid PNG: file is too small (${buf.length} bytes).`);
  }
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("Invalid PNG: file does not start with the PNG signature.");
  }
  if (buf.toString("ascii", 12, 16) !== "IHDR") {
    throw new Error("Invalid PNG: missing IHDR header chunk.");
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width === 0 || height === 0) {
    throw new Error(`Invalid PNG: non-positive dimensions (${width}x${height}).`);
  }
  return { width, height };
}

export function readPngDimensions(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Screenshot file was not created: ${filePath}`);
  }
  const fd = fs.openSync(filePath, "r");
  try {
    const header = Buffer.alloc(24);
    const bytesRead = fs.readSync(fd, header, 0, 24, 0);
    return parsePngDimensions(header.subarray(0, bytesRead));
  } finally {
    fs.closeSync(fd);
  }
}

export function usageText() {
  return [
    "Usage: node tools/screenshot.mjs <url|file.html> [--out <png>] [--width 1280] [--height 800] [--wait <ms>] [--timeout <ms>]",
    "",
    "Options:",
    "  --out <path>       Output PNG path (default: unique file in system temp folder)",
    `  --width <px>       Viewport width in pixels (default: ${DEFAULT_WIDTH})`,
    `  --height <px>      Viewport height in pixels (default: ${DEFAULT_HEIGHT})`,
    "  --wait <ms>        Virtual time budget in ms for JS-rendered pages (--virtual-time-budget)",
    `  --timeout <ms>     Maximum wait before killing the browser (default: ${DEFAULT_TIMEOUT_MS})`,
    "  -h, --help         Show this help",
    "",
    "Environment:",
    "  BRIDGE_BROWSER     Explicit path to a Chrome, Edge, or Chromium executable",
  ].join("\n");
}

function parsePositiveInt(raw, flagName, { allowZero = false } = {}) {
  if (raw === undefined || String(raw).trim() === "") {
    return { error: `${flagName} requires an integer value.` };
  }
  if (!/^\d+$/.test(String(raw).trim())) {
    return { error: `Invalid ${flagName} value "${raw}": expected ${allowZero ? "a non-negative" : "a positive"} integer.` };
  }
  const n = Number(String(raw).trim());
  if (!Number.isSafeInteger(n) || (allowZero ? n < 0 : n <= 0)) {
    return { error: `Invalid ${flagName} value "${raw}": expected ${allowZero ? "a non-negative" : "a positive"} integer.` };
  }
  return { value: n };
}

export function parseArgs(argv) {
  let target = null;
  let out = null;
  let width = DEFAULT_WIDTH;
  let height = DEFAULT_HEIGHT;
  let waitMs = null;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      help = true;
      continue;
    }
    const readVal = (flag) => {
      if (a === flag) return argv[++i];
      if (a.startsWith(flag + "=")) return a.slice(flag.length + 1);
      return undefined;
    };
    if (a === "--out" || a.startsWith("--out=")) {
      const v = readVal("--out");
      if (v === undefined || !String(v).trim()) return { error: "--out requires a file path." };
      out = String(v).trim();
      continue;
    }
    if (a === "--width" || a.startsWith("--width=")) {
      const p = parsePositiveInt(readVal("--width"), "--width");
      if (p.error) return { error: p.error };
      width = p.value;
      continue;
    }
    if (a === "--height" || a.startsWith("--height=")) {
      const p = parsePositiveInt(readVal("--height"), "--height");
      if (p.error) return { error: p.error };
      height = p.value;
      continue;
    }
    if (a === "--wait" || a.startsWith("--wait=")) {
      const p = parsePositiveInt(readVal("--wait"), "--wait", { allowZero: true });
      if (p.error) return { error: p.error };
      waitMs = p.value;
      continue;
    }
    if (a === "--timeout" || a.startsWith("--timeout=")) {
      const p = parsePositiveInt(readVal("--timeout"), "--timeout");
      if (p.error) return { error: p.error };
      timeoutMs = p.value;
      continue;
    }
    if (a.startsWith("-")) {
      return { error: `Unknown option "${a}".\n${usageText()}` };
    }
    if (target === null) {
      target = a;
      continue;
    }
    return { error: `Unexpected extra argument "${a}".\n${usageText()}` };
  }

  if (help) return { help: true };
  if (!target) return { error: `Missing <url|file.html> argument.\n${usageText()}` };
  return { target, out, width, height, waitMs, timeoutMs, help: false };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function removeDirQuietly(dir) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await sleep(100);
    }
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
  } else {
    try {
      child.kill("SIGTERM");
    } catch {}
    setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    }, 1000).unref();
  }
}

function defaultOutPath() {
  const token = `${Date.now()}-${randomBytes(4).toString("hex")}`;
  return path.join(os.tmpdir(), `bridge-screenshot-${token}.png`);
}

export async function takeScreenshot({
  target,
  out = null,
  width = DEFAULT_WIDTH,
  height = DEFAULT_HEIGHT,
  waitMs = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  platform = process.platform,
  env = process.env,
  cwd = process.cwd(),
} = {}) {
  // Checked first, before looking for a browser: a folder given as --out is a usage mistake on any machine.
  if (out) {
    const requestedOut = path.resolve(cwd, out);
    if (fs.existsSync(requestedOut) && fs.statSync(requestedOut).isDirectory()) {
      throw new Error(
        `--out must be a file path, not a directory: ${requestedOut} (for example ${path.join(requestedOut, "page.png")})`
      );
    }
  }

  const found = findBrowser({ platform, env });
  if (!found.browser) {
    throw new Error(found.error);
  }

  const isUrl = /^https?:\/\//i.test(String(target ?? "").trim()) || /^file:\/\//i.test(String(target ?? "").trim());
  if (!isUrl) {
    const absLocal = path.resolve(cwd, target);
    if (!fs.existsSync(absLocal)) {
      throw new Error(`Local file not found: ${absLocal}`);
    }
  }

  const targetUrl = toTargetUrl(target, { platform, cwd });
  const outPath = path.resolve(cwd, out || defaultOutPath());
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  // Remove any stale file at outPath before running so we never mistake an old PNG for a fresh capture.
  if (fs.existsSync(outPath)) {
    fs.unlinkSync(outPath);
  }

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-browser-profile-"));
  const args = buildBrowserArgs({ targetUrl, outPath, profileDir, width, height, waitMs });

  try {
    const runResult = await new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      let child;

      const finish = (code, spawnErr) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (spawnErr) stderr += (stderr ? "\n" : "") + String(spawnErr);
        resolve({ code, stdout, stderr, timedOut });
      };

      try {
        child = spawn(found.browser, args, {
          cwd,
          env,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (e) {
        finish(-1, e);
        return;
      }

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, timeoutMs);

      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", (e) => finish(-1, e));
      child.on("close", (code) => finish(code));
    });

    if (runResult.timedOut) {
      throw new Error(`Browser timed out after ${Math.round(timeoutMs / 1000)} s capturing ${targetUrl}.`);
    }
    if (runResult.code !== 0 && !fs.existsSync(outPath)) {
      const detail = (runResult.stderr || runResult.stdout || "").trim().slice(0, 600);
      throw new Error(`Browser exited with code ${runResult.code}${detail ? `: ${detail}` : ""}`);
    }

    const { width: actualWidth, height: actualHeight } = readPngDimensions(outPath);
    return {
      outPath,
      width: actualWidth,
      height: actualHeight,
      browser: found.browser,
      targetUrl,
    };
  } finally {
    await removeDirQuietly(profileDir);
  }
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(usageText());
    process.exit(0);
  }
  if (parsed.error) {
    console.error(parsed.error);
    process.exit(2);
  }

  try {
    const res = await takeScreenshot(parsed);
    console.log(`${res.outPath} (${res.width}x${res.height})`);
    process.exit(0);
  } catch (e) {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
