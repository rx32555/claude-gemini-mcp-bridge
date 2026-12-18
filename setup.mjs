#!/usr/bin/env node
// Setup wizard for the Claude ⇄ Gemini MCP bridge.
//
//   node setup.mjs             interactive: Enter accepts each default, and with no answer in 10 s the default is taken,
//                              so it also runs unattended
//   node setup.mjs --yes       accept every default without asking or waiting
//   node setup.mjs --update    safely fetch and fast-forward to a new release, showing version and CHANGELOG changes
//                              (add --force to ignore running tasks)
//   --timeout=N                seconds to wait for each answer (default 10; 0 = wait forever)
//   --interactive              ask even when stdin is not a terminal (e.g. piped input)
//
// Options: --no-install (skip npm), --no-tools (never install git, agy or claude, only detect them), --no-desktop (do
// not touch Claude Desktop's config), --no-claude-code (do not register in the Claude Code CLI), --no-sample (no sample
// task), --no-test (skip the self-test).
//
// What it does: checks Node; installs what is missing, asking first (git with winget/Homebrew, the Antigravity CLI and,
// optionally, the Claude Code CLI with their OFFICIAL installers); installs the pinned npm dependencies; checks that agy
// is signed in (and offers `agy login`); asks a few options; writes config/mcp-servers.json and .agents/mcp_config.json;
// optionally adds the servers to Claude Desktop (with a backup) and to the Claude Code CLI; creates a sample task and runs
// a self-test. It never reads the credentials of agy or claude. Node itself is installed by setup.cmd / setup.sh.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { checkForUpdate, formatUpdateNotice, markUpdateCacheUpToDate, readPackageInfo } from "./tools/update-check.mjs";

const SELF_PATH = fileURLToPath(import.meta.url);
const ROOT = path.dirname(SELF_PATH);
const WIN = process.platform === "win32";
const MAC = process.platform === "darwin";
const HOME = os.homedir();
// Default AGY_MODEL proposed on fresh installs: ends in a reasoning-effort suffix (-low/-medium/-high/-xhigh) so
// Claude can choose reasoning effort per task out of the box. Update this constant if Google renames agy models.
const DEFAULT_AGY_MODEL = "gemini-4-neon-high";
let flags = new Set();
let interactive = false;
let TIMEOUT = 10;
let rl = null;
let pipedLines = null;
let pipedDone = false;
const pipedWaiters = [];

function initCli() {
  flags = new Set(process.argv.slice(2));
  interactive = (process.stdin.isTTY || flags.has("--interactive")) && !flags.has("--yes");
  // Seconds to wait for each answer before taking the default (--timeout=N; 0 = wait forever).
  const timeoutArg = process.argv.slice(2).find((a) => a.startsWith("--timeout="));
  TIMEOUT = timeoutArg ? Math.max(0, Number(timeoutArg.split("=")[1]) || 0) : 10;
  rl = interactive ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;
  if (rl && !process.stdin.isTTY) {
    // Piped --interactive input may arrive all at once while synchronous checks run between prompts: buffer lines so none are dropped.
    pipedLines = [];
    rl.on("line", (line) => {
      if (pipedWaiters.length) pipedWaiters.shift()(line);
      else pipedLines.push(line);
    });
    rl.on("close", () => {
      pipedDone = true;
      while (pipedWaiters.length) pipedWaiters.shift()(null);
    });
  }
}

function nextPipedLine(prompt, signal) {
  process.stdout.write(prompt);
  if (pipedLines.length) {
    const line = pipedLines.shift();
    process.stdout.write(`${line}\n`);
    return Promise.resolve(line);
  }
  if (pipedDone) {
    process.stdout.write("\n");
    return Promise.resolve(null);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      const idx = pipedWaiters.indexOf(onLine);
      if (idx >= 0) pipedWaiters.splice(idx, 1);
      reject(signal?.reason ?? Object.assign(new Error("Aborted"), { name: "AbortError" }));
    };
    const onLine = (line) => {
      signal?.removeEventListener("abort", onAbort);
      if (line !== null) process.stdout.write(`${line}\n`);
      else process.stdout.write("\n");
      resolve(line);
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    pipedWaiters.push(onLine);
  });
}

let step = 0;
const title = (t) => console.log(`\n\x1b[1m[${++step}] ${t}\x1b[0m`);
// The classic Windows console font has no ✓/✗: plain ASCII there, symbols in Windows Terminal and elsewhere.
const fancy = !WIN || !!process.env.WT_SESSION || !!process.env.TERM_PROGRAM;
const info = (t) => console.log(`    ${t}`);
const good = (t) => console.log(`    \x1b[32m${fancy ? "✓" : "[ok]"}\x1b[0m ${t}`);
const warn = (t) => console.log(`    \x1b[33m${fancy ? "!" : "[!]"}\x1b[0m ${t}`);
const bad = (t) => console.log(`    \x1b[31m${fancy ? "✗" : "[x]"}\x1b[0m ${t}`);

let lastAnswerKind = "auto";

async function ask(question, def = "") {
  if (!rl) {
    lastAnswerKind = "auto";
    info(`${question} → ${def === "" ? "(empty)" : def}`);
    return def;
  }
  const prompt = `    ${question}${def !== "" ? ` [${def}]` : ""}${TIMEOUT ? ` (${TIMEOUT} s)` : ""}: `;
  const signal = TIMEOUT ? AbortSignal.timeout(TIMEOUT * 1000) : undefined;
  try {
    const raw = pipedLines ? await nextPipedLine(prompt, signal) : await rl.question(prompt, signal ? { signal } : {});
    if (raw === null) {
      lastAnswerKind = "auto";
      return def;
    }
    const a = raw.trim();
    lastAnswerKind = a === "" ? "enter" : "typed";
    return a === "" ? def : a;
  } catch (e) {
    if (e?.name !== "AbortError") throw e;
    lastAnswerKind = "timeout";
    // No answer in time: take the default, so the setup also runs unattended.
    process.stdout.write(`${def === "" ? "(empty)" : def}  (no answer in ${TIMEOUT} s: default)\n`);
    return def;
  }
}

async function confirm(question, def = true) {
  const a = await ask(`${question} (${def ? "Y/n" : "y/N"})`, def ? "y" : "n");
  return /^y/i.test(a);
}

function run(cmd, args, opts = {}) {
  const isNodeScript = /\.m?js$/i.test(cmd);
  return spawnSync(isNodeScript ? process.execPath : cmd, isNodeScript ? [cmd, ...args] : args, {
    encoding: "utf8",
    windowsHide: true,
    ...opts,
  });
}

// A fixed command line (never user input) through cmd.exe, for npm and other .cmd shims. Done by hand instead of
// spawn's `shell` option, which Node 24+ deprecates when arguments are passed (DEP0190).
function runCmd(line, opts = {}) {
  return run(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${line}"`], { ...opts, windowsVerbatimArguments: true });
}

function which(name) {
  const r = run(WIN ? "where" : "which", [name]);
  return r.status === 0 ? r.stdout.split(/\r?\n/).find(Boolean)?.trim() ?? null : null;
}

function findExe(envVar, candidates, name) {
  if (process.env[envVar]) return fs.existsSync(process.env[envVar]) ? process.env[envVar] : null;
  return candidates.find((c) => c && fs.existsSync(c)) ?? which(name);
}

function version(exe) {
  // .cmd/.bat shims (npm installs) need cmd.exe on Windows.
  const r = WIN && /\.(cmd|bat)$/i.test(exe) ? runCmd(`"${exe}" --version`, { timeout: 30000 }) : run(exe, ["--version"], { timeout: 30000 });
  return r.status === 0 ? (r.stdout || r.stderr).trim().split(/\r?\n/)[0] : null;
}

// Programs installed during this run are not on this process's PATH yet: add their usual folder.
function addToPath(dir) {
  if (dir && fs.existsSync(dir) && !process.env.PATH.split(path.delimiter).includes(dir)) process.env.PATH = dir + path.delimiter + process.env.PATH;
}

// Runs an official installer after asking. cmdWin / cmdUnix are fixed strings (no user input).
async function installWith(what, cmdWin, cmdUnix, def) {
  if (flags.has("--no-tools")) {
    info(`Not installing ${what} (--no-tools).`);
    return false;
  }
  const cmd = WIN ? cmdWin : cmdUnix;
  if (!cmd) return false;
  info(`It can be installed with: ${cmd}`);
  if (!(await confirm(`Install ${what} now?`, def))) return false;
  const r = WIN
    ? run("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", cmd], { stdio: "inherit" })
    : run("bash", ["-c", cmd], { stdio: "inherit" });
  if (r.status !== 0) warn(`The installer of ${what} ended with an error (code ${r.status}).`);
  return r.status === 0;
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function expandHome(p) {
  return String(p ?? "").trim().replace(/^~(?=$|[\\/])/, HOME);
}

function normPath(p) {
  if (!p) return "";
  const resolved = path.resolve(p);
  return WIN ? resolved.toLowerCase() : resolved;
}

// Compares two file/folder paths by file identity (dev + ino) so Windows subst drives, junctions, symlinks and 8.3
// short paths match the same underlying file; falls back to normalized path comparison if either does not exist.
function sameFile(a, b) {
  if (!a || !b) return false;
  try {
    const sa = fs.statSync(a, { bigint: true });
    const sb = fs.statSync(b, { bigint: true });
    if (sa.ino !== 0n && sb.ino !== 0n) return sa.dev === sb.dev && sa.ino === sb.ino;
    return normPath(fs.realpathSync.native(a)) === normPath(fs.realpathSync.native(b));
  } catch {
    return normPath(a) === normPath(b);
  }
}

const THIS_BRIDGE_SCRIPT = path.join(ROOT, "tools", "bridge.mjs");
const THIS_BOARD_SCRIPT = path.join(ROOT, "node_modules", "@modelcontextprotocol", "server-filesystem", "dist", "index.js");
const PATH_ENV_KEYS = new Set([
  "AGY_PATH",
  "CLAUDE_PATH",
  "BRIDGE_WORK_DIR",
  "BRIDGE_PROJECTS_ROOT",
  "BRIDGE_PROJECTS_CONFIG",
  "BRIDGE_WORKTREES_DIR",
]);

function isThisBridgeServer(entry, kind) {
  if (!entry || !Array.isArray(entry.args) || !entry.args.length) return false;
  if (kind === "gemini") return sameFile(entry.args[0], THIS_BRIDGE_SCRIPT) && (entry.args[1] ?? "gemini") === "gemini";
  if (kind === "board") return sameFile(entry.args[0], THIS_BOARD_SCRIPT);
  return false;
}

function findBridgeServers(mcpServers, kind) {
  return Object.entries(mcpServers ?? {})
    .filter(([, def]) => isThisBridgeServer(def, kind))
    .map(([name]) => name);
}

function sameArg(a, b) {
  if (a === b) return true;
  if (typeof a !== "string" || typeof b !== "string") return false;
  return path.isAbsolute(a) && path.isAbsolute(b) && sameFile(a, b);
}

function samePathList(a, b) {
  const pa = String(a ?? "").split(path.delimiter).map((s) => s.trim()).filter(Boolean);
  const pb = String(b ?? "").split(path.delimiter).map((s) => s.trim()).filter(Boolean);
  if (pa.length !== pb.length) return false;
  return pa.every((p, i) => sameFile(p, pb[i]));
}

function serversEquivalent(a, b) {
  if (!a || !b) return false;
  if (a.command !== b.command && !sameFile(a.command, b.command)) return false;
  const argsA = Array.isArray(a.args) ? a.args : [];
  const argsB = Array.isArray(b.args) ? b.args : [];
  if (argsA.length !== argsB.length) return false;
  for (let i = 0; i < argsA.length; i++) if (!sameArg(argsA[i], argsB[i])) return false;
  const envA = a.env ?? {};
  const envB = b.env ?? {};
  const keysA = Object.keys(envA).filter((k) => envA[k] !== undefined);
  const keysB = Object.keys(envB).filter((k) => envB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!(k in envB)) return false;
    if (envA[k] === envB[k]) continue;
    if (PATH_ENV_KEYS.has(k) && sameFile(expandHome(envA[k]), expandHome(envB[k]))) continue;
    if (k === "BRIDGE_PROTECT" && samePathList(envA[k], envB[k])) continue;
    return false;
  }
  return true;
}

