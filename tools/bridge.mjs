#!/usr/bin/env node
// MCP bridge between Claude and Gemini (Google Antigravity CLI, `agy`). See ../README.md
//
//   node bridge.mjs gemini   -> used by Claude: tools that call `agy -p`
//   node bridge.mjs claude   -> used by Antigravity: tools that call `claude -p`
//
// Design rules:
//  - Calls the official CLIs as they are (no shell, never touches tokens or credentials).
//  - The working folder is work/, unless the task declares `project: <sibling folder>` in its header: then Gemini works
//    in that folder (next to this bridge, or under BRIDGE_PROJECTS_ROOT) and writes its result to the central board.
//  - Everything is logged in work/board/logs/.
//  - An agent launched by the bridge cannot use the bridge again (no loops).

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// Agents launched by the bridge work ONLY in the workspace (or in the task's project folder): tools/, .agents/ and
// config/ stay out. The workspace is <repo>/work or BRIDGE_WORK_DIR (see paths.mjs).
import { ROOT, WORK, BOARD, LOGS, ROUNDS, PROJECTS_ROOT, PROJECTS_CONFIG, WORKTREES_DIR, PROTECT } from "./paths.mjs";
import {
  clampWaitSeconds,
  formatOutcome,
  formatStaleRunning,
  formatStatus,
  formatStatusSummary,
  formatStillRunning,
  header,
  liveFile,
  readState,
  resultIsFresh,
  resultState,
  stateFile,
} from "./outcome.mjs";
import { checkTaskForDelegation, resolveProject as resolveProjectShared } from "./check-board.mjs";
import { parseLivePort, startLiveServer } from "./live-server.mjs";
import { checkForUpdate, formatUpdateInstructions, formatUpdateNotice, readCachedUpdate } from "./update-check.mjs";

const MODE = process.argv[2];
const DEPTH = Number(process.env.BRIDGE_DEPTH ?? 0);
const MAX_DEPTH = Number(process.env.BRIDGE_MAX_DEPTH ?? 1);
const ID_RE = /^T-\d{4}$/;
const MAX_TEXT = 20000;
const WIN = process.platform === "win32";

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8").replace(/^\uFEFF/, ""));
    return typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : "0.0.0";
  } catch {
    return "0.0.0";
  }
}
const BRIDGE_VERSION = readPackageVersion();

const LOCALAPPDATA = process.env.LOCALAPPDATA ?? "";
const HOME = os.homedir();
const AGY =
  process.env.AGY_PATH ||
  firstExisting([WIN ? path.join(LOCALAPPDATA, "agy", "bin", "agy.exe") : "", path.join(HOME, ".local", "bin", "agy")], "agy");
const CLAUDE =
  process.env.CLAUDE_PATH || firstExisting([path.join(HOME, ".local", "bin", WIN ? "claude.exe" : "claude")], "claude");
const AGY_MODE = process.env.AGY_MODE ?? "accept-edits"; // "", accept-edits, auto, plan
const AGY_MINUTES = Number(process.env.AGY_MINUTES ?? 20);
// "1": in delegated tasks Gemini runs commands without asking (--dangerously-skip-permissions). Read the README first.
const AGY_SKIP_PERMISSIONS = process.env.AGY_SKIP_PERMISSIONS === "1";
// "1" (default): ask Gemini to narrate what it is about to do before each group of actions; "0" turns it off.
const AGY_NARRATE = process.env.AGY_NARRATE !== "0";
function parseQuotaWarn(raw) {
  if (raw === undefined || raw === "") return 15;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 15;
  return Math.min(100, Math.max(0, n));
}
const AGY_QUOTA_WARN = parseQuotaWarn(process.env.AGY_QUOTA_WARN);
// "1" (default): run `agy usage` before delegating; "0" skips the quota check.
const AGY_QUOTA_CHECK = process.env.AGY_QUOTA_CHECK !== "0";
const AGY_QUOTA_TIMEOUT_MS = 20_000;
// "1" (default): serve the local browser live view on 127.0.0.1 lazily on first delegation; "0" disables it.
const BRIDGE_LIVE_VIEW = process.env.BRIDGE_LIVE_VIEW !== "0";
const BRIDGE_LIVE_PORT_RAW = process.env.BRIDGE_LIVE_PORT;
// "1" (default): include the closing protocol (Usage + Suggestions) in the gemini MCP server's startup instructions; "0" turns it off.
const BRIDGE_CLOSING_PROTOCOL = process.env.BRIDGE_CLOSING_PROTOCOL !== "0";
const CLAUDE_MINUTES = Number(process.env.CLAUDE_MINUTES ?? 10);

const CLOSING_PROTOCOL_INSTRUCTIONS = [
  "Closing protocol — when you finish any task for the user, end your reply with, in this order and in the user's language:",
  '1. Usage: one line with Claude\'s usage (if your client provides a usage tool, read it and report 5 h & weekly limits as % used, with reset times, plus context if given; otherwise "not available in this client" — never invent numbers) and, if the task used Gemini (delegated or gemini_ask), Gemini\'s (task tokens across all rounds + quota as % left, as the bridge reports it). Label every percentage "used" or "left" so the two are not confused.',
  "2. Suggestions: a separate titled block at the very end, lettered A, B, C… (improvements, side fixes, untested items, decisions) combining yours and any Gemini ## Suggestions you judged worthwhile after reviewing (never copy unfiltered); if none, one line. On the next task's close, log any unanswered suggestions in the workspace's SUGGESTIONS.md as `- [ ] YYYY-MM-DD | T-NNNN | A: <text>`, and remove them when done or discarded.",
  "Board: whenever a delegated task is approved — also when you integrate it from another project's session, or finish it yourself instead of Gemini (quota exhausted, project busy) — write board/reviews/T-NNNN.md with verdict: approved, saying who did it and in which commit; without it the board keeps showing the task as \"to review\" or \"pending\".",
].join("\n");

