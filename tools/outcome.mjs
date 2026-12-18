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

// Quota remaining when the run started (from state.quota_before), if recorded.
export function quotaBeforeLine(d) {
  const q = d?.quota_before;
  if (!q) return "";
  const parts = [];
  if (q.five_hour !== undefined && q.five_hour !== null) parts.push(`5 h ${q.five_hour}% left`);
  if (q.weekly !== undefined && q.weekly !== null) parts.push(`week ${q.weekly}% left`);
  if (!parts.length) return "";
  return `   quota at start: ${parts.join(", ")}`;
}

function formatShortLocalTime(iso, now = new Date()) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return `${hh}:${mm}`;
  }
  const dd = String(d.getDate()).padStart(2, "0");
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  return `${dd}-${mo} ${hh}:${mm}`;
}

function formatQuotaCompact(q, now = new Date()) {
  if (!q) return "";
  const parts = [];
  if (q.five_hour !== undefined && q.five_hour !== null) {
    const r = formatShortLocalTime(q.resets?.five_hour, now);
    parts.push(`5 h ${q.five_hour}% left${r ? ` (resets ${r})` : ""}`);
  }
  if (q.weekly !== undefined && q.weekly !== null) {
    const r = formatShortLocalTime(q.resets?.weekly, now);
    parts.push(`week ${q.weekly}% left${r ? ` (resets ${r})` : ""}`);
  }
  return parts.join(", ");
}

export function sumUsage(entries) {
  const tot = { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 };
  let hasAny = false;
  for (const u of entries ?? []) {
    if (!u || typeof u !== "object") continue;
    hasAny = true;
    const inp = Number(u.input_tokens ?? 0) || 0;
    const out = Number(u.output_tokens ?? 0) || 0;
    const thk = Number(u.thinking_tokens ?? 0) || 0;
    const cache = Number(u.cache_read_tokens ?? 0) || 0;
    const rawTotal = Number(u.total_tokens);
    const roundTotal = Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : inp + out;
    tot.input_tokens += inp;
    tot.output_tokens += out;
    tot.thinking_tokens += thk;
    tot.cache_read_tokens += cache;
    tot.total_tokens += roundTotal;
  }
  return hasAny ? tot : null;
}

function formatTokensBrief(u) {
  const n = (x) => Number(x ?? 0).toLocaleString("en-US");
  const inp = Number(u.input_tokens ?? 0) || 0;
  const out = Number(u.output_tokens ?? 0) || 0;
  const thk = Number(u.thinking_tokens ?? 0) || 0;
  const rawTotal = Number(u.total_tokens);
  const total = Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : inp + out;
  return `${n(total)} tokens (in ${n(inp)}, out ${n(out)}, thinking ${n(thk)})`;
}

// Closing summary line for finished runs: this round's tokens, task total across saved rounds, and quota after (or before).
export function closingUsageLine(d, now = new Date()) {
  if (!d || d.status === "running") return "";
  const parts = [];
  const cur = d.usage && typeof d.usage === "object" ? d.usage : null;
  const savedEntries = Array.isArray(d.rounds_usage) ? d.rounds_usage.map((r) => r?.usage).filter(Boolean) : [];
  if (cur) {
    const label = d.round ? `round ${d.round}` : "this round";
    parts.push(`${label}: ${formatTokensBrief(cur)}`);
  }
  if (savedEntries.length > 1) {
    const summed = sumUsage(savedEntries);
    if (summed) parts.push(`task total (${savedEntries.length} rounds): ${formatTokensBrief(summed)}`);
  } else if (savedEntries.length === 1 && !cur) {
    const summed = sumUsage(savedEntries);
    if (summed) parts.push(`task total (1 round): ${formatTokensBrief(summed)}`);
  }
  const qa = formatQuotaCompact(d.quota_after, now);
  const qb = formatQuotaCompact(d.quota_before, now);
  if (qa) parts.push(`quota after: ${qa}`);
  else if (qb) parts.push(`quota before: ${qb}`);
  if (!parts.length) return "";
  return `   Usage: ${parts.join(" · ")}`;
}

export const MAX_SUGGESTION_PREVIEW_LINES = 15;

