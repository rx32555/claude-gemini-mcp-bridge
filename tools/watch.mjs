#!/usr/bin/env node
// Live view of what Gemini is doing in a delegated task (reads work/board/logs/T-NNNN.live.txt).
// It only reads local files: it never calls Gemini or Claude, so it costs no tokens or quota.
//
//   node watch.mjs           -> follows the most recent task and jumps to the next one that starts
//   node watch.mjs T-0007    -> follows only that task
//
// Ctrl+C to quit.

import fs from "node:fs";
import path from "node:path";
import { LOGS } from "./paths.mjs";
import { formatAnsiLine, shouldUseColor } from "./live-format.mjs";

const useColor = shouldUseColor(process.stdout, process.env);
const colorDepth = useColor && typeof process.stdout.getColorDepth === "function" ? process.stdout.getColorDepth() : 24;
const fixed = process.argv[2];
if (fixed && !/^T-\d{4}$/.test(fixed)) {
  console.error(`Invalid task: "${fixed}". Format: T-0001.`);
  process.exit(2);
}

function newest() {
  if (fixed) return path.join(LOGS, `${fixed}.live.txt`);
  let best = null;
  for (const f of fs.existsSync(LOGS) ? fs.readdirSync(LOGS) : []) {
    if (!f.endsWith(".live.txt")) continue;
    const p = path.join(LOGS, f);
    const t = fs.statSync(p).mtimeMs;
    if (!best || t > best.t) best = { p, t };
  }
  return best?.p ?? null;
}

let current = null;
let read = 0;
let lineIndex = 0;
let waiting = false;

function writeChunk(chunk) {
  const parts = chunk.split("\n");
  parts.pop();
  if (!useColor) {
    lineIndex += parts.length;
    process.stdout.write(chunk);
    return;
  }
  const out = parts
    .map((raw) => {
      const hasCR = raw.endsWith("\r");
      const line = hasCR ? raw.slice(0, -1) : raw;
      const formatted = formatAnsiLine(line, lineIndex++, { color: true, depth: colorDepth });
      return hasCR ? `${formatted}\r\n` : `${formatted}\n`;
    })
    .join("");
  process.stdout.write(out);
}

function check() {
  const file = newest();
  if (!file || !fs.existsSync(file)) {
    if (!waiting) console.log(fixed ? `Waiting for ${fixed} to start…` : "Waiting for Gemini to start a task…");
    waiting = true;
    return;
  }
  waiting = false;
  const size = fs.statSync(file).size;
  // Another task, or a new round of the same one (the file is rewritten and gets shorter): show it from the start.
  if (file !== current || size < read) {
    if (current) console.log("\n────────────────────────────────────────");
    current = file;
    read = 0;
    lineIndex = 0;
  }
  if (size > read) {
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(size - read);
    fs.readSync(fd, buf, 0, buf.length, read);
    fs.closeSync(fd);
    // Only up to the last newline: a half-written line is shown on the next pass.
    const cut = buf.lastIndexOf(0x0a);
    if (cut >= 0) {
      writeChunk(buf.subarray(0, cut + 1).toString("utf8"));
      read += cut + 1;
    }
  }
}

check();
setInterval(() => {
  try {
    check();
  } catch (e) {
    console.error(`(could not read the progress: ${e.message}; retrying)`);
  }
}, 1000);