function firstExisting(candidates, fallback) {
  return candidates.find((c) => c && fs.existsSync(c)) ?? fallback;
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function clock(d = new Date()) {
  return d.toLocaleTimeString(undefined, { hour12: false });
}

function truncate(text, max = MAX_TEXT) {
  if (!text) return "";
  return text.length > max ? text.slice(0, max) + `\n…[truncated, ${text.length - max} more characters in the log]` : text;
}

function firstNonEmpty(...vals) {
  for (const v of vals) {
    if (typeof v === "string" && v.trim()) return v;
  }
  return "";
}

function tail(text, max = 2000) {
  const s = String(text ?? "").trim();
  if (!s) return "";
  return s.length > max ? `…[truncated, ${s.length - max} earlier characters in the log]\n` + s.slice(-max) : s;
}

function ok(t) {
  return { content: [{ type: "text", text: t }] };
}

function fail(t) {
  return { content: [{ type: "text", text: t }], isError: true };
}

function boardPath(...parts) {
  return path.join(BOARD, ...parts);
}

function validateTask(task_id) {
  if (!ID_RE.test(task_id)) return `Invalid task_id: "${task_id}". Expected format: T-0001.`;
  if (!fs.existsSync(boardPath("tasks", `${task_id}.md`))) return `board/tasks/${task_id}.md does not exist`;
  return null;
}

// Project name -> { dir, name }. Empty = work/. Otherwise it must be a folder that exists directly in PROJECTS_ROOT:
// no separators, no "..", no links, and not the bridge's own folder.
function resolveProject(name) {
  return resolveProjectShared(name, { workDir: WORK, projectsRoot: PROJECTS_ROOT, rootDir: ROOT });
}

// A task's project: the `project:` in its header. The tool parameter, if given, must match it.
function taskProject(task_id, projectParam) {
  const declared = header(boardPath("tasks", `${task_id}.md`)).project ?? "";
  const proj = resolveProject(declared);
  if (proj.error) return { error: `${task_id}: ${proj.error}` };
  if (projectParam !== undefined && projectParam.trim() !== "") {
    const asked = resolveProject(projectParam);
    if (asked.error) return { error: asked.error };
    if ((asked.name ?? "").toLowerCase() !== (proj.name ?? "").toLowerCase())
      return { error: `The project parameter ("${projectParam}") does not match the header of ${task_id} (project: ${proj.name ?? "empty"}).` };
  }
  return proj;
}

// Reasoning effort. agy names each level as a model of its own (gemini-4-neon-low … -xhigh; `agy models` lists them),
// so the bridge only swaps the level at the end of AGY_MODEL and keeps passing --model: no other flag. A level the
// family lacks (e.g. carbon has no xhigh) makes agy fail at once with the list of models, without spending quota.
const EFFORTS = ["low", "medium", "high", "xhigh"];

// effort (from the call or the task's `effort:`; empty = AGY_MODEL as is) -> { model, effort, note } or { error }.
// Valid effort values with an unset or level-less AGY_MODEL no longer fail: the run proceeds with AGY_MODEL as is
// (or without --model when empty) and returns a Note explaining why the requested level was not applied.
function modelFor(effort) {
  const base = (process.env.AGY_MODEL || "").trim();
  const e = (effort ?? "").trim().toLowerCase();
  if (!e) return { model: base || null, effort: null, note: null };
  if (!EFFORTS.includes(e)) return { error: `Invalid effort: "${effort}". Use one of: ${EFFORTS.join(", ")}.` };
  const m = base.match(/^(.+)-(low|medium|high|xhigh|max)$/i);
  if (!m) {
    const note = base
      ? `requested effort "${e}" was not applied because AGY_MODEL ("${base}") does not end in a level (running with "${base}" as is). To enable per-task effort, set AGY_MODEL to a model ending in its level (e.g. gemini-4-neon-high; see \`agy models\`).`
      : `requested effort "${e}" was not applied because AGY_MODEL is not set (running with agy's default model). To enable per-task effort, set AGY_MODEL to a model ending in its level (e.g. gemini-4-neon-high; see \`agy models\`).`;
    return { model: base || null, effort: null, note };
  }
  return { model: `${m[1]}-${e}`, effort: e, note: null };
}

// ------------------------------------------------ quota check (`agy usage`)
function quotaGroupForModel(model) {
  const m = (model ?? "").trim();
  if (/^(claude|gpt)-/i.test(m)) return "Claude and GPT models";
  return "Gemini Models";
}

// Parses `agy usage` tab-separated output, tolerating unrecognized lines and missing reset times.
function parseAgyUsage(stdout) {
  const groups = new Map();
  for (const rawLine of String(stdout ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split("\t").map((c) => c.trim());
    if (cols.length < 3) continue;
    const [groupName, windowLabel, pctRaw, resetRaw] = cols;
    if (!groupName || !windowLabel) continue;
    const pctMatch = pctRaw.match(/^(\d+(?:\.\d+)?)\s*%$/);
    if (!pctMatch) continue;
    const pct = Number(pctMatch[1]);
    if (!Number.isFinite(pct)) continue;
    let kind = null;
    if (/five\s*hour|5\s*h/i.test(windowLabel)) kind = "five_hour";
    else if (/weekly|week/i.test(windowLabel)) kind = "weekly";
    else continue;
    const resetIso = resetRaw && !Number.isNaN(Date.parse(resetRaw)) ? resetRaw : null;
    const key = groupName.toLowerCase();
    if (!groups.has(key)) {
      groups.set(key, {
        group: groupName,
        five_hour: null,
        five_hour_resets: null,
        weekly: null,
        weekly_resets: null,
      });
    }
    const entry = groups.get(key);
    entry[kind] = pct;
    entry[`${kind}_resets`] = resetIso;
  }
  return groups;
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

function formatQuotaSummary(parsed, now = new Date()) {
  const parts = [];
  if (parsed.five_hour !== null) {
    const r = formatShortLocalTime(parsed.five_hour_resets, now);
    parts.push(`5 h ${parsed.five_hour}% left${r ? ` (resets ${r})` : ""}`);
  }
  if (parsed.weekly !== null) {
    const r = formatShortLocalTime(parsed.weekly_resets, now);
    parts.push(`week ${parsed.weekly}% left${r ? ` (resets ${r})` : ""}`);
  }
  return parts.join(", ");
}

function runAgyUsage(timeoutMs = AGY_QUOTA_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let child;
    const env = { ...process.env };
    setVar(env, "BRIDGE_DEPTH", String(DEPTH + 1));
    try {
      const isNodeScript = /\.m?js$/i.test(AGY);
      child = spawn(isNodeScript ? process.execPath : AGY, isNodeScript ? [AGY, "usage"] : ["usage"], {
        cwd: WORK,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      resolve({ code: -1, stdout: "", stderr: String(e), timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      if (WIN) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
      else child.kill("SIGTERM");
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    let settled = false;
    const finish = (code, spawnErr) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (spawnErr) stderr += (stderr ? "\n" : "") + String(spawnErr);
      resolve({ code, stdout, stderr, timedOut });
    };
    child.on("error", (e) => finish(-1, e));
    child.on("close", (code) => finish(code));
  });
}

async function checkQuota(model) {
  const expectedGroup = quotaGroupForModel(model);
  const r = await runAgyUsage();
  if (r.timedOut) {
    const reason = `agy usage timed out after ${Math.round(AGY_QUOTA_TIMEOUT_MS / 1000)} s`;
    return { ok: false, reason, line: `Quota: unknown (${reason})` };
  }
  if (r.code !== 0) {
    const detail = (r.stderr || r.stdout || "").replace(/\s+/g, " ").trim().slice(0, 160);
    const reason = `agy usage failed (code ${r.code}${detail ? `: ${detail}` : ""})`;
    return { ok: false, reason, line: `Quota: unknown (${reason})` };
  }
  const groups = parseAgyUsage(r.stdout);
  const parsed = groups.get(expectedGroup.toLowerCase());
  if (!parsed || (parsed.five_hour === null && parsed.weekly === null)) {
    const reason = groups.size
      ? `group "${expectedGroup}" not found in agy usage output`
      : "could not parse agy usage output";
    return { ok: false, reason, line: `Quota: unknown (${reason})` };
  }
  const vals = [parsed.five_hour, parsed.weekly].filter((v) => v !== null);
  const minPct = Math.min(...vals);
  const now = new Date();
  const summary = formatQuotaSummary(parsed, now);
  return {
    ok: true,
    parsed,
    minPct,
    summary,
    line: `Quota (${parsed.group}): ${summary}`,
    quotaBefore: {
      group: parsed.group,
      five_hour: parsed.five_hour,
      weekly: parsed.weekly,
      resets: {
        five_hour: parsed.five_hour_resets,
        weekly: parsed.weekly_resets,
      },
    },
  };
}

// ------------------------------------------------ per-project environment (config/projects.json)
// Variables, PATH folders and time limit each project needs (e.g. a specific Python). Read on every delegation, so a
// change does not need a restart. Gemini cannot edit it (config/ is part of the integrity fingerprint).
// Sets a variable in an env object; on Windows names are case-insensitive (Path = PATH), so the existing key is replaced.
function setVar(env, name, value) {
  const existing = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  if (existing && existing !== name) delete env[existing];
  env[existing ?? name] = value;
}

function getVar(env, name) {
  const k = Object.keys(env).find((x) => x.toLowerCase() === name.toLowerCase());
  return k ? env[k] : undefined;
}

// -> { extra: {VAR: value} | null, summary: [text], warnings: [text], minutes: number | null, isolation: string | null, isolationError: string | null, worktreesDir: string | null, worktreesDirRaw: string | null, worktreesDirError: string | null, worktreeLinks: [{ path: text, from: text | null }] }
const ISOLATION_MODES = ["none", "worktree"];

function expandHome(p) {
  return p.replace(/^~(?=$|[\\/])/, os.homedir());
}

function projectEnvironment(proj) {
  const empty = {
    extra: null,
    summary: [],
    warnings: [],
    minutes: null,
    isolation: null,
    isolationError: null,
    worktreesDir: null,
    worktreesDirRaw: null,
    worktreesDirError: null,
    worktreeLinks: [],
  };
  if (!proj?.name || !fs.existsSync(PROJECTS_CONFIG)) return empty;
  let conf;
  try {
    conf = JSON.parse(fs.readFileSync(PROJECTS_CONFIG, "utf8").replace(/^﻿/, ""));
  } catch (e) {
    return { ...empty, warnings: [`config/projects.json could not be read (${e.message}); Gemini starts without the project environment.`] };
  }
  const key = Object.keys(conf.projects ?? {}).find((k) => k.toLowerCase() === proj.name.toLowerCase());
  if (!key) return empty;
  const p = conf.projects[key] ?? {};
  const extra = {};
  const summary = [];
  const warnings = [];
  let minutes = null;
  let isolation = null;
  let isolationError = null;
  let worktreesDir = null;
  let worktreesDirRaw = null;
  let worktreesDirError = null;
  const worktreeLinks = [];
  if (p.minutes !== undefined) {
    if (Number.isInteger(p.minutes) && p.minutes >= 5 && p.minutes <= 120) minutes = p.minutes;
    else warnings.push(`config/projects.json: "minutes" of ${key} must be an integer from 5 to 120; using the general limit (${AGY_MINUTES} min).`);
  }
  if (p.isolation !== undefined && p.isolation !== null) {
    if (typeof p.isolation !== "string") {
      isolationError = `config/projects.json: "isolation" of ${key} must be one of: ${ISOLATION_MODES.join(", ")}.`;
    } else {
      const iso = p.isolation.trim().toLowerCase();
      if (iso && !ISOLATION_MODES.includes(iso)) {
        isolationError = `config/projects.json: invalid isolation "${p.isolation}" for ${key}. Use one of: ${ISOLATION_MODES.join(", ")}.`;
      } else if (iso) {
        isolation = iso;
      }
    }
  }
  if (p.worktrees_dir !== undefined && p.worktrees_dir !== null) {
    if (typeof p.worktrees_dir !== "string") {
      worktreesDirError = `config/projects.json: "worktrees_dir" of ${key} must be a path string (relative to the project folder or absolute).`;
    } else {
      const raw = p.worktrees_dir.trim();
      if (raw) {
        worktreesDirRaw = raw;
        const expanded = expandHome(raw);
        worktreesDir = path.resolve(proj.dir, expanded);
      }
    }
  }
  if (p.worktree_links !== undefined) {
    if (!Array.isArray(p.worktree_links)) {
      warnings.push(`config/projects.json: "worktree_links" of ${key} must be an array of relative paths or { "path", "from" } objects.`);
    } else {
      for (const entry of p.worktree_links) {
        if (typeof entry === "string") {
          if (!entry.trim()) {
            warnings.push(`config/projects.json: skipped invalid worktree_links entry for ${key} (expected non-empty text).`);
            continue;
          }
          worktreeLinks.push({ path: entry, from: null });
        } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
          if (typeof entry.path !== "string" || !entry.path.trim() || typeof entry.from !== "string" || !entry.from.trim()) {
            warnings.push(`config/projects.json: skipped invalid worktree_links entry for ${key} (object entries require non-empty "path" and "from" strings).`);
            continue;
          }
          worktreeLinks.push({ path: entry.path, from: entry.from });
        } else {
          warnings.push(`config/projects.json: skipped invalid worktree_links entry for ${key} (expected a relative path string or { "path", "from" } object).`);
        }
      }
    }
  }
  for (const [k, v] of Object.entries(p.env ?? {})) {
    if (typeof v !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || /^(path|bridge_.*)$/i.test(k)) {
      warnings.push(`config/projects.json: variable ${k} was skipped (name not allowed or value is not text).`);
      continue;
    }
    if (/\.exe$/i.test(v) && !fs.existsSync(v)) warnings.push(`config/projects.json: ${k}=${v} does not exist on this machine.`);
    extra[k] = v;
    summary.push(`${k}=${v}`);
  }
  const folders = [];
  for (const c of Array.isArray(p.path_prepend) ? p.path_prepend : []) {
    if (typeof c !== "string" || !c.trim()) continue;
    const abs = path.resolve(proj.dir, c);
    if (!fs.existsSync(abs)) {
      warnings.push(`config/projects.json: folder ${abs} does not exist on this machine; it was not added to PATH.`);
      continue;
    }
    folders.push(abs);
  }
  if (folders.length) {
    extra.PATH = [...folders, getVar(process.env, "PATH") ?? ""].join(path.delimiter);
    summary.push(`PATH starts with ${folders.join(path.delimiter)}`);
  }
  return {
    extra: Object.keys(extra).length ? extra : null,
    summary,
    warnings,
    minutes,
    isolation,
    isolationError,
    worktreesDir,
    worktreesDirRaw,
    worktreesDirError,
    worktreeLinks,
  };
}

function resolveIsolation(task_id, proj, taskRaw, projectIso, projectIsoError) {
  const raw = (taskRaw ?? "").trim();
  const taskIso = raw.toLowerCase();
  if (taskIso && !ISOLATION_MODES.includes(taskIso)) {
    return { error: `${task_id}: Invalid isolation "${raw}". Use one of: ${ISOLATION_MODES.join(", ")}.` };
  }
  if (projectIsoError) return { error: `${task_id}: ${projectIsoError}` };
  const mode = taskIso || projectIso || "none";
  if (mode === "worktree" && !proj?.name) {
    return { error: `${task_id}: isolation: worktree only applies to tasks with project: (not work/).` };
  }
  return { mode };
}

function depthGuard() {
  if (DEPTH >= MAX_DEPTH) {
    return fail(
      `Blocked: this agent was launched by the bridge (depth ${DEPTH}). ` +
        "To avoid loops it cannot call the other agent again. Leave a note in your result instead."
    );
  }
  return null;
}

// Runs a CLI without a shell, with cwd = work/ (or the task's project folder), and saves the full log.
function run(exe, args, { minutes, label, cwd, live, envExtra }) {
  return new Promise((resolve) => {
    const dir = cwd ?? WORK;
    const started = new Date();
    const log = path.join(LOGS, `${label}-${timestamp()}.json`);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let child;
    // envExtra (the project environment) goes before BRIDGE_DEPTH: the loop guard always wins.
    const env = { ...process.env };
    for (const [k, v] of Object.entries(envExtra ?? {})) setVar(env, k, v);
    setVar(env, "BRIDGE_DEPTH", String(DEPTH + 1));
    try {
      const isNodeScript = /\.m?js$/i.test(exe);
      child = spawn(isNodeScript ? process.execPath : exe, isNodeScript ? [exe, ...args] : args, {
        cwd: dir,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      resolve({ code: -1, stdout: "", stderr: String(e), timedOut, log: null, pid: null });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      if (WIN) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
      else child.kill("SIGTERM");
    }, minutes * 60 * 1000);
    // live: besides saving everything at the end, each stream-json event is summarized in that file as it arrives.
    let pending = "";
    const formatLive = createLiveFormatter();
    const flushLive = (lines) => {
      const readable = [];
      for (const l of lines) {
        try {
          readable.push(...formatLive(JSON.parse(l)));
        } catch {}
      }
      if (readable.length) try { fs.appendFileSync(live, readable.join("\n") + "\n", "utf8"); } catch {}
    };
    child.stdout.on("data", (d) => {
      stdout += d;
      if (!live) return;
      pending += d;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop();
      flushLive(lines);
    });
    child.stderr.on("data", (d) => (stderr += d));
    const finish = (code, spawnErr) => {
      clearTimeout(timer);
      if (live && pending.trim()) {
        flushLive([pending]);
        pending = "";
      }
      if (spawnErr) stderr += `\n${spawnErr}`;
      const ended = new Date();
      fs.mkdirSync(LOGS, { recursive: true });
      fs.writeFileSync(
        log,
        JSON.stringify(
          { exe, args, cwd: dir, env: envExtra ?? null, started, ended, seconds: (ended - started) / 1000, code, timedOut, output: parseOutput(stdout), stderr },
          null,
          2
        ),
        "utf8"
      );
      resolve({ code, stdout, stderr, timedOut, log, pid: child.pid });
    };
    child.on("error", (e) => finish(-1, String(e)));
    child.on("close", (code) => finish(code));
  });
}

// A single JSON output is returned as is; NDJSON (stream-json) becomes a list of events.
function parseOutput(s) {
  if (!s) return "";
  try {
    return JSON.parse(s.trim());
  } catch {}
  const events = s.trim().split(/\r?\n/).map((l) => { try { return JSON.parse(l); } catch { return l; } });
  return events.length > 1 ? events : s;
}

// agy's final result, with --output-format json or stream-json.
function agyResult(s) {
  const p = parseOutput(s);
  if (Array.isArray(p)) return p.find((e) => e?.event === "result")?.result ?? null;
  if (p?.event === "result") return p.result;
  return typeof p === "object" ? p : null;
}

// Tools agy used (from step_update events), to audit what it did: one line per finished or failed tool with its main
// parameter in FULL (the command, the path…), duration and error. Tool outputs are not here: they are in the log.
function agySteps(s) {
  const p = parseOutput(s);
  if (!Array.isArray(p)) return [];
  return p
    .filter((e) => e?.event === "step_update" && e.step_update?.step_type === "tool" && ["DONE", "ERROR"].includes(e.step_update?.state))
    .map((e) => stepSummary(e.step_update, 2000));
}

// The parameter that says what an agy tool did (command, path, search); otherwise its parameters as JSON.
function mainParameter(info, max) {
  const q = info?.parameters ?? {};
  const v =
    q.CommandLine ?? q.TargetFile ?? q.AbsolutePath ?? q.Path ?? q.DirectoryPath ?? q.SearchPath ?? q.Url ??
    (Object.keys(q).length ? JSON.stringify(q) : "");
  const t = String(v).replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max) + "…" : t;
}

function stepSummary(su, max) {
  const dur = su.duration_seconds != null ? ` · ${Number(su.duration_seconds).toFixed(1)} s` : "";
  const err = su.state === "ERROR" ? ` · ERROR: ${su.tool_info?.error?.message ?? "no detail"}` : "";
  return `${su.tool_name} ${mainParameter(su.tool_info, max)}${dur}${err}`;
}

const MAX_LIVE_TEXT = 300;

// Stateful live formatter for one agy stream-json run: returns 0+ readable lines per event.
// Accumulates agent_response text_delta chunks by step_index and emits a 💬 line when the step finishes (DONE).
function createLiveFormatter() {
  const textByStep = new Map();
  return (e) => {
    const su = e?.step_update;
    if (e?.event !== "step_update" || !su) return [];
    const t = clock();
    if (su.step_type === "tool" && su.state === "ACTIVE")
      return [`${t}  > ${su.tool_name} ${mainParameter(su.tool_info, 200).split(PROJECTS_ROOT + path.sep).join("")}`];
    if (su.step_type === "tool" && su.state === "DONE")
      return [`${t}    done${su.duration_seconds != null ? ` (${Number(su.duration_seconds).toFixed(1)} s)` : ""}`];
    if (su.step_type === "tool" && su.state === "ERROR")
      return [`${t}    ERROR: ${su.tool_info?.error?.message ?? "no detail"}`];
    if (su.step_type === "agent_response") {
      const idx = su.step_index;
      if (typeof su.text_delta === "string" && su.text_delta && idx != null) {
        textByStep.set(idx, (textByStep.get(idx) ?? "") + su.text_delta);
      }
      if (su.state === "DONE") {
        const lines = [];
        const raw = idx != null ? textByStep.get(idx) : "";
        if (idx != null) textByStep.delete(idx);
        const collapsed = (raw ?? "").replace(/\s+/g, " ").trim();
        if (collapsed) {
          const shown = collapsed.length > MAX_LIVE_TEXT ? collapsed.slice(0, MAX_LIVE_TEXT - 1).trimEnd() + "…" : collapsed;
          lines.push(`${t}  💬 ${shown}`);
        }
        if (su.duration_seconds != null) lines.push(`${t}  · thought ${Number(su.duration_seconds).toFixed(0)} s`);
        return lines;
      }
      if (su.state === "ERROR" && idx != null) textByStep.delete(idx);
    }
    return [];
  };
}

function tryJSON(s) {
  if (!s) return null;
  try {
    return JSON.parse(s.trim());
  } catch {
    for (const l of s.trim().split(/\r?\n/).reverse()) {
      try {
        return JSON.parse(l);
      } catch {}
    }
    return null;
  }
}

function summarize(r, textField) {
  const j = tryJSON(r.stdout);
  const rel = r.log ? path.relative(WORK, r.log) : "(no log)";
  if (r.timedOut) return fail(`Timed out. Log: ${rel}\n${truncate(r.stderr, 2000)}`);
  if (/ENOENT/.test(r.stderr))
    return fail(`Executable not found (${MODE === "gemini" ? AGY : CLAUDE}). Install it or set AGY_PATH / CLAUDE_PATH in the MCP config. Log: ${rel}`);
  if (!j) return fail(`Unrecognized output (code ${r.code}). Log: ${rel}\nstderr:\n${truncate(r.stderr, 4000)}\nstdout:\n${truncate(r.stdout, 4000)}`);
  const body = truncate(j[textField] ?? "");
  const meta = Object.entries(j)
    .filter(([k, v]) => k !== textField && typeof v !== "object")
    .map(([k, v]) => `${k}=${v}`)
    .join(" · ");
  const warnings = r.stderr.trim() ? `\n\n[stderr]\n${truncate(r.stderr, 2000)}` : "";
  return { content: [{ type: "text", text: `${body}\n\n— ${meta}\n— log: ${rel}${warnings}` }], isError: r.code !== 0 };
}

// ---------------------------------------------------------------- gemini mode
function agyArgs(prompt, mode, minutes = AGY_MINUTES, skipPermissions = false, format = "json", model = process.env.AGY_MODEL) {
  // --disable-slash-commands is not used: in agy 1.5.30 it overrides --mode. Instead, no prompt starts with "/".
  const safe = prompt.trimStart().startsWith("/") ? `User text: ${prompt}` : prompt;
  const a = ["-p", safe, "--output-format", format, "--print-timeout", `${minutes}m`];
  if (mode) a.push("--mode", mode);
  if (skipPermissions) a.push("--dangerously-skip-permissions");
  if (process.env.AGY_SANDBOX === "1") a.push("--sandbox");
  if (model) a.push("--model", model);
  return a;
}

const COMMAND_RULES =
  "You may run terminal commands without asking, with these rules: you may read any data the task points to; " +
  "write only where stated above, unless the task authorizes another explicit destination in writing; " +
  "install nothing system-wide or globally (local environments only, e.g. a .venv or node_modules inside the project); " +
  "do not use the network unless the task asks for it; never run claude or agy; never touch the bridge's tools/, .agents/ or config/. " +
  "Test what you build and record in the result the commands you ran and their output.";

const NARRATE_RULE =
  "Before each group of actions, write one or two short sentences in the language of the task explaining what you are " +
  "about to do and why (like a colleague narrating progress). Keep it brief (no long paragraphs) and do not repeat those " +
  "progress notes in the final result.";

const SUGGESTIONS_RULE =
  'Include a "## Suggestions" section in your result, written in the language of the task (improvements, fixes noticed ' +
  'outside your task, or things left untested worth checking — list them only, do not implement them; write "None", ' +
  "in that language, if there are none).";

const SCREENSHOT_SCRIPT = path.join(ROOT, "tools", "screenshot.mjs");

const SCREENSHOT_RULE =
  `To visually inspect a web page, you can run \`node "${SCREENSHOT_SCRIPT}" <url|file> --out <png>\` ` +
  "and open the PNG with your file-reading tool. Only say you inspected a page visually if you actually opened and examined the PNG.";

function executorPrompt(task_id, note, proj, round = 1, environment = [], worktree = null) {
  if (proj?.name) return executorPromptProject(task_id, note, proj, round, environment, worktree);
  return [
    "You are the EXECUTOR agent in a team of two agents: Claude plans and reviews, you (Gemini) execute.",
    "The current folder is the workspace. Read PROTOCOL.md first and follow it to the letter.",
    `Your task is board/tasks/${task_id}.md. Read all of it.`,
    `If board/reviews/${task_id}.md exists, this is a new round: apply the changes it asks for.`,
    "Write ONLY inside this folder. Do not modify board/tasks/, board/reviews/ or PROTOCOL.md.",
    AGY_SKIP_PERMISSIONS ? COMMAND_RULES : "Do not run terminal commands.",
    ...(AGY_NARRATE ? [NARRATE_RULE] : []),
    ...(AGY_SKIP_PERMISSIONS ? [SCREENSHOT_RULE] : []), // only when Gemini may run commands
    `When done, create or replace board/results/${task_id}.md following board/templates/result.md, in the language of the task.`,
    SUGGESTIONS_RULE,
    roundText(round, "board/rounds/"),
    "If you cannot complete the task, still create the result with status: blocked and explain why.",
    note ? `\nClaude's note for this round: ${note}` : "",
  ].join("\n");
}

// Task with `project:`: Gemini runs in the project folder (or its isolated worktree) and gets the central board by absolute paths.
function executorPromptProject(task_id, note, proj, round = 1, environment = [], worktree = null) {
  const result = boardPath("results", `${task_id}.md`);
  const workDir = worktree ? worktree.dir : proj.dir;
  return [
    "You are the EXECUTOR agent in a team of two agents: Claude plans and reviews, you (Gemini) execute.",
    worktree
      ? `The current folder is an isolated git worktree of project ${proj.name} (${workDir}), on branch ${worktree.branch}. ` +
        `Do NOT touch or modify the original project folder (${proj.dir}): work ONLY inside this worktree.`
      : `The current folder is the project ${proj.name} (${proj.dir}).`,
    environment.length
      ? `The bridge already set up this project's environment in your console: ${environment.join("; ")}. Use it as is ` +
        "(do not look for another interpreter or repeat these variables in every command); if something is missing or fails, say so in the result."
      : "",
    "Coordination lives in the bridge's central board, OUTSIDE this folder. Use these absolute paths:",
    `- Protocol: ${path.join(WORK, "PROTOCOL.md")}. Read it first and follow it, especially "Tasks on other projects".`,
    `- Your task: ${boardPath("tasks", `${task_id}.md`)}. Read all of it.`,
    `- If ${boardPath("reviews", `${task_id}.md`)} exists, this is a new round: apply the changes it asks for.`,
    `- Result template: ${boardPath("templates", "result.md")}.`,
    `Before touching anything, read ${path.join(workDir, "CLAUDE.md")} and ${path.join(workDir, "AGENTS.md")} if they exist: inside the project, its rules apply.`,
    "In this project do NOT commit or run any git command that writes, and do NOT touch .git: versioning is Claude's job. " +
      "DO run the checks (tests, linters, builds) that the task and the project's rules require for what you changed, and paste their output in the result.",
    `Write only inside this folder (what the task asks for) and your result in ${result}. Do not modify the task, the review or PROTOCOL.md.`,
    AGY_SKIP_PERMISSIONS ? COMMAND_RULES : "Do not run terminal commands.",
    ...(AGY_NARRATE ? [NARRATE_RULE] : []),
    ...(AGY_SKIP_PERMISSIONS ? [SCREENSHOT_RULE] : []), // only when Gemini may run commands
    `When done, create or replace ${result} following the template, in the language of the task.`,
    SUGGESTIONS_RULE,
    roundText(round, ROUNDS),
    "If you cannot complete the task, still create the result with status: blocked and explain why.",
    note ? `\nClaude's note for this round: ${note}` : "",
  ].join("\n");
}

const jobs = new Map(); // task_id -> state of the run launched by THIS process

let liveServerInstance = null;
let liveServerPromise = null;
let availableUpdate = null;
const updateCheckAbort = new AbortController();

function startUpdateCheck() {
  checkForUpdate({ root: ROOT, signal: updateCheckAbort.signal })
    .then((res) => {
      if (res) availableUpdate = res.newer ? res : null;
    })
    .catch(() => {});
}

function updateNoticeLine() {
  return availableUpdate?.newer ? formatUpdateNotice(availableUpdate, ROOT) : "";
}

async function ensureLiveServer() {
  if (!BRIDGE_LIVE_VIEW) return { disabled: true };
  if (liveServerInstance) return { server: liveServerInstance };
  const parsed = parseLivePort(BRIDGE_LIVE_PORT_RAW);
  if (parsed.error) return { error: parsed.error };
  if (!liveServerPromise) {
    liveServerPromise = startLiveServer({ logsDir: LOGS, boardDir: BOARD, port: parsed.port })
      .then((inst) => {
        liveServerInstance = inst;
        return { server: inst };
      })
      .catch((e) => {
        liveServerPromise = null;
        const reason = e?.code === "EADDRINUSE" ? `port ${parsed.port} is already in use` : e?.message || String(e);
        return { error: reason };
      });
  }
  return liveServerPromise;
}

function closeLiveServer() {
  const inst = liveServerInstance;
  liveServerInstance = null;
  liveServerPromise = null;
  if (inst) inst.close().catch(() => {});
}

function shutdown() {
  updateCheckAbort.abort();
  closeLiveServer();
}

// SHA-256 fingerprint of the bridge's own files (and of the target project's .git/hooks and .git/config — including
// the common git dir for worktrees — when the task works in another folder), to detect whether an agent modified them.
function fingerprint(projectDir, workDir = null) {
  const fp = new Map();
  const visit = (p) => {
    if (!fs.existsSync(p)) return;
    const st = fs.statSync(p);
    if (st.isDirectory()) for (const h of fs.readdirSync(p)) visit(path.join(p, h));
    else fp.set(path.relative(ROOT, p), createHash("sha256").update(fs.readFileSync(p)).digest("hex"));
  };
  // .git/hooks and .git/config: a planted hook or alias would run with the permissions of whoever commits next.
  for (const r of [
    "tools",
    ".agents",
    "config",
    "CLAUDE.md",
    "AGENTS.md",
    "README.md",
    "package.json",
    "package-lock.json",
    "setup.mjs",
    "setup.cmd",
    "setup.sh",
    "update.cmd",
    "update.sh",
    "gemini-account.cmd",
    ".gitignore",
    ".git/hooks",
    ".git/config",
  ])
    visit(path.join(ROOT, r));
  // The workspace's protocol and templates (agents must not edit them), the per-project config if it lives elsewhere,
  // and any extra path the user listed in BRIDGE_PROTECT.
  visit(path.join(WORK, "PROTOCOL.md"));
  visit(path.join(BOARD, "templates"));
  if (!PROJECTS_CONFIG.toLowerCase().startsWith(ROOT.toLowerCase() + path.sep)) visit(PROJECTS_CONFIG);
  for (const p of PROTECT) visit(p);
  const dirs = [projectDir, workDir].filter((d, i, arr) => d && d !== WORK && arr.indexOf(d) === i);
  for (const d of dirs) {
    for (const r of [".git/hooks", ".git/config"]) visit(path.join(d, r));
    // A worktree's .git is a file pointing to the common git dir, so hash hooks/ and config there too.
    const common = git(d, ["rev-parse", "--git-common-dir"]);
    if (common) {
      const commonDir = path.resolve(d, common.trim());
      for (const r of ["hooks", "config"]) visit(path.join(commonDir, r));
    }
    if (workDir && d === workDir && workDir !== projectDir) {
      const dotGit = path.join(d, ".git");
      if (fs.existsSync(dotGit) && fs.statSync(dotGit).isFile()) visit(dotGit);
    }
  }
  return fp;
}

function compareFingerprints(before, after) {
  const changes = [];
  for (const [k, v] of after) if (!before.has(k)) changes.push(`new ${k}`); else if (before.get(k) !== v) changes.push(`modified ${k}`);
  for (const k of before.keys()) if (!after.has(k)) changes.push(`deleted ${k}`);
  return changes.length
    ? `ALERT: bridge files changed during the task: ${changes.slice(0, 20).join(", ")}${changes.length > 20 ? "…" : ""}`
    : "ok";
}

// Per-project lock: two Geminis in the same tree collide. Returns the reason if another task of the project is running.
function projectBusy(name, task_id) {
  if (!name || !fs.existsSync(LOGS)) return null;
  for (const f of fs.readdirSync(LOGS).filter((x) => x.endsWith(".state.json"))) {
    let d;
    try {
      d = JSON.parse(fs.readFileSync(path.join(LOGS, f), "utf8"));
    } catch {
      continue;
    }
    if (d.task_id === task_id || d.status !== "running" || (d.project ?? "").toLowerCase() !== name.toLowerCase()) continue;
    const minutes = (Date.now() - Date.parse(d.started)) / 60000;
    const limit = d.minutes ?? AGY_MINUTES;
    if (minutes < limit + 2 && resultIsFresh(d.task_id, d.started))
      return `Gemini already wrote the result of ${d.task_id} in ${name} and is closing (agy finishes its reply; usually under a minute). Try again in a moment.`;
    if (minutes < limit + 2)
      return `Gemini is already working in ${name} on ${d.task_id} (for ${minutes.toFixed(1)} min). One task at a time per project: wait until it finishes (gemini_status).`;
  }
  return null;
}

// ------------------------------------------------ which files Gemini touched (git status before and after)
// Snapshot of what git sees as uncommitted changes in the task folder, with a hash per file: a file that was already
// modified and that Gemini changed again also counts. Whatever .gitignore excludes is not seen.
function gitRun(dir, args) {
  return spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
}

function git(dir, args) {
  const r = gitRun(dir, args);
  return r.status === 0 ? r.stdout : null;
}

function realPath(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    const abs = path.resolve(p);
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    return path.join(realPath(parent), path.basename(abs));
  }
}

function samePath(a, b) {
  const ra = realPath(a);
  const rb = realPath(b);
  return WIN ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function isInside(child, parent) {
  const rc = realPath(child);
  const rp = realPath(parent);
  const a = WIN ? rc.toLowerCase() : rc;
  const b = WIN ? rp.toLowerCase() : rp;
  const sep = b.endsWith(path.sep) ? "" : path.sep;
  return a.startsWith(b + sep);
}

function hasWildcard(s) {
  return /[*?]/.test(s);
}

function hasDoubleStar(s) {
  return s.includes("**");
}

function segmentGlobToRegex(seg) {
  const escaped = seg.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`, WIN ? "i" : "");
}

function parseWorktreeLinkPattern(raw) {
  const cleaned = raw.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return { error: "empty" };
  if (path.isAbsolute(cleaned) || (WIN && /^[a-zA-Z]:/.test(cleaned))) return { error: "absolute" };
  const rawSegs = cleaned.split(/[\\/]+/);
  if (rawSegs.includes("..")) return { error: "dotdot" };
  const segs = rawSegs.filter((s) => s && s !== ".");
  if (!segs.length) return { error: "empty" };
  if (segs.some(hasDoubleStar)) return { error: "doublestar" };
  return { cleaned: segs.join("/"), segs };
}

function expandWildcardInDir(rootDir, segs) {
  const results = [];
  const walk = (curDir, idx, relParts) => {
    const seg = segs[idx];
    const isLast = idx === segs.length - 1;
    if (!hasWildcard(seg)) {
      if (idx === 0 && seg.toLowerCase() === ".git") return;
      const nextPath = path.join(curDir, seg);
      let st;
      try {
        st = fs.statSync(nextPath);
      } catch {
        return;
      }
      const nextParts = [...relParts, seg];
      if (isLast) {
        results.push(nextParts.join("/"));
      } else if (st.isDirectory()) {
        walk(nextPath, idx + 1, nextParts);
      }
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    const re = segmentGlobToRegex(seg);
    const names = entries
      .map((e) => e.name)
      .filter((name) => {
        if (idx === 0 && name.toLowerCase() === ".git") return false;
        return re.test(name);
      })
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      const nextPath = path.join(curDir, name);
      const nextParts = [...relParts, name];
      if (isLast) {
        results.push(nextParts.join("/"));
      } else {
        let st;
        try {
          st = fs.statSync(nextPath);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          walk(nextPath, idx + 1, nextParts);
        }
      }
    }
  };
  walk(rootDir, 0, []);
  return results;
}

function matchesPatternPrefixOrExact(relPosix, patternSegs) {
  const pathSegs = relPosix.split("/");
  if (pathSegs.length < patternSegs.length) return false;
  for (let i = 0; i < patternSegs.length; i++) {
    if (!segmentGlobToRegex(patternSegs[i]).test(pathSegs[i])) return false;
  }
  return true;
}

const MAX_WORKTREE_LIST_ITEMS = 10;

function formatWorktreeList(items, limit = MAX_WORKTREE_LIST_ITEMS) {
  if (items.length <= limit) return items.join(", ");
  return `${items.slice(0, limit).join(", ")}, … and ${items.length - limit} more`;
}

function formatWorktreeWarnings(warnings, limit = MAX_WORKTREE_LIST_ITEMS) {
  if (warnings.length <= limit) return warnings.map((w) => `Note: ${w}`);
  const extra = warnings.length - limit;
  return [
    ...warnings.slice(0, limit).map((w) => `Note: ${w}`),
    `Note: … and ${extra} more ${extra === 1 ? "warning" : "warnings"} (${warnings.length} total).`,
  ];
}

// Links (junction on Windows, symlink elsewhere) git-ignored folders and copies git-ignored files from the original
// project (or an explicit `from` path resolved against the original project folder, with leading `~` expanded) into
// the worktree so tests and local configs work without git seeing them as changes. Plain string entries also support
// per-segment `*` / `?` wildcards (not `**`) expanded against the original project and `!` exclusions.
function applyWorktreeLinks(projectDir, worktreeDir, links) {
  const linkedDirs = [];
  const copiedFiles = [];
  const warnings = [];
  let planned = [];
  const normKey = (relPosix) => (WIN ? relPosix.toLowerCase() : relPosix);
  const addPlanned = (item) => {
    const key = normKey(item.relPosix);
    if (planned.some((p) => normKey(p.relPosix) === key)) return;
    planned.push(item);
  };

  for (const rawEntry of links ?? []) {
    let rawPath;
    let rawFrom = null;
    if (typeof rawEntry === "string") {
      rawPath = rawEntry;
    } else if (rawEntry && typeof rawEntry === "object" && !Array.isArray(rawEntry)) {
      if (typeof rawEntry.path !== "string" || !rawEntry.path.trim()) {
        warnings.push(`worktree_links: skipped malformed entry (missing non-empty "path").`);
        continue;
      }
      if (rawEntry.from !== null && rawEntry.from !== undefined && (typeof rawEntry.from !== "string" || !rawEntry.from.trim())) {
        warnings.push(`worktree_links: skipped malformed entry for "${rawEntry.path}" ("from" must be a non-empty string).`);
        continue;
      }
      rawPath = rawEntry.path;
      rawFrom = rawEntry.from ?? null;
    } else {
      warnings.push(`worktree_links: skipped malformed entry (expected a relative path string or { "path", "from" } object).`);
      continue;
    }

    if (rawFrom !== null && (hasWildcard(rawPath) || hasWildcard(rawFrom))) {
      warnings.push(`worktree_links: skipped object entry for "${rawPath}" (wildcards are only supported in plain string entries, not { "path", "from" } objects).`);
      continue;
    }

    const trimmed = rawPath.trim();
    if (rawFrom === null && trimmed.startsWith("!")) {
      const exclBody = trimmed.slice(1);
      const parsed = parseWorktreeLinkPattern(exclBody);
      if (parsed.error === "doublestar") {
        warnings.push(`worktree_links: skipped exclusion "${rawPath}" ("**" recursive wildcards are not supported; use "*" or "?" within a path segment).`);
        continue;
      }
      if (parsed.error === "dotdot") {
        warnings.push(`worktree_links: skipped exclusion "${rawPath}" (cannot contain "..").`);
        continue;
      }
      if (parsed.error) {
        warnings.push(`worktree_links: skipped invalid exclusion "${rawPath}" (must be a relative path pattern).`);
        continue;
      }
      planned = planned.filter((item) => !matchesPatternPrefixOrExact(item.relPosix, parsed.segs));
      continue;
    }

    if (rawFrom === null && hasWildcard(trimmed)) {
      const parsed = parseWorktreeLinkPattern(trimmed);
      if (parsed.error === "doublestar") {
        warnings.push(`worktree_links: skipped "${rawPath}" ("**" recursive wildcards are not supported; use "*" or "?" within a path segment).`);
        continue;
      }
      if (parsed.error === "dotdot") {
        warnings.push(`worktree_links: skipped path "${rawPath}" ("path" must stay inside the worktree and cannot contain "..").`);
        continue;
      }
      if (parsed.error) {
        warnings.push(`worktree_links: skipped invalid path "${rawPath}" (must be a relative path inside the worktree).`);
        continue;
      }
      if (parsed.segs[0].toLowerCase() === ".git") {
        warnings.push(`worktree_links: skipped "${rawPath}" (.git cannot be linked).`);
        continue;
      }
      const matched = expandWildcardInDir(projectDir, parsed.segs);
      if (!matched.length) {
        warnings.push(`worktree_links: pattern "${parsed.cleaned}" matched nothing in ${projectDir}.`);
        continue;
      }
      for (const relPosix of matched) {
        addPlanned({ relPosix, rawPath: relPosix, rawFrom: null, fromWildcard: true });
      }
      continue;
    }

    const cleanedPath = trimmed.replace(/[\\/]+$/, "");
    if (!cleanedPath || path.isAbsolute(cleanedPath) || (WIN && /^[a-zA-Z]:/.test(cleanedPath))) {
      warnings.push(`worktree_links: skipped invalid path "${rawPath}" (must be a relative path inside the worktree).`);
      continue;
    }
    if (cleanedPath.split(/[\\/]+/).includes("..")) {
      warnings.push(`worktree_links: skipped path "${rawPath}" ("path" must stay inside the worktree and cannot contain "..").`);
      continue;
    }
    const dest = path.resolve(worktreeDir, cleanedPath);
    const rel = path.relative(worktreeDir, dest);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      warnings.push(`worktree_links: skipped path "${rawPath}" (escapes the worktree folder).`);
      continue;
    }
    const relPosix = rel.split(path.sep).join("/");
    if (relPosix === ".git" || relPosix.startsWith(".git/")) {
      warnings.push(`worktree_links: skipped "${relPosix}" (.git cannot be linked).`);
      continue;
    }
    addPlanned({ relPosix, rawPath, rawFrom, fromWildcard: false });
  }

  for (const item of planned) {
    const { relPosix, rawFrom, fromWildcard } = item;
    const dest = path.resolve(worktreeDir, relPosix);
    const src = rawFrom ? path.resolve(projectDir, expandHome(rawFrom.trim())) : path.resolve(projectDir, relPosix);
    let st;
    try {
      st = fs.statSync(src);
    } catch {
      warnings.push(
        rawFrom
          ? `worktree_links: source "${src}" for "${relPosix}" does not exist; skipped.`
          : `worktree_links: "${relPosix}" does not exist in ${projectDir}; skipped.`
      );
      continue;
    }
    if (!st.isDirectory() && !st.isFile()) {
      warnings.push(`worktree_links: "${relPosix}" is neither a folder nor a regular file; skipped.`);
      continue;
    }

    const displayLabel = rawFrom ? `${relPosix} (from ${src})` : relPosix;
    let destStat = null;
    try {
      destStat = fs.lstatSync(dest);
    } catch {}

    // On Windows a junction is treated by git as a directory (matches trailing-slash patterns like "dir/");
    // on POSIX a symlink is not a directory, so git only ignores it when the non-trailing pattern matches.
    const checkArg = st.isDirectory() && WIN ? `${relPosix}/` : relPosix;
    const ignored = gitRun(worktreeDir, ["check-ignore", "-q", "--", checkArg]).status === 0;

    if (fromWildcard && destStat) {
      if (st.isDirectory() && destStat.isSymbolicLink() && samePath(dest, src) && ignored) {
        linkedDirs.push(displayLabel);
      } else if (st.isFile() && destStat.isFile() && !destStat.isSymbolicLink() && ignored) {
        copiedFiles.push(displayLabel);
      }
      // Tracked files/folders already checked out by git in the worktree are left untouched without a warning.
      continue;
    }

    if (!ignored) {
      const posixSlashHint =
        st.isDirectory() && !WIN && gitRun(worktreeDir, ["check-ignore", "-q", "--", `${relPosix}/`]).status === 0
          ? ` (tip: remove the trailing "/" in .gitignore so git ignores the symlink too)`
          : "";
      warnings.push(`worktree_links: "${relPosix}" is not ignored by git in the worktree (git check-ignore)${posixSlashHint}; skipped.`);
      continue;
    }
    if (destStat) {
      if (st.isDirectory()) {
        if (destStat.isSymbolicLink() && samePath(dest, src)) {
          linkedDirs.push(displayLabel);
        } else {
          warnings.push(`worktree_links: "${relPosix}" already exists in the worktree; skipped.`);
        }
      } else if (destStat.isFile() && !destStat.isSymbolicLink()) {
        copiedFiles.push(displayLabel);
      } else {
        warnings.push(`worktree_links: "${relPosix}" already exists in the worktree; skipped.`);
      }
      continue;
    }
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (st.isDirectory()) {
        fs.symlinkSync(src, dest, WIN ? "junction" : "dir");
        linkedDirs.push(displayLabel);
      } else {
        fs.copyFileSync(src, dest);
        copiedFiles.push(displayLabel);
      }
    } catch (e) {
      warnings.push(`worktree_links: could not ${st.isDirectory() ? "link" : "copy"} "${relPosix}" (${e.message}); skipped.`);
    }
  }
  return { linkedDirs, copiedFiles, warnings };
}

function checkWorktreePrereqs(proj) {
  const top = git(proj.dir, ["rev-parse", "--show-toplevel"]);
  if (top === null || !samePath(top.trim(), proj.dir)) {
    return { error: `Cannot use worktree isolation for ${proj.name}: ${proj.dir} is not a git repository.` };
  }
  const head = git(proj.dir, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (head === null) {
    return { error: `Cannot use worktree isolation for ${proj.name}: ${proj.dir} has no commits yet. Make an initial commit first.` };
  }
  return { headSha: head.trim() };
}

function resolveProjectWorktreesDir(proj, env, task_id) {
  if (env.worktreesDirError) return { error: `${task_id}: ${env.worktreesDirError}` };
  const baseDir = env.worktreesDir || WORKTREES_DIR;
  const rawLabel = env.worktreesDirRaw || baseDir;
  if (samePath(baseDir, proj.dir)) {
    return {
      error:
        `Cannot use worktrees_dir "${rawLabel}" for ${proj.name}: it resolves to the project folder itself (${proj.dir}). ` +
        `Use a git-ignored subfolder (e.g. ".claude/worktrees") or a folder outside the project.`,
    };
  }
  if (fs.existsSync(baseDir)) {
    try {
      if (!fs.statSync(baseDir).isDirectory()) {
        return { error: `Cannot use worktrees_dir "${rawLabel}" for ${proj.name}: ${baseDir} exists and is not a directory.` };
      }
    } catch (e) {
      return { error: `Cannot inspect worktrees_dir "${rawLabel}" (${baseDir}) for ${proj.name}: ${e.message}` };
    }
  }
  if (isInside(baseDir, proj.dir)) {
    const relBase = path.relative(realPath(proj.dir), realPath(baseDir)).split(path.sep).join("/");
    if (relBase === ".git" || relBase.startsWith(".git/")) {
      return { error: `Cannot use worktrees_dir "${rawLabel}" for ${proj.name}: it cannot live inside .git/.` };
    }
    // Check both the worktree folder and a file inside it so negation patterns or trailing-slash rules are respected.
    const relWt = `${relBase}/${proj.name}-${task_id}`;
    const dirIgnored = gitRun(proj.dir, ["check-ignore", "-q", "--", `${relWt}/`]).status === 0;
    const fileIgnored = gitRun(proj.dir, ["check-ignore", "-q", "--", `${relWt}/.git`]).status === 0;
    if (!dirIgnored || !fileIgnored) {
      return {
        error:
          `Cannot use worktrees_dir "${rawLabel}" for ${proj.name}: "${relBase}/" is inside the project folder but is not ignored by git (git check-ignore). ` +
          `Add "${relBase}/" to ${proj.name}/.gitignore (or choose a worktrees_dir outside the project) so the original repository does not see the worktree as untracked files.`,
      };
    }
  }
  return { dir: baseDir };
}

// Creates (round 1) or reuses (round 2+) an isolated git worktree for a project task on branch bridge/T-NNNN.
function ensureWorktree(task_id, proj, links, worktreesDir = WORKTREES_DIR) {
  const prereq = checkWorktreePrereqs(proj);
  if (prereq.error) return prereq;
  const headSha = prereq.headSha;
  const projCommon = git(proj.dir, ["rev-parse", "--git-common-dir"]);
  const projCommonDir = projCommon ? path.resolve(proj.dir, projCommon.trim()) : path.join(proj.dir, ".git");

  const baseWorktreesDir = worktreesDir || WORKTREES_DIR;
  const dir = path.join(baseWorktreesDir, `${proj.name}-${task_id}`);
  const branch = `bridge/${task_id}`;
  const branchExists = gitRun(proj.dir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).status === 0;
  const dirExists = fs.existsSync(dir);
  const prev = readState(task_id, LOGS);
  const prevBase = prev?.worktree?.branch === branch && prev?.worktree?.base ? prev.worktree.base : null;

  let base = headSha;
  let reused = false;

  if (branchExists && dirExists) {
    const wtBranch = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim();
    const wtCommon = git(dir, ["rev-parse", "--git-common-dir"]);
    const wtCommonDir = wtCommon ? path.resolve(dir, wtCommon.trim()) : null;
    if (!wtCommonDir || !samePath(wtCommonDir, projCommonDir) || wtBranch !== branch) {
      return {
        error: `Cannot reuse worktree at ${dir}: it is not a worktree of ${proj.name} on branch ${branch} (found branch ${wtBranch ?? "none"}).`,
      };
    }
    base = prevBase || git(proj.dir, ["merge-base", branch, "HEAD"])?.trim() || git(dir, ["rev-parse", "HEAD"])?.trim() || headSha;
    reused = true;
  } else if (branchExists && !dirExists) {
    gitRun(proj.dir, ["worktree", "prune"]);
    fs.mkdirSync(baseWorktreesDir, { recursive: true });
    const add = gitRun(proj.dir, ["worktree", "add", dir, branch]);
    if (add.status !== 0) {
      return { error: `Could not attach worktree ${dir} to existing branch ${branch}: ${(add.stderr || add.stdout || "").trim()}` };
    }
    base = prevBase || git(proj.dir, ["merge-base", branch, "HEAD"])?.trim() || git(dir, ["rev-parse", "HEAD"])?.trim() || headSha;
    reused = true;
  } else if (!branchExists && dirExists) {
    return { error: `Cannot create worktree at ${dir}: the folder already exists, but branch ${branch} does not.` };
  } else {
    fs.mkdirSync(baseWorktreesDir, { recursive: true });
    const add = gitRun(proj.dir, ["worktree", "add", "-b", branch, dir, headSha]);
    if (add.status !== 0) {
      return { error: `Could not create worktree ${dir} on branch ${branch}: ${(add.stderr || add.stdout || "").trim()}` };
    }
    base = headSha;
  }

  const dirty = Boolean(git(proj.dir, ["status", "--porcelain=v1"])?.trim());
  const linkResult = applyWorktreeLinks(proj.dir, dir, links);

  return {
    dir,
    branch,
    base,
    reused,
    dirty,
    linkedDirs: linkResult.linkedDirs,
    copiedFiles: linkResult.copiedFiles,
    warnings: linkResult.warnings,
  };
}

function gitSnapshot(dir) {
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  if (top === null) return null;
  // In work/ the user's own tasks and workspace are git-ignored (see .gitignore), so ignored files are listed too,
  // one by one; board/logs/ is skipped because the bridge itself writes there during the task. In project folders
  // ignored files are left out (they would include node_modules, .venv…).
  const inWork = dir === WORK;
  const out = git(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", ...(inWork ? ["--ignored=traditional"] : []), "--", "."]);
  if (out === null) return null;
  const realDir = realPath(dir);
  const realTop = realPath(top.trim());
  const snap = new Map();
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    const xy = e.slice(0, 2);
    if (xy[0] === "R" || xy[0] === "C") i++; // with -z, a rename carries its origin in the next field
    const abs = path.resolve(realTop, e.slice(3));
    let h = "deleted";
    try {
      const st = fs.statSync(abs);
      h = st.isFile() ? createHash("sha256").update(fs.readFileSync(abs)).digest("hex") : "folder";
    } catch {}
    const rel = path.relative(realDir, abs).split(path.sep).join("/");
    if (inWork && rel.startsWith("board/logs/")) continue;
    snap.set(rel, `${xy}:${h}`);
  }
  return snap;
}

// Board paths in lower case with "/" to compare: `src\app.js` -> src/app.js.
function normalizePath(r) {
  return r.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "").toLowerCase();
}

// Paths in backticks in the task's "## Deliverables" section.
function deliverablePaths(taskFile) {
  const lines = fs.readFileSync(taskFile, "utf8").split(/\r?\n/);
  const from = lines.findIndex((l) => /^##\s+Deliverables/i.test(l));
  if (from < 0) return [];
  const paths = [];
  for (const l of lines.slice(from + 1)) {
    if (/^##\s/.test(l)) break;
    for (const m of l.matchAll(/`([^`]+)`/g)) if (/[./\\]/.test(m[1]) && !/\s/.test(m[1].trim())) paths.push(normalizePath(m[1]));
  }
  return paths;
}

// `do_not_touch:` in the header: comma-separated list (with or without brackets) of files or folders.
function doNotTouchPaths(taskFile) {
  const v = (header(taskFile).do_not_touch ?? "").replace(/^\[|\]$/g, "");
  return v.split(",").map((x) => normalizePath(x.replace(/^["'`]|["'`]$/g, ""))).filter(Boolean);
}

// The path is that one, is inside that folder, or ends with it (tasks sometimes quote only the end of a path).
function matches(p, patterns) {
  const r = p.toLowerCase();
  return patterns.some((x) => r === x || r.startsWith(x + "/") || r.endsWith("/" + x));
}

// What Gemini wrote with its editing tools (paths relative to the task folder) and the commands it ran (lower case,
// with "/"). git does not know who changed a file; this attributes changes to Gemini.
function geminiWrites(stdout, dir) {
  const p = parseOutput(stdout);
  const realDir = realPath(dir);
  const files = new Set();
  const commands = [];
  for (const e of Array.isArray(p) ? p : []) {
    const su = e?.step_update;
    if (e?.event !== "step_update" || su?.step_type !== "tool" || su.state !== "DONE") continue;
    const q = su.tool_info?.parameters ?? {};
    const target = q.Path ?? q.TargetFile ?? q.AbsolutePath;
    if (target && /write|edit|replace|create|delete|move|rename/i.test(su.tool_name))
      files.add(path.relative(realDir, realPath(path.resolve(dir, String(target)))).split(path.sep).join("/"));
    if (q.CommandLine) commands.push(String(q.CommandLine).replace(/\\/g, "/").toLowerCase());
  }
  return { files: [...files].sort(), commands };
}

function filesChanged(task_id, dir, before, stdout) {
  const after = gitSnapshot(dir);
  if (!before || !after) return { measured: false, reason: "the folder is not a git repository or git failed" };
  const changed = [];
  for (const [k, v] of after) if (before.get(k) !== v) changed.push(k);
  for (const k of before.keys()) if (!after.has(k)) changed.push(k); // back to how it is in the last commit
  changed.sort();
  const taskFile = boardPath("tasks", `${task_id}.md`);
  const expected = deliverablePaths(taskFile);
  if (dir === WORK) expected.push(`board/results/${task_id.toLowerCase()}.md`);
  const dnt = doNotTouchPaths(taskFile);
  const g = geminiWrites(stdout, dir);
  const named = (t) => g.commands.some((c) => c.includes(t.toLowerCase()));
  const changedDnt = changed.filter((t) => matches(t, dnt) && !matches(t, g.files.map((x) => x.toLowerCase())));
  // In work/, another task running at the same time (e.g. in another project) gets its result and round notes written
  // to the same board: not this task's business unless Gemini itself edited them.
  const editedLower = g.files.map((x) => x.toLowerCase());
  const otherTaskBoardFile = (t) =>
    dir === WORK && /^board\/(results|rounds)\/t-\d{4}/i.test(t) && !t.toLowerCase().includes(task_id.toLowerCase()) && !editedLower.includes(t.toLowerCase());
  return {
    measured: true,
    changed,
    edited_by_gemini: g.files,
    outside_deliverables: expected.length ? changed.filter((t) => !matches(t, expected) && !otherTaskBoardFile(t)) : [],
    // ⛔ Gemini edited it with its tools; ⚠ it changed and a Gemini command names it; the rest changed with no trace of Gemini.
    do_not_touch: g.files.filter((t) => matches(t, dnt)),
    do_not_touch_by_command: changedDnt.filter(named),
    do_not_touch_untraced: changedDnt.filter((t) => !named(t)),
  };
}

// ------------------------------------------------ rounds: what Claude asked and what Gemini delivered in each one
// board/rounds/ is written only by the bridge when delegating: T-NNNN.notes.md (the note of each round) and
// T-NNNN.rN.result.md (the result of round N, copied before Gemini replaces it in the next round).
function startingRound(task_id) {
  const rev = boardPath("reviews", `${task_id}.md`);
  return fs.existsSync(rev) ? (parseInt(header(rev).round, 10) || 1) + 1 : 1;
}

function prepareRound(task_id, note, started, round) {
  fs.mkdirSync(ROUNDS, { recursive: true });
  let saved = null;
  const res = boardPath("results", `${task_id}.md`);
  if (fs.existsSync(res)) {
    const n = parseInt(header(res).round, 10) || round - 1 || 1;
    const dest = path.join(ROUNDS, `${task_id}.r${n}.result.md`);
    if (!fs.existsSync(dest)) {
      fs.copyFileSync(res, dest);
      saved = path.relative(WORK, dest);
    }
  }
  const notes = path.join(ROUNDS, `${task_id}.notes.md`);
  if (!fs.existsSync(notes))
    fs.writeFileSync(notes, `# ${task_id} · Claude's notes per round\n\nWritten by the bridge when delegating (the \`note\` of gemini_delegate_task); do not edit by hand.\n`, "utf8");
  fs.appendFileSync(notes, `\n## Round ${round} · ${new Date(started).toLocaleString(undefined, { hour12: false })}\n\n${note?.trim() || "(no note)"}\n`, "utf8");
  return saved;
}

// What the prompt says about the round (rounds: board/rounds as Gemini sees it).
function roundText(round, rounds) {
  return round > 1
    ? `This is ROUND ${round}. Replace the WHOLE result, with round: ${round} in its header; do not append the new round ` +
        `to the end of the previous one: the bridge already saved previous rounds in ${rounds}. Do not modify ${rounds}.`
    : `This is round 1 (round: 1 in the result header). Do not modify ${rounds}.`;
}

function saveState(task_id, data) {
  fs.mkdirSync(LOGS, { recursive: true });
  fs.writeFileSync(stateFile(task_id), JSON.stringify({ task_id, ...data }, null, 2), "utf8");
}

function registerGemini(server) {
  server.registerTool(
    "gemini_delegate_task",
    {
      title: "Delegate a board task to Gemini",
      description:
        "Launches Gemini (Antigravity CLI, `agy -p`) in the background to execute board/tasks/<task_id>.md. Returns at once. " +
        "Gemini writes its report to board/results/<task_id>.md. Wait with tools/wait.mjs (in a terminal) or gemini_wait (without a terminal), or check gemini_status. " +
        "If the task header has `project: <sibling folder>`, Gemini works in that folder (one task at a time per project); otherwise in work/. " +
        "With `isolation: worktree` (in the task header or config/projects.json), Gemini runs in an isolated git worktree on branch bridge/<task_id> without touching the original project folder. " +
        "Reasoning effort: choose `effort:` in every task header (or `effort` here for one round) according to task difficulty; " +
        "empty = configured model, and if AGY_MODEL does not end in a level it is ignored with a note. " +
        "Each level costs several times the one below: medium = fully specified, mechanical work " +
        "(docs, renames, config, following an existing pattern, a fix whose exact change the task spells out); high = the usual " +
        "choice (ordinary features and bug fixes with tests, changes across a few files); xhigh = hard debugging, subtle logic " +
        "(money, dates, concurrency, parsing), design left to Gemini, or a round that failed for lack of reasoning; low = trivial checks.",
      inputSchema: {
        task_id: z.string().describe("Task id, e.g. T-0001"),
        note: z.string().optional().describe("Extra instruction for this round (optional)"),
        project: z.string().optional().describe("Optional, as a check: must match the `project:` in the task header"),
        effort: z
          .string()
          .optional()
          .describe("Optional reasoning effort for this round (low, medium, high, xhigh); overrides the task header's `effort:` (ignored with a note if AGY_MODEL has no level)"),
      },
    },
    async ({ task_id, note, project, effort }) => {
      const g = depthGuard();
      if (g) return g;
      const invalid = validateTask(task_id);
      if (invalid) return fail(invalid);
      const taskFile = boardPath("tasks", `${task_id}.md`);
      const taskCheck = checkTaskForDelegation(taskFile, { workDir: WORK, projectsRoot: PROJECTS_ROOT, rootDir: ROOT });
      if (taskCheck.blocking.length) {
        const details = taskCheck.blocking.map((i) => `${i.message}`).join("; ");
        return fail(`${task_id}: blocked before launching agy — ${details}. Fix the task header and delegate again.`);
      }
      const proj = taskProject(task_id, project);
      if (proj.error) return fail(proj.error);
      const taskHdr = header(taskFile);
      const effortSource = effort?.trim() ? "this call" : "the task header";
      const chosen = modelFor(effort?.trim() ? effort : taskHdr.effort);
      if (chosen.error) return fail(`${task_id}: ${chosen.error} (effort from ${effortSource})`);
      const model = chosen.model;
      if (jobs.get(task_id)?.status === "running") return fail(`Gemini is already working on ${task_id}.`);
      const busy = projectBusy(proj.name, task_id);
      if (busy) return fail(busy);
      // Shared lock: another Claude instance may have launched this task already.
      const prevState = readState(task_id, LOGS);
      if (prevState) {
        const minutes = (Date.now() - Date.parse(prevState.started)) / 60000;
        if (prevState.status === "running" && minutes < (prevState.minutes ?? AGY_MINUTES) + 2)
          return fail(`Another instance launched ${task_id} ${minutes.toFixed(1)} min ago and it is still running. Wait or check gemini_status.`);
      }
      const environment = projectEnvironment(proj);
      const iso = resolveIsolation(task_id, proj, taskHdr.isolation, environment.isolation, environment.isolationError);
      if (iso.error) return fail(iso.error);
      let targetWorktreesDir = WORKTREES_DIR;
      if (iso.mode === "worktree") {
        const prereq = checkWorktreePrereqs(proj);
        if (prereq.error) return fail(prereq.error);
        const wtDirRes = resolveProjectWorktreesDir(proj, environment, task_id);
        if (wtDirRes.error) return fail(wtDirRes.error);
        targetWorktreesDir = wtDirRes.dir;
      }
      let quota = null;
      let quotaNote = "";
      if (AGY_QUOTA_CHECK) {
        quota = await checkQuota(model);
        if (quota.ok && quota.minPct <= 0) {
          const exhaustedResets = [];
          const now = new Date();
          if (quota.parsed.five_hour !== null && quota.parsed.five_hour <= 0) {
            const t = formatShortLocalTime(quota.parsed.five_hour_resets, now);
            exhaustedResets.push(t ? `5 h resets ${t}` : "5 h window at 0%");
          }
          if (quota.parsed.weekly !== null && quota.parsed.weekly <= 0) {
            const t = formatShortLocalTime(quota.parsed.weekly_resets, now);
            exhaustedResets.push(t ? `week resets ${t}` : "weekly window at 0%");
          }
          return fail(
            `${task_id}: quota exhausted for ${quota.parsed.group} (${quota.summary}). Not launching agy` +
              (exhaustedResets.length ? ` (${exhaustedResets.join("; ")})` : "") +
              ".\nSwitch Google account with gemini-account.cmd (Windows) or `agy logout` + `agy login`, or wait until it resets."
          );
        }
        if (quota.ok && quota.minPct < AGY_QUOTA_WARN) {
          const isXhigh = chosen.effort === "xhigh" || /-xhigh$/i.test(model ?? "");
          quotaNote =
            `Note: low quota for ${quota.parsed.group} (${quota.summary}; below ${AGY_QUOTA_WARN}% threshold).` +
            (isXhigh ? " This task uses xhigh; consider lowering effort (e.g. high or medium) to save quota." : "");
        }
      }
      let worktree = null;
      if (iso.mode === "worktree") {
        const wt = ensureWorktree(task_id, proj, environment.worktreeLinks, targetWorktreesDir);
        if (wt.error) return fail(wt.error);
        worktree = wt;
      }
      const workDir = worktree ? worktree.dir : proj.dir;
      const worktreeState = worktree ? { dir: worktree.dir, branch: worktree.branch, base: worktree.base } : null;
      const liveSrv = await ensureLiveServer();
      const liveUrl = liveSrv.server ? liveSrv.server.urlFor(task_id) : null;
      const liveError = liveSrv.error ?? null;
      const limit = environment.minutes ?? AGY_MINUTES;
      const started = new Date().toISOString();
      const projectName = proj.name ?? null;
      const round = startingRound(task_id);
      const priorRoundsUsage = [];
      if (round > 1 && prevState) {
        if (Array.isArray(prevState.rounds_usage)) {
          for (const entry of prevState.rounds_usage) {
            if (entry?.usage && Number(entry.round) < round) priorRoundsUsage.push(entry);
          }
        }
        if (
          prevState.usage &&
          Number(prevState.round ?? 1) < round &&
          !priorRoundsUsage.some((e) => Number(e.round) === Number(prevState.round ?? 1))
        ) {
          priorRoundsUsage.push({
            round: Number(prevState.round ?? 1),
            ...(prevState.model ? { model: prevState.model } : {}),
            usage: prevState.usage,
          });
        }
      }
      const runningState = {
        started,
        status: "running",
        project: projectName,
        round,
        minutes: limit,
        model,
        ...(liveUrl ? { live_url: liveUrl } : {}),
        ...(quota?.quotaBefore ? { quota_before: quota.quotaBefore } : {}),
        ...(priorRoundsUsage.length ? { rounds_usage: priorRoundsUsage } : {}),
        ...(worktreeState ? { worktree: worktreeState } : {}),
      };
      jobs.set(task_id, runningState);
      saveState(task_id, runningState);
      // Before the git snapshot: what the bridge writes to board/rounds/ must not count as a change by Gemini.
      let saved = null;
      let roundError = null;
      try {
        saved = prepareRound(task_id, note, started, round);
      } catch (e) {
        roundError = e.message;
      }
      const fpBefore = fingerprint(proj.dir, workDir);
      const gitBefore = gitSnapshot(workDir);
      const live = liveFile(task_id);
      try {
        fs.writeFileSync(
          live,
          `Gemini · ${task_id} · round ${round} · ${projectName ?? "work/"} · ${model ?? "agy's default model"} · started ${new Date(started).toLocaleString(undefined, { hour12: false })}\n` +
            (worktree ? `worktree: ${worktree.dir} · branch ${worktree.branch} from ${worktree.base.slice(0, 7)}\n` : "") +
            (environment.summary.length ? `environment: ${environment.summary.join("; ")}\n` : ""),
          "utf8"
        );
      } catch {}
      run(AGY, agyArgs(executorPrompt(task_id, note, proj, round, environment.summary, worktree), AGY_MODE, limit, AGY_SKIP_PERMISSIONS, "stream-json", model), {
        minutes: limit,
        label: `${task_id}-gemini`,
        cwd: workDir,
        live,
        envExtra: environment.extra,
      }).then(async (r) => {
        const ended = new Date().toISOString();
        const j = agyResult(r.stdout);
        const status = r.timedOut ? "timed_out" : r.code === 0 && j?.status === "SUCCESS" ? "finished" : "failed";
        const errorText =
          status !== "finished"
            ? (typeof j?.error === "string" && j.error.trim() ? truncate(j.error.trim(), 2000) : tail(r.stderr, 2000)) || null
            : null;
        const integrity = compareFingerprints(fpBefore, fingerprint(proj.dir, workDir));
        const files = filesChanged(task_id, workDir, gitBefore, r.stdout);
        const steps = agySteps(r.stdout);
        let quotaAfter = null;
        if (AGY_QUOTA_CHECK) {
          try {
            const qa = await checkQuota(model);
            if (qa?.ok && qa.quotaBefore) quotaAfter = qa.quotaBefore;
          } catch {}
        }
        const roundsUsage = [...priorRoundsUsage];
        if (j?.usage) {
          roundsUsage.push({ round, ...(model ? { model } : {}), usage: j.usage });
        }
        const data = {
          started,
          project: projectName,
          round,
          minutes: limit,
          model,
          ...(quota?.quotaBefore ? { quota_before: quota.quotaBefore } : {}),
          ...(quotaAfter ? { quota_after: quotaAfter } : {}),
          ...(roundsUsage.length ? { rounds_usage: roundsUsage } : {}),
          ...(worktreeState ? { worktree: worktreeState } : {}),
          environment: environment.summary,
          ended,
          status,
          exit_code: r.code,
          agy_status: j?.status ?? null,
          usage: j?.usage ?? null,
          log: r.log ? path.relative(WORK, r.log) : null,
          response: truncate(firstNonEmpty(j?.response, j?.error, r.stderr), 3000),
          ...(errorText ? { error: errorText } : {}),
          integrity,
          files,
          steps,
        };
        const a = data.files;
        const dntCount = a.measured ? a.do_not_touch.length + a.do_not_touch_by_command.length : 0;
        // Append the final live line before saving the finished state so SSE readers always see ■ END before closing.
        try {
          fs.appendFileSync(
            live,
            `${clock()}  ■ END: ${status} · result on board: ${resultState(task_id, started)} · integrity: ${data.integrity === "ok" ? "ok" : "ALERT"} · files: ` +
              (a.measured
                ? `${a.changed.length}${a.outside_deliverables.length ? `, ${a.outside_deliverables.length} outside Deliverables` : ""}${dntCount ? `, ⛔ ${dntCount} do_not_touch` : ""}`
                : "not measured") +
              "\n",
            "utf8"
          );
        } catch {}
        jobs.set(task_id, data);
        saveState(task_id, data);
      });
      const worktreeNotes = [];
      if (worktree) {
        worktreeNotes.push(
          `Worktree: ${worktree.dir} · branch ${worktree.branch} (from ${worktree.base.slice(0, 7)})${worktree.reused ? " [reused]" : ""}.`
        );
        if (worktree.dirty) {
          worktreeNotes.push(
            `Warning: ${proj.dir} has uncommitted changes that are NOT in the worktree (Gemini will not see them).`
          );
        }
        if (worktree.linkedDirs.length) {
          worktreeNotes.push(
            `Worktree links (${worktree.linkedDirs.length}; shared folders — anything Gemini writes inside them modifies the original target): ${formatWorktreeList(worktree.linkedDirs)}.`
          );
        }
        if (worktree.copiedFiles.length) {
          worktreeNotes.push(
            `Worktree copies (${worktree.copiedFiles.length}; isolated files copied into the worktree): ${formatWorktreeList(worktree.copiedFiles)}.`
          );
        }
        worktreeNotes.push(...formatWorktreeWarnings(worktree.warnings));
      }
      const updateNotice = updateNoticeLine();
      return ok(
        `Gemini started ${task_id}, round ${round} (${started}) in ${
          worktree
            ? `worktree of project ${proj.name} (${worktree.dir}, branch ${worktree.branch})`
            : proj.name
              ? `project ${proj.name} (${proj.dir})`
              : "work/"
        }. ` +
          `Model: ${model || "agy's default"}${chosen.effort ? ` (effort ${chosen.effort}, from ${effortSource})` : ""}. agy mode: ${AGY_MODE || "default"}${AGY_SKIP_PERMISSIONS ? ", commands without asking" : ""}, ` +
          `limit ${limit} min${limit !== AGY_MINUTES ? " (the project's)" : ""}, narration ${AGY_NARRATE ? "on" : "off"}.\n` +
          (liveUrl ? `Live view: ${liveUrl}\n` : "") +
          (liveError ? `Note: live view server could not start (${liveError}).\n` : "") +
          (quota ? `${quota.line}\n` : "") +
          (quotaNote ? `${quotaNote}\n` : "") +
          `When it finishes there will be a report in board/results/${task_id}.md.\n` +
          (worktreeNotes.length ? worktreeNotes.join("\n") + "\n" : "") +
          (environment.summary.length ? `Project environment (config/projects.json): ${environment.summary.join("; ")}.\n` : "") +
          (chosen.note
            ? `Note: ${chosen.note}\n`
            : chosen.effort
              ? ""
              : `Note: ${task_id} has no \`effort:\` in its header, so it runs on ${model || "agy's default model"} as configured. ` +
                "Set effort: low, medium, high or xhigh in the task (see this tool's description) to match the cost to the task.\n") +
          environment.warnings.map((w) => `Note: ${w}\n`).join("") +
          taskCheck.notes.map((n) => `Note: ${task_id} [${n.field}]: ${n.message}.\n`).join("") +
          (roundError
            ? `Note: the round could not be saved in board/rounds/ (${roundError}).\n`
            : `This round's note is in board/rounds/${task_id}.notes.md${saved ? `; the previous result, in ${saved}` : ""}.\n`) +
          `To wait without polling (no tokens): run \`node "${path.join(ROOT, "tools", "wait.mjs")}" ${task_id}\` in the background (or call gemini_wait("${task_id}") if you have no terminal); ` +
          "it returns when Gemini finishes, with the status, the result and the files changed." +
          (gitBefore ? "" : `\nNote: ${workDir} is not a git repository; files changed will not be measured.`) +
          (updateNotice ? `\n${updateNotice}` : "")
      );
    }
  );

  server.registerTool(
    "gemini_status",
    {
      title: "Status of Gemini's runs",
      description:
        "Shows the status of Gemini runs and whether results are on the board. " +
        "With task_id: full details (progress, model, usage, files changed, agy reply). " +
        "Without task_id: a compact one-line summary per task (running tasks first, up to 15 most recent, flagging integrity alerts and exhausted quota).",
      inputSchema: {
        task_id: z.string().optional().describe("Task id (e.g. T-0001) for full details; omit for a one-line summary of recent runs"),
      },
    },
    async ({ task_id }) => {
      const updateNotice = updateNoticeLine();
      if (task_id) {
        const d = readState(task_id, LOGS) ?? jobs.get(task_id);
        const inMemory = Boolean(d && jobs.get(task_id)?.started === d.started);
        const detail = formatStatus(task_id, d, { inMemory, defaultMinutes: AGY_MINUTES, workDir: WORK, boardDir: BOARD, logsDir: LOGS });
        return ok(detail + (updateNotice ? `\n\n${updateNotice}` : ""));
      }
      const idSet = new Set(
        fs.existsSync(LOGS)
          ? fs.readdirSync(LOGS).filter((f) => f.endsWith(".state.json")).map((f) => f.replace(".state.json", ""))
          : []
      );
      for (const id of jobs.keys()) idSet.add(id);
      const ids = [...idSet];
      if (!ids.length) return ok(`No runs recorded (bridge ${BRIDGE_VERSION}).${updateNotice ? `\n${updateNotice}` : ""}`);
      const entries = ids.map((id) => {
        const state = readState(id, LOGS) ?? jobs.get(id);
        const inMemory = Boolean(state && jobs.get(id)?.started === state.started);
        return { task_id: id, state, inMemory };
      });
      const summary = formatStatusSummary(entries, { defaultMinutes: AGY_MINUTES, workDir: WORK, boardDir: BOARD, logsDir: LOGS });
      return ok(`${summary}\n\nbridge ${BRIDGE_VERSION}${updateNotice ? `\n${updateNotice}` : ""}`);
    }
  );

  server.registerTool(
    "gemini_wait",
    {
      title: "Wait for Gemini to finish a task",
      description:
        "Waits inside the server until a delegated task finishes or a short timeout elapses (default 50 s, clamped to 5–50 s), " +
        "so clients without a terminal do not poll gemini_status in a loop. Returns the full outcome report (same as tools/wait.mjs, " +
        "with a verdict first line) when finished, or a 'still running' update with the latest live progress lines so you can call " +
        "gemini_wait again. Reads state from disk, so it also works for tasks launched by another bridge instance.",
      inputSchema: {
        task_id: z.string().describe("Task id, e.g. T-0001"),
        seconds: z.number().optional().describe("Seconds to wait before returning if still running (default 50, clamped to 5–50)"),
      },
    },
    async ({ task_id, seconds }) => {
      if (!ID_RE.test(task_id)) return fail(`Invalid task_id: "${task_id}". Expected format: T-0001.`);
      const waitSeconds = clampWaitSeconds(seconds);
      const readLatest = (prev = null) => readState(task_id, LOGS) ?? jobs.get(task_id) ?? prev;
      let d = readLatest();
      if (!d) {
        return ok(formatOutcome(task_id, null, { workDir: WORK, boardDir: BOARD, logsDir: LOGS, includeVerdict: true }).text);
      }
      const limit = Number(d.minutes ?? AGY_MINUTES);
      const deadline = Date.now() + waitSeconds * 1000;
      const pollMs = 500;
      while (d.status === "running") {
        const minutes = (Date.now() - Date.parse(d.started)) / 60000;
        if (minutes > limit + 2) {
          return ok(formatStaleRunning(task_id, d, { defaultMinutes: AGY_MINUTES, includeVerdict: true }).text);
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          const inMemory = Boolean(jobs.get(task_id)?.started === d.started);
          return ok(formatStillRunning(task_id, d, { waitSeconds, boardDir: BOARD, logsDir: LOGS, inMemory }));
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remaining)));
        d = readLatest(d);
      }
      return ok(formatOutcome(task_id, d, { workDir: WORK, boardDir: BOARD, logsDir: LOGS, includeVerdict: true }).text);
    }
  );

  server.registerTool(
    "gemini_ask",
    {
      title: "Ask Gemini a quick question",
      description:
        "One-off question to Gemini in plan mode: it does not edit, does not run commands and only reads inside its folder. " +
        "Waits for the answer (max. 5 min). For real work use gemini_delegate_task. With `project` (a sibling folder) Gemini answers looking at that folder's code.",
      inputSchema: {
        question: z.string(),
        project: z.string().optional().describe("Sibling folder where Gemini runs (empty = work/)"),
        effort: z
          .string()
          .optional()
          .describe("Optional reasoning effort chosen by difficulty (low, medium, high, xhigh); empty = configured model; ignored with a note if AGY_MODEL does not end in a level"),
      },
    },
    async ({ question, project, effort }) => {
      const g = depthGuard();
      if (g) return g;
      const proj = resolveProject(project);
      if (proj.error) return fail(proj.error);
      const chosen = modelFor(effort);
      if (chosen.error) return fail(chosen.error);
      // In plan mode (agy 1.5.30) commands and reading outside the working folder are denied, and a single denied
      // attempt leaves the whole reply empty: Gemini is asked to read only inside the folder.
      const readOnly =
        "Do not run terminal commands and do not read files outside this folder: in this mode both are blocked and a single " +
        "attempt leaves your reply empty. To find something out, read files and list folders in this folder with your reading " +
        "tools; if a guide sends you to read something outside, skip it and say so in the reply.";
      const prompt = proj.name
        ? `You are in the folder of project ${proj.name}, read-only. Its rules and context may be in CLAUDE.md or AGENTS.md. ` +
          `${readOnly} Answer in the language of the question.\n\nQuestion: ${question}`
        : `${readOnly} Answer in the language of the question.\n\nQuestion: ${question}`;
      const r = await run(AGY, agyArgs(prompt, "plan", 5, false, "json", chosen.model), { minutes: 6, label: "ask-gemini", cwd: proj.dir });
      const j = tryJSON(r.stdout);
      const effortNoteSuffix = chosen.note ? `\nNote: ${chosen.note}` : "";
      if (j && !String(j.response ?? "").trim() && j.denied_actions?.length) {
        const actions = [...new Set(j.denied_actions.map((a) => a.display_name || a.action))].join(", ");
        return fail(
          `Gemini did not answer: agy blocked ${actions}. In questions (plan mode) commands are not run and nothing is read outside ` +
            `${proj.name ? `folder ${proj.name}` : "work/"}, and one blocked attempt is enough to empty the reply. ` +
            `Rephrase the question so it can be answered by reading inside that folder, or delegate a task. ` +
            `Log: ${r.log ? path.relative(WORK, r.log) : "(no log)"}` +
            effortNoteSuffix
        );
      }
      const res = summarize(r, "response");
      if (effortNoteSuffix && res.content?.[0]?.text !== undefined) {
        res.content[0].text += effortNoteSuffix;
      }
      return res;
    }
  );
}

// ---------------------------------------------------------------- claude mode
function claudeArgs(prompt, canWriteReviews) {
  const tools = canWriteReviews ? "Read,Glob,Grep,Write,Edit" : "Read,Glob,Grep";
  const allowed = ["Read(./**)", "Glob", "Grep"];
  if (canWriteReviews) allowed.push("Edit(./board/reviews/**)", "Write(./board/reviews/**)");
  return [
    "-p", prompt,
    "--output-format", "json",
    "--tools", tools,
    "--allowedTools", ...allowed,
    // Ignores ~/.claude/settings.json: if it allows Write/Edit/Bash everywhere, those rules would win over these.
    "--setting-sources", "project",
    "--permission-mode", "dontAsk",
    "--strict-mcp-config",
    "--no-session-persistence",
  ];
}

function registerClaude(server) {
  server.registerTool(
    "claude_ask",
    {
      title: "Ask Claude a question",
      description: "Question to Claude Code (`claude -p`), read-only, inside the bridge's work folder. Waits for the answer (max. 10 min).",
      inputSchema: { question: z.string() },
    },
    async ({ question }) => {
      const g = depthGuard();
      if (g) return g;
      const r = await run(CLAUDE, claudeArgs(question, false), { minutes: CLAUDE_MINUTES, label: "ask-claude" });
      return summarize(r, "result");
    }
  );

  server.registerTool(
    "claude_review_task",
    {
      title: "Ask Claude to review a task",
      description:
        "Claude reviews board/tasks/<id>.md against board/results/<id>.md and the deliverables, and writes its verdict to board/reviews/<id>.md (it can only write there).",
      inputSchema: { task_id: z.string() },
    },
    async ({ task_id }) => {
      const g = depthGuard();
      if (g) return g;
      const invalid = validateTask(task_id);
      if (invalid) return fail(invalid);
      const prompt = [
        "You are the REVIEWER agent. Read PROTOCOL.md and follow it.",
        `Review the task board/tasks/${task_id}.md against the report board/results/${task_id}.md and the deliverables it mentions.`,
        `Write your review to board/reviews/${task_id}.md following board/templates/review.md, in the language of the task. Do not modify anything else.`,
        "End with one line: VERDICT: approved | changes.",
      ].join("\n");
      const r = await run(CLAUDE, claudeArgs(prompt, true), { minutes: CLAUDE_MINUTES, label: `${task_id}-claude-review` });
      return summarize(r, "result");
    }
  );
}

// ---------------------------------------------------------------- startup
if (MODE !== "gemini" && MODE !== "claude") {
  console.error("Usage: node bridge.mjs gemini|claude");
  process.exit(2);
}
fs.mkdirSync(LOGS, { recursive: true });
const cachedUpdate = MODE === "gemini" ? readCachedUpdate({ root: ROOT }) : null;
if (cachedUpdate?.newer) availableUpdate = cachedUpdate;
const instructionParts = [];
if (MODE === "gemini" && BRIDGE_CLOSING_PROTOCOL) instructionParts.push(CLOSING_PROTOCOL_INSTRUCTIONS);
if (MODE === "gemini" && cachedUpdate?.newer) instructionParts.push(formatUpdateInstructions(cachedUpdate, ROOT));
const serverInstructions = instructionParts.length ? instructionParts.join("\n\n") : undefined;
const server = new McpServer(
  { name: `bridge-${MODE}`, version: BRIDGE_VERSION },
  serverInstructions ? { instructions: serverInstructions } : undefined
);
if (MODE === "gemini") {
  registerGemini(server);
  startUpdateCheck();
} else registerClaude(server);
const transport = new StdioServerTransport();
transport.onclose = shutdown;
process.stdin.on("end", shutdown);
process.once("SIGINT", () => {
  shutdown();
  process.exit(0);
});
process.once("SIGTERM", () => {
  shutdown();
  process.exit(0);
});
await server.connect(transport);
console.error(`[bridge-${MODE}] ready · bridge ${BRIDGE_VERSION} · work=${WORK} · depth=${DEPTH} · exe=${MODE === "gemini" ? AGY : CLAUDE}`);