function fmtVal(v) {
  return v === undefined ? "(unset)" : JSON.stringify(v);
}

function diffServerEntry(oldDef, newDef, prefix = "") {
  const changes = [];
  const p = prefix ? `${prefix}.` : "";
  if (!oldDef && newDef) return [`${prefix || "server"}: (missing) → added`];
  if (oldDef && !newDef) return [`${prefix || "server"}: present → (removed)`];
  if ((oldDef.command ?? "") !== (newDef.command ?? "")) {
    changes.push(`${p}command: ${fmtVal(oldDef.command)} → ${fmtVal(newDef.command)}`);
  }
  const oldArgs = Array.isArray(oldDef.args) ? oldDef.args : [];
  const newArgs = Array.isArray(newDef.args) ? newDef.args : [];
  const maxArgs = Math.max(oldArgs.length, newArgs.length);
  for (let i = 0; i < maxArgs; i++) {
    if (oldArgs[i] !== newArgs[i]) changes.push(`${p}args[${i}]: ${fmtVal(oldArgs[i])} → ${fmtVal(newArgs[i])}`);
  }
  const oldEnv = oldDef.env ?? {};
  const newEnv = newDef.env ?? {};
  for (const k of [...new Set([...Object.keys(oldEnv), ...Object.keys(newEnv)])].sort()) {
    if (oldEnv[k] !== newEnv[k]) changes.push(`${p}env.${k}: ${fmtVal(oldEnv[k])} → ${fmtVal(newEnv[k])}`);
  }
  return changes;
}

function diffConfigFile(oldConf, newConf) {
  const oldServers = oldConf?.mcpServers ?? {};
  const newServers = newConf?.mcpServers ?? {};
  const changes = [];
  for (const name of [...new Set([...Object.keys(oldServers), ...Object.keys(newServers)])]) {
    changes.push(...diffServerEntry(oldServers[name], newServers[name], name));
  }
  return changes;
}

function readPackageVersion(rootDir = ROOT) {
  try {
    const pkg = readJson(path.join(rootDir, "package.json"));
    return typeof pkg?.version === "string" && pkg.version.trim() ? pkg.version.trim() : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function parseSemver(v) {
  const m = String(v ?? "").trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/i);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ?? "" };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre);
}

// Extracts changelog sections for versions newer than currentVersion (Keep a Changelog format).
function extractNewChangelog(markdown, currentVersion) {
  if (!markdown) return "";
  const lines = markdown.replace(/^\uFEFF/, "").split(/\r?\n/);
  const sections = [];
  let cur = null;
  for (const line of lines) {
    const m = line.match(/^##\s+\[([^\]]+)\](.*)$/);
    if (m) {
      if (cur) sections.push(cur);
      cur = { ver: m[1].trim(), heading: line, body: [] };
      continue;
    }
    if (cur) {
      if (/^\[[^\]]+\]:\s+\S+/.test(line)) continue;
      cur.body.push(line);
    }
  }
  if (cur) sections.push(cur);

  const curParsed = parseSemver(currentVersion);
  const picked = [];
  for (const sec of sections) {
    const bodyText = sec.body.join("\n").trim();
    if (!bodyText) continue;
    const secParsed = parseSemver(sec.ver);
    if (curParsed && secParsed) {
      if (compareSemver(sec.ver, currentVersion) > 0) picked.push(`${sec.heading}\n${bodyText}`);
    } else if (/^unreleased$/i.test(sec.ver)) {
      picked.push(`${sec.heading}\n${bodyText}`);
    } else if (sec.ver === currentVersion) {
      break;
    }
  }
  return picked.join("\n\n").trim();
}

