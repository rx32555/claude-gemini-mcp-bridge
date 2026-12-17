// Shared run-state reading and outcome formatting used by tools/wait.mjs, gemini_status, and gemini_wait.
// Keeps the finished report, status blocks, and verdict calculation in one place so all three stay consistent.

import fs from "node:fs";
import path from "node:path";
import { WORK, BOARD, LOGS } from "./paths.mjs";

export const WAIT_MIN_SECONDS = 5;
export const WAIT_MAX_SECONDS = 50;
export const WAIT_DEFAULT_SECONDS = 50;

export function clampWaitSeconds(seconds) {
  if (seconds === undefined || seconds === null) return WAIT_DEFAULT_SECONDS;
  const n = Number(seconds);
  if (!Number.isFinite(n)) return WAIT_DEFAULT_SECONDS;
  return Math.min(WAIT_MAX_SECONDS, Math.max(WAIT_MIN_SECONDS, n));
}

// Fields of the YAML header (between the first two `---` lines) of a board file. Only flat `key: value` pairs;
// whatever follows ` #` is a comment (the templates use that).
export function header(file) {
  const t = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  const m = t.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const fields = {};
  if (!m) return fields;
  for (const line of m[1].split(/\r?\n/)) {
    const c = line.match(/^([A-Za-z_][\w-]*)\s*:(.*)$/);
    if (!c) continue;
    let v = c[2].replace(/(^|\s)#.*$/, "").trim();
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1).trim();
    fields[c[1]] = v;
  }
  return fields;
}

export function shortList(l, max = 30) {
  return l.slice(0, max).join(", ") + (l.length > max ? ` … and ${l.length - max} more` : "");
}

export function stateFile(task_id, logsDir = LOGS) {
  return path.join(logsDir, `${task_id}.state.json`);
}

// Readable progress of the current round (followed by `node tools/watch.mjs` in a terminal, no tokens).
export function liveFile(task_id, logsDir = LOGS) {
  return path.join(logsDir, `${task_id}.live.txt`);
}

export function readState(task_id, logsDir = LOGS) {
  try {
    return JSON.parse(fs.readFileSync(stateFile(task_id, logsDir), "utf8"));
  } catch {
    return null; // does not exist yet, or it is being written right now
  }
}

export function lastLines(file, n = 5) {
  try {
    const l = fs.readFileSync(file, "utf8").trimEnd().split(/\r?\n/);
    return { total: l.length, last: l.slice(-n) };
  } catch {
    return { total: 0, last: [] };
  }
}

export function liveProgress(task_id, { logsDir = LOGS, maxLines = 5 } = {}) {
  const { total, last } = lastLines(liveFile(task_id, logsDir), maxLines);
  if (total <= 1) return "";
  return `   progress (${total - 1} lines; live: node tools/watch.mjs ${task_id}):\n${last.map((l) => `     ${l}`).join("\n")}`;
}

// Is the result from this round? Gemini writes the result and agy keeps closing its reply for 30-60 s; in round 2 the
// file already existed from round 1.
export function resultIsFresh(task_id, started, boardDir = BOARD) {
  try {
    return fs.statSync(path.join(boardDir, "results", `${task_id}.md`)).mtimeMs >= Date.parse(started) - 2000;
  } catch {
    return false;
  }
}

export function resultState(task_id, started, boardDir = BOARD) {
  if (!fs.existsSync(path.join(boardDir, "results", `${task_id}.md`))) return "no";
  return !started || resultIsFresh(task_id, started, boardDir) ? "yes" : "yes, from a previous round";
}

// Model and tokens of a run, from its state: what each effort level costs.
export function usageLine(d) {
  const u = d.usage;
  const n = (x) => Number(x ?? 0).toLocaleString("en-US");
  if (!d.model && !u) return "";
  return (
    `   model: ${d.model ?? "agy's default"}` +
    (u ? ` · tokens: input ${n(u.input_tokens)}, output ${n(u.output_tokens)} (thinking ${n(u.thinking_tokens)}), cache read ${n(u.cache_read_tokens)}` : "")
  );
}

// Worktree summary line when a task ran in an isolated git worktree.
export function worktreeLine(d) {
  const w = d?.worktree;
  if (!w?.dir || !w?.branch) return "";
  const shortBase = w.base ? String(w.base).slice(0, 7) : "";
  return `   worktree: ${w.dir} · branch ${w.branch}${shortBase ? ` from ${shortBase}` : ""}`;
}

