#!/usr/bin/env node
// Prints a table with the current status of every task on the board (work/board/).
// The status is derived from the files, as described in work/PROTOCOL.md:
//
//   only the task                        -> pending
//   + result with status: done           -> to review
//   + result with status: blocked        -> blocked
//   + review with verdict: approved      -> closed
//   + review with verdict: changes       -> in changes (until a result of a later round arrives)
//
//   node board.mjs
//   node board.mjs --check
//   node board.mjs --prune-logs [--older-than <days>] [--yes]

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, WORK, BOARD, PROJECTS_ROOT } from "./paths.mjs";
import { checkBoard, formatCheckReport } from "./check-board.mjs";
import { readState } from "./outcome.mjs";

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DEFAULT_PRUNE_DAYS = 30;
// Per-run JSON logs written by bridge.mjs for board tasks (never .state.json, .live.txt, or ask-*).
const RUN_LOG_RE = /^(T-\d{4})-(?:gemini|claude-review)-.+\.json$/;

export function header(file) {
  const m = fs.readFileSync(file, "utf8").replace(/^﻿/, "").match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const fields = {};
  for (const line of m ? m[1].split(/\r?\n/) : []) {
    const c = line.match(/^([A-Za-z_][\w-]*)\s*:(.*)$/);
    if (!c) continue;
    let v = c[2].replace(/(^|\s)#.*$/, "").trim();
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1).trim();
    fields[c[1]] = v;
  }
  return fields;
}

export function taskStatus(resultFile, reviewFile) {
  const hasResult = fs.existsSync(resultFile);
  const hasReview = fs.existsSync(reviewFile);
  if (!hasResult && !hasReview) return "pending";
  const result = hasResult ? header(resultFile) : {};
  const review = hasReview ? header(reviewFile) : {};
  if (hasReview) {
    const verdict = (review.verdict ?? "").toLowerCase();
    if (verdict === "approved") return "closed";
    if (verdict === "changes") {
      const rr = parseInt(result.round, 10);
      const rv = parseInt(review.round, 10);
      if (!(hasResult && Number.isInteger(rr) && Number.isInteger(rv) && rr > rv)) return "in changes";
    }
  }
  if (hasResult) {
    const s = (result.status ?? "").toLowerCase();
    if (s === "done") return "to review";
    if (s === "blocked") return "blocked";
  }
  return "pending";
}

export function tasks(board = BOARD) {
  const dir = path.join(board, "tasks");
  if (!fs.existsSync(dir)) return [];
  const num = (f) => parseInt((f.match(/\d+/) ?? ["999999"])[0], 10);
  return fs
    .readdirSync(dir)
    .filter((f) => /^T-.*\.md$/.test(f))
    .sort((a, b) => num(a) - num(b) || a.localeCompare(b))
    .map((f) => {
      const meta = header(path.join(dir, f));
      return {
        id: meta.id || f.replace(/\.md$/, ""),
        project: (meta.project || "").trim() || "work/",
        title: meta.title || "(no title)",
        status: taskStatus(path.join(board, "results", f), path.join(board, "reviews", f)),
      };
    });
}

export function table(rows) {
  const cols = ["id", "project", "title", "status"];
  const width = Object.fromEntries(cols.map((c) => [c, Math.max(c.length, ...rows.map((r) => r[c].length))]));
  const line = (r) => cols.map((c, i) => (i < cols.length - 1 ? r[c].padEnd(width[c]) : r[c])).join(" | ");
  return [line(Object.fromEntries(cols.map((c) => [c, c]))), cols.map((c) => "-".repeat(width[c])).join("-+-"), ...rows.map(line)].join("\n");
}

// Counts open checklist items (`- [ ] <text>` or `* [ ] <text>`, skipping fenced code blocks) in <workDir>/SUGGESTIONS.md.
export function countOpenSuggestions(workDir = WORK) {
  const file = path.join(workDir, "SUGGESTIONS.md");
  if (!fs.existsSync(file)) return null;
  try {
    const content = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    let open = 0;
    let inFence = false;
    for (const line of content.split(/\r?\n/)) {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (!inFence && /^\s*[-*]\s+\[\s\]\s+\S/.test(line)) open++;
    }
    return { file, open };
  } catch {
    return null;
  }
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function parsePruneArgs(args) {
  let olderThanDays = DEFAULT_PRUNE_DAYS;
  let apply = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--prune-logs") continue;
    if (a === "--yes") {
      apply = true;
      continue;
    }
    if (a === "--older-than" || a.startsWith("--older-than=")) {
      const raw = a === "--older-than" ? args[++i] : a.slice("--older-than=".length);
      if (raw === undefined || String(raw).trim() === "") {
        return { error: "--older-than requires a non-negative number of days (e.g. --older-than 30)." };
      }
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) {
        return { error: `Invalid --older-than value "${raw}": expected a non-negative number of days.` };
      }
      olderThanDays = n;
      continue;
    }
    return { error: `Unknown option for --prune-logs: "${a}". Usage: node tools/board.mjs --prune-logs [--older-than <days>] [--yes]` };
  }
  return { olderThanDays, apply };
}