function cmpTuple(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

// Evaluates a package.json `engines.node` semver range (supports ||, whitespace-AND, >=, <=, >, <, =, ^, ~, x/*).
function nodeSatisfiesEngine(nodeVersion, range) {
  const cur = parseSemver(nodeVersion);
  if (!cur || typeof range !== "string" || !range.trim()) return true;
  const curTuple = [cur.major, cur.minor, cur.patch];
  const clauses = range.split("||").map((c) => c.trim()).filter(Boolean);
  if (!clauses.length) return true;

  let anyParsedClause = false;
  for (const clause of clauses) {
    const normalized = clause.replace(/([<>]=?|[=^~])\s+/g, "$1");
    const tokens = normalized.split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;

    let clauseParsed = false;
    let clauseOk = true;
    for (const tok of tokens) {
      if (tok === "*" || /^x$/i.test(tok)) {
        clauseParsed = true;
        continue;
      }
      const m = tok.match(/^(>=|<=|>|<|=|\^|~)?v?(\d+|x|\*)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?(?:-.*)?$/i);
      if (!m) {
        clauseOk = false;
        continue;
      }
      clauseParsed = true;
      const op = m[1] || "";
      const isWild = (s) => s === undefined || s === "*" || /^x$/i.test(s);
      if (isWild(m[2])) continue;
      const M = Number(m[2]);
      const min = isWild(m[3]) ? null : Number(m[3]);
      const pat = isWild(m[4]) ? null : Number(m[4]);
      const lower = [M, min ?? 0, pat ?? 0];

      let match = true;
      if (op === ">=") {
        match = cmpTuple(curTuple, lower) >= 0;
      } else if (op === ">") {
        if (min === null) match = cmpTuple(curTuple, [M + 1, 0, 0]) >= 0;
        else if (pat === null) match = cmpTuple(curTuple, [M, min + 1, 0]) >= 0;
        else match = cmpTuple(curTuple, lower) > 0;
      } else if (op === "<=") {
        if (min === null) match = cmpTuple(curTuple, [M + 1, 0, 0]) < 0;
        else if (pat === null) match = cmpTuple(curTuple, [M, min + 1, 0]) < 0;
        else match = cmpTuple(curTuple, lower) <= 0;
      } else if (op === "<") {
        match = cmpTuple(curTuple, lower) < 0;
      } else if (op === "^") {
        const upper =
          M > 0 ? [M + 1, 0, 0] : min !== null && min > 0 ? [0, min + 1, 0] : pat !== null ? [0, 0, pat + 1] : [1, 0, 0];
        match = cmpTuple(curTuple, lower) >= 0 && cmpTuple(curTuple, upper) < 0;
      } else if (op === "~") {
        const upper = min === null ? [M + 1, 0, 0] : [M, min + 1, 0];
        match = cmpTuple(curTuple, lower) >= 0 && cmpTuple(curTuple, upper) < 0;
      } else {
        if (min === null) match = cur.major === M;
        else if (pat === null) match = cur.major === M && cur.minor === min;
        else match = cmpTuple(curTuple, lower) === 0;
      }
      if (!match) {
        clauseOk = false;
        break;
      }
    }
    if (clauseParsed) {
      anyParsedClause = true;
      if (clauseOk) return true;
    }
  }
  return anyParsedClause ? false : true;
}

function resolveWorkspaceInfo() {
  const defaultWorkPath = path.join(ROOT, "work");
  let workDir = null;
  let configMinutes = null;
  const mcpPath = path.join(ROOT, "config", "mcp-servers.json");
  if (fs.existsSync(mcpPath)) {
    try {
      const parsed = readJson(mcpPath);
      const s = parsed?.mcpServers ?? {};
      const gWork = s.gemini?.env?.BRIDGE_WORK_DIR;
      const cWork = s.claude?.env?.BRIDGE_WORK_DIR;
      const bArg = s.board?.args?.[1];
      if (gWork) workDir = path.resolve(expandHome(gWork));
      else if (cWork) workDir = path.resolve(expandHome(cWork));
      else if (bArg && path.basename(bArg).toLowerCase() === "board") workDir = path.resolve(path.dirname(bArg));
      if (s.gemini?.env?.AGY_MINUTES) configMinutes = Number(s.gemini.env.AGY_MINUTES) || null;
    } catch {}
  }
  if (process.env.BRIDGE_WORK_DIR && process.env.BRIDGE_WORK_DIR.trim()) {
    workDir = path.resolve(expandHome(process.env.BRIDGE_WORK_DIR));
  }
  const resolvedWorkDir = workDir || defaultWorkPath;
  const envMinutes = process.env.AGY_MINUTES ? Number(process.env.AGY_MINUTES) : null;
  const defaultMinutes = (Number.isFinite(envMinutes) && envMinutes > 0 ? envMinutes : configMinutes) || 20;
  return {
    workDir: resolvedWorkDir,
    externalWorkDir: sameFile(resolvedWorkDir, defaultWorkPath) ? null : resolvedWorkDir,
    defaultMinutes,
  };
}

// Finds tasks whose state file is still `running` within their time limit (+2 min grace, same rule as bridge.mjs projectBusy).
function findRunningTasks(workDir, defaultMinutes = 20) {
  const logsDir = path.join(workDir, "board", "logs");
  if (!fs.existsSync(logsDir)) return [];
  const running = [];
  for (const f of fs.readdirSync(logsDir).filter((x) => x.endsWith(".state.json"))) {
    let d;
    try {
      d = readJson(path.join(logsDir, f));
    } catch {
      continue;
    }
    if (d?.status !== "running") continue;
    const startedMs = Date.parse(d.started);
    if (!Number.isFinite(startedMs)) continue;
    const elapsedMin = (Date.now() - startedMs) / 60000;
    const limit = Number(d.minutes ?? defaultMinutes) || defaultMinutes;
    if (elapsedMin < limit + 2) {
      running.push({
        task_id: d.task_id || f.replace(/\.state\.json$/, ""),
        project: d.project ?? null,
        elapsedMin,
        limit,
      });
    }
  }
  return running.sort((a, b) => a.task_id.localeCompare(b.task_id));
}

function splitCommandLine(cmdLine) {
  const tokens = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < cmdLine.length; i++) {
    const ch = cmdLine[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

export function matchBridgeProcesses(entries, rootDir = ROOT) {
  const targetScript = path.join(rootDir, "tools", "bridge.mjs");
  const normTargets = new Set([normPath(targetScript).replace(/\\/g, "/")]);
  try {
    normTargets.add(normPath(fs.realpathSync.native(targetScript)).replace(/\\/g, "/"));
  } catch {}

  const matched = [];
  for (const entry of entries ?? []) {
    const pid = Number(entry?.pid) || 0;
    const commandLine = typeof entry?.commandLine === "string" ? entry.commandLine.trim() : "";
    if (!commandLine || (pid && pid === process.pid)) continue;
    const tokens = splitCommandLine(commandLine);
    if (!tokens.length) continue;
    if (!/^node(?:\.exe)?$/i.test(path.basename(tokens[0]))) continue;

    let hit = false;
    for (const tok of tokens.slice(1)) {
      const unified = tok.replace(/\\/g, "/");
      if (!/(?:^|\/)tools\/bridge\.mjs$/i.test(unified)) continue;
      if (path.isAbsolute(tok) || (WIN && /^[a-zA-Z]:[\\/]/.test(tok))) {
        if (sameFile(tok, targetScript)) {
          hit = true;
          break;
        }
      }
    }
    if (!hit) {
      const normCmd = (WIN ? commandLine.toLowerCase() : commandLine).replace(/\\/g, "/");
      for (const target of normTargets) {
        let idx = normCmd.indexOf(target);
        while (idx >= 0) {
          const before = idx === 0 ? " " : normCmd[idx - 1];
          const after = idx + target.length >= normCmd.length ? " " : normCmd[idx + target.length];
          if (/[\s"']/.test(before) && /[\s"']/.test(after)) {
            hit = true;
            break;
          }
          idx = normCmd.indexOf(target, idx + 1);
        }
        if (hit) break;
      }
    }
    if (hit) matched.push({ pid, commandLine });
  }
  return matched;
}

// Detects node processes running `<rootDir>/tools/bridge.mjs` (e.g. Claude Desktop holding node_modules open).
// Injectable in tests via BRIDGE_TEST_PROCESSES (JSON array of { pid, commandLine } or command-line strings, or "error").
export function findRunningBridgeProcesses(rootDir = ROOT) {
  if (process.env.BRIDGE_TEST_PROCESSES !== undefined) {
    const raw = process.env.BRIDGE_TEST_PROCESSES.trim();
    if (!raw || raw === "error" || raw === "unavailable") {
      return { ok: false, reason: "simulated process list unavailable", processes: [] };
    }
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return { ok: false, reason: "invalid BRIDGE_TEST_PROCESSES JSON", processes: [] };
      const entries = parsed.map((item) =>
        typeof item === "string"
          ? { pid: 0, commandLine: item }
          : { pid: Number(item?.pid ?? item?.ProcessId) || 0, commandLine: String(item?.commandLine ?? item?.CommandLine ?? "") }
      );
      return { ok: true, processes: matchBridgeProcesses(entries, rootDir) };
    } catch (e) {
      return { ok: false, reason: `invalid BRIDGE_TEST_PROCESSES (${e.message})`, processes: [] };
    }
  }

  if (WIN) {
    const psCmd =
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; " +
      "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' } | " +
      "Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress";
    const r = run("powershell", ["-NoProfile", "-Command", psCmd], { timeout: 10000 });
    if (r.status !== 0) {
      const detail = (r.stderr || r.stdout || "").trim().split(/\r?\n/)[0] || `exit ${r.status}`;
      return { ok: false, reason: detail, processes: [] };
    }
    const raw = (r.stdout || "").trim();
    if (!raw) return { ok: true, processes: [] };
    try {
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const entries = list.map((p) => ({
        pid: Number(p?.ProcessId) || 0,
        commandLine: String(p?.CommandLine ?? ""),
      }));
      return { ok: true, processes: matchBridgeProcesses(entries, rootDir) };
    } catch (e) {
      return { ok: false, reason: `could not parse process list (${e.message})`, processes: [] };
    }
  }

  let r = run("ps", ["-ww", "-eo", "pid=,args="], { timeout: 10000 });
  if (r.status !== 0) r = run("ps", ["-eo", "pid=,args="], { timeout: 10000 });
  if (r.status !== 0) {
    const detail = (r.stderr || r.stdout || "").trim().split(/\r?\n/)[0] || `exit ${r.status}`;
    return { ok: false, reason: detail, processes: [] };
  }
  const entries = [];
  for (const line of (r.stdout || "").split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\s+(.+)$/);
    if (m) entries.push({ pid: Number(m[1]), commandLine: m[2] });
  }
  return { ok: true, processes: matchBridgeProcesses(entries, rootDir) };
}

function configuredExternalWorkDir() {
  return resolveWorkspaceInfo().externalWorkDir;
}

function printManualZipUpdateHint() {
  const pkgInfo = readPackageInfo(ROOT);
  const repoUrl = pkgInfo?.repositoryUrl || pkgInfo?.homepage || null;
  info("To update a ZIP install manually without losing your configuration:");
  info(
    repoUrl
      ? `  1. Download the latest release ZIP (or clone with \`git clone ${repoUrl}\`).`
      : "  1. Download the latest release ZIP (or clone the repository with git)."
  );
  info("  2. Keep your config files (config/mcp-servers.json, config/claude-desktop.snippet.json,");
  info("     config/projects.json, .agents/mcp_config.json) and your work/ workspace.");
  info("  3. Replace the repository files with the new version (or copy your config and work/ into the new folder).");
  info("  4. Run `npm ci` (or `node setup.mjs`, which keeps your existing configuration) and restart Claude Desktop.");
}

// Converts a ZIP download (folder without `.git`) into an updatable git repository anchored at tag v<version>.
// Only deletes the `.git` directory it just created if the tag does not exist, fetch fails, or files differ from the tag.
async function convertZipToGitRepo(bridgeVersion) {
  const dotGit = path.join(ROOT, ".git");
  if (fs.existsSync(dotGit)) return { converted: false, declined: false, reason: "already has .git" };
  const pkgInfo = readPackageInfo(ROOT);
  const repoUrl = pkgInfo?.repositoryUrl || null;
  const versionTag = bridgeVersion && parseSemver(bridgeVersion) ? `v${bridgeVersion}` : null;
  if (!repoUrl || !versionTag) {
    return {
      converted: false,
      declined: false,
      reason: !repoUrl ? "package.json has no repository URL" : "package.json has no valid semver version",
    };
  }

  info(`This folder is not a git repository (for example, it was downloaded as a ZIP of v${bridgeVersion}).`);
  info(`It can be converted into an updatable git copy linked to ${repoUrl} (verified against tag ${versionTag}).`);
  if (!(await confirm("Convert this folder into an updatable git repository?", true))) {
    return { converted: false, declined: true };
  }

  let createdDotGit = false;
  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const abort = (message) => {
    bad(message);
    if (createdDotGit && fs.existsSync(dotGit)) {
      try {
        fs.rmSync(dotGit, { recursive: true, force: true });
        info("Removed the temporary .git folder so your files remain untouched.");
      } catch (e) {
        warn(`Could not remove temporary .git folder (${e.message}).`);
      }
    }
    printManualZipUpdateHint();
    return { converted: false, declined: false, handled: true };
  };

  const initRes = run("git", ["init", "-q", "-b", "main"], { cwd: ROOT, env: gitEnv });
  if (fs.existsSync(dotGit)) createdDotGit = true;
  if (initRes.status !== 0) {
    return abort(`git init failed: ${(initRes.stderr || initRes.stdout || "").trim().split(/\r?\n/)[0]}`);
  }

  const remoteRes = run("git", ["remote", "add", "origin", repoUrl], { cwd: ROOT, env: gitEnv });
  if (remoteRes.status !== 0) {
    return abort(`Could not add origin remote (${repoUrl}): ${(remoteRes.stderr || remoteRes.stdout || "").trim()}`);
  }

  info(`Fetching tags and branches from ${repoUrl}…`);
  const fetchRes = run("git", ["fetch", "--tags", "origin"], { cwd: ROOT, env: gitEnv, timeout: 30000 });
  if (fetchRes.status !== 0) {
    return abort(`git fetch failed: ${(fetchRes.stderr || fetchRes.stdout || "").trim()}`);
  }

  const tagRes = run("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${versionTag}^{commit}`], { cwd: ROOT, env: gitEnv });
  if (tagRes.status !== 0) {
    return abort(`Release tag "${versionTag}" was not found on origin (${repoUrl}); cannot verify this ZIP install.`);
  }

  const resetRes = run("git", ["reset", "--mixed", `refs/tags/${versionTag}`], { cwd: ROOT, env: gitEnv });
  if (resetRes.status !== 0) {
    return abort(`git reset --mixed ${versionTag} failed: ${(resetRes.stderr || resetRes.stdout || "").trim()}`);
  }

  const statusRes = run("git", ["status", "--porcelain=v1", "--untracked-files=no"], { cwd: ROOT, env: gitEnv });
  if (statusRes.status !== 0) {
    return abort(`Could not verify working tree against ${versionTag}: ${(statusRes.stderr || statusRes.stdout || "").trim()}`);
  }
  const dirty = statusRes.stdout.split(/\r?\n/).filter(Boolean);
  if (dirty.length) {
    for (const line of dirty.slice(0, 15)) info(`  ${line}`);
    if (dirty.length > 15) info(`  …and ${dirty.length - 15} more.`);
    return abort(`Files in this folder differ from release tag ${versionTag} (${dirty.length} modified/missing file(s)).`);
  }

  const originMainRes = run("git", ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"], { cwd: ROOT, env: gitEnv });
  if (originMainRes.status !== 0) {
    return abort('Remote "origin" has no "main" branch; cannot track origin/main.');
  }

  const trackRes = run("git", ["branch", "--set-upstream-to=origin/main", "main"], { cwd: ROOT, env: gitEnv });
  if (trackRes.status !== 0) {
    return abort(`Could not set upstream origin/main: ${(trackRes.stderr || trackRes.stdout || "").trim()}`);
  }

  good(`Converted ZIP install into a git repository on "main" at ${versionTag} tracking "origin/main".`);
  return { converted: true, declined: false };
}

async function offerRollback({ localSha, bridgeVersion, lockChanged }) {
  const manualCmd =
    lockChanged && !flags.has("--no-install") ? `git reset --hard ${localSha} && npm ci` : `git reset --hard ${localSha}`;
  if (!(await confirm(`Roll back to v${bridgeVersion} (${localSha.slice(0, 7)})?`, true))) {
    info(`Repository left at the new commit. To roll back manually later: \`${manualCmd}\`.`);
    return false;
  }
  const resetRes = run("git", ["reset", "--hard", localSha], { cwd: ROOT });
  if (resetRes.status !== 0) {
    const detail = (resetRes.stderr || resetRes.stdout || "").trim();
    bad(`Automatic rollback failed${detail ? `: ${detail}` : ""}.`);
    info(`Run manually: \`${manualCmd}\``);
    return false;
  }
  good(`Rolled back tracked files to v${bridgeVersion} (${localSha.slice(0, 7)}).`);
  if (lockChanged) {
    if (flags.has("--no-install")) {
      warn("package-lock.json was restored: run `npm ci` to restore previous dependencies (skipped because of --no-install).");
    } else {
      info("package-lock.json changed: running `npm ci` to restore previous dependencies…");
      const npmArgs = ["ci", "--no-audit", "--no-fund", "--loglevel=error"];
      const npmRes = WIN ? runCmd(`npm ${npmArgs.join(" ")}`, { cwd: ROOT }) : run("npm", npmArgs, { cwd: ROOT });
      if (npmRes.stdout) process.stdout.write(npmRes.stdout);
      if (npmRes.stderr) process.stderr.write(npmRes.stderr);
      if (npmRes.status !== 0) {
        bad("Could not restore node_modules automatically with `npm ci`.");
        info("Run manually: `npm ci`");
        return false;
      }
      good("Previous dependencies restored in node_modules/.");
    }
  }
  return true;
}

async function runUpdate(bridgeVersion) {
  console.log(`\x1b[1mClaude ⇄ Gemini MCP bridge v${bridgeVersion} — update\x1b[0m`);
  console.log(`Folder: ${ROOT}`);
  if (!interactive) console.log("(non-interactive: using defaults)");

  const exitWith = (code) => {
    rl?.close();
    process.exit(code);
  };

  // 1. Prerequisites
  title("Prerequisites");
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (nodeMajor < 22) {
    bad(`Node ${process.versions.node} is too old: version 22 or newer is required (https://nodejs.org).`);
    exitWith(1);
  }
  if (!version("git")) {
    bad("git is not installed or not on PATH: `setup.mjs --update` requires git.");
    printManualZipUpdateHint();
    exitWith(1);
  }
  const topRes = run("git", ["rev-parse", "--show-toplevel"], { cwd: ROOT });
  if (topRes.status !== 0 || !topRes.stdout.trim() || !sameFile(topRes.stdout.trim(), ROOT)) {
    if (!fs.existsSync(path.join(ROOT, ".git"))) {
      const conv = await convertZipToGitRepo(bridgeVersion);
      if (!conv.converted) {
        if (!conv.handled) {
          bad("This folder is not a git repository (for example, it was downloaded as a ZIP).");
          printManualZipUpdateHint();
        }
        exitWith(1);
      }
    } else {
      bad("This folder is not a git repository (for example, it was downloaded as a ZIP).");
      printManualZipUpdateHint();
      exitWith(1);
    }
  }
  const originRes = run("git", ["remote", "get-url", "origin"], { cwd: ROOT });
  if (originRes.status !== 0 || !originRes.stdout.trim()) {
    bad('This git repository has no "origin" remote (for example, a ZIP download initialized with `git init`).');
    printManualZipUpdateHint();
    exitWith(1);
  }
  const branchRes = run("git", ["symbolic-ref", "--short", "-q", "HEAD"], { cwd: ROOT });
  if (branchRes.status !== 0 || !branchRes.stdout.trim()) {
    bad("HEAD is detached (not on a branch). Check out a branch (e.g. `git checkout main`) and try again.");
    exitWith(1);
  }
  const branch = branchRes.stdout.trim();
  const upstreamRes = run("git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], { cwd: ROOT });
  if (upstreamRes.status !== 0 || !upstreamRes.stdout.trim()) {
    bad(`Current branch "${branch}" is not tracking a remote branch.`);
    info(`Set an upstream first (for example: \`git branch --set-upstream-to=origin/${branch}\`) and try again.`);
    exitWith(1);
  }
  const upstream = upstreamRes.stdout.trim();
  const statusRes = run("git", ["status", "--porcelain=v1", "--untracked-files=no"], { cwd: ROOT });
  if (statusRes.status !== 0) {
    bad(`Could not check git status: ${(statusRes.stderr || statusRes.stdout).trim()}`);
    exitWith(1);
  }
  const dirtyTracked = statusRes.stdout.split(/\r?\n/).filter(Boolean);
  if (dirtyTracked.length) {
    bad("Tracked files have uncommitted changes. Update aborted without touching anything:");
    for (const line of dirtyTracked.slice(0, 15)) info(`  ${line}`);
    if (dirtyTracked.length > 15) info(`  …and ${dirtyTracked.length - 15} more.`);
    info("Commit, stash, or discard your changes in tracked files, then run `node setup.mjs --update` again.");
    exitWith(1);
  }
  good(`Git repository on "${branch}" tracking "${upstream}" (tracked files clean).`);

  // 2. Fetch and inspect changes
  title("Checking for updates");
  const fetchRes = run("git", ["fetch"], { cwd: ROOT });
  if (fetchRes.status !== 0) {
    bad(`git fetch failed: ${(fetchRes.stderr || fetchRes.stdout).trim()}`);
    exitWith(1);
  }
  const localSha = run("git", ["rev-parse", "HEAD"], { cwd: ROOT }).stdout.trim();
  const remoteSha = run("git", ["rev-parse", "@{u}"], { cwd: ROOT }).stdout.trim();
  const countsRes = run("git", ["rev-list", "--left-right", "--count", "HEAD...@{u}"], { cwd: ROOT });
  if (countsRes.status !== 0) {
    bad(`Could not compare HEAD with ${upstream}: ${(countsRes.stderr || countsRes.stdout).trim()}`);
    exitWith(1);
  }
  const [ahead, behind] = countsRes.stdout.trim().split(/\s+/).map((n) => Number(n) || 0);
  if (behind === 0) {
    if (ahead === 0) {
      good(`Already up to date (v${bridgeVersion}, ${branch} at ${localSha.slice(0, 7)}).`);
    } else {
      good(`Already up to date with ${upstream} (v${bridgeVersion}; local branch is ${ahead} commit(s) ahead).`);
    }
    markUpdateCacheUpToDate({ root: ROOT, version: bridgeVersion });
    exitWith(0);
  }
  if (ahead > 0) {
    bad(`Branches have diverged: "${branch}" is ${ahead} commit(s) ahead and ${behind} commit(s) behind "${upstream}".`);
    info("Fast-forward update is not possible; no files were changed.");
    info("Inspect with `git log --oneline --left-right HEAD...@{u}` and rebase or merge manually.");
    exitWith(1);
  }

  let newVersion = bridgeVersion;
  let remoteNodeEngine = null;
  const remotePkgRes = run("git", ["show", "@{u}:package.json"], { cwd: ROOT });
  if (remotePkgRes.status === 0) {
    try {
      const parsed = JSON.parse(remotePkgRes.stdout.replace(/^\uFEFF/, ""));
      if (typeof parsed?.version === "string" && parsed.version.trim()) newVersion = parsed.version.trim();
      if (typeof parsed?.engines?.node === "string" && parsed.engines.node.trim()) {
        remoteNodeEngine = parsed.engines.node.trim();
      }
    } catch {}
  }

  // Pre-update safety checks (before asking to apply or modifying any files).
  if (remoteNodeEngine && !nodeSatisfiesEngine(process.versions.node, remoteNodeEngine)) {
    bad(`Update ${bridgeVersion} → ${newVersion} requires Node.js ${remoteNodeEngine}, but you are running Node ${process.versions.node}.`);
    info(`Install Node.js ${remoteNodeEngine} from https://nodejs.org (or your package manager / nvm), then run \`node setup.mjs --update\` again.`);
    info("No files were changed.");
    exitWith(1);
  }

  const wsInfo = resolveWorkspaceInfo();
  const runningTasks = findRunningTasks(wsInfo.workDir, wsInfo.defaultMinutes);
  if (runningTasks.length) {
    if (flags.has("--force")) {
      warn(`Ignoring ${runningTasks.length} running task(s) because of --force: ${runningTasks.map((t) => t.task_id).join(", ")}.`);
    } else {
      bad("Cannot update while Gemini task(s) are running (changing bridge files would trigger an integrity alert):");
      for (const t of runningTasks) {
        const where = t.project ? `project ${t.project}` : "work/";
        info(`  - ${t.task_id} (${where}, running for ${Math.max(0, t.elapsedMin).toFixed(1)} min, limit ${t.limit} min)`);
      }
      info("Wait for them to finish, or re-run with `--force` to update anyway.");
      info("No files were changed.");
      exitWith(1);
    }
  }

  const incomingDiffRes = run("git", ["diff", "--name-only", "HEAD", "@{u}"], { cwd: ROOT });
  const incomingFiles =
    incomingDiffRes.status === 0 ? incomingDiffRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
  if (incomingFiles.includes("package-lock.json")) {
    const procCheck = findRunningBridgeProcesses(ROOT);
    if (!procCheck.ok) {
      warn(`Could not check whether bridge processes from this folder are running (${procCheck.reason}); continuing anyway.`);
    } else if (procCheck.processes.length) {
      bad("Cannot update right now: package-lock.json changed and the bridge is running from this folder (Claude Desktop is open):");
      for (const p of procCheck.processes) {
        info(`  - PID ${p.pid || "?"}: ${p.commandLine.slice(0, 140)}`);
      }
      info("Quit Claude Desktop completely (also from the system tray / menu bar), then run `node setup.mjs --update` again.");
      info("No files were changed.");
      exitWith(1);
    }
  }

  info(`Update available: ${bridgeVersion} → ${newVersion} (${behind} new commit${behind === 1 ? "" : "s"} from ${upstream})`);
  const remoteChangelogRes = run("git", ["show", "@{u}:CHANGELOG.md"], { cwd: ROOT });
  const changelogSnippet =
    remoteChangelogRes.status === 0 ? extractNewChangelog(remoteChangelogRes.stdout, bridgeVersion) : "";
  if (changelogSnippet) {
    info("");
    info(`Changes since ${bridgeVersion} (from CHANGELOG.md):`);
    for (const line of changelogSnippet.split(/\r?\n/)) info(`  ${line}`);
    info("");
  } else {
    const logRes = run("git", ["log", "--oneline", "HEAD..@{u}"], { cwd: ROOT });
    const commits = logRes.status === 0 ? logRes.stdout.trim().split(/\r?\n/).filter(Boolean) : [];
    if (commits.length) {
      info("Incoming commits:");
      for (const line of commits) info(`  ${line}`);
    }
  }

  if (!(await confirm(`Apply update (${bridgeVersion} → ${newVersion})?`, true))) {
    info("Update cancelled. No files were changed.");
    exitWith(0);
  }

  // 3. Fast-forward merge
  title("Applying update");
  const mergeRes = run("git", ["merge", "--ff-only", "@{u}"], { cwd: ROOT });
  if (mergeRes.status !== 0) {
    bad("Fast-forward merge failed; no files were updated.");
    const detail = (mergeRes.stderr || mergeRes.stdout || "").trim();
    if (detail) info(detail);
    exitWith(1);
  }
  good(`Updated to v${newVersion} (${remoteSha.slice(0, 7)}).`);

  // 4. Dependencies & external workspace notice
  const diffRes = run("git", ["diff", "--name-only", localSha, "HEAD"], { cwd: ROOT });
  const changedFiles = diffRes.status === 0 ? diffRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
  const lockChanged = changedFiles.includes("package-lock.json");

  title("Dependencies");
  if (lockChanged) {
    if (flags.has("--no-install")) {
      warn("package-lock.json changed: `npm ci` is needed to update dependencies (skipped because of --no-install).");
    } else {
      info("package-lock.json changed: running `npm ci`…");
      const npmArgs = ["ci", "--no-audit", "--no-fund", "--loglevel=error"];
      const npmRes = WIN ? runCmd(`npm ${npmArgs.join(" ")}`, { cwd: ROOT }) : run("npm", npmArgs, { cwd: ROOT });
      if (npmRes.stdout) process.stdout.write(npmRes.stdout);
      if (npmRes.stderr) process.stderr.write(npmRes.stderr);
      if (npmRes.status !== 0) {
        const combined = `${npmRes.stdout ?? ""}\n${npmRes.stderr ?? ""}`;
        if (/\b(EBUSY|EPERM)\b/i.test(combined)) {
          bad("npm ci failed because files in node_modules are in use (EBUSY/EPERM).");
          info("Quit Claude Desktop completely (also from the system tray / menu bar), then run `npm ci` and `node setup.mjs --update` again.");
        } else {
          bad("npm ci failed. Check your connection or proxy, then run `npm ci` again.");
        }
        await offerRollback({ localSha, bridgeVersion, lockChanged });
        exitWith(1);
      }
      good("Dependencies updated in node_modules/.");
    }
  } else {
    info("package-lock.json did not change: skipping npm ci.");
  }

  const workspaceFilesChanged = changedFiles.filter(
    (f) => f === "work/PROTOCOL.md" || f.startsWith("work/board/templates/")
  );
  const externalWorkDir = configuredExternalWorkDir();
  if (workspaceFilesChanged.length && externalWorkDir) {
    warn(`Your workspace (${externalWorkDir}) is outside this repository, so your copy is not updated automatically.`);
    info("Review these updated files in this repo and copy any changes you want into your workspace:");
    for (const f of workspaceFilesChanged) info(`  - ${f}`);
  }

  // 5. Self-test
  title("Self-test");
  let testOk = true;
  if (flags.has("--no-test")) info("Skipped (--no-test).");
  else {
    const r = run(process.execPath, [path.join(ROOT, "tools", "selftest.mjs")], { cwd: ROOT, stdio: "inherit" });
    testOk = r.status === 0;
    if (!testOk) {
      bad("The self-test failed: see the messages above.");
      await offerRollback({ localSha, bridgeVersion, lockChanged });
      exitWith(1);
    }
  }

  markUpdateCacheUpToDate({ root: ROOT, version: readPackageVersion(ROOT) });
  console.log("\n\x1b[1mNext steps\x1b[0m");
  info("Quit Claude Desktop completely (also from the tray / menu bar) and open it again so it loads the new version.");
  exitWith(0);
}

async function main() {
initCli();
const BRIDGE_VERSION = readPackageVersion();
if (flags.has("--update")) {
  await runUpdate(BRIDGE_VERSION);
}

console.log(`\x1b[1mClaude ⇄ Gemini MCP bridge v${BRIDGE_VERSION} — setup\x1b[0m`);
console.log(`Folder: ${ROOT}`);
if (!interactive) console.log("(non-interactive: using defaults)");

// ------------------------------------------------------------------ 1. Node and git
title("Node.js and git");
const major = Number(process.versions.node.split(".")[0]);
if (major < 22) {
  bad(`Node ${process.versions.node} is too old: version 22 or newer is required (https://nodejs.org).`);
  process.exit(1);
}
good(`Node ${process.versions.node} (${process.execPath})`);
let gitVersion = version("git");
if (!gitVersion) {
  warn("git not found: the bridge works without it, but it cannot measure which files Gemini changed.");
  const brew = MAC && which("brew");
  // Without winget (e.g. Windows Sandbox), the official Git for Windows release, checksum verified.
  const direct = `& '${path.join(ROOT, "tools", "install-windows.ps1").replace(/'/g, "''")}' -What git`;
  const installed = await installWith(
    "git",
    which("winget") ? "winget install --id Git.Git -e --accept-package-agreements --accept-source-agreements" : direct,
    brew ? "brew install git" : MAC ? "xcode-select --install" : null,
    true
  );
  if (installed) addToPath(WIN ? path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "cmd") : "");
  gitVersion = version("git");
  if (!gitVersion) info("Install it from https://git-scm.com (or your package manager) and run setup again to enable that check.");
}
if (gitVersion) good(gitVersion);
if (gitVersion && run("git", ["rev-parse", "--is-inside-work-tree"], { cwd: ROOT }).status !== 0) {
  const pkgInfo = readPackageInfo(ROOT);
  if (!fs.existsSync(path.join(ROOT, ".git")) && pkgInfo?.repositoryUrl && parseSemver(BRIDGE_VERSION)) {
    warn("This folder is not a git repository (e.g. it was downloaded as a ZIP): without one the bridge cannot measure");
    info("which files Gemini changed or update automatically with `node setup.mjs --update`.");
    await convertZipToGitRepo(BRIDGE_VERSION);
  } else {
    warn("This folder is not a git repository (e.g. it was downloaded as a ZIP): without one the bridge cannot measure");
    info("which files Gemini changed in its workspace.");
    if (await confirm("Create one here with `git init`?", true)) {
      const r = run("git", ["init", "-q", "-b", "main"], { cwd: ROOT });
      if (r.status === 0) good("git repository created (no commits needed: the bridge only compares `git status`).");
      else warn(`git init failed: ${(r.stderr || r.stdout).trim().split(/\r?\n/)[0]}`);
    }
  }
}

// ------------------------------------------------------------------ 2. Dependencies
title("Dependencies (npm)");
if (flags.has("--no-install")) info("Skipped (--no-install).");
else {
  const lock = fs.existsSync(path.join(ROOT, "package-lock.json"));
  info(`Running npm ${lock ? "ci" : "install"} (versions pinned in package.json)…`);
  const npmArgs = [lock ? "ci" : "install", "--no-audit", "--no-fund", "--loglevel=error"];
  const r = WIN ? runCmd(`npm ${npmArgs.join(" ")}`, { cwd: ROOT, stdio: "inherit" }) : run("npm", npmArgs, { cwd: ROOT, stdio: "inherit" });
  if (r.status !== 0) {
    bad("npm failed. Check your connection or proxy and run setup again.");
    process.exit(1);
  }
  good("Dependencies installed in node_modules/.");
  const nm = path.join(ROOT, "node_modules");
  if (/dropbox/i.test(ROOT) && fs.existsSync(nm) && (await confirm("This folder is inside Dropbox. Tell Dropbox to ignore node_modules?", true))) {
    const r2 = WIN
      ? run("powershell", ["-NoProfile", "-Command", `Set-Content -LiteralPath '${nm.replace(/'/g, "''")}' -Stream com.dropbox.ignored -Value 1`])
      : run(MAC ? "xattr" : "attr", MAC ? ["-w", "com.dropbox.ignored", "1", nm] : ["-s", "com.dropbox.ignored", "-V", "1", nm]);
    if (r2.status === 0) good("node_modules marked as ignored by Dropbox.");
    else warn("Could not mark node_modules; you can do it from Dropbox's own menu.");
  }
}

// ------------------------------------------------------------------ 3. agy and claude
title("Google Antigravity CLI (agy)");
const agyDir = WIN ? path.join(process.env.LOCALAPPDATA ?? "", "agy", "bin") : path.join(HOME, ".local", "bin");
const findAgy = () => findExe("AGY_PATH", [path.join(agyDir, WIN ? "agy.exe" : "agy")], "agy");
let agy = findAgy();
let agyVersion = agy ? version(agy) : null;
if (!agyVersion) {
  bad("agy not found.");
  info("Google's official installer (https://antigravity.google/docs/cli) puts it in " + agyDir + ".");
  if (await installWith("the Antigravity CLI", "irm https://antigravity.google/cli/install.ps1 | iex", "curl -fsSL https://antigravity.google/cli/install.sh | bash", true)) {
    addToPath(agyDir);
    agy = findAgy();
    agyVersion = agy ? version(agy) : null;
  }
}
if (agyVersion) {
  good(`agy ${agyVersion} (${agy})`);
  const checkLogin = () => {
    const r = run(agy, ["login", "--status"], { timeout: 60000 });
    const detail = (r.stdout || r.stderr || "")
      .trim()
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .join(" — ");
    return { ok: r.status === 0, detail };
  };
  const login = checkLogin();
  if (login.ok) {
    good(login.detail ? `agy is signed in (${login.detail}).` : "agy is signed in (`agy login --status`).");
    info("To switch Google accounts later without re-running setup: run `gemini-account.cmd` (Windows) or `agy logout` + `agy login`.");
  } else if (rl && (await confirm("agy is not signed in. Sign in now with your Google account (opens your browser)?", true))) {
    run(agy, ["login"], { stdio: "inherit" });
    const after = checkLogin();
    if (after.ok) good(after.detail ? `agy is signed in (${after.detail}).` : "agy is signed in.");
    else warn("Still not signed in: run `agy login` in a terminal, then run setup again.");
  } else warn("agy is not signed in: run `agy login` in a terminal (it opens your browser), then run setup again.");
} else {
  info("Without agy the bridge cannot delegate. Install it (https://antigravity.google/docs/cli), run `agy login`,");
  info("and run this setup again (or set AGY_PATH). The rest of the setup can continue without it.");
  if (!(await confirm("Continue anyway?", true))) process.exit(1);
}

title("Claude Code CLI (claude) — optional, for the reverse direction (Antigravity → Claude)");
const claudeDir = path.join(HOME, ".local", "bin");
const findClaude = () => findExe("CLAUDE_PATH", [path.join(claudeDir, WIN ? "claude.exe" : "claude")], "claude");
let claude = findClaude();
let claudeVersion = claude ? version(claude) : null;
if (!claudeVersion) {
  info("Not found. Only needed if you want Antigravity to ask Claude (claude_ask / claude_review_task); it needs a paid");
  info("Claude plan (Pro or higher) or a Console account. Official installer: https://code.claude.com/docs/en/setup");
  if (await installWith("the Claude Code CLI", "irm https://claude.ai/install.ps1 | iex", "curl -fsSL https://claude.ai/install.sh | bash", false)) {
    addToPath(claudeDir);
    claude = findClaude();
    claudeVersion = claude ? version(claude) : null;
    if (claudeVersion) info("Run `claude` once in a terminal to sign in.");
  }
}
if (claudeVersion) good(`claude ${claudeVersion} (${claude})`);

// ------------------------------------------------------------------ 4. Options
title("Options (Enter = default)");
const mcpServersPath = path.join(ROOT, "config", "mcp-servers.json");
let existingConfig = null;
if (fs.existsSync(mcpServersPath)) {
  try {
    const parsed = readJson(mcpServersPath);
    if (parsed && typeof parsed === "object" && parsed.mcpServers && typeof parsed.mcpServers === "object") {
      existingConfig = parsed;
    }
  } catch (e) {
    warn(`Could not read existing config/mcp-servers.json (${e.message}); starting from defaults.`);
  }
}

const existingServers = existingConfig?.mcpServers ?? {};
const existingGeminiEnv = existingServers.gemini?.env ?? {};
const existingClaudeEnv = existingServers.claude?.env ?? {};
const existingBoard = existingServers.board ?? null;

const defaultWorkPath = path.join(ROOT, "work");
const defaultProjectsRoot = path.resolve(ROOT, "..");
const defaultWorktreesDir = path.join(HOME, ".claude-gemini-bridge", "worktrees");
const curMode = existingGeminiEnv.AGY_MODE || "accept-edits";
const curMinutes = existingGeminiEnv.AGY_MINUTES || "20";
const curModel = existingGeminiEnv.AGY_MODEL || "";
const curSkip = existingGeminiEnv.AGY_SKIP_PERMISSIONS === "1";
const curProjectsRoot = existingGeminiEnv.BRIDGE_PROJECTS_ROOT
  ? path.resolve(existingGeminiEnv.BRIDGE_PROJECTS_ROOT)
  : defaultProjectsRoot;
const curWorktreesDir = existingGeminiEnv.BRIDGE_WORKTREES_DIR
  ? path.resolve(expandHome(existingGeminiEnv.BRIDGE_WORKTREES_DIR))
  : defaultWorktreesDir;
const curWorkDir = existingGeminiEnv.BRIDGE_WORK_DIR
  ? path.resolve(existingGeminiEnv.BRIDGE_WORK_DIR)
  : existingClaudeEnv.BRIDGE_WORK_DIR
    ? path.resolve(existingClaudeEnv.BRIDGE_WORK_DIR)
    : existingBoard?.args?.[1] && path.basename(existingBoard.args[1]).toLowerCase() === "board"
      ? path.resolve(path.dirname(existingBoard.args[1]))
      : defaultWorkPath;

let keepCurrent = false;
let explicitUserEdit = false;
let mode = curMode;
let minutes = curMinutes;
let model = curModel;
let skip = curSkip;
let projectsRoot = curProjectsRoot;
let workDir = curWorkDir;
let worktreesDir = curWorktreesDir;
let typedWorktreesDir = false;

if (existingConfig) {
  info("Current configuration (from config/mcp-servers.json):");
  info(`  Workspace: ${curWorkDir}`);
  info(`  Worktrees: ${curWorktreesDir}`);
  info(`  Model: ${curModel || "(agy's default)"}  |  Minutes: ${curMinutes}  |  Mode: ${curMode}`);
  info(`  Run commands without asking: ${curSkip ? "yes (AGY_SKIP_PERMISSIONS=1)" : "no"}`);
  keepCurrent = await confirm("Keep the current configuration?", true);
}

if (!keepCurrent) {
  info("agy mode for delegated tasks: accept-edits (edits files), auto, plan (read-only).");
  mode = await ask("AGY_MODE", curMode);
  if (lastAnswerKind === "typed") explicitUserEdit = true;
  minutes = await ask("AGY_MINUTES (time limit per task)", String(curMinutes));
  if (lastAnswerKind === "typed") explicitUserEdit = true;
  info('AGY_MODEL: the level suffix (-low/-medium/-high/-xhigh) lets Claude pick reasoning effort per task (see `agy models`).');
  const defaultModel = curModel || DEFAULT_AGY_MODEL;
  const modelPrompt = curModel
    ? 'AGY_MODEL (Enter = keep, "-" = agy\'s default)'
    : 'AGY_MODEL (Enter = default, "-" = agy\'s default)';
  const rawModel = await ask(modelPrompt, defaultModel);
  if (lastAnswerKind === "typed") explicitUserEdit = true;
  model = rawModel === "-" ? "" : rawModel;
  info("AGY_SKIP_PERMISSIONS=1 passes --dangerously-skip-permissions: Gemini runs commands (tests, builds) without asking,");
  info("and on Windows without a sandbox. Leave it off unless you accept that risk; read the README first.");
  skip = await confirm("Let Gemini run commands without asking?", curSkip);
  if (lastAnswerKind === "typed") explicitUserEdit = true;
  projectsRoot = await ask("Folder that holds your projects (tasks with `project:` work in its subfolders)", curProjectsRoot);
  if (lastAnswerKind === "typed") explicitUserEdit = true;
  info("Workspace: where PROTOCOL.md, the board (tasks, results, reviews) and projects/ live. The default is work/ inside");
  info("this repository; choose another folder to keep your own tasks and rules in your own repo while this one stays updatable.");
  const chosenWorkDir = path.resolve(await ask("Workspace folder", curWorkDir));
  const typedWorkDir = lastAnswerKind === "typed";
  if (existingConfig && !sameFile(chosenWorkDir, curWorkDir)) {
    warn(`This changes the workspace folder from ${curWorkDir} to ${chosenWorkDir}.`);
    info("Your current board and tasks will stay in the previous folder.");
    if (await confirm("Switch to the new workspace folder?", false)) {
      workDir = chosenWorkDir;
      if (typedWorkDir || lastAnswerKind === "typed") explicitUserEdit = true;
    } else {
      workDir = curWorkDir;
      info(`Keeping current workspace folder: ${curWorkDir}`);
    }
  } else {
    workDir = chosenWorkDir;
    if (typedWorkDir && !existingConfig) explicitUserEdit = true;
  }
  info("Worktrees folder: where isolated tasks (`isolation: worktree`) create temporary git worktrees (keep outside synced folders).");
  worktreesDir = path.resolve(expandHome(await ask("Worktrees folder (optional, Enter = default)", curWorktreesDir)));
  typedWorktreesDir = lastAnswerKind === "typed";
  if (typedWorktreesDir) explicitUserEdit = true;
}
const defaultWork = sameFile(workDir, defaultWorkPath);

// ------------------------------------------------------------------ 5. Config files
title("Configuration files");
const node = process.execPath;
const snippetPath = path.join(ROOT, "config", "claude-desktop.snippet.json");
const agentsPath = path.join(ROOT, ".agents", "mcp_config.json");
const projectsConfig = path.join(ROOT, "config", "projects.json");

function buildServers() {
  const geminiEnv = { ...existingGeminiEnv };
  geminiEnv.AGY_MODE = mode;
  geminiEnv.AGY_MINUTES = String(minutes);
  if (model) geminiEnv.AGY_MODEL = model;
  else delete geminiEnv.AGY_MODEL;
  if (skip) geminiEnv.AGY_SKIP_PERMISSIONS = "1";
  else delete geminiEnv.AGY_SKIP_PERMISSIONS;
  if (agyVersion && agy && agy !== "agy" && path.isAbsolute(agy)) geminiEnv.AGY_PATH = agy;
  if (!sameFile(path.resolve(projectsRoot), defaultProjectsRoot)) {
    geminiEnv.BRIDGE_PROJECTS_ROOT = path.resolve(projectsRoot);
  } else {
    delete geminiEnv.BRIDGE_PROJECTS_ROOT;
  }
  if (!sameFile(path.resolve(worktreesDir), defaultWorktreesDir)) {
    geminiEnv.BRIDGE_WORKTREES_DIR = typedWorktreesDir
      ? path.resolve(worktreesDir)
      : existingGeminiEnv.BRIDGE_WORKTREES_DIR ?? path.resolve(worktreesDir);
  } else {
    delete geminiEnv.BRIDGE_WORKTREES_DIR;
  }

  const claudeEnv = { ...existingClaudeEnv };
  if (claudeEnv.CLAUDE_MINUTES === undefined) claudeEnv.CLAUDE_MINUTES = "10";
  if (claudeVersion && claude && path.isAbsolute(claude) && !/\.(cmd|bat)$/i.test(claude)) claudeEnv.CLAUDE_PATH = claude;

  if (!defaultWork) {
    geminiEnv.BRIDGE_WORK_DIR = workDir;
    claudeEnv.BRIDGE_WORK_DIR = workDir;
  } else {
    delete geminiEnv.BRIDGE_WORK_DIR;
    delete claudeEnv.BRIDGE_WORK_DIR;
  }

  const boardDef = {
    command: node,
    args: [
      THIS_BOARD_SCRIPT,
      path.join(workDir, "board"),
      path.join(workDir, "projects"),
    ],
  };
  if (existingBoard?.env) boardDef.env = { ...existingBoard.env };

  return {
    board: boardDef,
    gemini: { command: node, args: [THIS_BRIDGE_SCRIPT, "gemini"], env: geminiEnv },
    claude: { command: node, args: [THIS_BRIDGE_SCRIPT, "claude"], env: claudeEnv },
  };
}

let servers;
if (keepCurrent) {
  const fallback = buildServers();
  servers = {
    board: existingServers.board ?? fallback.board,
    gemini: existingServers.gemini ?? fallback.gemini,
    claude: existingServers.claude ?? fallback.claude,
  };
  good("Keeping existing configuration: config/mcp-servers.json, config/claude-desktop.snippet.json and .agents/mcp_config.json left unchanged.");
} else {
  servers = buildServers();
  const allMcpServers = { ...existingServers, ...servers };
  const targets = [
    {
      file: mcpServersPath,
      label: "config/mcp-servers.json",
      desc: "config/mcp-servers.json (all three servers, with absolute paths for this machine)",
      data: { mcpServers: allMcpServers },
    },
    {
      file: snippetPath,
      label: "config/claude-desktop.snippet.json",
      desc: "config/claude-desktop.snippet.json (what Claude needs: board + gemini)",
      data: { mcpServers: { board: servers.board, gemini: servers.gemini } },
    },
    {
      file: agentsPath,
      label: ".agents/mcp_config.json",
      desc: ".agents/mcp_config.json (what Antigravity needs when it opens this folder: board + claude)",
      data: { mcpServers: { board: servers.board, claude: servers.claude } },
    },
  ];

  const planned = targets.map((t) => {
    const nextText = JSON.stringify(t.data, null, 2) + "\n";
    if (!fs.existsSync(t.file)) return { ...t, status: "new", nextText, changes: [] };
    const prevText = fs.readFileSync(t.file, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
    if (prevText === nextText) return { ...t, status: "same", nextText, changes: [] };
    let changes = [];
    try {
      changes = diffConfigFile(JSON.parse(prevText), t.data);
    } catch {
      changes = ["(existing file was not valid JSON)"];
    }
    if (!changes.length) changes = ["(formatting or key order changed)"];
    return { ...t, status: "changed", nextText, changes };
  });

  const changedFiles = planned.filter((p) => p.status === "changed");
  let allowWrite = true;
  if (changedFiles.length) {
    warn("The following configuration changes would overwrite existing files:");
    for (const p of changedFiles) {
      info(`  ${p.label}:`);
      for (const line of p.changes) info(`    ${line}`);
    }
    allowWrite = await confirm("Save these changes (backups will be created first)?", explicitUserEdit);
  }

  if (!allowWrite) {
    warn("Configuration files were not overwritten; keeping existing settings.");
    if (existingConfig) {
      servers = {
        board: existingServers.board ?? servers.board,
        gemini: existingServers.gemini ?? servers.gemini,
        claude: existingServers.claude ?? servers.claude,
      };
      workDir = curWorkDir;
    }
  } else {
    // Workspace scaffolding: folders, and the protocol and templates copied from this repository only where missing.
    for (const d of ["tasks", "results", "reviews", "rounds", "logs", "templates"]) fs.mkdirSync(path.join(workDir, "board", d), { recursive: true });
    fs.mkdirSync(path.join(workDir, "projects"), { recursive: true });
    if (!defaultWork) {
      const copies = [["PROTOCOL.md"], ...fs.readdirSync(path.join(ROOT, "work", "board", "templates")).map((f) => ["board", "templates", f])];
      for (const parts of copies) {
        const dest = path.join(workDir, ...parts);
        if (!fs.existsSync(dest)) {
          fs.copyFileSync(path.join(ROOT, "work", ...parts), dest);
          good(`workspace: ${parts.join("/")}`);
        }
      }
    }

    const bakStamp = stamp();
    for (const p of planned) {
      if (p.status === "same") {
        info(`${p.label} is already up to date (unchanged).`);
        continue;
      }
      if (p.status === "changed") {
        const bak = `${p.file}.bak-${bakStamp}`;
        fs.copyFileSync(p.file, bak);
        good(`Backup: ${path.basename(bak)}`);
      }
      writeJson(p.file, p.data);
      good(p.desc);
    }
    if (!fs.existsSync(projectsConfig)) {
      if (servers.gemini.env?.BRIDGE_PROJECTS_CONFIG) {
        info(`Using projects config from BRIDGE_PROJECTS_CONFIG (${servers.gemini.env.BRIDGE_PROJECTS_CONFIG}).`);
      } else {
        writeJson(projectsConfig, {
          _help: "Per-project environment passed to Gemini for tasks with `project:`. See config/projects.example.json. Never put passwords or tokens here.",
          projects: {},
        });
        good("config/projects.json (empty; see projects.example.json)");
      }
    } else info("config/projects.json already exists: left as is.");
  }
}

// ------------------------------------------------------------------ 6. Claude Desktop
title("Claude Desktop");
const desktopConfigs = [];
if (WIN) {
  desktopConfigs.push(path.join(process.env.APPDATA ?? "", "Claude", "claude_desktop_config.json"));
  // Microsoft Store (MSIX) installs keep their config in a virtualized folder.
  const pkgs = path.join(process.env.LOCALAPPDATA ?? "", "Packages");
  if (fs.existsSync(pkgs))
    for (const p of fs.readdirSync(pkgs).filter((x) => /^Claude_/i.test(x)))
      desktopConfigs.push(path.join(pkgs, p, "LocalCache", "Roaming", "Claude", "claude_desktop_config.json"));
} else if (MAC) desktopConfigs.push(path.join(HOME, "Library", "Application Support", "Claude", "claude_desktop_config.json"));
else desktopConfigs.push(path.join(HOME, ".config", "Claude", "claude_desktop_config.json"));
const found = desktopConfigs.filter((f) => fs.existsSync(path.dirname(f)));
let desktopDone = false;
if (flags.has("--no-desktop")) info("Skipped (--no-desktop). To add it by hand, merge config/claude-desktop.snippet.json into claude_desktop_config.json.");
else if (!found.length) info("Claude Desktop's config folder was not found. If you use it, merge config/claude-desktop.snippet.json by hand.");
else
  for (const file of found) {
    let conf = {};
    const existed = fs.existsSync(file);
    if (existed) {
      try {
        conf = readJson(file);
      } catch (e) {
        bad(`Could not read ${file} as JSON (${e.message}); not touched. Merge config/claude-desktop.snippet.json by hand.`);
        continue;
      }
    }
    conf.mcpServers ??= {};

    const existingMatches = {
      board: findBridgeServers(conf.mcpServers, "board"),
      gemini: findBridgeServers(conf.mcpServers, "gemini"),
    };
    for (const name of ["board", "gemini"]) {
      if (existingMatches[name].length > 1) {
        warn(`Multiple entries for this bridge's "${name}" server found in ${file} (${existingMatches[name].join(", ")}).`);
      }
    }

    const allAlreadySame = ["board", "gemini"].every((name) => {
      const matches = existingMatches[name];
      if (!matches.length) return false;
      const primary = matches.includes(name) ? name : matches[0];
      return serversEquivalent(conf.mcpServers[primary], servers[name]);
    });

    if (allAlreadySame) {
      const bKey = existingMatches.board.includes("board") ? "board" : existingMatches.board[0];
      const gKey = existingMatches.gemini.includes("gemini") ? "gemini" : existingMatches.gemini[0];
      good(`Already configured in ${file} as "${bKey}" and "${gKey}" (no changes).`);
      continue;
    }

    const neitherPresent = !existingMatches.board.length && !existingMatches.gemini.length;
    if (neitherPresent && !(await confirm(`Add the "board" and "gemini" servers to ${file}?`, true))) continue;

    let changed = false;
    for (const name of ["board", "gemini"]) {
      const matches = existingMatches[name];
      if (matches.length) {
        const matchedKey = matches.includes(name) ? name : matches[0];
        const curDef = conf.mcpServers[matchedKey];
        if (serversEquivalent(curDef, servers[name])) {
          good(`"${matchedKey}" is already configured for this bridge in ${file} (no changes).`);
          continue;
        }
        warn(`"${matchedKey}" in ${file} points to this bridge, with differences:`);
        for (const line of diffServerEntry(curDef, servers[name], matchedKey)) info(`  ${line}`);
        if (await confirm(`Update "${matchedKey}" in ${file}?`, explicitUserEdit)) {
          conf.mcpServers[matchedKey] = servers[name];
          good(`Updated "${matchedKey}".`);
          changed = true;
        } else {
          info(`Keeping "${matchedKey}" as is.`);
        }
        continue;
      }

      if (!neitherPresent && !conf.mcpServers[name]) {
        if (!(await confirm(`Add "${name}" to ${file}?`, true))) continue;
      }

      let key = name;
      const existing = conf.mcpServers[name];
      if (existing) {
        if (!(await confirm(`A different "${name}" server is already configured there. Replace it?`, false))) {
          key = `${name}-bridge`;
          if (conf.mcpServers[key]) {
            warn(`"${name}" and "${key}" are both taken by other servers: left as they were. Merge config/claude-desktop.snippet.json by hand.`);
            continue;
          }
          if (!(await confirm(`Add it as "${key}" instead (the tools keep their names)?`, true))) {
            warn(`"${name}" left as it was; the bridge's ${name} server was not added.`);
            continue;
          }
        }
      }
      conf.mcpServers[key] = servers[name];
      changed = true;
      if (key !== name) good(`Added as "${key}".`);
    }

    if (changed) {
      if (existed) {
        const bak = `${file}.bak-${stamp()}`;
        fs.copyFileSync(file, bak);
        good(`Backup: ${path.basename(bak)}`);
      }
      writeJson(file, conf);
      good(`Updated ${file}`);
      desktopDone = true;
    }
  }

// ------------------------------------------------------------------ 7. Claude Code CLI
title("Claude Code CLI");
if (flags.has("--no-claude-code")) info("Skipped (--no-claude-code).");
else if (!claudeVersion) info("claude not found: skipped.");
else if (WIN && /\.(cmd|bat)$/i.test(claude))
  // An npm-installed claude is a .cmd shim, and cmd.exe would mangle the JSON argument: leave it to the user.
  info("claude is an npm shim here: add the servers by hand with `claude mcp add-json` (see config/claude-desktop.snippet.json).");
else if (await confirm("Also register \"board\" and \"gemini\" in the Claude Code CLI (user scope)?", false)) {
  let claudeServers = {};
  const claudeJson = path.join(HOME, ".claude.json");
  if (fs.existsSync(claudeJson)) {
    try {
      claudeServers = readJson(claudeJson)?.mcpServers ?? {};
    } catch {}
  }
  for (const name of ["board", "gemini"]) {
    const matches = findBridgeServers(claudeServers, name);
    let key = name;
    let replacing = false;
    if (matches.length) {
      key = matches.includes(name) ? name : matches[0];
      if (serversEquivalent(claudeServers[key], servers[name])) {
        good(`Claude Code CLI: "${key}" is already configured for this bridge (no changes).`);
        continue;
      }
      warn(`Claude Code CLI: "${key}" points to this bridge, with differences:`);
      for (const line of diffServerEntry(claudeServers[key], servers[name], key)) info(`  ${line}`);
      if (!(await confirm(`Update "${key}" in the Claude Code CLI?`, explicitUserEdit))) {
        info(`Keeping "${key}" as is.`);
        continue;
      }
      replacing = true;
    } else if (claudeServers[name]) {
      if (await confirm(`A different "${name}" server is already configured in the Claude Code CLI. Replace it?`, false)) {
        replacing = true;
      } else {
        key = `${name}-bridge`;
        if (claudeServers[key]) {
          warn(`"${name}" and "${key}" are both taken in the Claude Code CLI: left as they were.`);
          continue;
        }
        if (!(await confirm(`Add it as "${key}" instead?`, true))) {
          warn(`"${name}" left as it was.`);
          continue;
        }
      }
    }
    if (replacing) {
      // `claude mcp add-json` refuses to overwrite an existing server name (code 1), so remove it first.
      const rm = run(claude, ["mcp", "remove", "--scope", "user", key]);
      if (rm.status !== 0) {
        const detail = (rm.stderr || rm.stdout || "").trim().split(/\r?\n/)[0];
        warn(
          `Could not remove existing "${key}" in the Claude Code CLI${detail ? ` (${detail})` : ""}: update skipped so the current entry stays intact.`
        );
        continue;
      }
    }
    const r = run(claude, ["mcp", "add-json", "--scope", "user", key, JSON.stringify({ type: "stdio", ...servers[name] })]);
    if (r.status === 0) {
      good(replacing ? `Updated "${key}" in the Claude Code CLI (remove + add-json).` : `claude mcp add-json ${key}`);
    } else {
      const detail = (r.stderr || r.stdout || "").trim().split(/\r?\n/)[0];
      if (replacing) {
        bad(`Removed "${key}" from the Claude Code CLI, but re-adding it failed${detail ? ` (${detail})` : ""}: "${key}" is currently removed.`);
        info(`Re-add it by hand with \`claude mcp add-json --scope user ${key} '<json>'\` (the server JSON is in config/claude-desktop.snippet.json).`);
      } else {
        warn(`Could not add "${key}"${detail ? ` (${detail})` : ""}. Add it by hand with \`claude mcp add-json\` (see config/claude-desktop.snippet.json).`);
      }
    }
  }
}

// ------------------------------------------------------------------ 8. Sample task
title("Sample task");
const tasksDir = path.join(workDir, "board", "tasks");
const sample = path.join(tasksDir, "T-0001.md");
if (flags.has("--no-sample")) info("Skipped (--no-sample).");
else if (!fs.existsSync(tasksDir)) info(`Workspace tasks folder not found (${tasksDir}): no sample created.`);
else if (fs.readdirSync(tasksDir).some((f) => /^T-\d{4}\.md$/.test(f))) info("The board already has tasks: no sample created.");
else if (await confirm("Create sample task T-0001 (Gemini writes one small file)?", true)) {
  fs.copyFileSync(path.join(ROOT, "work", "board", "templates", "example-task.md"), sample);
  good(`${defaultWork ? path.relative(ROOT, sample) : sample}`);
}

// ------------------------------------------------------------------ 9. Self-test
title("Self-test");
let testOk = true;
if (flags.has("--no-test")) info("Skipped (--no-test).");
else {
  const r = run(node, [path.join(ROOT, "tools", "selftest.mjs")], { cwd: ROOT, stdio: "inherit" });
  testOk = r.status === 0;
  if (!testOk) bad("The self-test failed: see the messages above.");
}

// ------------------------------------------------------------------ Next steps
console.log("\n\x1b[1mNext steps\x1b[0m");
if (desktopDone) info("1. Quit Claude Desktop completely (also from the tray / menu bar) and open it again.");
else info("1. Add the servers to your MCP client (config/claude-desktop.snippet.json) and restart it.");
info(`2. Ask Claude: "Read CLAUDE.md in ${ROOT} and delegate task T-0001 to Gemini."`);
info(`3. To watch Gemini live: node "${path.join(ROOT, "tools", "watch.mjs")}"`);
info("4. Read the README section \"Using agy correctly\" before customizing how agy is called.");
const availableUpdate = await checkForUpdate({ root: ROOT, force: true });
if (availableUpdate?.newer) {
  console.log("");
  warn(formatUpdateNotice(availableUpdate, ROOT));
}
rl?.close();
process.exit(testOk ? 0 : 1);
}

if (process.argv[1] && sameFile(process.argv[1], SELF_PATH)) {
  await main();
}