// Changed-files summary lines (shared by gemini_status, wait.mjs, and gemini_wait).
export function fileLines(a, { noDataLine = false } = {}) {
  if (!a) {
    return noDataLine ? ["   files changed: no data (the bridge process that launched the task does not record them; restart it)"] : [];
  }
  if (!a.measured) return [`   files changed: could not be measured (${a.reason})`];
  const l = [`   files changed (${a.changed.length}; git status before and after): ${a.changed.length ? shortList(a.changed) : "none"}`];
  if (a.edited_by_gemini?.length) l.push(`   edited with Gemini's tools: ${shortList(a.edited_by_gemini)}`);
  if (a.outside_deliverables.length)
    l.push(`   ⚠ outside Deliverables (includes anything someone else changed there during the task): ${shortList(a.outside_deliverables)}`);
  if (a.do_not_touch.length) l.push(`   ⛔ Gemini edited do_not_touch paths: ${shortList(a.do_not_touch)}`);
  if (a.do_not_touch_by_command?.length)
    l.push(`   ⚠ do_not_touch paths changed and a Gemini command names them: ${shortList(a.do_not_touch_by_command)}`);
  if (a.do_not_touch_untraced?.length)
    l.push(`   · do_not_touch paths changed with no trace of Gemini (parallel work?): ${shortList(a.do_not_touch_untraced)}`);
  return l;
}

// Final outcome report for a finished task (or missing record), shared by wait.mjs and gemini_wait.
// Exit codes mirror wait.mjs: 0 = ok, 1 = needs attention, 2 = no record.
export function formatOutcome(task_id, d, { workDir = WORK, boardDir = BOARD, logsDir = LOGS, includeVerdict = false } = {}) {
  if (!d) {
    const body = `${task_id}: no run recorded (${path.relative(workDir, stateFile(task_id, logsDir))}). Was it delegated?`;
    const verdict = "no record";
    const verdictLine = "Verdict: no record";
    return {
      text: includeVerdict ? `${verdictLine}\n${body}` : body,
      body,
      exitCode: 2,
      verdict,
      verdictLine,
      ok: false,
      resultOk: false,
      integrityOk: false,
      dntOk: false,
    };
  }

  const lines = [];
  const took = d.ended ? ` in ${((Date.parse(d.ended) - Date.parse(d.started)) / 60000).toFixed(1)} min` : "";
  lines.push(`${task_id}: ${d.status}${took}${d.round ? ` · round ${d.round}` : ""}${d.project ? ` · project ${d.project}` : " · work/"} · agy status: ${d.agy_status ?? "—"}`);
  const wt = worktreeLine(d);
  if (wt) lines.push(wt);
  const usage = usageLine(d);
  if (usage) lines.push(usage);

  const resultFile = path.join(boardDir, "results", `${task_id}.md`);
  let resultOk = false;
  if (!fs.existsSync(resultFile)) lines.push(`   result: there is NO board/results/${task_id}.md`);
  else {
    const st = fs.statSync(resultFile);
    const fresh = st.mtimeMs >= Date.parse(d.started) - 2000;
    const r = header(resultFile);
    const roundOk = !d.round || Number(r.round) === d.round;
    resultOk = fresh && r.status === "done" && roundOk;
    lines.push(
      `   result: ${fresh ? "from this round" : "⚠ from a previous round (Gemini did not rewrite it)"} · status: ${r.status || "—"} · round: ${r.round || "—"}` +
        `${roundOk ? "" : ` ⚠ (expected ${d.round})`} · ${(st.size / 1024).toFixed(1)} KB`
    );
    const roundsDir = path.join(boardDir, "rounds");
    const previous = fs.existsSync(roundsDir)
      ? fs.readdirSync(roundsDir).filter((f) => f.startsWith(`${task_id}.r`) && f.endsWith(".result.md")).sort()
      : [];
    if (previous.length) lines.push(`   previous rounds saved: ${previous.map((f) => `board/rounds/${f}`).join(", ")}`);
  }

  const integrityOk = d.integrity === "ok";
  lines.push(`   bridge integrity: ${integrityOk ? "ok" : `⚠ ${d.integrity ?? "no data"}`}`);

  const a = d.files;
  lines.push(...fileLines(a, { noDataLine: true }));
  const dntOk = !a || !a.measured ? true : !a.do_not_touch.length && !a.do_not_touch_by_command?.length;

  if (d.log) lines.push(`   log: ${d.log}`);
  if (d.response) lines.push(`   agy reply (start): ${d.response.slice(0, 1200).replace(/\n/g, "\n     ")}${d.response.length > 1200 ? " …" : ""}`);

  const ok = d.status === "finished" && resultOk && integrityOk && dntOk;
  const exitCode = ok ? 0 : 1;
  const verdict = ok ? "ok" : "needs attention";
  const verdictLine = ok ? "Verdict: ok" : "Verdict: needs attention";
  const body = lines.join("\n");
  return {
    text: includeVerdict ? `${verdictLine}\n${body}` : body,
    body,
    exitCode,
    verdict,
    verdictLine,
    ok,
    resultOk,
    integrityOk,
    dntOk,
  };
}