export function pruneLogs({ boardDir = BOARD, olderThanDays = DEFAULT_PRUNE_DAYS, apply = false, now = Date.now() } = {}) {
  if (typeof olderThanDays !== "number" || !Number.isFinite(olderThanDays) || olderThanDays < 0) {
    throw new Error(`Invalid olderThanDays: ${olderThanDays}`);
  }
  const logsDir = path.join(boardDir, "logs");
  if (!fs.existsSync(logsDir)) {
    return { logsDir, olderThanDays, apply, candidates: [], deleted: [], errors: [], totalBytes: 0, freedBytes: 0 };
  }

  const byTask = new Map();
  for (const entry of fs.readdirSync(logsDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const m = RUN_LOG_RE.exec(entry.name);
    if (!m) continue;
    const taskId = m[1];
    const fullPath = path.join(logsDir, entry.name);
    let st;
    try {
      st = fs.statSync(fullPath);
    } catch {
      continue;
    }
    if (!byTask.has(taskId)) byTask.set(taskId, []);
    byTask.get(taskId).push({ name: entry.name, path: fullPath, size: st.size, mtimeMs: st.mtimeMs });
  }

  const candidates = [];
  for (const [taskId, files] of byTask) {
    const status = taskStatus(path.join(boardDir, "results", `${taskId}.md`), path.join(boardDir, "reviews", `${taskId}.md`));
    if (status !== "closed") continue;
    const state = readState(taskId, logsDir);
    if (state?.status === "running") continue;

    // Sort newest first; always preserve the most recent per-run log of each task.
    files.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    for (const file of files.slice(1)) {
      const ageMs = Math.max(0, now - file.mtimeMs);
      const eligible = olderThanDays === 0 ? true : ageMs > olderThanDays * MS_PER_DAY;
      if (!eligible) continue;
      candidates.push({ ...file, taskId, ageDays: Math.floor(ageMs / MS_PER_DAY) });
    }
  }

  candidates.sort((a, b) => a.taskId.localeCompare(b.taskId) || a.name.localeCompare(b.name));
  const totalBytes = candidates.reduce((sum, c) => sum + c.size, 0);
  const deleted = [];
  const errors = [];
  let freedBytes = 0;

  if (apply) {
    for (const c of candidates) {
      if (path.dirname(c.path) !== logsDir) {
        errors.push({ ...c, error: "refused to delete path outside board/logs" });
        continue;
      }
      try {
        fs.unlinkSync(c.path);
        deleted.push(c);
        freedBytes += c.size;
      } catch (e) {
        errors.push({ ...c, error: e.message });
      }
    }
  }

  return { logsDir, olderThanDays, apply, candidates, deleted, errors, totalBytes, freedBytes };
}

export function formatPruneReport(res) {
  const dayLabel = res.olderThanDays === 1 ? "day" : "days";
  if (res.candidates.length === 0) {
    return `Nothing to prune in board/logs (older than ${res.olderThanDays} ${dayLabel}; keeping the newest run log per closed task, .state.json, .live.txt, and open or running tasks).`;
  }
  const lines = [];
  if (!res.apply) {
    lines.push(
      `Would delete ${res.candidates.length} log ${res.candidates.length === 1 ? "file" : "files"} from board/logs ` +
        `(${formatBytes(res.totalBytes)}; closed tasks, older than ${res.olderThanDays} ${dayLabel}, keeping the newest per task):`
    );
    for (const c of res.candidates) {
      lines.push(`  ${c.name} (${formatBytes(c.size)}, ${c.ageDays}d old)`);
    }
    lines.push("");
    lines.push("Dry run: nothing was deleted. Re-run with --yes to delete these files.");
    return lines.join("\n");
  }
  lines.push(
    `Deleted ${res.deleted.length} log ${res.deleted.length === 1 ? "file" : "files"} from board/logs ` +
      `(freed ${formatBytes(res.freedBytes)}; closed tasks, older than ${res.olderThanDays} ${dayLabel}, kept the newest per task):`
  );
  for (const c of res.deleted) {
    lines.push(`  ${c.name} (${formatBytes(c.size)})`);
  }
  if (res.errors.length) {
    lines.push("");
    lines.push(`Failed to delete ${res.errors.length} file(s):`);
    for (const e of res.errors) {
      lines.push(`  ${e.name}: ${e.error}`);
    }
  }
  return lines.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.includes("--prune-logs")) {
    const parsed = parsePruneArgs(args);
    if (parsed.error) {
      console.error(parsed.error);
      process.exit(2);
    }
    const res = pruneLogs({ boardDir: BOARD, olderThanDays: parsed.olderThanDays, apply: parsed.apply });
    console.log(formatPruneReport(res));
    process.exit(res.errors.length > 0 ? 1 : 0);
  }
  if (args.includes("--check")) {
    const res = checkBoard({ workDir: WORK, boardDir: BOARD, projectsRoot: PROJECTS_ROOT, rootDir: ROOT });
    console.log(formatCheckReport(res));
    process.exit(res.errors.length > 0 ? 1 : 0);
  }
  const rows = tasks();
  console.log(rows.length ? table(rows) : "There are no tasks on the board.");
  const sug = countOpenSuggestions(WORK);
  if (sug) {
    console.log(`\nOpen suggestions (SUGGESTIONS.md): ${sug.open}`);
  }
}
