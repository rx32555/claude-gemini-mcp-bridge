#!/usr/bin/env node
// Waits until Gemini finishes a delegated task and then shows how it ended. Meant for Claude to run in the background
// right after gemini_delegate_task: it returns only when there is something to review, without polling through the model.
// It only reads local files (work/board/logs/T-NNNN.state.json): it never calls Gemini or Claude.
//
//   node wait.mjs T-0001          -> waits up to the task's agy time limit + 3 min
//   node wait.mjs T-0001 45       -> waits at most 45 min
//
// Exit code: 0 if it finished well (result from this round, integrity ok, no do_not_touch path touched);
// 1 if it finished with something to look at; 2 if there is no record or the wait ran out.

import fs from "node:fs";
import path from "node:path";
import { WORK as ROOT, BOARD, LOGS } from "./paths.mjs";

const [id, maxArg] = process.argv.slice(2);
if (!/^T-\d{4}$/.test(id ?? "")) {
  console.error("Usage: node wait.mjs T-NNNN [minutes]");
  process.exit(2);
}

const DEFAULT_MINUTES = Number(process.env.AGY_MINUTES ?? 20);
const stateFile = path.join(LOGS, `${id}.state.json`);
const resultFile = path.join(BOARD, "results", `${id}.md`);
const since = Date.now();
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function readState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return null; // does not exist yet, or it is being written right now
  }
}

function header(file) {
  const m = fs.readFileSync(file, "utf8").replace(/^﻿/, "").match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const fields = {};
  for (const line of m ? m[1].split(/\r?\n/) : []) {
    const c = line.match(/^([A-Za-z_][\w-]*)\s*:(.*)$/);
    if (c) fields[c[1]] = c[2].replace(/(^|\s)#.*$/, "").trim();
  }
  return fields;
}

function shortList(l, max = 30) {
  return l.slice(0, max).join(", ") + (l.length > max ? ` … and ${l.length - max} more` : "");
}

let d = readState();
// Right after delegating, the state file may take a moment to appear.
while (!d && Date.now() - since < 60000) {
  await sleep(5000);
  d = readState();
}
if (!d) {
  console.log(`${id}: no run recorded (${path.relative(ROOT, stateFile)}). Was it delegated?`);
  process.exit(2);
}

// The bridge stores the task's time limit in the state (the project's, from config/projects.json "minutes").
const limit = Number(d.minutes ?? DEFAULT_MINUTES);
const maxMin = Number(maxArg ?? limit + 3);
while (true) {
  d = readState() ?? d;
  if (d.status !== "running") break;
  const minutes = (Date.now() - Date.parse(d.started)) / 60000;
  if (minutes > limit + 2) {
    console.log(
      `${id}: still "running" ${minutes.toFixed(0)} min after it started (agy's limit is ${limit} min): ` +
        "the bridge probably closed during the run. Check the live progress and work/board/logs/."
    );
    process.exit(2);
  }
  if ((Date.now() - since) / 60000 > maxMin) {
    console.log(`${id}: still running; stopped waiting after ${maxMin} min. Run wait.mjs ${id} again.`);
    process.exit(2);
  }
  await sleep(10000);
}

const lines = [];
const took = d.ended ? ` in ${((Date.parse(d.ended) - Date.parse(d.started)) / 60000).toFixed(1)} min` : "";
lines.push(`${id}: ${d.status}${took}${d.round ? ` · round ${d.round}` : ""}${d.project ? ` · project ${d.project}` : " · work/"} · agy status: ${d.agy_status ?? "—"}`);
if (d.model || d.usage) {
  const u = d.usage;
  const n = (x) => Number(x ?? 0).toLocaleString("en-US");
  lines.push(
    `   model: ${d.model ?? "agy's default"}` +
      (u ? ` · tokens: input ${n(u.input_tokens)}, output ${n(u.output_tokens)} (thinking ${n(u.thinking_tokens)}), cache read ${n(u.cache_read_tokens)}` : "")
  );
}

let resultOk = false;
if (!fs.existsSync(resultFile)) lines.push(`   result: there is NO board/results/${id}.md`);
else {
  const fresh = fs.statSync(resultFile).mtimeMs >= Date.parse(d.started) - 2000;
  const r = header(resultFile);
  const roundOk = !d.round || Number(r.round) === d.round;
  resultOk = fresh && r.status === "done" && roundOk;
  lines.push(
    `   result: ${fresh ? "from this round" : "⚠ from a previous round (Gemini did not rewrite it)"} · status: ${r.status || "—"} · round: ${r.round || "—"}` +
      `${roundOk ? "" : ` ⚠ (expected ${d.round})`} · ${(fs.statSync(resultFile).size / 1024).toFixed(1)} KB`
  );
  const roundsDir = path.join(BOARD, "rounds");
  const previous = fs.existsSync(roundsDir)
    ? fs.readdirSync(roundsDir).filter((f) => f.startsWith(`${id}.r`) && f.endsWith(".result.md")).sort()
    : [];
  if (previous.length) lines.push(`   previous rounds saved: ${previous.map((f) => `board/rounds/${f}`).join(", ")}`);
}

const integrityOk = d.integrity === "ok";
lines.push(`   bridge integrity: ${integrityOk ? "ok" : `⚠ ${d.integrity ?? "no data"}`}`);

const a = d.files;
let dntOk = true;
if (!a) lines.push("   files changed: no data (the bridge process that launched the task does not record them; restart it)");
else if (!a.measured) lines.push(`   files changed: could not be measured (${a.reason})`);
else {
  lines.push(`   files changed (${a.changed.length}; git status before and after): ${a.changed.length ? shortList(a.changed) : "none"}`);
  if (a.edited_by_gemini?.length) lines.push(`   edited with Gemini's tools: ${shortList(a.edited_by_gemini)}`);
  if (a.outside_deliverables.length)
    lines.push(`   ⚠ outside Deliverables (includes anything someone else changed there during the task): ${shortList(a.outside_deliverables)}`);
  if (a.do_not_touch.length) lines.push(`   ⛔ Gemini edited do_not_touch paths: ${shortList(a.do_not_touch)}`);
  if (a.do_not_touch_by_command?.length) lines.push(`   ⚠ do_not_touch paths changed and a Gemini command names them: ${shortList(a.do_not_touch_by_command)}`);
  if (a.do_not_touch_untraced?.length)
    lines.push(`   · do_not_touch paths changed with no trace of Gemini (parallel work?): ${shortList(a.do_not_touch_untraced)}`);
  dntOk = !a.do_not_touch.length && !a.do_not_touch_by_command?.length;
}
if (d.log) lines.push(`   log: ${d.log}`);
if (d.response) lines.push(`   agy reply (start): ${d.response.slice(0, 1200).replace(/\n/g, "\n     ")}${d.response.length > 1200 ? " …" : ""}`);

console.log(lines.join("\n"));
process.exit(d.status === "finished" && resultOk && integrityOk && dntOk ? 0 : 1);
