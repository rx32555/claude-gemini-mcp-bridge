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

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, WORK, BOARD, PROJECTS_ROOT } from "./paths.mjs";
import { checkBoard, formatCheckReport } from "./check-board.mjs";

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

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.includes("--check")) {
    const res = checkBoard({ workDir: WORK, boardDir: BOARD, projectsRoot: PROJECTS_ROOT, rootDir: ROOT });
    console.log(formatCheckReport(res));
    process.exit(res.errors.length > 0 ? 1 : 0);
  }
  const rows = tasks();
  console.log(rows.length ? table(rows) : "There are no tasks on the board.");
}