// Message when a run is still marked "running" well past its agy time limit (bridge likely closed mid-run).
export function formatStaleRunning(task_id, d, { defaultMinutes = 20, includeVerdict = false } = {}) {
  const limit = Number(d.minutes ?? defaultMinutes);
  const minutes = (Date.now() - Date.parse(d.started)) / 60000;
  const body =
    `${task_id}: still "running" ${minutes.toFixed(0)} min after it started (agy's limit is ${limit} min): ` +
    "the bridge probably closed during the run. Check the live progress and work/board/logs/.";
  const verdict = "needs attention";
  const verdictLine = "Verdict: needs attention (exceeded time limit)";
  return {
    text: includeVerdict ? `${verdictLine}\n${body}` : body,
    body,
    exitCode: 2,
    verdict,
    verdictLine,
  };
}

// Interim progress report for gemini_wait when a short wait expires while Gemini is still running.
export function formatStillRunning(task_id, d, { waitSeconds, boardDir = BOARD, logsDir = LOGS, inMemory = true } = {}) {
  const result = resultState(task_id, d.started, boardDir);
  const elapsedSec = (Date.now() - Date.parse(d.started)) / 1000;
  const elapsedPart = Number.isFinite(elapsedSec)
    ? `; ${elapsedSec < 60 ? `${Math.max(0, Math.round(elapsedSec))} s` : `${(elapsedSec / 60).toFixed(1)} min`} elapsed`
    : "";
  const origin = inMemory ? "" : " (launched from another bridge instance)";
  const closing = result === "yes" ? " · result ready, closing (agy is finishing its reply)" : "";
  const progress = liveProgress(task_id, { logsDir });
  return [
    `${task_id}: still running${origin} (waited ${waitSeconds} s${elapsedPart})${d.round ? ` · round ${d.round}` : ""}${d.project ? ` · project ${d.project}` : " · work/"}${closing}`,
    worktreeLine(d),
    usageLine(d),
    progress || "   progress: waiting for first step...",
    `   Call gemini_wait("${task_id}") again to keep waiting.`,
  ]
    .filter(Boolean)
    .join("\n");
}

// Status block for gemini_status (matches its existing output format).
export function formatStatus(task_id, d, { inMemory = false, defaultMinutes = 20, boardDir = BOARD, logsDir = LOGS } = {}) {
  if (!d) return `${task_id}: no run recorded · result on board: ${resultState(task_id, null, boardDir)}`;
  const result = resultState(task_id, d.started, boardDir);
  const running = d.status === "running";
  // statusText is only for display: d may be the live object in `jobs` and is not modified.
  let statusText = d.status;
  if (running && !inMemory) {
    // Launched by another bridge process: still running while within its time limit.
    const minutes = (Date.now() - Date.parse(d.started)) / 60000;
    statusText =
      minutes < (d.minutes ?? defaultMinutes) + 2
        ? "running (launched from another bridge instance)"
        : "unknown (the bridge restarted during the run)";
  }
  if (running && result === "yes") statusText += " · result ready, closing (agy is finishing its reply)";
  const progress = running ? liveProgress(task_id, { logsDir }) : "";
  return [
    `${task_id}: ${statusText}${d.round ? ` · round ${d.round}` : ""}${d.project ? ` · project ${d.project}` : ""} · started ${d.started}${d.ended ? ` · ended ${d.ended}` : ""} · result on board: ${result}`,
    worktreeLine(d),
    d.integrity && d.integrity !== "ok" ? `   ⚠ ${d.integrity}` : "",
    usageLine(d),
    ...fileLines(d.files),
    progress,
    d.steps?.length ? `   tools used (${d.steps.length}): ${[...new Set(d.steps.map((x) => x.split(" ")[0]))].join(", ")}` : "",
    d.log ? `   log: ${d.log}` : "",
    d.response ? `   agy reply: ${d.response}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}