// Extracts the body of `## Suggestions` from a result file (capped at maxLines with "… see result" when truncated).
export function extractResultSuggestions(resultFile, maxLines = MAX_SUGGESTION_PREVIEW_LINES) {
  if (!resultFile || !fs.existsSync(resultFile)) return null;
  let content;
  try {
    content = fs.readFileSync(resultFile, "utf8").replace(/^\uFEFF/, "");
  } catch {
    return null;
  }
  const lines = content.split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s+Suggestions\b/i.test(l));
  if (start < 0) return null;
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,2}\s/.test(line)) break;
    body.push(line);
  }
  while (body.length && !body[0].trim()) body.shift();
  while (body.length && !body[body.length - 1].trim()) body.pop();
  if (!body.length) return null;
  const truncated = body.length > maxLines;
  return {
    lines: truncated ? body.slice(0, maxLines) : body,
    truncated,
  };
}

export function suggestionsBlock(task_id, { boardDir = BOARD, maxLines = MAX_SUGGESTION_PREVIEW_LINES } = {}) {
  const resultFile = path.join(boardDir, "results", `${task_id}.md`);
  const parsed = extractResultSuggestions(resultFile, maxLines);
  if (!parsed) return "";
  if (parsed.lines.length === 1 && !parsed.truncated) {
    return `   Suggestions: ${parsed.lines[0].trim()}`;
  }
  const out = ["   Suggestions:", ...parsed.lines.map((l) => `     ${l}`)];
  if (parsed.truncated) out.push("     … see result");
  return out.join("\n");
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MAX_LOG_STDERR_BYTES = 256 * 1024;

// Bounded read of the `stderr` field from a saved run log JSON (for legacy states where response/error were empty).
function readLogStderr(logRef, { workDir = WORK, logsDir = LOGS, maxBytes = MAX_LOG_STDERR_BYTES } = {}) {
  if (!logRef || typeof logRef !== "string") return "";
  const norm = logRef.replace(/\\/g, path.sep);
  const candidates = [path.isAbsolute(norm) ? norm : path.resolve(workDir, norm)];
  if (logsDir) {
    const byBase = path.join(logsDir, path.basename(norm));
    if (!candidates.includes(byBase)) candidates.push(byBase);
  }
  const file = candidates.find((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
  if (!file) return "";

  let fd;
  try {
    const size = fs.statSync(file).size;
    if (size <= 0) return "";
    const readLen = Math.min(size, maxBytes);
    const offset = Math.max(0, size - readLen);
    const buf = Buffer.alloc(readLen);
    fd = fs.openSync(file, "r");
    fs.readSync(fd, buf, 0, readLen, offset);
    const chunk = buf.toString("utf8");
    if (offset === 0) {
      const parsed = JSON.parse(chunk);
      return typeof parsed?.stderr === "string" ? parsed.stderr : "";
    }
    const m = chunk.match(/"stderr"\s*:\s*("(?:\\.|[^"\\])*")\s*\}\s*$/);
    if (!m) return "";
    const decoded = JSON.parse(m[1]);
    return typeof decoded === "string" ? decoded : "";
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

// Detects whether a failed run ended because of an exhausted quota (case-insensitive) and parses any "Resets in ..." duration.
// Checks response, error, and (if both are empty and state.log is set) the log file's stderr (bounded read).
export function detectQuotaExhausted(d, opts = {}) {
  if (!d || d.status === "finished" || d.status === "running") return null;
  const parts = [d.response, d.error].filter((v) => typeof v === "string" && v.trim());
  let text = parts.join("\n");
  if (!text && d.log) {
    text = readLogStderr(d.log, opts);
  }
  if (!text) return null;
  const isQuotaError =
    /resource_exhausted/i.test(text) ||
    /quota\s+(?:reached|exhausted|exceeded|limit)/i.test(text) ||
    /insufficient\s+quota/i.test(text) ||
    /rate\s*limit\s*exceeded/i.test(text) ||
    (/\b429\b/.test(text) && /\bquota\b/i.test(text));
  if (!isQuotaError) return null;

  const m = text.match(/resets?\s+in\s+((?:\d+\s*[dhms]\s*)+)/i);
  if (!m) return { resetsIn: null, resetAt: null };

  let days = 0;
  let hours = 0;
  let minutes = 0;
  let seconds = 0;
  for (const part of m[1].matchAll(/(\d+)\s*([dhms])/gi)) {
    const val = Number(part[1]);
    const unit = part[2].toLowerCase();
    if (unit === "d") days += val;
    else if (unit === "h") hours += val;
    else if (unit === "m") minutes += val;
    else if (unit === "s") seconds += val;
  }
  const totalMs = (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
  if (totalMs <= 0) return { resetsIn: null, resetAt: null };

  const compactParts = [];
  if (days) compactParts.push(`${days}d`);
  if (hours) compactParts.push(`${hours}h`);
  if (minutes) compactParts.push(`${minutes}m`);
  if (!days && !hours && seconds) compactParts.push(`${seconds}s`);
  const resetsIn = compactParts.join("") || `${seconds}s`;

  const refMs = Date.parse(d.ended) || Date.parse(d.started) || Date.now();
  const dt = new Date(refMs + totalMs);
  const wd = WEEKDAYS[dt.getDay()];
  const dd = String(dt.getDate()).padStart(2, "0");
  const mo = String(dt.getMonth() + 1).padStart(2, "0");
  const hh = String(dt.getHours()).padStart(2, "0");
  const mm = String(dt.getMinutes()).padStart(2, "0");
  return { resetsIn, resetAt: `${wd} ${dd}-${mo} ${hh}:${mm}` };
}

export function quotaExhaustedLine(d, opts = {}) {
  const q = detectQuotaExhausted(d, opts);
  if (!q) return "";
  if (q.resetsIn && q.resetAt) return `   ⛔ quota exhausted · resets in ${q.resetsIn} (${q.resetAt})`;
  return "   ⛔ quota exhausted";
}

// Worktree summary line when a task ran in an isolated git worktree.
export function worktreeLine(d) {
  const w = d?.worktree;
  if (!w?.dir || !w?.branch) return "";
  const shortBase = w.base ? String(w.base).slice(0, 7) : "";
  return `   worktree: ${w.dir} · branch ${w.branch}${shortBase ? ` from ${shortBase}` : ""}`;
}

// Local browser live-view URL line while a task is running, if the bridge's live view server is active.
export function liveViewLine(d) {
  if (!d?.live_url) return "";
  return `   live view: ${d.live_url}`;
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
  const quotaLine = quotaExhaustedLine(d, { workDir, logsDir });
  if (quotaLine) lines.push(quotaLine);
  const wt = worktreeLine(d);
  if (wt) lines.push(wt);
  const usage = usageLine(d);
  if (usage) lines.push(usage);
  const qStart = quotaBeforeLine(d);
  if (qStart) lines.push(qStart);
  const closingUsage = closingUsageLine(d);
  if (closingUsage) lines.push(closingUsage);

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

  const sug = suggestionsBlock(task_id, { boardDir });
  if (sug) lines.push(sug);
  if (d.log) lines.push(`   log: ${d.log}`);
  if (d.response) lines.push(`   agy reply (start): ${d.response.slice(0, 1200).replace(/\n/g, "\n     ")}${d.response.length > 1200 ? " …" : ""}`);

  const ok = d.status === "finished" && resultOk && integrityOk && dntOk && !quotaLine;
  const exitCode = ok ? 0 : 1;
  const verdict = ok ? "ok" : "needs attention";
  const verdictLine = ok ? "Verdict: ok" : quotaLine ? "Verdict: needs attention (quota exhausted)" : "Verdict: needs attention";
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
    quotaBeforeLine(d),
    liveViewLine(d),
    progress || "   progress: waiting for first step...",
    `   Call gemini_wait("${task_id}") again to keep waiting.`,
  ]
    .filter(Boolean)
    .join("\n");
}

// Status block for gemini_status (matches its existing output format).
export function formatStatus(task_id, d, { inMemory = false, defaultMinutes = 20, workDir = WORK, boardDir = BOARD, logsDir = LOGS } = {}) {
  if (!d) return `${task_id}: no run recorded · result on board: ${resultState(task_id, null, boardDir)}`;
  const result = resultState(task_id, d.started, boardDir);
  const running = d.status === "running";
  // statusText is only for display: d may be the live object in `jobs` and is not modified.
  let statusText = d.status;
  let stale = false;
  if (running && !inMemory) {
    // Launched by another bridge process: still running while within its time limit.
    const minutes = (Date.now() - Date.parse(d.started)) / 60000;
    if (minutes < (d.minutes ?? defaultMinutes) + 2) {
      statusText = "running (launched from another bridge instance)";
    } else {
      statusText = "unknown (the bridge restarted during the run)";
      stale = true;
    }
  }
  if (running && result === "yes") statusText += " · result ready, closing (agy is finishing its reply)";
  const progress = running ? liveProgress(task_id, { logsDir }) : "";
  return [
    `${task_id}: ${statusText}${d.round ? ` · round ${d.round}` : ""}${d.project ? ` · project ${d.project}` : ""} · started ${d.started}${d.ended ? ` · ended ${d.ended}` : ""} · result on board: ${result}`,
    quotaExhaustedLine(d, { workDir, logsDir }),
    worktreeLine(d),
    d.integrity && d.integrity !== "ok" ? `   ⚠ ${d.integrity}` : "",
    usageLine(d),
    quotaBeforeLine(d),
    !running ? closingUsageLine(d) : "",
    running && !stale ? liveViewLine(d) : "",
    ...fileLines(d.files),
    progress,
    !running ? suggestionsBlock(task_id, { boardDir }) : "",
    d.steps?.length ? `   tools used (${d.steps.length}): ${[...new Set(d.steps.map((x) => x.split(" ")[0]))].join(", ")}` : "",
    d.log ? `   log: ${d.log}` : "",
    d.response ? `   agy reply: ${d.response}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export const STATUS_SUMMARY_LIMIT = 15;

// Compact one-line summary entry for gemini_status without task_id.
export function formatStatusLine(
  task_id,
  d,
  { inMemory = false, defaultMinutes = 20, workDir = WORK, boardDir = BOARD, logsDir = LOGS, now = Date.now() } = {}
) {
  if (!d) {
    return {
      task_id,
      running: false,
      startedMs: -Infinity,
      line: `${task_id}: no run recorded · result: ${resultState(task_id, null, boardDir)}`,
    };
  }
  const result = resultState(task_id, d.started, boardDir);
  const parsedStart = Date.parse(d.started);
  const startedMs = Number.isFinite(parsedStart) ? parsedStart : -Infinity;
  const rawRunning = d.status === "running";
  let running = false;
  let statusText = d.status === "timed_out" ? "timed out" : d.status || "unknown";
  if (rawRunning) {
    const minutes = Number.isFinite(parsedStart) ? (now - parsedStart) / 60000 : NaN;
    const elapsed = Number.isFinite(minutes) ? `${Math.max(0, minutes).toFixed(1)} min` : "";
    if (inMemory) {
      running = true;
      statusText = elapsed ? `running (${elapsed})` : "running";
    } else if (Number.isFinite(minutes) && minutes < (d.minutes ?? defaultMinutes) + 2) {
      running = true;
      statusText = `running (${elapsed}, another bridge instance)`;
    } else {
      statusText = "unknown (the bridge restarted during the run)";
    }
    if (running && result === "yes") statusText += " · result ready, closing";
  }
  const integrityAlert = !rawRunning && Boolean(d.integrity && d.integrity !== "ok");
  const quotaAlert = !rawRunning && Boolean(detectQuotaExhausted(d, { workDir, logsDir }));
  const parts = [
    `${task_id}: ${statusText}`,
    Number(d.round) > 1 ? `round ${d.round}` : "",
    d.project ? `project ${d.project}` : "",
    `result: ${result}`,
    integrityAlert ? "⚠ integrity" : "",
    quotaAlert ? "⛔ quota" : "",
  ].filter(Boolean);
  return {
    task_id,
    running,
    startedMs,
    line: parts.join(" · "),
  };
}

// Compact multi-task summary for gemini_status without task_id:
// actively running tasks first, then newest started first; capped at maxItems (running tasks are always shown).
export function formatStatusSummary(
  entries,
  { defaultMinutes = 20, workDir = WORK, boardDir = BOARD, logsDir = LOGS, maxItems = STATUS_SUMMARY_LIMIT, now = Date.now() } = {}
) {
  const items = entries.map(({ task_id, state, inMemory = false }) =>
    formatStatusLine(task_id, state, { inMemory, defaultMinutes, workDir, boardDir, logsDir, now })
  );
  items.sort((a, b) => {
    if (a.running !== b.running) return a.running ? -1 : 1;
    if (a.startedMs !== b.startedMs) return b.startedMs - a.startedMs;
    return b.task_id.localeCompare(a.task_id);
  });
  const runningCount = items.filter((it) => it.running).length;
  const limit = Math.max(maxItems, runningCount);
  const shown = items.slice(0, limit);
  const omitted = items.length - shown.length;
  const lines = shown.map((it) => it.line);
  if (omitted > 0) {
    lines.push(`… and ${omitted} older ${omitted === 1 ? "run" : "runs"} (pass task_id for details)`);
  }
  return lines.join("\n");
}
