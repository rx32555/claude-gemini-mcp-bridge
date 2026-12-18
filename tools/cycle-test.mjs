#!/usr/bin/env node
// Full-cycle integration test of the bridge using tools/fake-agy.mjs (no real agy/claude, no quota, no network).
// Runs entirely in a temporary folder under os.tmpdir() and cleans up afterward.
//
//   node tools/cycle-test.mjs    (also: npm run test:cycle, or npm test)

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_AGY = path.resolve(ROOT, "tools", "fake-agy.mjs");
const WAIT_SCRIPT = path.resolve(ROOT, "tools", "wait.mjs");
const BOARD_SCRIPT = path.resolve(ROOT, "tools", "board.mjs");
const WORKTREE_SCRIPT = path.resolve(ROOT, "tools", "worktree.mjs");
const NEW_TASK_SCRIPT = path.resolve(ROOT, "tools", "new-task.mjs");
const SCREENSHOT_SCRIPT = path.resolve(ROOT, "tools", "screenshot.mjs");

// Safety guard: abort before starting if the fake agy stub is missing.
if (!fs.existsSync(FAKE_AGY)) {
  console.error(`Aborting: fake agy script not found at ${FAKE_AGY}`);
  process.exit(1);
}

const { connect } = await import(pathToFileURL(path.join(ROOT, "tools", "mcp-client.mjs")).href);
const { clampWaitSeconds } = await import(pathToFileURL(path.join(ROOT, "tools", "outcome.mjs")).href);
const { createTask } = await import(pathToFileURL(NEW_TASK_SCRIPT).href);
const { startLiveServer } = await import(pathToFileURL(path.join(ROOT, "tools", "live-server.mjs")).href);
const { classifyLine, formatAnsiLine, shouldUseColor } = await import(pathToFileURL(path.join(ROOT, "tools", "live-format.mjs")).href);
const {
  browserCandidates,
  findBrowser,
  toTargetUrl,
  buildBrowserArgs,
  parsePngDimensions,
  readPngDimensions,
  parseArgs: parseScreenshotArgs,
  PNG_SIGNATURE,
} = await import(pathToFileURL(SCREENSHOT_SCRIPT).href);

let failures = 0;
const good = (t) => console.log(`    \x1b[32m✓\x1b[0m ${t}`);
const bad = (t) => {
  failures++;
  console.log(`    \x1b[31m✗\x1b[0m ${t}`);
};

function runGit(dir, args) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${dir}: ${r.stderr || r.stdout}`);
  return r.stdout;
}

function initGitRepo(dir) {
  runGit(dir, ["init"]);
  runGit(dir, ["add", "-A"]);
  runGit(dir, ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-m", "init"]);
}

function makeTask({ id, title, project = "", effort = "", doNotTouch = "", isolation = "", deliverables = [] }) {
  return [
    "---",
    `id: ${id}`,
    `title: ${title}`,
    "created: 2026-01-01T00:00:00",
    "planner: claude",
    "executor: gemini",
    "reviewer: claude",
    "depends_on: []",
    `project: ${project}`,
    `do_not_touch: ${doNotTouch}`,
    `effort: ${effort}`,
    ...(isolation ? [`isolation: ${isolation}`] : []),
    "---",
    "",
    "## Goal",
    `Test task ${id}.`,
    "",
    "## Deliverables",
    ...deliverables.map((d) => `- \`${d}\`: test deliverable`),
    "",
    "## Acceptance criteria",
    "- [ ] Deliverable created.",
    "",
    "## Checks to run",
    "None",
    "",
    "## Limits",
    "- Test limits.",
    "",
  ].join("\n");
}

function makeResult({ id, round = 1, status = "done", body = "Completed." }) {
  return [
    "---",
    `id: ${id}`,
    "executor: gemini",
    `round: ${round}`,
    `status: ${status}`,
    "finished: 2026-01-01T00:01:00",
    "---",
    "",
    "## Summary",
    body,
    "",
  ].join("\n");
}

function makeReview({ id, round = 1, verdict = "approved", notes = "None" }) {
  return [
    "---",
    `id: ${id}`,
    "reviewer: claude",
    `round: ${round}`,
    `verdict: ${verdict}`,
    "reviewed: 2026-01-01T00:02:00",
    "---",
    "",
    "## Checks",
    `- [${verdict === "approved" ? "x" : " "}] Checked.`,
    "",
    "## Changes requested",
    notes,
    "",
  ].join("\n");
}

function flagValue(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function httpRequest(urlStr, { method = "GET", timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`HTTP ${method} ${urlStr} timed out`));
    });
    req.on("error", reject);
    req.end();
  });
}

function assertValidPageScripts(html, label, { expectScripts = true } = {}) {
  assert.doesNotMatch(html, /\$\{/, `${label}: unreplaced template placeholder "\${" found in HTML`);
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  if (expectScripts) {
    assert.ok(scripts.length > 0, `${label}: expected at least one <script> block`);
  }
  for (let i = 0; i < scripts.length; i++) {
    try {
      new vm.Script(scripts[i][1], { filename: `${label}-script-${i}.js` });
    } catch (err) {
      assert.fail(`${label}: <script> #${i} failed to compile as JS: ${err.message}`);
    }
  }
  return scripts.length;
}

function collectSse(urlStr, { timeoutMs = 15000, stopWhen = (ev) => ev.event === "end" } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const events = [];
    let buffer = "";
    let settled = false;
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: "GET",
        agent: false,
      },
      (res) => {
        const finish = (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) reject(err);
          else resolve({ status: res.statusCode, headers: res.headers, events });
        };
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buffer += chunk;
          let idx;
          while ((idx = buffer.indexOf("\n\n")) !== -1) {
            const raw = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            if (!raw.trim() || raw.startsWith(":")) continue;
            let event = "message";
            const dataLines = [];
            for (const line of raw.split(/\r?\n/)) {
              if (line.startsWith("event:")) event = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            const dataStr = dataLines.join("\n");
            let data = dataStr;
            try {
              data = JSON.parse(dataStr);
            } catch {}
            const ev = { event, data, t: Date.now() };
            events.push(ev);
            if (stopWhen && stopWhen(ev, events)) {
              req.destroy();
              finish();
              return;
            }
          }
        });
        res.on("end", () => finish());
        res.on("error", (e) => {
          if (!settled) finish(e);
        });
      }
    );
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(new Error(`SSE ${urlStr} timed out after ${timeoutMs} ms (got ${events.length} events)`));
    }, timeoutMs);
    req.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    req.end();
  });
}

function openSse(urlStr) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const events = [];
    const waiters = [];
    let buffer = "";
    let ended = false;
    let streamError = null;
    const notify = () => {
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i];
        const match = events.slice(w.from).find(w.pred);
        if (match) {
          waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(match);
        } else if (ended || streamError) {
          waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.reject(streamError || new Error(`SSE ${urlStr} closed before matching event`));
        }
      }
    };
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: "GET",
        agent: false,
      },
      (res) => {
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buffer += chunk;
          let idx;
          while ((idx = buffer.indexOf("\n\n")) !== -1) {
            const raw = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            if (!raw.trim() || raw.startsWith(":")) continue;
            let event = "message";
            const dataLines = [];
            for (const line of raw.split(/\r?\n/)) {
              if (line.startsWith("event:")) event = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            const dataStr = dataLines.join("\n");
            let data = dataStr;
            try {
              data = JSON.parse(dataStr);
            } catch {}
            events.push({ event, data, t: Date.now() });
            notify();
          }
        });
        res.on("end", () => {
          ended = true;
          notify();
        });
        res.on("error", (e) => {
          if (!ended) {
            streamError = e;
            notify();
          }
        });
        resolve({
          status: res.statusCode,
          headers: res.headers,
          events,
          isClosed: () => ended,
          waitFor: (pred, { from = 0, timeoutMs = 15000 } = {}) =>
            new Promise((resW, rejW) => {
              const existing = events.slice(from).find(pred);
              if (existing) return resW(existing);
              if (ended || streamError) return rejW(streamError || new Error(`SSE ${urlStr} already closed`));
              const w = {
                pred,
                from,
                resolve: resW,
                reject: rejW,
                timer: setTimeout(() => {
                  const idx = waiters.indexOf(w);
                  if (idx >= 0) waiters.splice(idx, 1);
                  rejW(new Error(`SSE ${urlStr} timed out waiting for event (${events.length} received)`));
                }, timeoutMs),
              };
              waiters.push(w);
            }),
          close: () => {
            ended = true;
            req.destroy();
          },
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function canConnect(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
  });
}

function getFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

// Keep the raw (possibly unresolved) mkdtemp path for the unresolved-path alias test (macOS /var, Windows 8.3).
const rawTmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-cycle-"));
const tmpBase = fs.realpathSync.native(rawTmpBase);
const rawTmpWork = path.join(rawTmpBase, "work");
const tmpWork = path.join(tmpBase, "work");
const tmpBoard = path.join(tmpWork, "board");
const tmpLogs = path.join(tmpBoard, "logs");
const tmpProjectsRoot = path.join(tmpBase, "projects-root");
const tmpProjectDir = path.join(tmpProjectsRoot, "demo-app");
const tmpWorktreesDir = path.join(tmpBase, "worktrees");
const tmpProjectsConfig = path.join(tmpBase, "projects.json");
const scenarioFile = path.join(tmpBase, "scenario.json");
const logFile = path.join(tmpBase, "fake-agy.ndjson");
const nonexistentClaude = path.join(tmpBase, "__nonexistent-claude__");
const worktreeLinksToUnlink = [];

const baseEnv = {
  BRIDGE_WORK_DIR: tmpWork,
  BRIDGE_PROJECTS_ROOT: tmpProjectsRoot,
  BRIDGE_PROJECTS_CONFIG: tmpProjectsConfig,
  BRIDGE_WORKTREES_DIR: tmpWorktreesDir,
  BRIDGE_PROTECT: "",
  AGY_PATH: FAKE_AGY,
  CLAUDE_PATH: nonexistentClaude,
  AGY_MODEL: "gemini-4-neon-xhigh",
  AGY_MODE: "accept-edits",
  AGY_MINUTES: "5",
  AGY_SKIP_PERMISSIONS: "1",
  AGY_SANDBOX: "0",
  BRIDGE_DEPTH: "0",
  BRIDGE_MAX_DEPTH: "1",
  BRIDGE_UPDATE_CHECK: "0",
  FAKE_AGY_SCENARIO: scenarioFile,
  FAKE_AGY_LOG: logFile,
};

// Safety guard: refuse to proceed if AGY_PATH is anything other than fake-agy.mjs.
function assertSafeEnv(env) {
  if (path.resolve(env.AGY_PATH || "") !== FAKE_AGY) {
    throw new Error(`Safety abort: AGY_PATH must be ${FAKE_AGY}, got "${env.AGY_PATH}"`);
  }
  if (fs.existsSync(env.CLAUDE_PATH || "")) {
    throw new Error(`Safety abort: CLAUDE_PATH must point to a nonexistent path, got "${env.CLAUDE_PATH}"`);
  }
}

assertSafeEnv(baseEnv);

function writeScenario(obj) {
  fs.writeFileSync(scenarioFile, JSON.stringify(obj, null, 2), "utf8");
}

function readFakeLog() {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function lastPromptRun() {
  return readFakeLog().filter((e) => e.args.includes("-p")).at(-1);
}

function readState(taskId) {
  const file = path.join(tmpLogs, `${taskId}.state.json`);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

async function waitForTask(client, taskId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = readState(taskId);
    if (state && state.status !== "running") {
      const statusRes = await client.callTool({ name: "gemini_status", arguments: { task_id: taskId } });
      return { state, statusText: statusRes.content[0]?.text ?? "" };
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${taskId} to finish`);
}

function runScript(script, args, extraEnv = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: tmpWork,
    env: { ...process.env, ...baseEnv, ...extraEnv },
    encoding: "utf8",
    windowsHide: true,
  });
}

async function openGemini(overrides = {}, connectOpts = {}) {
  const env = { ...baseEnv, ...overrides };
  assertSafeEnv(env);
  return connect("gemini", { quiet: true, local: true, useConfigEnv: false, ...connectOpts, extraEnv: env });
}

function unresolvedWorkAlias(rawDir, realDir, linkPath) {
  const samePath = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
  const resolvesToReal = (candidate) => {
    try {
      return !samePath(candidate, realDir) && samePath(fs.realpathSync.native(candidate), realDir);
    } catch {
      return false;
    }
  };

  if (process.platform === "win32") {
    const r = spawnSync("cmd", ["/d", "/c", `for %I in ("${realDir}") do @echo %~sI`], {
      encoding: "utf8",
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    const shortPath = (r.stdout ?? "").trim();
    if (r.status === 0 && shortPath && resolvesToReal(shortPath)) {
      return { path: shortPath, kind: "Windows 8.3 short path", cleanup: null };
    }
  }

  if (process.platform === "darwin") {
    if (resolvesToReal(rawDir)) return { path: rawDir, kind: "macOS /var symlink", cleanup: null };
    if (realDir.startsWith("/private/var/")) {
      const varPath = realDir.slice("/private".length);
      if (resolvesToReal(varPath)) return { path: varPath, kind: "macOS /var symlink", cleanup: null };
    }
  }

  // Fallback for Linux (or Windows with 8.3 disabled): create a temporary symlink/junction.
  try {
    fs.symlinkSync(realDir, linkPath, process.platform === "win32" ? "junction" : "dir");
    if (resolvesToReal(linkPath)) {
      return {
        path: linkPath,
        kind: process.platform === "win32" ? "Windows junction" : "symlink",
        cleanup: () => {
          try {
            fs.unlinkSync(linkPath);
          } catch {}
        },
      };
    }
  } catch {}
  return null;
}

async function runCheck(label, fn) {
  try {
    const detail = await fn();
    good(detail ? `${label} (${detail})` : label);
  } catch (e) {
    bad(`${label}: ${e.message}`);
  }
}

async function removeDirWithRetry(dir) {
  for (let i = 0; i < 6; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await sleep(100);
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

// Build isolated temporary workspace and sibling project
for (const sub of ["tasks", "results", "reviews", "rounds", "logs", "templates"]) {
  fs.mkdirSync(path.join(tmpBoard, sub), { recursive: true });
}
fs.mkdirSync(path.join(tmpWork, "projects", "demo"), { recursive: true });
fs.copyFileSync(path.join(ROOT, "work", "PROTOCOL.md"), path.join(tmpWork, "PROTOCOL.md"));
for (const tpl of fs.readdirSync(path.join(ROOT, "work", "board", "templates"))) {
  fs.copyFileSync(path.join(ROOT, "work", "board", "templates", tpl), path.join(tmpBoard, "templates", tpl));
}
fs.writeFileSync(path.join(tmpWork, "projects", "demo", "protected.txt"), "original protected content\n", "utf8");
initGitRepo(tmpWork);

fs.mkdirSync(tmpProjectDir, { recursive: true });
fs.writeFileSync(path.join(tmpProjectDir, "README.md"), "# demo-app\n", "utf8");
initGitRepo(tmpProjectDir);

fs.writeFileSync(
  tmpProjectsConfig,
  JSON.stringify(
    {
      projects: {
        "demo-app": {
          env: { DEMO_PROJECT_VAR: "from-projects-json" },
          minutes: 10,
        },
      },
    },
    null,
    2
  ),
  "utf8"
);

let client;
try {
  client = await openGemini();

  // 1. Task in work/ with effort: medium in header + wait.mjs exit 0 and model: line
  await runCheck("[1/75] work/ task with header effort: medium, state model/usage, and wait.mjs", async () => {
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0001.md"),
      makeTask({
        id: "T-0001",
        title: "Header effort test",
        effort: "medium",
        deliverables: ["projects/demo/hello.txt"],
      }),
      "utf8"
    );
    writeScenario({
      writes: [
        { path: "projects/demo/hello.txt", content: "hello round 1\n" },
        { path: "board/results/T-0001.md", content: makeResult({ id: "T-0001", round: 1, status: "done" }) },
      ],
      usage: { input_tokens: 1200, output_tokens: 340, thinking_tokens: 150, cache_read_tokens: 500, total_tokens: 1540 },
      response: "Completed T-0001 round 1.",
    });

    const del = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0001" } });
    assert.equal(del.isError, undefined, `delegation failed: ${del.content[0]?.text}`);

    const { state } = await waitForTask(client, "T-0001");
    const last = lastPromptRun();
    assert.equal(flagValue(last.args, "--model"), "gemini-4-neon-medium", "fake-agy should receive --model gemini-4-neon-medium");
    assert.equal(state.status, "finished", `expected finished, got ${state.status}`);
    assert.equal(state.model, "gemini-4-neon-medium", `state.model mismatch: ${state.model}`);
    assert.equal(state.usage?.input_tokens, 1200, "state.usage.input_tokens mismatch");
    assert.equal(state.usage?.thinking_tokens, 150, "state.usage.thinking_tokens mismatch");
    assert.equal(state.integrity, "ok", `unexpected integrity: ${state.integrity}`);

    const waitRes = runScript(WAIT_SCRIPT, ["T-0001"]);
    assert.equal(waitRes.status, 0, `wait.mjs exited ${waitRes.status}:\n${waitRes.stdout}\n${waitRes.stderr}`);
    assert.match(waitRes.stdout, /model:\s*gemini-4-neon-medium/, `wait.mjs missing model line:\n${waitRes.stdout}`);
    assert.match(waitRes.stdout, /1,200/, `wait.mjs missing usage tokens:\n${waitRes.stdout}`);
    return "model=gemini-4-neon-medium, wait.mjs exit=0";
  });

  // 2. Call effort overrides header; invalid effort fails without launching; level-less or empty AGY_MODEL runs with a Note
  await runCheck("[2/75] call effort override, invalid effort, and level-less/empty AGY_MODEL fallback Note", async () => {
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0002.md"),
      makeTask({
        id: "T-0002",
        title: "Effort override and validation",
        effort: "low",
        deliverables: ["projects/demo/t2.txt"],
      }),
      "utf8"
    );
    writeScenario({
      writes: [
        { path: "projects/demo/t2.txt", content: "override\n" },
        { path: "board/results/T-0002.md", content: makeResult({ id: "T-0002", round: 1, status: "done" }) },
      ],
    });

    const del = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0002", effort: "high" } });
    assert.equal(del.isError, undefined, `delegation failed: ${del.content[0]?.text}`);
    assert.doesNotMatch(del.content[0]?.text ?? "", /has no `effort:`/, "no missing-effort note when effort is set");
    await waitForTask(client, "T-0002");

    const afterOverride = readFakeLog();
    assert.equal(flagValue(lastPromptRun().args, "--model"), "gemini-4-neon-high", "call effort should win over header");

    const countBeforeErrors = afterOverride.length;
    const badEffort = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0002", effort: "turbo" } });
    assert.equal(badEffort.isError, true, "invalid effort must fail on gemini_delegate_task");
    assert.match(badEffort.content[0]?.text ?? "", /Invalid effort/i);
    const badAskEffort = await client.callTool({ name: "gemini_ask", arguments: { question: "hi", effort: "turbo" } });
    assert.equal(badAskEffort.isError, true, "invalid effort must fail on gemini_ask");
    assert.match(badAskEffort.content[0]?.text ?? "", /Invalid effort/i);
    assert.equal(readFakeLog().length, countBeforeErrors, "fake-agy must not launch on invalid effort");

    // Level-less AGY_MODEL ("gemini-4-neon") + effort: high -> launches with --model gemini-4-neon and returns Note:
    const noLevelClient = await openGemini({ AGY_MODEL: "gemini-4-neon" });
    try {
      const noLevel = await noLevelClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0002", effort: "high" } });
      assert.equal(noLevel.isError, undefined, `level-less AGY_MODEL must not fail delegation: ${noLevel.content[0]?.text}`);
      const noLevelText = noLevel.content[0]?.text ?? "";
      assert.match(noLevelText, /^Note:.*requested effort "high" was not applied.*gemini-4-neon.*gemini-4-neon-high.*agy models/m, `missing level-less Note:\n${noLevelText}`);
      assert.doesNotMatch(noLevelText, /has no `effort:`/, "must not claim task lacks effort when effort was ignored");
      assert.doesNotMatch(noLevelText, /\(effort high\b/, "must not claim unapplied effort was used");

      const { state: noLevelState, statusText: noLevelStatus } = await waitForTask(noLevelClient, "T-0002");
      assert.equal(flagValue(lastPromptRun().args, "--model"), "gemini-4-neon", "fake-agy should receive --model gemini-4-neon as is");
      assert.equal(noLevelState.model, "gemini-4-neon", `state.model must stay gemini-4-neon, got ${noLevelState.model}`);
      assert.match(noLevelStatus, /^\s*model:\s*gemini-4-neon\b/m, `status should report gemini-4-neon:\n${noLevelStatus}`);
      assert.doesNotMatch(noLevelStatus, /^\s*model:\s*gemini-4-neon-high\b/m, `status must not report unapplied level:\n${noLevelStatus}`);

      const askNoLevel = await noLevelClient.callTool({ name: "gemini_ask", arguments: { question: "Quick check?", effort: "high" } });
      assert.equal(flagValue(lastPromptRun().args, "--model"), "gemini-4-neon", "gemini_ask should pass --model gemini-4-neon as is");
      assert.match(askNoLevel.content[0]?.text ?? "", /^Note:.*requested effort "high" was not applied.*gemini-4-neon.*gemini-4-neon-high.*agy models/m, `gemini_ask missing level-less Note:\n${askNoLevel.content[0]?.text}`);
    } finally {
      await noLevelClient.close().catch(() => {});
    }

    // Empty AGY_MODEL + effort: high -> launches without --model and returns Note: (delegate + ask)
    writeScenario({
      writes: [
        { path: "projects/demo/t2.txt", content: "empty model run\n" },
        { path: "board/results/T-0002.md", content: makeResult({ id: "T-0002", round: 1, status: "done" }) },
      ],
      response: "Empty-model answer.",
    });
    const emptyModelClient = await openGemini({ AGY_MODEL: "" });
    try {
      const emptyDel = await emptyModelClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0002", effort: "high" } });
      assert.equal(emptyDel.isError, undefined, `empty AGY_MODEL must not fail delegation: ${emptyDel.content[0]?.text}`);
      const emptyDelText = emptyDel.content[0]?.text ?? "";
      assert.match(emptyDelText, /^Note:.*requested effort "high" was not applied.*AGY_MODEL is not set.*gemini-4-neon-high.*agy models/m, `missing empty-model Note:\n${emptyDelText}`);
      assert.doesNotMatch(emptyDelText, /has no `effort:`/, "must not claim task lacks effort when effort was ignored");
      assert.doesNotMatch(emptyDelText, /\(effort high\b/, "must not claim unapplied effort was used");

      const { state: emptyState, statusText: emptyStatus } = await waitForTask(emptyModelClient, "T-0002");
      assert.equal(emptyState.status, "finished", `expected finished, got ${emptyState.status}`);
      assert.equal(lastPromptRun().args.includes("--model"), false, `fake-agy must launch without --model: ${JSON.stringify(lastPromptRun().args)}`);
      assert.equal(emptyState.model, null, `state.model must be null when AGY_MODEL is empty, got ${emptyState.model}`);
      assert.match(emptyStatus, /model:\s*agy's default/, `status should report agy's default:\n${emptyStatus}`);
      assert.doesNotMatch(emptyStatus, /gemini-4-neon-high/, `status must not report unapplied level:\n${emptyStatus}`);

      const waitEmpty = runScript(WAIT_SCRIPT, ["T-0002"]);
      assert.equal(waitEmpty.status, 0, `wait.mjs exited ${waitEmpty.status}:\n${waitEmpty.stdout}\n${waitEmpty.stderr}`);
      assert.match(waitEmpty.stdout, /model:\s*agy's default/, `wait.mjs should report agy's default:\n${waitEmpty.stdout}`);
      assert.doesNotMatch(waitEmpty.stdout, /gemini-4-neon-high/, `wait.mjs must not report unapplied level:\n${waitEmpty.stdout}`);

      const askEmpty = await emptyModelClient.callTool({ name: "gemini_ask", arguments: { question: "Quick check?", effort: "high" } });
      assert.equal(askEmpty.isError, false, `gemini_ask with empty AGY_MODEL failed: ${askEmpty.content[0]?.text}`);
      assert.equal(lastPromptRun().args.includes("--model"), false, `gemini_ask must launch without --model: ${JSON.stringify(lastPromptRun().args)}`);
      const askEmptyText = askEmpty.content[0]?.text ?? "";
      assert.ok(askEmptyText.includes("Empty-model answer."), `gemini_ask missing answer:\n${askEmptyText}`);
      assert.match(askEmptyText, /^Note:.*requested effort "high" was not applied.*AGY_MODEL is not set.*gemini-4-neon-high.*agy models/m, `gemini_ask missing empty-model Note:\n${askEmptyText}`);
    } finally {
      await emptyModelClient.close().catch(() => {});
    }
    return "override=high, turbo rejected (0 spawns), level-less & empty AGY_MODEL proceed with Note";
  });

  // 3. Files changed: deliverable, outside Deliverables (⚠), and do_not_touch (⛔)
  await runCheck("[3/75] files changed: deliverable, outside Deliverables (⚠), and do_not_touch (⛔)", async () => {
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0003.md"),
      makeTask({
        id: "T-0003",
        title: "Changed files and do_not_touch",
        doNotTouch: "projects/demo/protected.txt",
        deliverables: ["projects/demo/expected.txt"],
      }),
      "utf8"
    );
    writeScenario({
      writes: [
        { path: "projects/demo/expected.txt", content: "expected\n" },
        { path: "projects/demo/extra.txt", content: "outside deliverable\n" },
        { path: "projects/demo/protected.txt", content: "modified protected content\n" },
        { path: "board/results/T-0003.md", content: makeResult({ id: "T-0003", round: 1, status: "done" }) },
      ],
      commands: ["node --version"],
    });

    const del = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0003" } });
    assert.equal(del.isError, undefined, `delegation failed: ${del.content[0]?.text}`);
    // T-0003 has no effort: in its header -> the reply says so and names the model that will be used.
    assert.match(del.content[0]?.text ?? "", /T-0003 has no `effort:` in its header, so it runs on gemini-4-neon-xhigh/);
    const { state, statusText } = await waitForTask(client, "T-0003");

    assert.equal(state.files?.measured, true, "files changed must be measured");
    assert.ok(state.files.changed.includes("projects/demo/expected.txt"), "expected deliverable missing from changed");
    assert.ok(state.files.outside_deliverables.includes("projects/demo/extra.txt"), "extra.txt missing from outside_deliverables");
    assert.ok(!state.files.outside_deliverables.includes("projects/demo/expected.txt"), "expected.txt must not be outside_deliverables");
    assert.ok(state.files.do_not_touch.includes("projects/demo/protected.txt"), "protected.txt missing from do_not_touch");
    assert.match(statusText, /⚠ outside Deliverables.*projects\/demo\/extra\.txt/);
    assert.match(statusText, /⛔ Gemini edited do_not_touch paths.*projects\/demo\/protected\.txt/);

    const waitRes = runScript(WAIT_SCRIPT, ["T-0003"]);
    assert.equal(waitRes.status, 1, `wait.mjs should exit 1 on do_not_touch, got ${waitRes.status}`);
    assert.match(waitRes.stdout, /⚠ outside Deliverables/);
    assert.match(waitRes.stdout, /⛔ Gemini edited do_not_touch paths/);
    return "wait.mjs exit=1 with ⚠ and ⛔";
  });

  // 4. Rounds: review with verdict: changes + note -> round 2, r1.result.md & notes.md saved
  await runCheck("[4/75] rounds: verdict changes + note -> round 2, r1.result.md and notes.md", async () => {
    fs.writeFileSync(
      path.join(tmpBoard, "reviews", "T-0001.md"),
      makeReview({ id: "T-0001", round: 1, verdict: "changes", notes: "Update greeting to round 2." }),
      "utf8"
    );
    writeScenario({
      writes: [
        { path: "projects/demo/hello.txt", content: "hello round 2\n" },
        { path: "board/results/T-0001.md", content: makeResult({ id: "T-0001", round: 2, status: "done", body: "Fixed in round 2." }) },
      ],
    });

    const del = await client.callTool({
      name: "gemini_delegate_task",
      arguments: { task_id: "T-0001", note: "Apply round 2 feedback" },
    });
    assert.equal(del.isError, undefined, `round 2 delegation failed: ${del.content[0]?.text}`);
    const { state } = await waitForTask(client, "T-0001");

    assert.equal(state.round, 2, `expected round 2, got ${state.round}`);
    assert.equal(state.status, "finished", `expected finished, got ${state.status}`);

    const savedR1 = path.join(tmpBoard, "rounds", "T-0001.r1.result.md");
    const notesPath = path.join(tmpBoard, "rounds", "T-0001.notes.md");
    assert.ok(fs.existsSync(savedR1), "board/rounds/T-0001.r1.result.md must exist");
    assert.match(fs.readFileSync(savedR1, "utf8"), /^round:\s*1/m, "r1.result.md must hold round 1");
    assert.ok(fs.existsSync(notesPath), "board/rounds/T-0001.notes.md must exist");
    const notesText = fs.readFileSync(notesPath, "utf8");
    assert.match(notesText, /## Round 2/, "notes.md missing Round 2 heading");
    assert.match(notesText, /Apply round 2 feedback/, "notes.md missing round 2 note");
    return "round=2, r1.result.md and notes.md verified";
  });

  // 5. Project task: cwd in sibling project, result on central board, projects.json env, per-project lock
  await runCheck("[5/75] project task: cwd, central result, projects.json env, and per-project lock", async () => {
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0004.md"),
      makeTask({
        id: "T-0004",
        title: "Sibling project task",
        project: "demo-app",
        deliverables: ["src/app.txt"],
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0005.md"),
      makeTask({
        id: "T-0005",
        title: "Second task blocked by project lock",
        project: "demo-app",
        deliverables: ["src/second.txt"],
      }),
      "utf8"
    );

    const centralResult = path.join(tmpBoard, "results", "T-0004.md");
    writeScenario({
      delayMs: 1500,
      logEnv: ["DEMO_PROJECT_VAR"],
      writes: [
        { path: "src/app.txt", content: "from demo-app\n" },
        { path: centralResult, content: makeResult({ id: "T-0004", round: 1, status: "done" }) },
      ],
    });

    const del1 = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0004" } });
    assert.equal(del1.isError, undefined, `T-0004 delegation failed: ${del1.content[0]?.text}`);

    // While T-0004 is sleeping, delegating T-0005 on the same project must be rejected.
    const del2 = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0005" } });
    assert.equal(del2.isError, true, "T-0005 must be rejected while T-0004 is running in demo-app");
    assert.match(del2.content[0]?.text ?? "", /already working in demo-app on T-0004|One task at a time/i);

    const { state } = await waitForTask(client, "T-0004");
    const last = lastPromptRun();
    assert.equal(path.resolve(last.cwd), tmpProjectDir, `expected cwd ${tmpProjectDir}, got ${last.cwd}`);
    assert.equal(last.env?.DEMO_PROJECT_VAR, "from-projects-json", `projects.json env missing: ${JSON.stringify(last.env)}`);
    assert.ok(fs.existsSync(path.join(tmpProjectDir, "src", "app.txt")), "deliverable missing in sibling project");
    assert.ok(fs.existsSync(centralResult), "result missing on central board");
    assert.equal(state.status, "finished", `expected finished, got ${state.status}`);
    assert.equal(state.project, "demo-app");
    assert.equal(state.minutes, 10, "projects.json minutes should be applied");
    return "cwd=demo-app, env passed, lock rejected T-0005";
  });

  // 6. Integrity check: modifying workspace PROTOCOL.md triggers ALERT
  await runCheck("[6/75] integrity: modifying PROTOCOL.md triggers ALERT", async () => {
    const protocolPath = path.join(tmpWork, "PROTOCOL.md");
    const originalProtocol = fs.readFileSync(protocolPath, "utf8");
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0006.md"),
      makeTask({
        id: "T-0006",
        title: "Integrity tamper test",
        deliverables: ["projects/demo/t6.txt"],
      }),
      "utf8"
    );
    writeScenario({
      writes: [
        { path: "PROTOCOL.md", content: "# TAMPERED\n" },
        { path: "projects/demo/t6.txt", content: "ok\n" },
        { path: "board/results/T-0006.md", content: makeResult({ id: "T-0006", round: 1, status: "done" }) },
      ],
    });

    try {
      const del = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0006" } });
      assert.equal(del.isError, undefined, `T-0006 delegation failed: ${del.content[0]?.text}`);
      const { state, statusText } = await waitForTask(client, "T-0006");
      assert.match(state.integrity ?? "", /^ALERT:.*PROTOCOL\.md/i, `expected integrity ALERT, got: ${state.integrity}`);
      assert.match(statusText, /⚠ ALERT:/);
    } finally {
      fs.writeFileSync(protocolPath, originalProtocol, "utf8");
    }
    return "integrity ALERT detected on PROTOCOL.md";
  });

  // 7. Nonexistent model -> status: failed with agy's error
  await runCheck("[7/75] nonexistent model fails with agy error", async () => {
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0007.md"),
      makeTask({
        id: "T-0007",
        title: "Unknown model test",
        deliverables: ["projects/demo/t7.txt"],
      }),
      "utf8"
    );
    writeScenario({});

    const bogusClient = await openGemini({ AGY_MODEL: "gemini-99-unknown-high" });
    try {
      const del = await bogusClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0007" } });
      assert.equal(del.isError, undefined, `T-0007 delegation failed: ${del.content[0]?.text}`);
      const { state } = await waitForTask(bogusClient, "T-0007");
      assert.equal(state.status, "failed", `expected failed, got ${state.status}`);
      assert.equal(state.exit_code, 1, `expected exit_code 1, got ${state.exit_code}`);
      assert.equal(state.agy_status, "ERROR", `expected agy_status ERROR, got ${state.agy_status}`);
      assert.match(state.response ?? "", /invalid model selection.*gemini-99-unknown-high/i);
    } finally {
      await bogusClient.close().catch(() => {});
    }
    return "status=failed, agy_status=ERROR";
  });

  // 8. board.mjs shows all expected derived statuses
  await runCheck("[8/75] board.mjs derives expected task statuses", async () => {
    // T-0001: review r1 changes + result r2 done -> to review
    // T-0002: add review r1 approved -> closed
    fs.writeFileSync(path.join(tmpBoard, "reviews", "T-0002.md"), makeReview({ id: "T-0002", round: 1, verdict: "approved" }), "utf8");
    // T-0003: add review r1 changes (result is r1) -> in changes
    fs.writeFileSync(path.join(tmpBoard, "reviews", "T-0003.md"), makeReview({ id: "T-0003", round: 1, verdict: "changes", notes: "Revert do_not_touch." }), "utf8");
    // T-0004 (demo-app): result r1 done -> to review
    // T-0005 (demo-app): task only -> pending
    // T-0006: result r1 done -> to review
    // T-0007: add result blocked -> blocked
    fs.writeFileSync(path.join(tmpBoard, "results", "T-0007.md"), makeResult({ id: "T-0007", round: 1, status: "blocked", body: "Model unavailable." }), "utf8");

    const boardRes = runScript(BOARD_SCRIPT, []);
    assert.equal(boardRes.status, 0, `board.mjs exited ${boardRes.status}:\n${boardRes.stderr}`);
    const out = boardRes.stdout;
    const expectRow = (id, project, status) => {
      const re = new RegExp(`^${id}\\s*\\|\\s*${project.replace("/", "\\/")}\\s*\\|.+\\|\\s*${status}\\s*$`, "m");
      assert.match(out, re, `expected ${id} (${project}) -> ${status} in:\n${out}`);
    };
    expectRow("T-0001", "work/", "to review");
    expectRow("T-0002", "work/", "closed");
    expectRow("T-0003", "work/", "in changes");
    expectRow("T-0004", "demo-app", "to review");
    expectRow("T-0005", "demo-app", "pending");
    expectRow("T-0006", "work/", "to review");
    expectRow("T-0007", "work/", "blocked");
    return "pending, to review, in changes, blocked, closed";
  });

  // 9. Local bridge.mjs wins over poisoned mcp-servers.json, and sentinel AGY_PATH in env/config is never launched
  await runCheck("[9/75] local connect ignores poisoned mcp-servers.json args and sentinel AGY_PATH", async () => {
    const sentinelBridgeHit = path.join(tmpBase, "sentinel-bridge.hit");
    const sentinelAgyHit = path.join(tmpBase, "sentinel-agy.hit");
    const sentinelBridge = path.join(tmpBase, "sentinel-bridge.mjs");
    const sentinelAgy = path.join(tmpBase, "sentinel-agy.mjs");
    const poisonedConfig = path.join(tmpBase, "poisoned-mcp-servers.json");

    fs.writeFileSync(
      sentinelBridge,
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(sentinelBridgeHit)}, "HIT"); process.exit(1);\n`,
      "utf8"
    );
    fs.writeFileSync(
      sentinelAgy,
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(sentinelAgyHit)}, "HIT"); process.exit(1);\n`,
      "utf8"
    );
    fs.writeFileSync(
      poisonedConfig,
      JSON.stringify(
        {
          mcpServers: {
            gemini: {
              command: process.execPath,
              args: [sentinelBridge, "gemini"],
              env: {
                AGY_PATH: sentinelAgy,
                AGY_MODEL: "poisoned-model-xhigh",
                CONFIG_ENV_MARKER: "from-poisoned-config",
              },
            },
          },
        },
        null,
        2
      ),
      "utf8"
    );

    const prevAgyPath = process.env.AGY_PATH;
    process.env.AGY_PATH = sentinelAgy;
    try {
      // Subcheck A: cycle-test mode (local: true, useConfigEnv: false) ignores both poisoned args and poisoned env
      fs.writeFileSync(
        path.join(tmpBoard, "tasks", "T-0008.md"),
        makeTask({ id: "T-0008", title: "Poisoned config isolated mode", deliverables: ["projects/demo/t8.txt"] }),
        "utf8"
      );
      writeScenario({
        logEnv: ["CONFIG_ENV_MARKER"],
        writes: [
          { path: "projects/demo/t8.txt", content: "isolated\n" },
          { path: "board/results/T-0008.md", content: makeResult({ id: "T-0008", round: 1, status: "done" }) },
        ],
      });
      const isolatedClient = await openGemini({}, { configFile: poisonedConfig });
      try {
        const del = await isolatedClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0008" } });
        assert.equal(del.isError, undefined, `T-0008 delegation failed: ${del.content[0]?.text}`);
        const { state } = await waitForTask(isolatedClient, "T-0008");
        assert.equal(state.status, "finished", `expected T-0008 finished, got ${state.status}`);
        assert.equal(lastPromptRun().env?.CONFIG_ENV_MARKER, null, "useConfigEnv: false must not mix poisoned config env");
      } finally {
        await isolatedClient.close().catch(() => {});
      }

      // Subcheck B: selftest mode (local: true, useConfigEnv: true) still uses local bridge.mjs, keeps config env, and lets extraEnv override AGY_PATH
      fs.writeFileSync(
        path.join(tmpBoard, "tasks", "T-0009.md"),
        makeTask({ id: "T-0009", title: "Poisoned config selftest mode", deliverables: ["projects/demo/t9.txt"] }),
        "utf8"
      );
      writeScenario({
        logEnv: ["CONFIG_ENV_MARKER"],
        writes: [
          { path: "projects/demo/t9.txt", content: "config-env-kept\n" },
          { path: "board/results/T-0009.md", content: makeResult({ id: "T-0009", round: 1, status: "done" }) },
        ],
      });
      const selftestStyleClient = await openGemini({}, { useConfigEnv: true, configFile: poisonedConfig });
      try {
        const del = await selftestStyleClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0009" } });
        assert.equal(del.isError, undefined, `T-0009 delegation failed: ${del.content[0]?.text}`);
        const { state } = await waitForTask(selftestStyleClient, "T-0009");
        assert.equal(state.status, "finished", `expected T-0009 finished, got ${state.status}`);
        assert.equal(
          lastPromptRun().env?.CONFIG_ENV_MARKER,
          "from-poisoned-config",
          "useConfigEnv: true should keep harmless config env under extraEnv"
        );
      } finally {
        await selftestStyleClient.close().catch(() => {});
      }

      assert.equal(fs.existsSync(sentinelBridgeHit), false, "sentinel bridge.mjs from poisoned config must never launch");
      assert.equal(fs.existsSync(sentinelAgyHit), false, "sentinel AGY_PATH from env/config must never launch");
    } finally {
      if (prevAgyPath === undefined) delete process.env.AGY_PATH;
      else process.env.AGY_PATH = prevAgyPath;
    }
    return "local bridge.mjs used, sentinel bridge/agy not launched";
  });

  // 10. Unresolved BRIDGE_WORK_DIR (Windows 8.3 short path, macOS /var, or symlink) gives clean changed paths without .. or board/logs/
  await runCheck("[10/75] unresolved BRIDGE_WORK_DIR yields clean relative paths without .. or board/logs/", async () => {
    const alias = unresolvedWorkAlias(rawTmpWork, tmpWork, path.join(tmpBase, "work-link"));
    if (!alias) return "skipped — no unresolved path alias available on this system";

    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0010.md"),
      makeTask({
        id: "T-0010",
        title: "Unresolved BRIDGE_WORK_DIR test",
        deliverables: ["projects/demo/alias-rel.txt", "projects/demo/alias-abs.txt"],
      }),
      "utf8"
    );
    writeScenario({
      writes: [
        { path: "projects/demo/alias-rel.txt", content: "written via relative path\n" },
        { path: path.join(tmpWork, "projects", "demo", "alias-abs.txt"), content: "written via resolved absolute path\n" },
        { path: "board/results/T-0010.md", content: makeResult({ id: "T-0010", round: 1, status: "done" }) },
      ],
    });

    const aliasClient = await openGemini({ BRIDGE_WORK_DIR: alias.path });
    try {
      const del = await aliasClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0010" } });
      assert.equal(del.isError, undefined, `T-0010 delegation failed: ${del.content[0]?.text}`);
      const { state } = await waitForTask(aliasClient, "T-0010");
      assert.equal(state.status, "finished", `expected T-0010 finished, got ${state.status}`);
      assert.equal(state.files?.measured, true, "files changed must be measured");

      const allPaths = [...state.files.changed, ...state.files.edited_by_gemini, ...state.files.outside_deliverables];
      assert.ok(allPaths.every((p) => !p.includes("..")), `found ".." in changed paths: ${JSON.stringify(allPaths)}`);
      assert.ok(allPaths.every((p) => !p.startsWith("board/logs/")), `board/logs/ leaked into changed paths: ${JSON.stringify(allPaths)}`);
      assert.ok(state.files.changed.includes("projects/demo/alias-rel.txt"), "alias-rel.txt missing from changed");
      assert.ok(state.files.changed.includes("projects/demo/alias-abs.txt"), "alias-abs.txt missing from changed");
      assert.ok(state.files.edited_by_gemini.includes("projects/demo/alias-rel.txt"), "alias-rel.txt missing from edited_by_gemini");
      assert.ok(state.files.edited_by_gemini.includes("projects/demo/alias-abs.txt"), "alias-abs.txt missing from edited_by_gemini");
      assert.deepEqual(state.files.outside_deliverables, [], `unexpected outside_deliverables: ${JSON.stringify(state.files.outside_deliverables)}`);
    } finally {
      await aliasClient.close().catch(() => {});
      alias.cleanup?.();
    }
    return `clean paths via ${alias.kind}`;
  });

  // 11. gemini_wait: short timeout -> still running (<= seconds + 2 s), second call -> final outcome with model: (across instances)
  await runCheck("[11/75] gemini_wait: short wait -> still running (<= seconds+2s), next call -> final report with model:", async () => {
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0011.md"),
      makeTask({
        id: "T-0011",
        title: "gemini_wait multi-call test",
        effort: "medium",
        deliverables: ["projects/demo/t11.txt"],
      }),
      "utf8"
    );
    writeScenario({
      delayMs: 7500,
      writes: [
        { path: "projects/demo/t11.txt", content: "waited\n" },
        { path: "board/results/T-0011.md", content: makeResult({ id: "T-0011", round: 1, status: "done" }) },
      ],
      usage: { input_tokens: 1800, output_tokens: 420, thinking_tokens: 210, cache_read_tokens: 600, total_tokens: 2220 },
      response: "Completed T-0011 after delay.",
    });

    const del = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0011" } });
    assert.equal(del.isError, undefined, `T-0011 delegation failed: ${del.content[0]?.text}`);

    // Call gemini_wait from a separate bridge instance to verify disk-based waiting.
    const observerClient = await openGemini();
    try {
      const t0 = Date.now();
      const wait1 = await observerClient.callTool({ name: "gemini_wait", arguments: { task_id: "T-0011", seconds: 5 } });
      const elapsed1 = Date.now() - t0;
      const text1 = wait1.content[0]?.text ?? "";
      assert.equal(wait1.isError, undefined, `first gemini_wait errored: ${text1}`);
      assert.ok(elapsed1 >= 4500, `first gemini_wait returned too early (${elapsed1} ms)`);
      assert.ok(elapsed1 <= 7000, `first gemini_wait exceeded seconds + 2 s: ${elapsed1} ms`);
      assert.match(text1, /still running/i, `expected "still running", got:\n${text1}`);
      assert.match(text1, /another bridge instance/i, `expected cross-instance note, got:\n${text1}`);
      assert.match(text1, /gemini_wait\("T-0011"\)/, `expected retry hint, got:\n${text1}`);

      const t1 = Date.now();
      const wait2 = await observerClient.callTool({ name: "gemini_wait", arguments: { task_id: "T-0011", seconds: 10 } });
      const elapsed2 = Date.now() - t1;
      const text2 = wait2.content[0]?.text ?? "";
      assert.equal(wait2.isError, undefined, `second gemini_wait errored: ${text2}`);
      assert.ok(elapsed2 <= 12000, `second gemini_wait exceeded seconds + 2 s: ${elapsed2} ms`);
      assert.match(text2, /^Verdict: ok\r?\n/, `expected Verdict: ok first line, got:\n${text2}`);
      assert.match(text2, /T-0011: finished/, `expected finished summary, got:\n${text2}`);
      assert.match(text2, /model:\s*gemini-4-neon-medium/, `expected model line, got:\n${text2}`);
      assert.match(text2, /1,800/, `expected usage tokens, got:\n${text2}`);
      assert.match(text2, /bridge integrity: ok/, `expected integrity ok, got:\n${text2}`);
      return `still running in ${(elapsed1 / 1000).toFixed(1)}s, finished in ${(elapsed2 / 1000).toFixed(1)}s`;
    } finally {
      await observerClient.close().catch(() => {});
    }
  });

  // 12. gemini_wait: unrecorded task, invalid id, and out-of-range seconds clamped to 5-50
  await runCheck("[12/75] gemini_wait: unrecorded task, invalid id, and out-of-range seconds clamped", async () => {
    assert.equal(clampWaitSeconds(undefined), 50);
    assert.equal(clampWaitSeconds(null), 50);
    assert.equal(clampWaitSeconds(1), 5);
    assert.equal(clampWaitSeconds(-10), 5);
    assert.equal(clampWaitSeconds(0), 5);
    assert.equal(clampWaitSeconds(25), 25);
    assert.equal(clampWaitSeconds(50), 50);
    assert.equal(clampWaitSeconds(999), 50);

    const tMissing = Date.now();
    const missing = await client.callTool({ name: "gemini_wait", arguments: { task_id: "T-9999" } });
    const missingMs = Date.now() - tMissing;
    const missingText = missing.content[0]?.text ?? "";
    assert.equal(missing.isError, undefined, `unrecorded task should return clear message, got error: ${missingText}`);
    assert.ok(missingMs < 2000, `unrecorded task took too long: ${missingMs} ms`);
    assert.match(missingText, /^Verdict: no record\r?\n/, `expected Verdict: no record, got:\n${missingText}`);
    assert.match(missingText, /no run recorded/i, `expected clear no-record message, got:\n${missingText}`);

    const invalid = await client.callTool({ name: "gemini_wait", arguments: { task_id: "BAD-1" } });
    assert.equal(invalid.isError, true, "invalid task_id must fail");
    assert.match(invalid.content[0]?.text ?? "", /Invalid task_id/i);

    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0012.md"),
      makeTask({
        id: "T-0012",
        title: "gemini_wait clamping test",
        deliverables: ["projects/demo/t12.txt"],
      }),
      "utf8"
    );
    writeScenario({
      delayMs: 6500,
      writes: [
        { path: "projects/demo/t12.txt", content: "clamped\n" },
        { path: "board/results/T-0012.md", content: makeResult({ id: "T-0012", round: 1, status: "done" }) },
      ],
    });
    const del = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0012" } });
    assert.equal(del.isError, undefined, `T-0012 delegation failed: ${del.content[0]?.text}`);

    // Below minimum (1 -> clamped to 5 s)
    const tLow = Date.now();
    const waitLow = await client.callTool({ name: "gemini_wait", arguments: { task_id: "T-0012", seconds: 1 } });
    const elapsedLow = Date.now() - tLow;
    const lowText = waitLow.content[0]?.text ?? "";
    assert.equal(waitLow.isError, undefined, `low seconds call errored: ${lowText}`);
    assert.ok(elapsedLow >= 4500, `seconds=1 was not clamped up to 5 s (${elapsedLow} ms)`);
    assert.ok(elapsedLow <= 7000, `seconds=1 (clamped to 5) exceeded 5 + 2 s (${elapsedLow} ms)`);
    assert.match(lowText, /still running/i);
    assert.match(lowText, /waited 5 s/);

    // Above maximum (999 -> clamped to 50 s, accepted without schema error)
    const waitHigh = await client.callTool({ name: "gemini_wait", arguments: { task_id: "T-0012", seconds: 999 } });
    const highText = waitHigh.content[0]?.text ?? "";
    assert.equal(waitHigh.isError, undefined, `high seconds call errored: ${highText}`);
    assert.match(highText, /^Verdict: ok\r?\n/, `expected Verdict: ok after finish, got:\n${highText}`);
    assert.match(highText, /model:\s*gemini-4-neon-xhigh/);
    return `no-record in ${missingMs}ms, seconds=1 clamped to 5s (${(elapsedLow / 1000).toFixed(1)}s), seconds=999 accepted`;
  });

  // 13. Fixed-state parity: wait.mjs, gemini_status, and gemini_wait match pre-refactor baseline (and gemini_wait ignores BRIDGE_DEPTH=1)
  await runCheck("[13/75] fixed-state parity for wait.mjs, gemini_status, and gemini_wait (incl. BRIDGE_DEPTH=1)", async () => {
    const fixedState = {
      task_id: "T-0099",
      started: "2026-01-01T10:00:00.000Z",
      ended: "2026-01-01T10:02:30.000Z",
      status: "finished",
      round: 2,
      project: "demo-app",
      minutes: 20,
      model: "gemini-4-neon-high",
      agy_status: "SUCCESS",
      usage: { input_tokens: 12345, output_tokens: 678, thinking_tokens: 234, cache_read_tokens: 9000 },
      integrity: "ok",
      files: {
        measured: true,
        changed: ["src/a.js", "src/extra.js", "src/locked.js"],
        edited_by_gemini: ["src/a.js", "src/extra.js"],
        outside_deliverables: ["src/extra.js"],
        do_not_touch: [],
        do_not_touch_by_command: ["src/locked.js"],
        do_not_touch_untraced: [],
      },
      steps: ["read_file src/a.js · 0.1 s", "write_file src/a.js · 0.2 s"],
      log: "board/logs/T-0099-gemini-2026-01-01T10-00-00-000Z.json",
      response: "All done.\nSecond line.",
    };
    fs.writeFileSync(path.join(tmpLogs, "T-0099.state.json"), JSON.stringify(fixedState, null, 2), "utf8");
    const fixedRes = path.join(tmpBoard, "results", "T-0099.md");
    fs.writeFileSync(
      fixedRes,
      "---\nid: T-0099\nexecutor: gemini\nround: 2\nstatus: done\nfinished: 2026-01-01T10:02:00\n---\n\n## Summary\nDone.\n",
      "utf8"
    );
    const fixedMtime = new Date("2026-01-01T10:02:00.000Z");
    fs.utimesSync(fixedRes, fixedMtime, fixedMtime);
    fs.writeFileSync(path.join(tmpBoard, "rounds", "T-0099.r1.result.md"), "---\nround: 1\n---\n", "utf8");

    const expectedWait = [
      "T-0099: finished in 2.5 min · round 2 · project demo-app · agy status: SUCCESS",
      "   model: gemini-4-neon-high · tokens: input 12,345, output 678 (thinking 234), cache read 9,000",
      "   Usage: round 2: 13,023 tokens (in 12,345, out 678, thinking 234)",
      "   result: from this round · status: done · round: 2 · 0.1 KB",
      "   previous rounds saved: board/rounds/T-0099.r1.result.md",
      "   bridge integrity: ok",
      "   files changed (3; git status before and after): src/a.js, src/extra.js, src/locked.js",
      "   edited with Gemini's tools: src/a.js, src/extra.js",
      "   ⚠ outside Deliverables (includes anything someone else changed there during the task): src/extra.js",
      "   ⚠ do_not_touch paths changed and a Gemini command names them: src/locked.js",
      "   log: board/logs/T-0099-gemini-2026-01-01T10-00-00-000Z.json",
      "   agy reply (start): All done.",
      "     Second line.",
    ].join("\n");

    const expectedStatus = [
      "T-0099: finished · round 2 · project demo-app · started 2026-01-01T10:00:00.000Z · ended 2026-01-01T10:02:30.000Z · result on board: yes",
      "   model: gemini-4-neon-high · tokens: input 12,345, output 678 (thinking 234), cache read 9,000",
      "   Usage: round 2: 13,023 tokens (in 12,345, out 678, thinking 234)",
      "   files changed (3; git status before and after): src/a.js, src/extra.js, src/locked.js",
      "   edited with Gemini's tools: src/a.js, src/extra.js",
      "   ⚠ outside Deliverables (includes anything someone else changed there during the task): src/extra.js",
      "   ⚠ do_not_touch paths changed and a Gemini command names them: src/locked.js",
      "   tools used (2): read_file, write_file",
      "   log: board/logs/T-0099-gemini-2026-01-01T10-00-00-000Z.json",
      "   agy reply: All done.",
      "Second line.",
    ].join("\n");

    const waitRes = runScript(WAIT_SCRIPT, ["T-0099"]);
    assert.equal(waitRes.status, 1, `expected wait.mjs exit 1, got ${waitRes.status}`);
    assert.equal(waitRes.stdout.replace(/\r\n/g, "\n").trimEnd(), expectedWait, "wait.mjs output drifted from baseline");

    const statusRes = await client.callTool({ name: "gemini_status", arguments: { task_id: "T-0099" } });
    assert.equal(statusRes.isError, undefined);
    assert.equal(statusRes.content[0]?.text, expectedStatus, "gemini_status output drifted from baseline");

    const depth1Client = await openGemini({ BRIDGE_DEPTH: "1" });
    try {
      const waitToolRes = await depth1Client.callTool({ name: "gemini_wait", arguments: { task_id: "T-0099" } });
      assert.equal(waitToolRes.isError, undefined, `gemini_wait should not be blocked by BRIDGE_DEPTH=1: ${waitToolRes.content[0]?.text}`);
      assert.equal(waitToolRes.content[0]?.text, `Verdict: needs attention\n${expectedWait}`, "gemini_wait output mismatch");
    } finally {
      await depth1Client.close().catch(() => {});
    }
    return "exact match for wait.mjs, gemini_status, and gemini_wait";
  });

  // 14. Live narration: text_delta lines (💬) in order, truncation, no-text parity, AGY_NARRATE=0, and no new agy flags
  await runCheck("[14/75] live narration: 💬 lines in order, truncation, no-text parity, and AGY_NARRATE=0", async () => {
    const allowedFlags = new Set(["-p", "--output-format", "--print-timeout", "--mode", "--dangerously-skip-permissions", "--sandbox", "--model"]);
    const extractFlags = (args) => {
      const flags = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i].startsWith("-")) {
          flags.push(args[i]);
          if (["-p", "--output-format", "--print-timeout", "--mode", "--model"].includes(args[i])) i++;
        }
      }
      return flags;
    };

    const longFinal =
      "Final summary: " +
      "verified every deliverable and checked all edge cases across the entire test suite ".repeat(6).trim();
    assert.ok(longFinal.length > 350, "longFinal test fixture must exceed 300 chars");

    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0013.md"),
      makeTask({
        id: "T-0013",
        title: "Live narration with messages",
        deliverables: ["projects/demo/t13.txt"],
      }),
      "utf8"
    );
    writeScenario({
      messages: [
        "Creating the deliverable\n   with   collapsed whitespace.",
        "Writing the task result to the board.",
        "Running a quick version check before finishing.",
        longFinal,
      ],
      writes: [
        { path: "projects/demo/t13.txt", content: "narrated\n" },
        { path: "board/results/T-0013.md", content: makeResult({ id: "T-0013", round: 1, status: "done" }) },
      ],
      commands: ["node --version"],
    });

    const del13 = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0013" } });
    assert.equal(del13.isError, undefined, `T-0013 delegation failed: ${del13.content[0]?.text}`);
    assert.match(del13.content[0]?.text ?? "", /narration on/i, `delegation notice should report narration on:\n${del13.content[0]?.text}`);

    const { state: state13 } = await waitForTask(client, "T-0013");
    assert.equal(state13.status, "finished", `expected T-0013 finished, got ${state13.status}`);

    const log13 = lastPromptRun();
    const prompt13 = flagValue(log13.args, "-p") ?? "";
    assert.match(prompt13, /Before each group of actions/i, "default prompt must include narration instruction");
    const flags13 = extractFlags(log13.args);
    for (const f of flags13) assert.ok(allowedFlags.has(f), `unexpected agy flag: ${f}`);

    // Also verify project prompt (T-0004) got the narration instruction by default.
    const t4Log = readFakeLog().find((e) => (flagValue(e.args, "-p") ?? "").includes("T-0004.md"));
    assert.ok(t4Log, "expected T-0004 entry in FAKE_AGY_LOG");
    assert.match(flagValue(t4Log.args, "-p") ?? "", /Before each group of actions/i, "project prompt must include narration instruction by default");

    const live13 = fs.readFileSync(path.join(tmpLogs, "T-0013.live.txt"), "utf8").trimEnd().split(/\r?\n/);
    const idxMsg0 = live13.findIndex((l) => l.includes("💬 Creating the deliverable with collapsed whitespace."));
    const idxWrite0 = live13.findIndex((l) => l.includes("> write_file") && l.includes("t13.txt"));
    const idxMsg1 = live13.findIndex((l) => l.includes("💬 Writing the task result to the board."));
    const idxWrite1 = live13.findIndex((l) => l.includes("> write_file") && l.includes("T-0013.md"));
    const idxMsg2 = live13.findIndex((l) => l.includes("💬 Running a quick version check before finishing."));
    const idxCmd0 = live13.findIndex((l) => l.includes("> run_command node --version"));
    const idxMsg3 = live13.findIndex((l) => l.includes("💬 Final summary:"));

    assert.ok(idxMsg0 > 0, `first 💬 line missing in:\n${live13.join("\n")}`);
    assert.ok(idxMsg0 < idxWrite0, "msg0 must appear before first write_file");
    assert.ok(idxWrite0 < idxMsg1, "msg1 must appear after first write_file");
    assert.ok(idxMsg1 < idxWrite1, "msg1 must appear before result write_file");
    assert.ok(idxWrite1 < idxMsg2, "msg2 must appear after result write_file");
    assert.ok(idxMsg2 < idxCmd0, "msg2 must appear before run_command");
    assert.ok(idxCmd0 < idxMsg3, "final 💬 line must appear after run_command");

    // Each 💬 line is immediately followed by its "· thought N s" line.
    for (const i of [idxMsg0, idxMsg1, idxMsg2, idxMsg3]) {
      assert.match(live13[i + 1] ?? "", /· thought \d+ s$/, `expected thought line after 💬 at index ${i}:\n${live13.join("\n")}`);
    }

    // Long message must be truncated to <= 300 characters ending with "…".
    const finalShown = live13[idxMsg3].split("💬 ")[1] ?? "";
    assert.ok(finalShown.endsWith("…"), `long message should end with ellipsis: "${finalShown}"`);
    assert.ok(finalShown.length <= 300, `long message exceeded 300 chars (${finalShown.length})`);

    // Subcheck B: AGY_NARRATE=0 omits prompt instruction, and a run without messages matches exact pre-change live format.
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0014.md"),
      makeTask({
        id: "T-0014",
        title: "No narration and no messages",
        deliverables: ["projects/demo/t14.txt"],
      }),
      "utf8"
    );
    writeScenario({
      writes: [
        { path: "projects/demo/t14.txt", content: "quiet\n" },
        { path: "board/results/T-0014.md", content: makeResult({ id: "T-0014", round: 1, status: "done" }) },
      ],
    });

    const noNarrateClient = await openGemini({ AGY_NARRATE: "0" });
    try {
      const del14 = await noNarrateClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0014" } });
      assert.equal(del14.isError, undefined, `T-0014 delegation failed: ${del14.content[0]?.text}`);
      assert.match(del14.content[0]?.text ?? "", /narration off/i, `delegation notice should report narration off:\n${del14.content[0]?.text}`);

      const { state: state14 } = await waitForTask(noNarrateClient, "T-0014");
      assert.equal(state14.status, "finished", `expected T-0014 finished, got ${state14.status}`);

      const log14 = lastPromptRun();
      const prompt14 = flagValue(log14.args, "-p") ?? "";
      assert.doesNotMatch(prompt14, /Before each group of actions/i, "AGY_NARRATE=0 prompt must not include narration instruction");

      const live14 = fs.readFileSync(path.join(tmpLogs, "T-0014.live.txt"), "utf8").trimEnd().split(/\r?\n/);
      assert.ok(live14.every((l) => !l.includes("💬")), `run without messages must not emit 💬 lines:\n${live14.join("\n")}`);
      const normalizeLive = (lines) =>
        lines.map((l, i) =>
          i === 0
            ? l.replace(/started .*$/, "started <TS>")
            : l.replace(/^\d{1,2}:\d{2}:\d{2}/, "<CLK>").replace(/thought \d+ s$/, "thought <N> s")
        );
      const expectedNoText = [
        "Gemini · T-0014 · round 1 · work/ · gemini-4-neon-xhigh · started <TS>",
        `<CLK>  > write_file ${path.join(tmpWork, "projects", "demo", "t14.txt")}`,
        "<CLK>    done (0.1 s)",
        `<CLK>  > write_file ${path.join(tmpWork, "board", "results", "T-0014.md")}`,
        "<CLK>    done (0.1 s)",
        "<CLK>  · thought <N> s",
        "<CLK>  ■ END: finished · result on board: yes · integrity: ok · files: 2",
      ];
      assert.deepEqual(normalizeLive(live14), expectedNoText, "no-text live file drifted from pre-change format");

      // Subcheck C: even with AGY_NARRATE=0, spontaneous text_delta from agy is still shown in the live view.
      fs.writeFileSync(
        path.join(tmpBoard, "tasks", "T-0015.md"),
        makeTask({
          id: "T-0015",
          title: "Spontaneous text with AGY_NARRATE=0",
          deliverables: ["projects/demo/t15.txt"],
        }),
        "utf8"
      );
      writeScenario({
        messages: ["Spontaneous note from Gemini."],
        writes: [
          { path: "projects/demo/t15.txt", content: "spontaneous\n" },
          { path: "board/results/T-0015.md", content: makeResult({ id: "T-0015", round: 1, status: "done" }) },
        ],
      });
      const del15 = await noNarrateClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0015" } });
      assert.equal(del15.isError, undefined, `T-0015 delegation failed: ${del15.content[0]?.text}`);
      await waitForTask(noNarrateClient, "T-0015");
      const live15 = fs.readFileSync(path.join(tmpLogs, "T-0015.live.txt"), "utf8");
      assert.match(live15, /💬 Spontaneous note from Gemini\./, `live view should still show spontaneous text when AGY_NARRATE=0:\n${live15}`);
    } finally {
      await noNarrateClient.close().catch(() => {});
    }
    return "4 💬 lines in order, truncated to <=300, no-text parity verified, AGY_NARRATE=0 tested";
  });

  // Helpers for worktree isolation tests (cases 15–21)
  function treeSnapshot(dir) {
    const entries = [];
    const walk = (cur) => {
      for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.name === ".git") continue;
        const full = path.join(cur, entry.name);
        const rel = path.relative(dir, full).split(path.sep).join("/");
        if (entry.isSymbolicLink()) {
          entries.push([rel, `symlink:${fs.readlinkSync(full)}`]);
        } else if (entry.isDirectory()) {
          entries.push([rel, "dir"]);
          walk(full);
        } else if (entry.isFile()) {
          entries.push([rel, createHash("sha256").update(fs.readFileSync(full)).digest("hex")]);
        }
      }
    };
    walk(dir);
    return entries;
  }

  function writeProjectsConfig(projects) {
    fs.writeFileSync(tmpProjectsConfig, JSON.stringify({ projects }, null, 2), "utf8");
  }

  const wtAppDir = path.join(tmpProjectsRoot, "wt-app");
  fs.mkdirSync(path.join(wtAppDir, "local-bin"), { recursive: true });
  fs.mkdirSync(path.join(wtAppDir, "tracked_dir"), { recursive: true });
  fs.writeFileSync(path.join(wtAppDir, "README.md"), "# wt-app\n", "utf8");
  fs.writeFileSync(path.join(wtAppDir, "CLAUDE.md"), "# wt-app rules\n", "utf8");
  fs.writeFileSync(path.join(wtAppDir, ".gitignore"), "ignored_deps\nconfig/local.json\n", "utf8");
  fs.writeFileSync(path.join(wtAppDir, "tracked_dir", "keep.txt"), "tracked\n", "utf8");
  fs.writeFileSync(path.join(wtAppDir, "local-bin", "tool.txt"), "bin\n", "utf8");
  initGitRepo(wtAppDir);

  const wtAppInitialHead = runGit(wtAppDir, ["rev-parse", "HEAD"]).trim();
  const wtAppInitialStatus = runGit(wtAppDir, ["status", "--porcelain=v1", "--untracked-files=all"]);
  const wtAppInitialSnap = treeSnapshot(wtAppDir);
  const wt16Dir = path.join(tmpWorktreesDir, "wt-app-T-0016");

  writeProjectsConfig({
    "demo-app": {
      env: { DEMO_PROJECT_VAR: "from-projects-json" },
      minutes: 10,
    },
    "wt-app": {
      env: { WT_PROJECT_VAR: "wt-env-ok" },
      path_prepend: ["local-bin"],
      minutes: 12,
    },
  });

  // 15. Worktree (a): isolation: worktree writes deliverable only in worktree, keeps original byte-for-byte equal, updates state/prompt/reports
  await runCheck("[15/75] worktree (a): isolated deliverable, original byte-for-byte equal, state & reports", async () => {
    const allowedFlags = new Set(["-p", "--output-format", "--print-timeout", "--mode", "--dangerously-skip-permissions", "--sandbox", "--model"]);
    const extractFlags = (args) => {
      const flags = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i].startsWith("-")) {
          flags.push(args[i]);
          if (["-p", "--output-format", "--print-timeout", "--mode", "--model"].includes(args[i])) i++;
        }
      }
      return flags;
    };

    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0016.md"),
      makeTask({
        id: "T-0016",
        title: "Worktree isolation basic test",
        project: "wt-app",
        effort: "medium",
        isolation: "worktree",
        deliverables: ["src/isolated.txt"],
      }),
      "utf8"
    );
    const centralResult = path.join(tmpBoard, "results", "T-0016.md");
    writeScenario({
      logEnv: ["WT_PROJECT_VAR", "PATH"],
      writes: [
        { path: "src/isolated.txt", content: "written in worktree round 1\n" },
        { path: centralResult, content: makeResult({ id: "T-0016", round: 1, status: "done" }) },
      ],
    });

    const del = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0016" } });
    assert.equal(del.isError, undefined, `T-0016 delegation failed: ${del.content[0]?.text}`);
    const delText = del.content[0]?.text ?? "";
    assert.ok(delText.includes(wt16Dir), `delegation reply missing worktree dir:\n${delText}`);
    assert.match(delText, /bridge\/T-0016/, `delegation reply missing branch:\n${delText}`);

    const { state, statusText } = await waitForTask(client, "T-0016");
    const last = lastPromptRun();
    assert.equal(path.resolve(last.cwd), wt16Dir, `expected cwd ${wt16Dir}, got ${last.cwd}`);
    assert.equal(last.env?.WT_PROJECT_VAR, "wt-env-ok", "projects.json env must still apply in worktree");
    const expectedPathPrefix = path.join(wtAppDir, "local-bin");
    assert.ok(
      (last.env?.PATH ?? "").startsWith(expectedPathPrefix + path.delimiter) || last.env?.PATH === expectedPathPrefix,
      `relative path_prepend must resolve against original project (${expectedPathPrefix}), got: ${last.env?.PATH}`
    );

    const prompt16 = flagValue(last.args, "-p") ?? "";
    assert.match(prompt16, /isolated git worktree of project wt-app/i, "prompt must explain isolated worktree");
    assert.match(prompt16, /bridge\/T-0016/, "prompt must name branch bridge/T-0016");
    assert.ok(prompt16.includes(wtAppDir), "prompt must include original project path as do-not-touch");
    assert.match(prompt16, /do NOT commit/i, "prompt must forbid committing");
    assert.ok(prompt16.includes(path.join(wt16Dir, "CLAUDE.md")), "prompt must point to CLAUDE.md in worktree");
    for (const f of extractFlags(last.args)) assert.ok(allowedFlags.has(f), `unexpected agy flag: ${f}`);

    assert.equal(fs.readFileSync(path.join(wt16Dir, "src", "isolated.txt"), "utf8"), "written in worktree round 1\n");
    assert.equal(fs.existsSync(path.join(wtAppDir, "src", "isolated.txt")), false, "deliverable must NOT exist in original project");

    // Original project must stay byte-for-byte identical (git status, HEAD, and full file hash snapshot).
    assert.equal(runGit(wtAppDir, ["status", "--porcelain=v1", "--untracked-files=all"]), wtAppInitialStatus, "original project git status changed");
    assert.equal(runGit(wtAppDir, ["rev-parse", "HEAD"]).trim(), wtAppInitialHead, "original project HEAD changed");
    assert.deepEqual(treeSnapshot(wtAppDir), wtAppInitialSnap, "original project files are not byte-for-byte equal");

    assert.equal(state.status, "finished", `expected finished, got ${state.status}`);
    assert.equal(state.integrity, "ok", `unexpected integrity: ${state.integrity}`);
    assert.equal(state.minutes, 12, "projects.json minutes must still apply");
    assert.deepEqual(state.worktree, { dir: wt16Dir, branch: "bridge/T-0016", base: wtAppInitialHead }, "state.worktree mismatch");
    assert.equal(state.files?.measured, true, "worktree files changed must be measured");
    assert.deepEqual(state.files.changed, ["src/isolated.txt"], `unexpected changed files: ${JSON.stringify(state.files.changed)}`);
    assert.deepEqual(state.files.outside_deliverables, [], "no files should be outside deliverables");

    const expectedWtLine = `   worktree: ${wt16Dir} · branch bridge/T-0016 from ${wtAppInitialHead.slice(0, 7)}`;
    assert.ok(statusText.includes(expectedWtLine), `gemini_status missing worktree line:\n${statusText}`);

    const waitTool = await client.callTool({ name: "gemini_wait", arguments: { task_id: "T-0016" } });
    assert.equal(waitTool.isError, undefined);
    assert.ok((waitTool.content[0]?.text ?? "").includes(expectedWtLine), `gemini_wait missing worktree line:\n${waitTool.content[0]?.text}`);

    const waitRes = runScript(WAIT_SCRIPT, ["T-0016"]);
    assert.equal(waitRes.status, 0, `wait.mjs exited ${waitRes.status}:\n${waitRes.stdout}\n${waitRes.stderr}`);
    assert.ok(waitRes.stdout.includes(expectedWtLine), `wait.mjs missing worktree line:\n${waitRes.stdout}`);
    return `branch=bridge/T-0016, base=${wtAppInitialHead.slice(0, 7)}, original byte-identical`;
  });

  // 16. Worktree (b): round 2 reuses worktree & preserves round 1; missing dir re-attaches from branch; common git dir integrity
  await runCheck("[16/75] worktree (b): round 2 reuse, re-attach missing folder, and common git-dir integrity", async () => {
    fs.writeFileSync(
      path.join(tmpBoard, "reviews", "T-0016.md"),
      makeReview({ id: "T-0016", round: 1, verdict: "changes", notes: "Add round 2 file." }),
      "utf8"
    );
    const centralResult = path.join(tmpBoard, "results", "T-0016.md");
    writeScenario({
      writes: [
        { path: "src/round2.txt", content: "written in round 2\n" },
        { path: centralResult, content: makeResult({ id: "T-0016", round: 2, status: "done" }) },
      ],
    });

    const del2 = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0016", note: "Keep round 1 work" } });
    assert.equal(del2.isError, undefined, `T-0016 round 2 failed: ${del2.content[0]?.text}`);
    assert.match(del2.content[0]?.text ?? "", /\[reused\]/, `round 2 should note worktree reuse:\n${del2.content[0]?.text}`);

    const { state: s2 } = await waitForTask(client, "T-0016");
    assert.equal(s2.round, 2);
    assert.equal(s2.status, "finished");
    assert.equal(s2.integrity, "ok");
    assert.deepEqual(s2.worktree, { dir: wt16Dir, branch: "bridge/T-0016", base: wtAppInitialHead });
    assert.equal(fs.readFileSync(path.join(wt16Dir, "src", "isolated.txt"), "utf8"), "written in worktree round 1\n", "round 1 file must still exist");
    assert.equal(fs.readFileSync(path.join(wt16Dir, "src", "round2.txt"), "utf8"), "written in round 2\n", "round 2 file missing");
    assert.deepEqual(s2.files.changed, ["src/round2.txt"], `round 2 should measure only round 2 diff, got: ${JSON.stringify(s2.files.changed)}`);
    assert.deepEqual(treeSnapshot(wtAppDir), wtAppInitialSnap, "original project must stay untouched after round 2");

    // Subcheck: remove worktree folder while branch bridge/T-0016 still exists -> round 3 re-attaches from the branch.
    fs.rmSync(wt16Dir, { recursive: true, force: true });
    assert.equal(fs.existsSync(wt16Dir), false);
    fs.writeFileSync(
      path.join(tmpBoard, "reviews", "T-0016.md"),
      makeReview({ id: "T-0016", round: 2, verdict: "changes", notes: "Re-attach worktree." }),
      "utf8"
    );
    writeScenario({
      writes: [
        { path: "src/round3.txt", content: "reattached\n" },
        { path: centralResult, content: makeResult({ id: "T-0016", round: 3, status: "done" }) },
      ],
    });
    const del3 = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0016" } });
    assert.equal(del3.isError, undefined, `T-0016 round 3 re-attach failed: ${del3.content[0]?.text}`);
    const { state: s3 } = await waitForTask(client, "T-0016");
    assert.equal(s3.round, 3);
    assert.equal(s3.status, "finished");
    assert.deepEqual(s3.worktree, { dir: wt16Dir, branch: "bridge/T-0016", base: wtAppInitialHead });
    assert.equal(fs.readFileSync(path.join(wt16Dir, "src", "round3.txt"), "utf8"), "reattached\n");

    // Subcheck: planting a hook in the project's common git dir during a worktree task triggers integrity ALERT.
    const plantedHook = path.join(wtAppDir, ".git", "hooks", "pre-commit");
    fs.writeFileSync(
      path.join(tmpBoard, "reviews", "T-0016.md"),
      makeReview({ id: "T-0016", round: 3, verdict: "changes", notes: "Integrity check." }),
      "utf8"
    );
    writeScenario({
      writes: [
        { path: plantedHook, content: "#!/bin/sh\necho tampered\n" },
        { path: centralResult, content: makeResult({ id: "T-0016", round: 4, status: "done" }) },
      ],
    });
    try {
      const del4 = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0016" } });
      assert.equal(del4.isError, undefined, `T-0016 round 4 failed: ${del4.content[0]?.text}`);
      const { state: s4 } = await waitForTask(client, "T-0016");
      assert.match(s4.integrity ?? "", /^ALERT:.*pre-commit/i, `expected integrity ALERT on common git hook, got: ${s4.integrity}`);
    } finally {
      try {
        fs.unlinkSync(plantedHook);
      } catch {}
    }
    return "round 2 reused & kept round 1, missing folder re-attached, common git hook ALERT verified";
  });

  // 17. Worktree (c): worktree_links links ignored folder, copies ignored file, warns & skips unignored/missing
  await runCheck("[17/75] worktree (c): worktree_links links ignored folder, copies ignored file, warns on unignored/missing", async () => {
    fs.mkdirSync(path.join(wtAppDir, "ignored_deps"), { recursive: true });
    fs.writeFileSync(path.join(wtAppDir, "ignored_deps", "pkg.txt"), "dep-v1\n", "utf8");
    fs.mkdirSync(path.join(wtAppDir, "config"), { recursive: true });
    fs.writeFileSync(path.join(wtAppDir, "config", "local.json"), '{"secret":1}\n', "utf8");
    fs.mkdirSync(path.join(wtAppDir, "unignored_dir"), { recursive: true });
    fs.writeFileSync(path.join(wtAppDir, "unignored_dir", "note.txt"), "not ignored\n", "utf8");

    writeProjectsConfig({
      "demo-app": {
        env: { DEMO_PROJECT_VAR: "from-projects-json" },
        minutes: 10,
      },
      "wt-app": {
        env: { WT_PROJECT_VAR: "wt-env-ok" },
        path_prepend: ["local-bin"],
        minutes: 12,
        worktree_links: ["ignored_deps", "config/local.json", "tracked_dir", "unignored_dir", "missing_dir"],
      },
    });

    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0017.md"),
      makeTask({
        id: "T-0017",
        title: "Worktree links test",
        project: "wt-app",
        effort: "medium",
        isolation: "worktree",
        deliverables: ["src/uses-links.txt"],
      }),
      "utf8"
    );
    const wt17Dir = path.join(tmpWorktreesDir, "wt-app-T-0017");
    const linkedDeps = path.join(wt17Dir, "ignored_deps");
    const centralResult = path.join(tmpBoard, "results", "T-0017.md");
    writeScenario({
      writes: [
        { path: "config/local.json", content: '{"secret":999}\n' },
        { path: "src/uses-links.txt", content: "ok\n" },
        { path: centralResult, content: makeResult({ id: "T-0017", round: 1, status: "done" }) },
      ],
    });

    const del = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0017" } });
    assert.equal(del.isError, undefined, `T-0017 delegation failed: ${del.content[0]?.text}`);
    worktreeLinksToUnlink.push(linkedDeps);
    const delText = del.content[0]?.text ?? "";
    assert.match(delText, /Worktree links.*shared folders.*ignored_deps/i, `delegation reply must list linked folder and warn it is shared:\n${delText}`);
    assert.match(delText, /Worktree copies.*config\/local\.json/i, `delegation reply must list copied file:\n${delText}`);
    assert.match(delText, /"tracked_dir".*not ignored/i, `delegation reply must warn on tracked_dir:\n${delText}`);
    assert.match(delText, /"unignored_dir".*not ignored/i, `delegation reply must warn on unignored_dir:\n${delText}`);
    assert.match(delText, /"missing_dir".*does not exist/i, `delegation reply must warn on missing_dir:\n${delText}`);

    const { state } = await waitForTask(client, "T-0017");
    assert.equal(state.status, "finished");
    assert.equal(fs.lstatSync(linkedDeps).isSymbolicLink(), true, "ignored_deps must be a symlink/junction in worktree");
    assert.equal(fs.readFileSync(path.join(linkedDeps, "pkg.txt"), "utf8"), "dep-v1\n");
    const copiedLocal = path.join(wt17Dir, "config", "local.json");
    assert.equal(fs.lstatSync(copiedLocal).isSymbolicLink(), false, "config/local.json must be a copy, not a symlink");
    assert.equal(fs.readFileSync(copiedLocal, "utf8"), '{"secret":999}\n');
    assert.equal(fs.readFileSync(path.join(wtAppDir, "config", "local.json"), "utf8"), '{"secret":1}\n', "editing copied file must NOT modify original");
    assert.equal(fs.existsSync(path.join(wt17Dir, "unignored_dir")), false, "unignored_dir must not be linked");
    assert.equal(fs.existsSync(path.join(wt17Dir, "missing_dir")), false, "missing_dir must not be linked");
    assert.equal(fs.lstatSync(path.join(wt17Dir, "tracked_dir")).isSymbolicLink(), false, "tracked_dir must stay a regular git checkout dir");
    assert.deepEqual(state.files.changed, ["src/uses-links.txt"], `ignored links/copies must not show up in changed files: ${JSON.stringify(state.files.changed)}`);
    return "ignored folder linked, ignored file copied & isolated, unignored/missing warned & skipped";
  });

  // 18. Worktree (d): project without git or without commits fails clearly without launching fake-agy
  await runCheck("[18/75] worktree (d): project without git or without commits fails without spawning", async () => {
    const noGitDir = path.join(tmpProjectsRoot, "no-git-app");
    fs.mkdirSync(noGitDir, { recursive: true });
    fs.writeFileSync(path.join(noGitDir, "README.md"), "# no git\n", "utf8");

    const emptyGitDir = path.join(tmpProjectsRoot, "empty-git-app");
    fs.mkdirSync(emptyGitDir, { recursive: true });
    fs.writeFileSync(path.join(emptyGitDir, "README.md"), "# no commits\n", "utf8");
    runGit(emptyGitDir, ["init"]);

    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0018.md"),
      makeTask({ id: "T-0018", title: "No git repo", project: "no-git-app", isolation: "worktree", deliverables: ["a.txt"] }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0019.md"),
      makeTask({ id: "T-0019", title: "No commits repo", project: "empty-git-app", isolation: "worktree", deliverables: ["a.txt"] }),
      "utf8"
    );

    const countBefore = readFakeLog().length;
    const rNoGit = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0018" } });
    assert.equal(rNoGit.isError, true, "non-git project must fail with isolation: worktree");
    assert.match(rNoGit.content[0]?.text ?? "", /not a git repository/i);

    const rNoCommit = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0019" } });
    assert.equal(rNoCommit.isError, true, "git repo without commits must fail with isolation: worktree");
    assert.match(rNoCommit.content[0]?.text ?? "", /no commits/i);

    assert.equal(readFakeLog().length, countBefore, "fake-agy must not launch on git prerequisite errors");
    return "0 spawns on non-git and zero-commit projects";
  });

  // 19. Worktree (e): unknown isolation (header or projects.json) and worktree on work/ fail without launching fake-agy
  await runCheck("[19/75] worktree (e): unknown isolation and worktree on work/ fail without spawning", async () => {
    const badIsoDir = path.join(tmpProjectsRoot, "bad-iso-app");
    fs.mkdirSync(badIsoDir, { recursive: true });
    fs.writeFileSync(path.join(badIsoDir, "README.md"), "# bad iso\n", "utf8");
    initGitRepo(badIsoDir);

    writeProjectsConfig({
      "demo-app": { env: { DEMO_PROJECT_VAR: "from-projects-json" }, minutes: 10 },
      "bad-iso-app": { isolation: "sandbox" },
    });

    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0020.md"),
      makeTask({ id: "T-0020", title: "Unknown header isolation", project: "wt-app", isolation: "container", deliverables: ["a.txt"] }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0021.md"),
      makeTask({ id: "T-0021", title: "Worktree without project", isolation: "worktree", deliverables: ["projects/demo/a.txt"] }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0022.md"),
      makeTask({ id: "T-0022", title: "Unknown projects.json isolation", project: "bad-iso-app", deliverables: ["a.txt"] }),
      "utf8"
    );

    const countBefore = readFakeLog().length;
    const rHeader = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0020" } });
    assert.equal(rHeader.isError, true, "unknown header isolation must fail");
    assert.match(rHeader.content[0]?.text ?? "", /Invalid isolation/i);

    const rNoProj = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0021" } });
    assert.equal(rNoProj.isError, true, "isolation: worktree without project: must fail");
    assert.match(rNoProj.content[0]?.text ?? "", /only applies to tasks with project:/i);

    const rProj = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0022" } });
    assert.equal(rProj.isError, true, "unknown projects.json isolation must fail");
    assert.match(rProj.content[0]?.text ?? "", /invalid isolation/i);

    assert.equal(readFakeLog().length, countBefore, "fake-agy must not launch on invalid isolation");
    return "0 spawns on unknown header/config isolation and worktree without project:";
  });

  // 20. Worktree (f): isolation: worktree in projects.json overridden by isolation: none in task (and inherited when empty)
  await runCheck("[20/75] worktree (f): projects.json isolation: worktree overridden by task isolation: none", async () => {
    const projIsoDir = path.join(tmpProjectsRoot, "proj-iso-app");
    fs.mkdirSync(projIsoDir, { recursive: true });
    fs.writeFileSync(path.join(projIsoDir, "README.md"), "# proj-iso-app\n", "utf8");
    initGitRepo(projIsoDir);

    writeProjectsConfig({
      "demo-app": { env: { DEMO_PROJECT_VAR: "from-projects-json" }, minutes: 10 },
      "proj-iso-app": { isolation: "worktree" },
    });

    // Task with isolation: none -> runs directly in project folder, no worktree.
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0023.md"),
      makeTask({
        id: "T-0023",
        title: "Override project isolation to none",
        project: "proj-iso-app",
        effort: "medium",
        isolation: "none",
        deliverables: ["direct.txt"],
      }),
      "utf8"
    );
    writeScenario({
      writes: [
        { path: "direct.txt", content: "direct in project\n" },
        { path: path.join(tmpBoard, "results", "T-0023.md"), content: makeResult({ id: "T-0023", round: 1, status: "done" }) },
      ],
    });
    const delNone = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0023" } });
    assert.equal(delNone.isError, undefined, `T-0023 delegation failed: ${delNone.content[0]?.text}`);
    const { state: sNone, statusText: stNone } = await waitForTask(client, "T-0023");
    assert.equal(path.resolve(lastPromptRun().cwd), projIsoDir, "isolation: none must run in original project dir");
    assert.equal(sNone.worktree, undefined, "state.worktree must be absent when isolation: none");
    assert.ok(fs.existsSync(path.join(projIsoDir, "direct.txt")), "direct.txt must be in original project dir");
    assert.doesNotMatch(stNone, /worktree:/i, "gemini_status must not show worktree: when isolation: none");
    const waitNone = runScript(WAIT_SCRIPT, ["T-0023"]);
    assert.equal(waitNone.status, 0);
    assert.doesNotMatch(waitNone.stdout, /worktree:/i, "wait.mjs must not show worktree: when isolation: none");

    // Task with empty isolation: -> inherits "worktree" from projects.json.
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0024.md"),
      makeTask({
        id: "T-0024",
        title: "Inherit project worktree isolation",
        project: "proj-iso-app",
        effort: "medium",
        deliverables: ["inherited.txt"],
      }),
      "utf8"
    );
    writeScenario({
      writes: [
        { path: "inherited.txt", content: "from projects.json isolation\n" },
        { path: path.join(tmpBoard, "results", "T-0024.md"), content: makeResult({ id: "T-0024", round: 1, status: "done" }) },
      ],
    });
    const delInherit = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0024" } });
    assert.equal(delInherit.isError, undefined, `T-0024 delegation failed: ${delInherit.content[0]?.text}`);
    const { state: sInherit } = await waitForTask(client, "T-0024");
    const wt24Dir = path.join(tmpWorktreesDir, "proj-iso-app-T-0024");
    assert.equal(path.resolve(lastPromptRun().cwd), wt24Dir, "empty header should inherit worktree from projects.json");
    assert.equal(sInherit.worktree?.branch, "bridge/T-0024");
    assert.ok(fs.existsSync(path.join(wt24Dir, "inherited.txt")));
    assert.equal(fs.existsSync(path.join(projIsoDir, "inherited.txt")), false);
    return "isolation: none disabled worktree; empty header inherited worktree from projects.json";
  });

  // 21. Worktree (g): uncommitted changes in original project trigger warning and are absent from worktree
  await runCheck("[21/75] worktree (g): uncommitted changes in original project trigger delegation warning", async () => {
    const projIsoDir = path.join(tmpProjectsRoot, "proj-iso-app");
    // Modify tracked README.md without committing (direct.txt from test 20 is also untracked).
    fs.writeFileSync(path.join(projIsoDir, "README.md"), "# proj-iso-app DIRTY\n", "utf8");

    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0025.md"),
      makeTask({
        id: "T-0025",
        title: "Dirty original warning test",
        project: "proj-iso-app",
        effort: "medium",
        isolation: "worktree",
        deliverables: ["clean-wt.txt"],
      }),
      "utf8"
    );
    writeScenario({
      writes: [
        { path: "clean-wt.txt", content: "clean worktree\n" },
        { path: path.join(tmpBoard, "results", "T-0025.md"), content: makeResult({ id: "T-0025", round: 1, status: "done" }) },
      ],
    });

    const del = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0025" } });
    assert.equal(del.isError, undefined, `T-0025 delegation failed: ${del.content[0]?.text}`);
    const delText = del.content[0]?.text ?? "";
    assert.match(delText, /uncommitted changes.*NOT in the worktree/i, `missing dirty-tree warning:\n${delText}`);

    const { state } = await waitForTask(client, "T-0025");
    assert.equal(state.status, "finished");
    const wt25Dir = path.join(tmpWorktreesDir, "proj-iso-app-T-0025");
    assert.equal(
      fs.readFileSync(path.join(wt25Dir, "README.md"), "utf8").replace(/\r\n/g, "\n"),
      "# proj-iso-app\n",
      "worktree must have committed README, not dirty edit"
    );
    assert.equal(fs.existsSync(path.join(wt25Dir, "direct.txt")), false, "untracked file from original must not be in worktree");
    return "dirty original tree warned on delegation and excluded from worktree";
  });

  // Helpers & fixture repo for worktree.mjs lifecycle tests (cases 22–27)
  const wtOpsDir = path.join(tmpProjectsRoot, "wt-ops-app");
  const wtOpsWitness = path.join(wtOpsDir, "ignored_deps", "witness.txt");
  const WITNESS_TEXT = "WITNESS-ORIGINAL-CONTENT-DO-NOT-DELETE\n";
  fs.mkdirSync(path.join(wtOpsDir, "ignored_deps"), { recursive: true });
  fs.mkdirSync(path.join(wtOpsDir, "config"), { recursive: true });
  fs.writeFileSync(path.join(wtOpsDir, "README.md"), "# wt-ops-app\nline 2\n", "utf8");
  fs.writeFileSync(path.join(wtOpsDir, ".gitignore"), "ignored_deps\nconfig/local.json\n", "utf8");
  fs.writeFileSync(wtOpsWitness, WITNESS_TEXT, "utf8");
  fs.writeFileSync(path.join(wtOpsDir, "config", "local.json"), '{"env":"local"}\n', "utf8");
  runGit(wtOpsDir, ["init"]);
  runGit(wtOpsDir, ["config", "core.autocrlf", "false"]);
  runGit(wtOpsDir, ["add", "-A"]);
  runGit(wtOpsDir, ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-m", "init"]);
  // Branch before the task's base commit, used in test 23 to check non-ancestor HEAD rejection cleanly.
  runGit(wtOpsDir, ["branch", "before-base"]);
  fs.writeFileSync(path.join(wtOpsDir, "base-marker.txt"), "base commit\n", "utf8");
  runGit(wtOpsDir, ["add", "base-marker.txt"]);
  runGit(wtOpsDir, ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-m", "base"]);

  writeProjectsConfig({
    "demo-app": { env: { DEMO_PROJECT_VAR: "from-projects-json" }, minutes: 10 },
    "wt-ops-app": {
      isolation: "worktree",
      worktree_links: ["ignored_deps", "config/local.json"],
    },
  });

  const branchExists = (repoDir, branchName) =>
    spawnSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], {
      cwd: repoDir,
      windowsHide: true,
    }).status === 0;

  const wt26Dir = path.join(tmpWorktreesDir, "wt-ops-app-T-0026");
  const wt27Dir = path.join(tmpWorktreesDir, "wt-ops-app-T-0027");

  // 22. worktree.mjs diff: shows modified tracked file and new untracked file without altering the worktree
  await runCheck("[22/75] worktree.mjs diff: shows modified and new untracked files without changing worktree", async () => {
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0026.md"),
      makeTask({
        id: "T-0026",
        title: "Worktree diff and merge flow",
        project: "wt-ops-app",
        effort: "medium",
        isolation: "worktree",
        deliverables: ["README.md", "src/feature.txt"],
      }),
      "utf8"
    );
    writeScenario({
      writes: [
        { path: "README.md", content: "# wt-ops-app\nline 2 modified by Gemini\n" },
        { path: "src/feature.txt", content: "new feature from Gemini\n" },
        { path: path.join(tmpBoard, "results", "T-0026.md"), content: makeResult({ id: "T-0026", round: 1, status: "done" }) },
      ],
    });

    const del = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0026" } });
    assert.equal(del.isError, undefined, `T-0026 delegation failed: ${del.content[0]?.text}`);
    worktreeLinksToUnlink.push(path.join(wt26Dir, "ignored_deps"));
    const { state } = await waitForTask(client, "T-0026");
    assert.equal(state.status, "finished");
    assert.equal(fs.lstatSync(path.join(wt26Dir, "ignored_deps")).isSymbolicLink(), true, "ignored_deps must be linked in worktree");

    const statusBefore = runGit(wt26Dir, ["status", "--porcelain=v1", "--untracked-files=all"]);
    const diffRes = runScript(WORKTREE_SCRIPT, ["T-0026", "diff"]);
    assert.equal(diffRes.status, 0, `worktree.mjs diff failed (${diffRes.status}):\n${diffRes.stdout}\n${diffRes.stderr}`);
    assert.match(diffRes.stdout, /README\.md/, `diff missing modified README.md:\n${diffRes.stdout}`);
    assert.match(diffRes.stdout, /src\/feature\.txt/, `diff missing untracked src/feature.txt:\n${diffRes.stdout}`);
    assert.match(diffRes.stdout, /2 files changed/, `diff missing --stat summary:\n${diffRes.stdout}`);
    assert.match(diffRes.stdout, /\+line 2 modified by Gemini/, `diff missing modified hunk:\n${diffRes.stdout}`);
    assert.match(diffRes.stdout, /\+new feature from Gemini/, `diff missing untracked file content:\n${diffRes.stdout}`);
    assert.doesNotMatch(diffRes.stdout, /ignored_deps|config\/local\.json/, `ignored links leaked into diff:\n${diffRes.stdout}`);

    const statusAfter = runGit(wt26Dir, ["status", "--porcelain=v1", "--untracked-files=all"]);
    assert.equal(statusAfter, statusBefore, "worktree.mjs diff must not alter the worktree index or files");
    return "modified + untracked shown in --stat and full diff, worktree untouched";
  });

  // 23. worktree.mjs merge guards: dirty touched file and non-ancestor HEAD reject without touching anything
  await runCheck("[23/75] worktree.mjs merge: rejects dirty touched file and non-ancestor HEAD untouched", async () => {
    const baseHead = runGit(wtOpsDir, ["rev-parse", "HEAD"]).trim();
    const origBranch = runGit(wtOpsDir, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    const wtHeadBefore = runGit(wt26Dir, ["rev-parse", "HEAD"]).trim();
    const wtStatusBefore = runGit(wt26Dir, ["status", "--porcelain=v1", "--untracked-files=all"]);

    // Subcheck A: uncommitted edit in README.md (touched by bridge/T-0026) -> reject without touching anything
    fs.writeFileSync(path.join(wtOpsDir, "README.md"), "# wt-ops-app\ndirty local edit\n", "utf8");
    try {
      const dirtyRes = runScript(WORKTREE_SCRIPT, ["T-0026", "merge"]);
      assert.notEqual(dirtyRes.status, 0, "merge must fail when a touched file has uncommitted changes");
      assert.match(dirtyRes.stderr, /uncommitted changes/i, `missing uncommitted-changes error:\n${dirtyRes.stderr}`);
      assert.match(dirtyRes.stderr, /README\.md/, `error should name README.md:\n${dirtyRes.stderr}`);
      assert.equal(fs.readFileSync(path.join(wtOpsDir, "README.md"), "utf8"), "# wt-ops-app\ndirty local edit\n");
      assert.equal(runGit(wtOpsDir, ["diff", "--cached", "--name-only"]).trim(), "", "nothing should be staged on rejection");
      assert.equal(runGit(wt26Dir, ["rev-parse", "HEAD"]).trim(), wtHeadBefore, "worktree must not be committed on rejection");
      assert.equal(runGit(wt26Dir, ["status", "--porcelain=v1", "--untracked-files=all"]), wtStatusBefore, "worktree status must stay unchanged");
      assert.ok(fs.existsSync(wt26Dir) && branchExists(wtOpsDir, "bridge/T-0026"), "worktree and branch must stay intact");
      assert.equal(fs.readFileSync(wtOpsWitness, "utf8"), WITNESS_TEXT, "linked folder witness must stay intact");
    } finally {
      runGit(wtOpsDir, ["checkout", "--", "README.md"]);
    }

    // Subcheck B: project HEAD does not contain base commit -> reject without touching anything
    runGit(wtOpsDir, ["checkout", "before-base"]);
    try {
      const ancRes = runScript(WORKTREE_SCRIPT, ["T-0026", "merge"]);
      assert.notEqual(ancRes.status, 0, "merge must fail when project HEAD does not contain base");
      assert.match(ancRes.stderr, /does not contain/i, `missing non-ancestor error:\n${ancRes.stderr}`);
      assert.ok(ancRes.stderr.includes(baseHead.slice(0, 7)), `error should name base commit:\n${ancRes.stderr}`);
      assert.equal(runGit(wt26Dir, ["rev-parse", "HEAD"]).trim(), wtHeadBefore, "worktree must not be committed when HEAD lacks base");
      assert.ok(fs.existsSync(wt26Dir) && branchExists(wtOpsDir, "bridge/T-0026"), "worktree and branch must stay intact");
      assert.equal(fs.readFileSync(wtOpsWitness, "utf8"), WITNESS_TEXT, "linked folder witness must stay intact");
    } finally {
      runGit(wtOpsDir, ["checkout", origBranch]);
    }
    return "dirty touched file and non-ancestor HEAD rejected with 0 mutations";
  });

  // 24. worktree.mjs merge: squash-stages modified + new file, deletes worktree & branch, keeps linked folder witness intact
  await runCheck("[24/75] worktree.mjs merge: stages both files, removes worktree & branch, keeps linked witness intact", async () => {
    const headBefore = runGit(wtOpsDir, ["rev-parse", "HEAD"]).trim();
    // Add an unrelated untracked file to prove it does not block merge, and strip global git config to test fallback identity.
    const unrelatedFile = path.join(wtOpsDir, "unrelated-local.txt");
    const emptyGitConfig = path.join(tmpBase, "empty-gitconfig");
    fs.writeFileSync(unrelatedFile, "keep me\n", "utf8");
    fs.writeFileSync(emptyGitConfig, "", "utf8");
    // Another session sharing the folder already staged a file of its own: it must stay out of the task's commit.
    const otherSessionFile = path.join(wtOpsDir, "other-session.txt");
    fs.writeFileSync(otherSessionFile, "staged by someone else\n", "utf8");
    runGit(wtOpsDir, ["add", "other-session.txt"]);

    const mergeRes = runScript(WORKTREE_SCRIPT, ["T-0026", "merge"], {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: emptyGitConfig,
    });
    assert.equal(mergeRes.status, 0, `worktree.mjs merge failed (${mergeRes.status}):\n${mergeRes.stdout}\n${mergeRes.stderr}`);
    assert.match(mergeRes.stdout, /Staged changes:/, `missing staged summary:\n${mergeRes.stdout}`);
    assert.match(mergeRes.stdout, /Unlinked worktree_links safely.*ignored_deps/, `missing unlink report:\n${mergeRes.stdout}`);
    assert.match(mergeRes.stdout, /Commit these changes now/, `missing commit-now warning:\n${mergeRes.stdout}`);
    assert.match(mergeRes.stdout, /1 file\(s\) were already staged before the merge.*other-session\.txt/, `missing pre-staged warning:\n${mergeRes.stdout}`);
    const cmdLine = mergeRes.stdout.split(/\r?\n/).find((l) => /commit -m/.test(l)) ?? "";
    assert.match(cmdLine, /commit -m ".*" -- "README\.md" "src\/feature\.txt"$/, `suggested command must name only the task's files:\n${cmdLine}`);

    const staged = runGit(wtOpsDir, ["diff", "--cached", "--name-only"]).trim().split(/\r?\n/).sort();
    assert.deepEqual(staged, ["README.md", "other-session.txt", "src/feature.txt"], `expected task files + other session's file staged, got: ${JSON.stringify(staged)}`);
    assert.equal(fs.readFileSync(path.join(wtOpsDir, "README.md"), "utf8").replace(/\r\n/g, "\n"), "# wt-ops-app\nline 2 modified by Gemini\n");
    assert.equal(fs.readFileSync(path.join(wtOpsDir, "src", "feature.txt"), "utf8").replace(/\r\n/g, "\n"), "new feature from Gemini\n");
    assert.equal(runGit(wtOpsDir, ["rev-parse", "HEAD"]).trim(), headBefore, "merge must leave changes staged, not committed");
    assert.equal(fs.readFileSync(unrelatedFile, "utf8"), "keep me\n", "unrelated local file must stay intact");
    assert.equal(fs.existsSync(wt26Dir), false, "worktree folder must be removed after merge");
    assert.equal(branchExists(wtOpsDir, "bridge/T-0026"), false, "bridge/T-0026 branch must be deleted after merge");
    assert.equal(fs.readFileSync(wtOpsWitness, "utf8"), WITNESS_TEXT, "original linked folder witness MUST remain intact after merge");

    // Claude runs the suggested command: only the task's files are committed; the other session's file stays staged.
    fs.unlinkSync(unrelatedFile);
    runGit(wtOpsDir, ["-c", "user.name=claude", "-c", "user.email=claude@example.com", "-c", "commit.gpgsign=false", "commit", "-m", "T-0026: integrate", "--", "README.md", "src/feature.txt"]);
    const committed = runGit(wtOpsDir, ["show", "--name-only", "--format=", "HEAD"]).trim().split(/\r?\n/).sort();
    assert.deepEqual(committed, ["README.md", "src/feature.txt"], `commit must hold only the task's files, got: ${JSON.stringify(committed)}`);
    assert.equal(runGit(wtOpsDir, ["diff", "--cached", "--name-only"]).trim(), "other-session.txt", "other session's file must stay staged");
    runGit(wtOpsDir, ["rm", "--cached", "-q", "other-session.txt"]);
    fs.unlinkSync(otherSessionFile);
    return "README.md + src/feature.txt staged and committed alone (other session's staged file left out), worktree & branch removed, witness intact";
  });

  // 25. worktree.mjs merge conflict: reports conflict, leaves repo to resolve, removes nothing
  await runCheck("[25/75] worktree.mjs merge conflict: clear message, conflict state kept, nothing removed", async () => {
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0027.md"),
      makeTask({
        id: "T-0027",
        title: "Worktree conflict and discard flow",
        project: "wt-ops-app",
        effort: "medium",
        isolation: "worktree",
        deliverables: ["README.md"],
      }),
      "utf8"
    );
    writeScenario({
      writes: [
        { path: "README.md", content: "# wt-ops-app\nGemini conflicting line\n" },
        { path: path.join(tmpBoard, "results", "T-0027.md"), content: makeResult({ id: "T-0027", round: 1, status: "done" }) },
      ],
    });

    const del = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0027" } });
    assert.equal(del.isError, undefined, `T-0027 delegation failed: ${del.content[0]?.text}`);
    worktreeLinksToUnlink.push(path.join(wt27Dir, "ignored_deps"));
    const { state } = await waitForTask(client, "T-0027");
    assert.equal(state.status, "finished");
    assert.equal(fs.lstatSync(path.join(wt27Dir, "ignored_deps")).isSymbolicLink(), true, "ignored_deps must be linked in T-0027 worktree");

    // Advance project HEAD with a conflicting change on the same line of README.md.
    fs.writeFileSync(path.join(wtOpsDir, "README.md"), "# wt-ops-app\nClaude conflicting line\n", "utf8");
    runGit(wtOpsDir, ["add", "README.md"]);
    runGit(wtOpsDir, ["-c", "user.name=claude", "-c", "user.email=claude@example.com", "-c", "commit.gpgsign=false", "commit", "-m", "parallel edit"]);

    const conflictRes = runScript(WORKTREE_SCRIPT, ["T-0027", "merge"]);
    assert.notEqual(conflictRes.status, 0, "merge must exit non-zero on conflict");
    assert.match(conflictRes.stderr, /Merge conflict/i, `missing conflict message:\n${conflictRes.stderr}`);
    assert.match(conflictRes.stderr, /README\.md/, `conflict message should name README.md:\n${conflictRes.stderr}`);
    assert.match(conflictRes.stderr, /were NOT removed/i, `conflict message should confirm nothing removed:\n${conflictRes.stderr}`);

    const unmerged = runGit(wtOpsDir, ["diff", "--name-only", "--diff-filter=U"]).trim();
    assert.equal(unmerged, "README.md", `expected README.md in unmerged state, got: "${unmerged}"`);
    assert.equal(fs.existsSync(wt27Dir), true, "worktree must NOT be deleted on conflict");
    assert.equal(branchExists(wtOpsDir, "bridge/T-0027"), true, "branch must NOT be deleted on conflict");
    assert.equal(fs.lstatSync(path.join(wt27Dir, "ignored_deps")).isSymbolicLink(), true, "worktree link must NOT be removed on conflict");
    assert.equal(fs.readFileSync(wtOpsWitness, "utf8"), WITNESS_TEXT, "original witness must stay intact on conflict");

    // Reset conflict state so project is clean for the discard test.
    runGit(wtOpsDir, ["reset", "--merge"]);
    return "conflict reported on README.md, worktree, branch & witness untouched";
  });

  // 26. worktree.mjs discard: dry-run without --yes keeps everything; --yes deletes worktree & branch and preserves linked witness
  await runCheck("[26/75] worktree.mjs discard: dry-run without --yes keeps all; --yes deletes & keeps linked witness", async () => {
    // Dry run (no --yes)
    const dryRes = runScript(WORKTREE_SCRIPT, ["T-0027", "discard"]);
    assert.equal(dryRes.status, 0, `discard dry-run failed (${dryRes.status}):\n${dryRes.stdout}\n${dryRes.stderr}`);
    assert.match(dryRes.stdout, /Dry run/i, `missing dry-run notice:\n${dryRes.stdout}`);
    assert.match(dryRes.stdout, /--yes/, `missing --yes instruction:\n${dryRes.stdout}`);
    assert.match(dryRes.stdout, /ignored_deps/, `dry-run should mention worktree_links:\n${dryRes.stdout}`);
    assert.equal(fs.existsSync(wt27Dir), true, "discard without --yes must NOT delete worktree");
    assert.equal(branchExists(wtOpsDir, "bridge/T-0027"), true, "discard without --yes must NOT delete branch");
    assert.equal(fs.readFileSync(wtOpsWitness, "utf8"), WITNESS_TEXT, "witness must stay intact after dry-run");

    // Real discard (--yes)
    const yesRes = runScript(WORKTREE_SCRIPT, ["T-0027", "discard", "--yes"]);
    assert.equal(yesRes.status, 0, `discard --yes failed (${yesRes.status}):\n${yesRes.stdout}\n${yesRes.stderr}`);
    assert.match(yesRes.stdout, /Discarded T-0027/, `missing confirmation:\n${yesRes.stdout}`);
    assert.match(yesRes.stdout, /Unlinked worktree_links safely.*ignored_deps/, `missing safe unlink notice:\n${yesRes.stdout}`);
    assert.equal(fs.existsSync(wt27Dir), false, "discard --yes must remove worktree folder");
    assert.equal(branchExists(wtOpsDir, "bridge/T-0027"), false, "discard --yes must delete branch");
    assert.equal(fs.readFileSync(wtOpsWitness, "utf8"), WITNESS_TEXT, "original linked folder witness MUST remain intact after discard");

    // Second discard when already removed -> non-zero error
    const againRes = runScript(WORKTREE_SCRIPT, ["T-0027", "discard", "--yes"]);
    assert.notEqual(againRes.status, 0, "discarding an already-removed worktree must exit non-zero");
    assert.match(againRes.stderr, /Nothing to discard/i);

    // Folder that cannot be deleted (Windows: another process has it as its current directory; elsewhere: read-only
    // parent). git then unregisters the worktree but fails; discard must still delete the branch and report the folder.
    runGit(wtOpsDir, ["worktree", "add", wt27Dir, "-b", "bridge/T-0027"]);
    const lockParent = path.dirname(wt27Dir);
    let holder = null;
    if (process.platform === "win32") {
      holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { cwd: wt27Dir, stdio: "ignore" });
      await new Promise((r) => setTimeout(r, 500));
    } else {
      fs.chmodSync(lockParent, 0o555);
    }
    let lockedRes;
    try {
      lockedRes = runScript(WORKTREE_SCRIPT, ["T-0027", "discard", "--yes"]);
    } finally {
      if (holder) {
        holder.kill();
        await new Promise((r) => setTimeout(r, 500));
      } else {
        fs.chmodSync(lockParent, 0o755);
      }
    }
    assert.equal(lockedRes.status, 0, `discard with a locked folder must not fail:\n${lockedRes.stdout}\n${lockedRes.stderr}`);
    assert.equal(branchExists(wtOpsDir, "bridge/T-0027"), false, "branch must be deleted even if the folder could not be");
    assert.doesNotMatch(runGit(wtOpsDir, ["worktree", "list", "--porcelain"]), /wt-ops-app-T-0027/, "worktree must be unregistered");
    const leftover = fs.existsSync(wt27Dir);
    if (leftover) assert.match(lockedRes.stdout, /could not delete its folder/i, `missing leftover note:\n${lockedRes.stdout}`);

    // The state such a removal leaves (empty unregistered folder + branch) is cleaned up by a later discard.
    fs.mkdirSync(wt27Dir, { recursive: true });
    runGit(wtOpsDir, ["branch", "bridge/T-0027"]);
    const staleRes = runScript(WORKTREE_SCRIPT, ["T-0027", "discard", "--yes"]);
    assert.equal(staleRes.status, 0, `discard of the leftover state failed:\n${staleRes.stdout}\n${staleRes.stderr}`);
    assert.match(staleRes.stdout, /empty folder git no longer lists/i, `missing leftover notice:\n${staleRes.stdout}`);
    assert.equal(fs.existsSync(wt27Dir), false, "empty leftover folder must be removed");
    assert.equal(branchExists(wtOpsDir, "bridge/T-0027"), false, "leftover branch must be deleted");
    return `dry-run kept all, --yes removed worktree & branch, witness intact; locked folder: branch deleted${leftover ? ", folder reported" : " (folder was deletable here)"}; leftover state cleaned`;
  });

  // 27. worktree.mjs CLI validation: bad args, non-worktree task, and unrecorded task exit non-zero
  await runCheck("[27/75] worktree.mjs validation: invalid args, non-worktree task, and missing record exit non-zero", async () => {
    const badId = runScript(WORKTREE_SCRIPT, ["BAD-1", "diff"]);
    assert.equal(badId.status, 2, `invalid id should exit 2, got ${badId.status}`);
    const badAct = runScript(WORKTREE_SCRIPT, ["T-0026", "rebase"]);
    assert.equal(badAct.status, 2, `invalid action should exit 2, got ${badAct.status}`);
    const noWt = runScript(WORKTREE_SCRIPT, ["T-0001", "diff"]);
    assert.notEqual(noWt.status, 0, "task without worktree must exit non-zero");
    assert.match(noWt.stderr, /did not run in an isolated git worktree/i);
    const missing = runScript(WORKTREE_SCRIPT, ["T-9998", "diff"]);
    assert.notEqual(missing.status, 0, "unrecorded task must exit non-zero");
    assert.match(missing.stderr, /no run recorded/i);
    return "invalid args (exit 2), non-worktree & missing task (exit 1)";
  });

  // 28. new-task.mjs: scans archived folders (ignoring projects/), fills values without comments, preserves empty comments, validates --project, never overwrites
  const fmtWork = path.join(tmpBase, "work-format");
  const fmtBoard = path.join(fmtWork, "board");
  for (const sub of ["tasks", "results", "reviews", "rounds", "logs", "templates"]) {
    fs.mkdirSync(path.join(fmtBoard, sub), { recursive: true });
  }
  fs.copyFileSync(path.join(ROOT, "work", "PROTOCOL.md"), path.join(fmtWork, "PROTOCOL.md"));
  for (const tpl of fs.readdirSync(path.join(ROOT, "work", "board", "templates"))) {
    fs.copyFileSync(path.join(ROOT, "work", "board", "templates", tpl), path.join(fmtBoard, "templates", tpl));
  }

  await runCheck("[28/75] new-task.mjs: archive numbering, comments, --project validation, and no overwrite", async () => {
    // Archived .md files in arbitrary subfolders under BRIDGE_WORK_DIR; projects/ must be ignored.
    fs.mkdirSync(path.join(fmtWork, "archive", "old-tasks"), { recursive: true });
    fs.writeFileSync(path.join(fmtWork, "archive", "old-tasks", "T-0099.md"), "# archived\n", "utf8");
    fs.mkdirSync(path.join(fmtWork, "legacy"), { recursive: true });
    fs.writeFileSync(path.join(fmtWork, "legacy", "T-0120.md"), "# archived legacy\n", "utf8");
    fs.mkdirSync(path.join(fmtWork, "projects", "sub"), { recursive: true });
    fs.writeFileSync(path.join(fmtWork, "projects", "sub", "T-9999.md"), "# inside projects, ignored\n", "utf8");

    const env = { BRIDGE_WORK_DIR: fmtWork };
    const r1 = runScript(
      NEW_TASK_SCRIPT,
      ["New feature from CLI", "--project", "demo-app", "--effort", "medium", "--isolation", "worktree", "--depends", "T-0001,T-0002"],
      env
    );
    assert.equal(r1.status, 0, `new-task.mjs failed (${r1.status}):\n${r1.stdout}\n${r1.stderr}`);
    assert.match(r1.stdout, /T-0121/, `expected T-0121 in output:\n${r1.stdout}`);

    const t121Path = path.join(fmtBoard, "tasks", "T-0121.md");
    assert.equal(fs.existsSync(t121Path), true, "T-0121.md must be created");
    const t121 = fs.readFileSync(t121Path, "utf8");
    assert.match(t121, /^id: T-0121$/m, "id must be T-0121");
    assert.match(t121, /^title: New feature from CLI$/m, "title must be set");
    assert.match(t121, /^created: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/m, "created must be local ISO without timezone");
    assert.match(t121, /^depends_on: \[T-0001, T-0002\]$/m, "depends_on must be formatted");
    assert.match(t121, /^project: demo-app$/m, "filled project must lose its comment");
    assert.match(t121, /^effort: medium$/m, "filled effort must lose its comment");
    assert.match(t121, /^isolation: worktree$/m, "filled isolation must lose its comment");
    assert.match(t121, /^do_not_touch:\s+#/m, "empty do_not_touch must preserve its template comment");

    // Nonexistent --project -> error, no file created.
    const badProj = runScript(NEW_TASK_SCRIPT, ["Bad project task", "--project", "no-such-project"], env);
    assert.notEqual(badProj.status, 0, "--project nonexistent must exit non-zero");
    assert.match(badProj.stderr, /no folder "no-such-project"/i, `unexpected stderr:\n${badProj.stderr}`);
    assert.equal(fs.existsSync(path.join(fmtBoard, "tasks", "T-0122.md")), false, "no file should be created on error");

    // Race / no-overwrite: requesting startNumber: 121 must skip existing T-0121.md and write T-0122.md without touching T-0121.md.
    const raceRes = createTask(
      { title: "Race safe task", startNumber: 121 },
      { workDir: fmtWork, boardDir: fmtBoard, projectsRoot: tmpProjectsRoot, rootDir: ROOT }
    );
    assert.equal(raceRes.error, undefined, `createTask race failed: ${raceRes.error}`);
    assert.equal(raceRes.id, "T-0122", `expected T-0122 on collision, got ${raceRes.id}`);
    assert.equal(fs.readFileSync(t121Path, "utf8"), t121, "existing T-0121.md must never be overwritten");
    return "T-0121 after T-0099/T-0120 (projects/ T-9999 ignored), comments & race verified";
  });

  // 29. board.mjs --check: clean board -> exit 0; missing ## Deliverables -> warning (still exit 0)
  await runCheck("[29/75] board.mjs --check: clean board exits 0; missing ## Deliverables warns and exits 0", async () => {
    const env = { BRIDGE_WORK_DIR: fmtWork };
    const clean = runScript(BOARD_SCRIPT, ["--check"], env);
    assert.equal(clean.status, 0, `clean board should exit 0:\n${clean.stdout}\n${clean.stderr}`);
    assert.match(clean.stdout, /0 error\(s\), 0 warning\(s\)|0 errors, 0 warnings/i, `unexpected clean output:\n${clean.stdout}`);

    // Add a task missing ## Deliverables (warning only -> exit code still 0).
    const noDelivPath = path.join(fmtBoard, "tasks", "T-0123.md");
    fs.writeFileSync(
      noDelivPath,
      [
        "---",
        "id: T-0123",
        "title: Task without deliverables",
        "created: 2026-01-01T00:00:00",
        "planner: claude",
        "executor: gemini",
        "reviewer: claude",
        "depends_on: []",
        "project:",
        "do_not_touch:",
        "effort: medium",
        "isolation:",
        "---",
        "",
        "## Goal",
        "Only a goal.",
        "",
      ].join("\n"),
      "utf8"
    );
    const warnOnly = runScript(BOARD_SCRIPT, ["--check"], env);
    assert.equal(warnOnly.status, 0, `warnings-only board should still exit 0:\n${warnOnly.stdout}\n${warnOnly.stderr}`);
    assert.match(warnOnly.stdout, /WARN.*T-0123\.md.*## Deliverables/i, `missing Deliverables warning:\n${warnOnly.stdout}`);
    return "clean exit=0, missing ## Deliverables warned with exit=0";
  });

  // 30. board.mjs --check: Spanish typo (proyecto:) suggests project; effort: alto fails with exit 1
  await runCheck("[30/75] board.mjs --check: proyecto: suggests project, effort: alto fails with exit 1", async () => {
    const env = { BRIDGE_WORK_DIR: fmtWork };
    fs.writeFileSync(
      path.join(fmtBoard, "tasks", "T-0124.md"),
      [
        "---",
        "id: T-0124",
        "title: Misspelled header fields",
        "created: 2026-01-01T00:00:00",
        "planner: claude",
        "executor: gemini",
        "reviewer: claude",
        "depends_on: []",
        "proyecto: demo-app",
        "effort: alto",
        "---",
        "",
        "## Deliverables",
        "- `README.md`: test",
        "",
      ].join("\n"),
      "utf8"
    );

    const bad = runScript(BOARD_SCRIPT, ["--check"], env);
    assert.equal(bad.status, 1, `board with errors must exit 1, got ${bad.status}:\n${bad.stdout}`);
    assert.match(bad.stdout, /T-0124\.md \[proyecto\]:.*did you mean "project"/i, `missing proyecto suggestion:\n${bad.stdout}`);
    assert.match(bad.stdout, /T-0124\.md \[effort\]:.*invalid effort "alto"/i, `missing invalid effort error:\n${bad.stdout}`);
    return "exit=1, proyecto->project suggestion and invalid effort reported";
  });

  // 31. gemini_delegate_task: blocks proyecto: without launching fake-agy; warns as Note: on missing ## Deliverables
  await runCheck("[31/75] gemini_delegate_task: blocks proyecto: (0 spawns); adds Note: for missing ## Deliverables", async () => {
    // Task with Spanish typo `proyecto:` in tmpBoard -> must be blocked before launching fake-agy.
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0028.md"),
      [
        "---",
        "id: T-0028",
        "title: Typo proyecto must block delegation",
        "created: 2026-01-01T00:00:00",
        "planner: claude",
        "executor: gemini",
        "reviewer: claude",
        "depends_on: []",
        "proyecto: demo-app",
        "effort: medium",
        "---",
        "",
        "## Deliverables",
        "- `README.md`: test",
        "",
      ].join("\n"),
      "utf8"
    );
    const beforeCount = readFakeLog().length;
    const blocked = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0028" } });
    assert.equal(blocked.isError, true, "delegation with proyecto: must fail");
    assert.match(blocked.content[0]?.text ?? "", /proyecto.*project/i, `unexpected error:\n${blocked.content[0]?.text}`);
    assert.equal(readFakeLog().length, beforeCount, "fake-agy must NOT launch when blocked by proyecto:");

    // Task missing ## Deliverables -> allowed, with Note: in delegation reply.
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0029.md"),
      [
        "---",
        "id: T-0029",
        "title: Missing deliverables warns only",
        "created: 2026-01-01T00:00:00",
        "planner: claude",
        "executor: gemini",
        "reviewer: claude",
        "depends_on: []",
        "project:",
        "effort: medium",
        "---",
        "",
        "## Goal",
        "Check warning note on delegation.",
        "",
      ].join("\n"),
      "utf8"
    );
    writeScenario({
      writes: [{ path: "board/results/T-0029.md", content: makeResult({ id: "T-0029", round: 1, status: "done" }) }],
    });
    const warned = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0029" } });
    assert.equal(warned.isError, undefined, `T-0029 delegation should succeed: ${warned.content[0]?.text}`);
    assert.match(warned.content[0]?.text ?? "", /Note: T-0029 \[## Deliverables\]: missing "## Deliverables"/i, `missing Note in reply:\n${warned.content[0]?.text}`);
    await waitForTask(client, "T-0029");
    return "proyecto: blocked with 0 spawns; missing ## Deliverables added Note:";
  });

  // 32. new-task.mjs: ignores .json/.txt logs, counts T-NNNN.md & T-NNNN.<something>.md, rejects > T-9999
  await runCheck("[32/75] new-task.mjs: ignores .json logs, counts archived/round .md, rejects > T-9999", async () => {
    const numWork = path.join(tmpBase, "work-numbering");
    const numBoard = path.join(numWork, "board");
    for (const sub of ["tasks", "results", "reviews", "rounds", "logs", "templates"]) {
      fs.mkdirSync(path.join(numBoard, sub), { recursive: true });
    }
    fs.copyFileSync(path.join(ROOT, "work", "board", "templates", "task.md"), path.join(numBoard, "templates", "task.md"));

    // Log files (.json / .txt) must NOT advance task numbering.
    fs.mkdirSync(path.join(numWork, "logs-archive"), { recursive: true });
    fs.writeFileSync(path.join(numWork, "logs-archive", "T-9999-algo.json"), "{}\n", "utf8");
    fs.writeFileSync(path.join(numWork, "logs-archive", "T-0500.estado.json"), "{}\n", "utf8");
    fs.writeFileSync(path.join(numWork, "logs-archive", "T-0800.txt"), "log\n", "utf8");

    // Archived Markdown board file DOES advance numbering.
    fs.mkdirSync(path.join(numWork, "archive"), { recursive: true });
    fs.writeFileSync(path.join(numWork, "archive", "T-0120.md"), "# archived task\n", "utf8");

    const env = { BRIDGE_WORK_DIR: numWork };
    const r1 = runScript(NEW_TASK_SCRIPT, ["After archived md only"], env);
    assert.equal(r1.status, 0, `new-task.mjs failed (${r1.status}):\n${r1.stdout}\n${r1.stderr}`);
    assert.match(r1.stdout, /T-0121/, `expected T-0121 (ignoring .json/.txt logs), got:\n${r1.stdout}`);
    assert.equal(fs.existsSync(path.join(numBoard, "tasks", "T-0121.md")), true, "T-0121.md must be created");

    // Round Markdown file (T-NNNN.<something>.md) also advances numbering.
    fs.writeFileSync(path.join(numBoard, "rounds", "T-0125.r1.result.md"), "---\nid: T-0125\nround: 1\n---\n", "utf8");
    const r2 = runScript(NEW_TASK_SCRIPT, ["After round md"], env);
    assert.equal(r2.status, 0, `new-task.mjs failed (${r2.status}):\n${r2.stdout}\n${r2.stderr}`);
    assert.match(r2.stdout, /T-0126/, `expected T-0126 after T-0125.r1.result.md, got:\n${r2.stdout}`);
    assert.equal(fs.existsSync(path.join(numBoard, "tasks", "T-0126.md")), true, "T-0126.md must be created");

    // Exceeding 4 digits (> T-9999) must fail clearly without creating any file.
    fs.writeFileSync(path.join(numWork, "archive", "T-9999.md"), "# max id\n", "utf8");
    const tasksBefore = fs.readdirSync(path.join(numBoard, "tasks")).sort();
    const over = runScript(NEW_TASK_SCRIPT, ["Overflow beyond 9999"], env);
    assert.notEqual(over.status, 0, "exceeding T-9999 must exit non-zero");
    assert.match(over.stderr, /T-9999|4-digit/i, `expected clear 4-digit limit error, got:\n${over.stderr}`);
    assert.deepEqual(fs.readdirSync(path.join(numBoard, "tasks")).sort(), tasksBefore, "no file may be created when exceeding T-9999");

    return "logs (.json/.txt) ignored, T-0120.md & T-0125.r1.result.md counted, >T-9999 rejected";
  });

  // 33. Quota check: normal quota -> Quota line in reply and quota_before in state
  await runCheck("[33/75] quota: normal usage -> Quota line in reply and quota_before in state", async () => {
    const usageFile = path.join(tmpBase, "usage-normal.txt");
    const fiveHrIso = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
    const weekIso = new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString();
    fs.writeFileSync(
      usageFile,
      [
        `Gemini Models\tWeekly Limit Remaining\t88%\t${weekIso}`,
        `Gemini Models\tFive Hour Limit Remaining\t51%\t${fiveHrIso}`,
        "Claude and GPT models\tWeekly Limit Remaining\t100%",
        "Claude and GPT models\tFive Hour Limit Remaining\t100%",
        "Some Unknown Header\tIgnored Line",
      ].join("\n") + "\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0030.md"),
      makeTask({
        id: "T-0030",
        title: "Normal quota test",
        effort: "medium",
        deliverables: ["projects/demo/t30.txt"],
      }),
      "utf8"
    );
    writeScenario({
      writes: [
        { path: "projects/demo/t30.txt", content: "ok\n" },
        { path: "board/results/T-0030.md", content: makeResult({ id: "T-0030", round: 1, status: "done" }) },
      ],
    });

    const qClient = await openGemini({ FAKE_AGY_USAGE: usageFile });
    try {
      const del = await qClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0030" } });
      assert.equal(del.isError, undefined, `T-0030 delegation failed: ${del.content[0]?.text}`);
      const text = del.content[0]?.text ?? "";
      assert.match(text, /Quota \(Gemini Models\): 5 h 51% left \(resets [^\)]+\), week 88% left \(resets [^\)]+\)/, `missing Quota line:\n${text}`);
      assert.doesNotMatch(text, /Note: low quota/i, `unexpected low-quota warning:\n${text}`);

      const { state, statusText } = await waitForTask(qClient, "T-0030");
      assert.equal(state.status, "finished");
      assert.equal(state.quota_before?.group, "Gemini Models");
      assert.equal(state.quota_before?.five_hour, 51);
      assert.equal(state.quota_before?.weekly, 88);
      assert.equal(state.quota_before?.resets?.five_hour, fiveHrIso);
      assert.equal(state.quota_before?.resets?.weekly, weekIso);
      assert.match(statusText, /   quota at start: 5 h 51% left, week 88% left/, `gemini_status missing quota at start line:\n${statusText}`);
      const gw30 = await qClient.callTool({ name: "gemini_wait", arguments: { task_id: "T-0030" } });
      assert.match(gw30.content[0]?.text ?? "", /   quota at start: 5 h 51% left, week 88% left/, `gemini_wait missing quota at start line:\n${gw30.content[0]?.text}`);
      const wait30 = runScript(WAIT_SCRIPT, ["T-0030"]);
      assert.equal(wait30.status, 0);
      assert.match(wait30.stdout, /   quota at start: 5 h 51% left, week 88% left/, `wait.mjs missing quota at start line:\n${wait30.stdout}`);
    } finally {
      await qClient.close().catch(() => {});
    }
    return "Quota line, state.quota_before & quota at start verified";
  });

  // 34. Quota check: 10% remaining -> Note: warning, and lowering effort suggestion on xhigh
  await runCheck("[34/75] quota: 10% triggers Note: warning and xhigh lowering suggestion", async () => {
    const usageFile = path.join(tmpBase, "usage-low.txt");
    const fiveHrIso = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
    fs.writeFileSync(
      usageFile,
      [
        `Gemini Models\tFive Hour Limit Remaining\t10%\t${fiveHrIso}`,
        "Gemini Models\tWeekly Limit Remaining\t60%",
      ].join("\n") + "\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0031.md"),
      makeTask({
        id: "T-0031",
        title: "Low quota medium test",
        effort: "medium",
        deliverables: ["projects/demo/t31.txt"],
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0032.md"),
      makeTask({
        id: "T-0032",
        title: "Low quota xhigh test",
        effort: "xhigh",
        deliverables: ["projects/demo/t32.txt"],
      }),
      "utf8"
    );

    const qClient = await openGemini({ FAKE_AGY_USAGE: usageFile });
    try {
      writeScenario({
        writes: [
          { path: "projects/demo/t31.txt", content: "ok\n" },
          { path: "board/results/T-0031.md", content: makeResult({ id: "T-0031", round: 1, status: "done" }) },
        ],
      });
      const delMed = await qClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0031" } });
      assert.equal(delMed.isError, undefined, `T-0031 failed: ${delMed.content[0]?.text}`);
      const txtMed = delMed.content[0]?.text ?? "";
      assert.match(txtMed, /Note: low quota/i, `missing low-quota Note:\n${txtMed}`);
      assert.doesNotMatch(txtMed, /xhigh/i, `medium task should not mention xhigh:\n${txtMed}`);
      await waitForTask(qClient, "T-0031");

      writeScenario({
        writes: [
          { path: "projects/demo/t32.txt", content: "ok\n" },
          { path: "board/results/T-0032.md", content: makeResult({ id: "T-0032", round: 1, status: "done" }) },
        ],
      });
      const delXh = await qClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0032" } });
      assert.equal(delXh.isError, undefined, `T-0032 failed: ${delXh.content[0]?.text}`);
      const txtXh = delXh.content[0]?.text ?? "";
      assert.match(txtXh, /Note: low quota/i, `missing low-quota Note on xhigh:\n${txtXh}`);
      assert.match(txtXh, /xhigh.*lowering effort/i, `missing xhigh effort suggestion:\n${txtXh}`);
      await waitForTask(qClient, "T-0032");
    } finally {
      await qClient.close().catch(() => {});
    }
    return "Note: warning on 10% + xhigh lowering suggestion";
  });

  // 35. Quota check: 0% in 5 h window -> rejected without launching fake-agy -p, includes reset time and account switch tip
  await runCheck("[35/75] quota: 0% in 5 h window rejects delegation without launching -p", async () => {
    const usageFile = path.join(tmpBase, "usage-zero.txt");
    const fiveHrIso = new Date(Date.now() + 90 * 60 * 1000).toISOString();
    fs.writeFileSync(
      usageFile,
      [
        `Gemini Models\tFive Hour Limit Remaining\t0%\t${fiveHrIso}`,
        "Gemini Models\tWeekly Limit Remaining\t45%",
      ].join("\n") + "\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0033.md"),
      makeTask({
        id: "T-0033",
        title: "Zero quota rejection test",
        effort: "medium",
        deliverables: ["projects/demo/t33.txt"],
      }),
      "utf8"
    );

    const logBefore = readFakeLog().length;
    const qClient = await openGemini({ FAKE_AGY_USAGE: usageFile });
    try {
      const del = await qClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0033" } });
      assert.equal(del.isError, true, "0% quota must reject delegation");
      const text = del.content[0]?.text ?? "";
      assert.match(text, /quota exhausted/i, `missing quota exhausted message:\n${text}`);
      assert.match(text, /resets \d{2}:\d{2}|resets \d{2}-\d{2} \d{2}:\d{2}/i, `missing reset time:\n${text}`);
      assert.match(text, /gemini-account\.cmd/i, `missing gemini-account.cmd suggestion:\n${text}`);
      assert.match(text, /agy logout.*agy login/i, `missing agy logout/login suggestion:\n${text}`);
    } finally {
      await qClient.close().catch(() => {});
    }
    const newEntries = readFakeLog().slice(logBefore);
    assert.equal(newEntries.filter((e) => e.args.includes("-p")).length, 0, "fake-agy -p must NOT launch when quota is 0%");
    assert.equal(newEntries.filter((e) => e.args[0] === "usage").length, 1, "expected exactly 1 usage call");
    assert.equal(readState("T-0033"), null, "state file must not be written when rejected at 0%");
    return "0% rejected with reset time & account tip, 0 -p spawns";
  });

  // 36. Quota check: unrecognized usage output or failing usage -> Quota: unknown (...) and delegates anyway
  await runCheck("[36/75] quota: unrecognizable or failing usage -> Quota: unknown and delegates", async () => {
    const garbledFile = path.join(tmpBase, "usage-garbled.txt");
    fs.writeFileSync(garbledFile, "unexpected output format\nno tabs here\n", "utf8");
    const failingFile = path.join(tmpBase, "usage-fail.json");
    fs.writeFileSync(failingFile, JSON.stringify({ stderr: "network error", exitCode: 1 }), "utf8");

    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0034.md"),
      makeTask({ id: "T-0034", title: "Garbled usage test", effort: "medium", deliverables: ["projects/demo/t34.txt"] }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0035.md"),
      makeTask({ id: "T-0035", title: "Failing usage test", effort: "medium", deliverables: ["projects/demo/t35.txt"] }),
      "utf8"
    );

    const garbledClient = await openGemini({ FAKE_AGY_USAGE: garbledFile });
    try {
      writeScenario({
        writes: [
          { path: "projects/demo/t34.txt", content: "ok\n" },
          { path: "board/results/T-0034.md", content: makeResult({ id: "T-0034", round: 1, status: "done" }) },
        ],
      });
      const del = await garbledClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0034" } });
      assert.equal(del.isError, undefined, `T-0034 should still delegate: ${del.content[0]?.text}`);
      assert.match(del.content[0]?.text ?? "", /Quota: unknown \(/, `missing Quota: unknown on garbled:\n${del.content[0]?.text}`);
      const { state } = await waitForTask(garbledClient, "T-0034");
      assert.equal(state.status, "finished");
      assert.equal(state.quota_before, undefined);
    } finally {
      await garbledClient.close().catch(() => {});
    }

    const failClient = await openGemini({ FAKE_AGY_USAGE: failingFile });
    try {
      writeScenario({
        writes: [
          { path: "projects/demo/t35.txt", content: "ok\n" },
          { path: "board/results/T-0035.md", content: makeResult({ id: "T-0035", round: 1, status: "done" }) },
        ],
      });
      const del = await failClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0035" } });
      assert.equal(del.isError, undefined, `T-0035 should still delegate: ${del.content[0]?.text}`);
      assert.match(del.content[0]?.text ?? "", /Quota: unknown \(agy usage failed/i, `missing Quota: unknown on failure:\n${del.content[0]?.text}`);
      const { state } = await waitForTask(failClient, "T-0035");
      assert.equal(state.status, "finished");
    } finally {
      await failClient.close().catch(() => {});
    }
    return "garbled & failing usage both reported unknown and delegated";
  });

  // 37. Quota check: AGY_QUOTA_CHECK=0 skips calling `agy usage` altogether
  await runCheck("[37/75] quota: AGY_QUOTA_CHECK=0 does not call usage", async () => {
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0036.md"),
      makeTask({ id: "T-0036", title: "Quota check disabled test", effort: "medium", deliverables: ["projects/demo/t36.txt"] }),
      "utf8"
    );
    writeScenario({
      writes: [
        { path: "projects/demo/t36.txt", content: "ok\n" },
        { path: "board/results/T-0036.md", content: makeResult({ id: "T-0036", round: 1, status: "done" }) },
      ],
    });

    const logBefore = readFakeLog().length;
    const noCheckClient = await openGemini({ AGY_QUOTA_CHECK: "0" });
    try {
      const del = await noCheckClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0036" } });
      assert.equal(del.isError, undefined, `T-0036 failed: ${del.content[0]?.text}`);
      assert.doesNotMatch(del.content[0]?.text ?? "", /^Quota/m, `unexpected Quota line when AGY_QUOTA_CHECK=0:\n${del.content[0]?.text}`);
      const { state } = await waitForTask(noCheckClient, "T-0036");
      assert.equal(state.status, "finished");
      assert.equal(state.quota_before, undefined);
    } finally {
      await noCheckClient.close().catch(() => {});
    }
    const newEntries = readFakeLog().slice(logBefore);
    assert.equal(newEntries.filter((e) => e.args[0] === "usage").length, 0, "usage must NOT be called when AGY_QUOTA_CHECK=0");
    assert.equal(newEntries.filter((e) => e.args.includes("-p")).length, 1, "expected 1 -p call");
    return "0 usage spawns, 1 -p spawn";
  });

  // 38. Quota exhausted during run -> ⛔ line in wait.mjs, gemini_wait, and gemini_status
  await runCheck("[38/75] quota: run failing with RESOURCE_EXHAUSTED shows ⛔ in wait.mjs, gemini_wait, gemini_status", async () => {
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0037.md"),
      makeTask({ id: "T-0037", title: "Quota exhausted mid-run", effort: "medium", deliverables: ["projects/demo/t37.txt"] }),
      "utf8"
    );
    writeScenario({
      status: "ERROR",
      exitCode: 1,
      error: "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please try again later. Resets in 109h37m3s.",
    });

    const del = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0037" } });
    assert.equal(del.isError, undefined, `T-0037 delegation failed: ${del.content[0]?.text}`);
    const { state, statusText } = await waitForTask(client, "T-0037");
    assert.equal(state.status, "failed");
    assert.equal(state.agy_status, "ERROR");

    const quotaRe = /⛔ quota exhausted · resets in 109h37m \([A-Z][a-z]{2} \d{2}-\d{2} \d{2}:\d{2}\)/;
    assert.match(statusText, quotaRe, `gemini_status missing ⛔ quota line:\n${statusText}`);

    const waitRes = runScript(WAIT_SCRIPT, ["T-0037"]);
    assert.equal(waitRes.status, 1, `wait.mjs should exit 1 on quota error, got ${waitRes.status}`);
    assert.match(waitRes.stdout, quotaRe, `wait.mjs missing ⛔ quota line:\n${waitRes.stdout}`);

    const gwRes = await client.callTool({ name: "gemini_wait", arguments: { task_id: "T-0037" } });
    const gwText = gwRes.content[0]?.text ?? "";
    assert.match(gwText, /^Verdict: needs attention \(quota exhausted\)/, `gemini_wait missing quota verdict:\n${gwText}`);
    assert.match(gwText, quotaRe, `gemini_wait missing ⛔ quota line:\n${gwText}`);
    return "⛔ line & verdict verified in wait.mjs, gemini_wait, gemini_status";
  });

  // 39. Quota check: claude-* model selects "Claude and GPT models" group
  await runCheck("[39/75] quota: claude-* model selects Claude and GPT models group", async () => {
    const usageFile = path.join(tmpBase, "usage-claude.txt");
    fs.writeFileSync(
      usageFile,
      [
        "Gemini Models\tFive Hour Limit Remaining\t0%\t2026-12-17T06:06:16Z",
        "Gemini Models\tWeekly Limit Remaining\t0%\t2026-12-24T01:06:16Z",
        "Claude and GPT models\tWeekly Limit Remaining\t92%",
        "Claude and GPT models\tFive Hour Limit Remaining\t75%",
      ].join("\n") + "\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0038.md"),
      makeTask({ id: "T-0038", title: "Claude model quota group", effort: "medium", deliverables: ["projects/demo/t38.txt"] }),
      "utf8"
    );
    writeScenario({
      writes: [
        { path: "projects/demo/t38.txt", content: "ok\n" },
        { path: "board/results/T-0038.md", content: makeResult({ id: "T-0038", round: 1, status: "done" }) },
      ],
    });

    const claudeModelClient = await openGemini({
      AGY_MODEL: "claude-sonnet-4-6-high",
      FAKE_AGY_USAGE: usageFile,
    });
    try {
      const del = await claudeModelClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0038" } });
      assert.equal(del.isError, undefined, `T-0038 should succeed using Claude group: ${del.content[0]?.text}`);
      const text = del.content[0]?.text ?? "";
      assert.match(text, /Quota \(Claude and GPT models\): 5 h 75% left, week 92% left/, `wrong group in reply:\n${text}`);
      const { state } = await waitForTask(claudeModelClient, "T-0038");
      assert.equal(state.status, "finished");
      assert.equal(state.quota_before?.group, "Claude and GPT models");
      assert.equal(state.quota_before?.five_hour, 75);
      assert.equal(state.quota_before?.weekly, 92);
    } finally {
      await claudeModelClient.close().catch(() => {});
    }
    return "Claude and GPT models selected (even with Gemini at 0%)";
  });

  // 40. Quota exhausted (real agy shape): response: "", status: "ERROR", exit code 3, quota error only in stderr
  await runCheck("[40/75] quota: real agy shape (response \"\", status ERROR, code 3, stderr only) detected", async () => {
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0039.md"),
      makeTask({ id: "T-0039", title: "Real stderr-only quota failure", effort: "medium", deliverables: ["projects/demo/t39.txt"] }),
      "utf8"
    );
    const realStderr =
      "error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 109h37m3s.\n" +
      'AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 109h37m3s.","status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":true}\n';
    writeScenario({
      status: "ERROR",
      exitCode: 3,
      response: "",
      stderr: realStderr,
    });

    const del = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0039" } });
    assert.equal(del.isError, undefined, `T-0039 delegation failed: ${del.content[0]?.text}`);
    const { state, statusText } = await waitForTask(client, "T-0039");
    assert.equal(state.status, "failed");
    assert.equal(state.exit_code, 3);
    assert.equal(state.agy_status, "ERROR");
    assert.match(state.response ?? "", /Individual quota reached/i, `state.response should fall back to stderr, got: ${JSON.stringify(state.response)}`);
    assert.match(state.error ?? "", /RESOURCE_EXHAUSTED/i, `state.error should record stderr tail on failure, got: ${JSON.stringify(state.error)}`);

    const quotaRe = /⛔ quota exhausted · resets in 109h37m \([A-Z][a-z]{2} \d{2}-\d{2} \d{2}:\d{2}\)/;
    assert.match(statusText, quotaRe, `gemini_status missing ⛔ quota line:\n${statusText}`);

    const waitRes = runScript(WAIT_SCRIPT, ["T-0039"]);
    assert.equal(waitRes.status, 1, `wait.mjs should exit 1, got ${waitRes.status}`);
    assert.match(waitRes.stdout, quotaRe, `wait.mjs missing ⛔ quota line:\n${waitRes.stdout}`);

    const gwRes = await client.callTool({ name: "gemini_wait", arguments: { task_id: "T-0039" } });
    const gwText = gwRes.content[0]?.text ?? "";
    assert.match(gwText, /^Verdict: needs attention \(quota exhausted\)/, `gemini_wait missing quota verdict:\n${gwText}`);
    assert.match(gwText, quotaRe, `gemini_wait missing ⛔ quota line:\n${gwText}`);
    return "response & error populated from stderr; ⛔ & verdict verified";
  });

  // 41. Legacy state (like T-0045): response: "", no error field, log points to JSON with quota error in stderr
  await runCheck("[41/75] quota: legacy state (empty response, no error, stderr in log) & missing log fallback", async () => {
    const legacyLogRel = "board\\logs\\T-0040-legacy-run.json";
    const legacyLogAbs = path.join(tmpLogs, "T-0040-legacy-run.json");
    fs.writeFileSync(
      legacyLogAbs,
      JSON.stringify(
        {
          code: 3,
          timedOut: false,
          output: [{ event: "result", result: { status: "ERROR", response: "" } }],
          stderr:
            "error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 109h37m3s.\n" +
            'AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 109h37m3s.","status":"RESOURCE_EXHAUSTED","error_code":429}\n',
        },
        null,
        2
      ),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpLogs, "T-0040.state.json"),
      JSON.stringify(
        {
          task_id: "T-0040",
          started: "2026-12-16T05:23:42.271Z",
          ended: "2026-12-16T05:28:30.999Z",
          round: 1,
          status: "failed",
          exit_code: 3,
          agy_status: "ERROR",
          log: legacyLogRel,
          response: "",
          integrity: "ok",
        },
        null,
        2
      ),
      "utf8"
    );

    const quotaRe = /⛔ quota exhausted · resets in 109h37m \([A-Z][a-z]{2} \d{2}-\d{2} \d{2}:\d{2}\)/;

    const waitRes = runScript(WAIT_SCRIPT, ["T-0040"]);
    assert.equal(waitRes.status, 1, `wait.mjs should exit 1, got ${waitRes.status}`);
    assert.match(waitRes.stdout, quotaRe, `wait.mjs missing ⛔ quota line for legacy state:\n${waitRes.stdout}`);

    const gwRes = await client.callTool({ name: "gemini_wait", arguments: { task_id: "T-0040" } });
    const gwText = gwRes.content[0]?.text ?? "";
    assert.match(gwText, /^Verdict: needs attention \(quota exhausted\)/, `gemini_wait missing quota verdict for legacy state:\n${gwText}`);
    assert.match(gwText, quotaRe, `gemini_wait missing ⛔ quota line for legacy state:\n${gwText}`);

    const stRes = await client.callTool({ name: "gemini_status", arguments: { task_id: "T-0040" } });
    assert.match(stRes.content[0]?.text ?? "", quotaRe, `gemini_status missing ⛔ quota line for legacy state:\n${stRes.content[0]?.text}`);

    // Subcheck: legacy state whose log does not exist must not fail and must omit ⛔.
    fs.writeFileSync(
      path.join(tmpLogs, "T-0041.state.json"),
      JSON.stringify(
        {
          task_id: "T-0041",
          started: "2026-12-16T05:23:42.271Z",
          ended: "2026-12-16T05:28:30.999Z",
          round: 1,
          status: "failed",
          exit_code: 3,
          agy_status: "ERROR",
          log: "board\\logs\\does-not-exist.json",
          response: "",
          integrity: "ok",
        },
        null,
        2
      ),
      "utf8"
    );
    const waitMissing = runScript(WAIT_SCRIPT, ["T-0041"]);
    assert.equal(waitMissing.status, 1);
    assert.doesNotMatch(waitMissing.stdout, /⛔ quota exhausted/, `missing log must not emit ⛔:\n${waitMissing.stdout}`);
    return "legacy log stderr detected in wait.mjs, gemini_wait & gemini_status; missing log safe";
  });

  // 42. Live view: delegation returns Live view URL on 127.0.0.1, gemini_status & gemini_wait show it while running, GET /T-NNNN has CSP & title, GET / lists tasks
  let liveBaseUrl = null;
  await runCheck("[42/75] live view: delegation URL, status/wait while running, GET /T-NNNN HTML/CSP/title & GET / index", async () => {
    const title = "Live view styled page check";
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0042.md"),
      makeTask({
        id: "T-0042",
        title,
        effort: "medium",
        deliverables: ["projects/demo/t42.txt"],
      }),
      "utf8"
    );
    writeScenario({
      delayMs: 6500,
      messages: ["Reading files for live view", "Writing T-0042 deliverable"],
      writes: [
        { path: "projects/demo/t42.txt", content: "live view ok\n" },
        { path: "board/results/T-0042.md", content: makeResult({ id: "T-0042", round: 1, status: "done" }) },
      ],
    });

    const del = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0042" } });
    assert.equal(del.isError, undefined, `T-0042 delegation failed: ${del.content[0]?.text}`);
    const delText = del.content[0]?.text ?? "";
    const urlMatch = /^Live view: (http:\/\/127\.0\.0\.1:(\d+)\/T-0042)$/m.exec(delText);
    assert.ok(urlMatch, `delegation reply missing Live view URL:\n${delText}`);
    const liveUrl = urlMatch[1];
    liveBaseUrl = `http://127.0.0.1:${urlMatch[2]}`;

    // While running: gemini_status and gemini_wait include the live view URL.
    const stRunning = await client.callTool({ name: "gemini_status", arguments: { task_id: "T-0042" } });
    const stRunningText = stRunning.content[0]?.text ?? "";
    assert.ok(stRunningText.includes(`live view: ${liveUrl}`), `gemini_status while running missing live view URL:\n${stRunningText}`);

    const gwRunning = await client.callTool({ name: "gemini_wait", arguments: { task_id: "T-0042", seconds: 5 } });
    const gwRunningText = gwRunning.content[0]?.text ?? "";
    assert.match(gwRunningText, /still running/i, `expected still running from gemini_wait:\n${gwRunningText}`);
    assert.ok(gwRunningText.includes(`live view: ${liveUrl}`), `gemini_wait while running missing live view URL:\n${gwRunningText}`);

    // GET /T-0042 -> autonomous HTML with strict CSP and task title.
    const page = await httpRequest(liveUrl);
    assert.equal(page.status, 200, `expected 200 on ${liveUrl}, got ${page.status}`);
    assert.match(page.headers["content-type"] ?? "", /^text\/html/i);
    const csp = page.headers["content-security-policy"] ?? "";
    assert.match(csp, /default-src 'none'/, `CSP missing default-src 'none': ${csp}`);
    assert.match(csp, /script-src 'nonce-[A-Za-z0-9+/=]+'/, `CSP missing nonce script-src: ${csp}`);
    assert.match(csp, /connect-src 'self'/, `CSP missing connect-src 'self': ${csp}`);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|https?:/i, `CSP must be strict without external origins: ${csp}`);
    assert.ok(page.body.includes(title), `HTML page missing task title "${title}"`);
    assert.ok(page.body.includes(`<title>T-0042 · ${title}</title>`), "round 1 <title> must not include r1");
    assert.match(
      page.body,
      /<strong>T-0042<\/strong><span id="round-badge" class="round-badge"><\/span>/,
      "round 1 titlebar must keep round-badge empty and hidden"
    );
    assert.doesNotMatch(page.body, /https?:\/\//i, "HTML page must not reference external URLs");
    assertValidPageScripts(page.body, "GET /T-0042 (running)");

    // GET / -> lists tasks with live files, T-0042 most recent first with link.
    const index = await httpRequest(`${liveBaseUrl}/`);
    assert.equal(index.status, 200, `expected 200 on /, got ${index.status}`);
    assert.match(index.headers["content-security-policy"] ?? "", /default-src 'none'/);
    assertValidPageScripts(index.body, "GET / (index)", { expectScripts: false });
    const pos42 = index.body.indexOf('href="/T-0042"');
    const pos01 = index.body.indexOf('href="/T-0001"');
    assert.ok(pos42 >= 0, "index page missing link to /T-0042");
    assert.ok(pos01 >= 0, "index page missing link to /T-0001");
    assert.ok(pos42 < pos01, "index page must list most recent task (T-0042) before older T-0001");

    // Once finished, gemini_status no longer shows the running live view line.
    const { state, statusText } = await waitForTask(client, "T-0042");
    assert.equal(state.status, "finished");
    assert.doesNotMatch(statusText, /live view:/i, `finished gemini_status should omit live view line:\n${statusText}`);
    return `url=${liveUrl}, CSP & index verified`;
  });

  // 43. Live view SSE: GET /T-NNNN/events receives existing lines first, then new lines as fake-agy progresses, then final end event
  await runCheck("[43/75] live view SSE: GET /T-NNNN/events streams existing lines, new lines, and final end event", async () => {
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0043.md"),
      makeTask({
        id: "T-0043",
        title: "SSE streaming test",
        effort: "medium",
        deliverables: ["projects/demo/t43.txt"],
      }),
      "utf8"
    );
    writeScenario({
      delayMs: 1200,
      messages: ["First live progress update", "Second live progress update"],
      writes: [
        { path: "projects/demo/t43.txt", content: "sse ok\n" },
        { path: "board/results/T-0043.md", content: makeResult({ id: "T-0043", round: 1, status: "done" }) },
      ],
      commands: [{ command: "check-step", error: "simulated tool error" }],
      usage: { input_tokens: 1500, output_tokens: 420, thinking_tokens: 180, cache_read_tokens: 600, total_tokens: 1920 },
    });

    const del = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0043" } });
    assert.equal(del.isError, undefined, `T-0043 delegation failed: ${del.content[0]?.text}`);
    const urlMatch = /^Live view: (http:\/\/127\.0\.0\.1:\d+\/T-0043)$/m.exec(del.content[0]?.text ?? "");
    assert.ok(urlMatch, `missing Live view URL in T-0043 reply:\n${del.content[0]?.text}`);

    // Connect immediately while fake-agy is sleeping (delayMs=1200) so line 0 arrives first and subsequent lines arrive later.
    const sse = await collectSse(`${urlMatch[1]}/events`);
    assert.equal(sse.status, 200);
    assert.match(sse.headers["content-type"] ?? "", /^text\/event-stream/i);

    const lineEvents = sse.events.filter((e) => e.event === "line");
    const endEvent = sse.events.find((e) => e.event === "end");
    assert.ok(lineEvents.length >= 6, `expected >= 6 line events, got ${lineEvents.length}`);
    assert.equal(lineEvents[0].data.index, 0);
    assert.equal(lineEvents[0].data.kind, "header");
    assert.match(lineEvents[0].data.line, /^Gemini · T-0043/);

    const narrationEv = lineEvents.find((e) => e.data.kind === "narration" && e.data.body.includes("First live progress update"));
    const errorEv = lineEvents.find((e) => e.data.kind === "error" && e.data.body.includes("simulated tool error"));
    const endLineEv = lineEvents.find((e) => e.data.kind === "end" && e.data.body.startsWith("■ END:"));
    assert.ok(narrationEv, "SSE stream missing 💬 narration line");
    assert.ok(errorEv, "SSE stream missing ERROR line");
    assert.ok(endLineEv, "SSE stream missing ■ END line");
    assert.ok(
      narrationEv.t - lineEvents[0].t >= 400,
      `expected existing header to arrive before delayed narration (delta=${narrationEv.t - lineEvents[0].t} ms)`
    );

    assert.ok(endEvent, "SSE stream missing final end event");
    assert.equal(endEvent.data.status, "finished");
    assert.equal(endEvent.data.model, "gemini-4-neon-medium");
    assert.equal(endEvent.data.usage?.input_tokens, 1500);
    assert.equal(sse.events.at(-1).event, "end", "end event must be the final SSE event");
    await waitForTask(client, "T-0043");
    return `${lineEvents.length} line events (delta ${narrationEv.t - lineEvents[0].t}ms) + end event`;
  });

  // 44. Live view security & routing: invalid id / unknown route -> 404, POST -> 405, bound strictly to 127.0.0.1
  await runCheck("[44/75] live view routing & binding: invalid id/path -> 404, POST -> 405, bound to 127.0.0.1", async () => {
    assert.ok(liveBaseUrl, "liveBaseUrl not set from test 42");
    for (const badPath of ["/T-1", "/T-12345", "/T-9999", "/T-0042.live.txt", "/T-0042/other", "/T-0042/../PROTOCOL.md", "/unknown", "/favicon.ico"]) {
      const r = await httpRequest(`${liveBaseUrl}${badPath}`);
      assert.equal(r.status, 404, `expected 404 for ${badPath}, got ${r.status}`);
    }

    const postRoot = await httpRequest(`${liveBaseUrl}/`, { method: "POST" });
    assert.equal(postRoot.status, 405, `expected 405 for POST /, got ${postRoot.status}`);
    assert.equal(postRoot.headers.allow, "GET");

    const postTask = await httpRequest(`${liveBaseUrl}/T-0042`, { method: "POST" });
    assert.equal(postTask.status, 405, `expected 405 for POST /T-0042, got ${postTask.status}`);

    // Verify startLiveServer binds strictly to 127.0.0.1 (not 0.0.0.0 or ::).
    const probeSrv = await startLiveServer({ logsDir: tmpLogs, boardDir: tmpBoard, port: 0 });
    try {
      const addr = probeSrv.server.address();
      assert.equal(addr.address, "127.0.0.1", `server must bind to 127.0.0.1, got ${addr.address}`);
      assert.notEqual(addr.address, "0.0.0.0");

      // Also check that any non-loopback IPv4 interface on this host refuses connection to the bridge live port.
      const bridgePort = Number(new URL(liveBaseUrl).port);
      const extIpv4 = Object.values(os.networkInterfaces())
        .flat()
        .find((i) => i && i.family === "IPv4" && !i.internal)?.address;
      if (extIpv4) {
        const reachableExternally = await canConnect(extIpv4, bridgePort, 800);
        assert.equal(reachableExternally, false, `live view port ${bridgePort} must NOT be reachable on ${extIpv4}`);
      }
    } finally {
      await probeSrv.close();
    }
    return "404 on invalid/unknown paths, 405 on POST, address=127.0.0.1";
  });

  // 45. Live view off & port busy: BRIDGE_LIVE_VIEW=0 -> no line & no server; occupied BRIDGE_LIVE_PORT -> Note without failing delegation
  await runCheck("[45/75] live view: BRIDGE_LIVE_VIEW=0 starts no server; busy BRIDGE_LIVE_PORT delegates with Note", async () => {
    const unusedPort = await getFreeLoopbackPort();
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0044.md"),
      makeTask({
        id: "T-0044",
        title: "Live view disabled test",
        effort: "medium",
        deliverables: ["projects/demo/t44.txt"],
      }),
      "utf8"
    );
    writeScenario({
      writes: [
        { path: "projects/demo/t44.txt", content: "off\n" },
        { path: "board/results/T-0044.md", content: makeResult({ id: "T-0044", round: 1, status: "done" }) },
      ],
    });

    const offClient = await openGemini({ BRIDGE_LIVE_VIEW: "0", BRIDGE_LIVE_PORT: String(unusedPort) });
    try {
      const del = await offClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0044" } });
      assert.equal(del.isError, undefined, `T-0044 delegation failed: ${del.content[0]?.text}`);
      const text = del.content[0]?.text ?? "";
      assert.doesNotMatch(text, /^Live view:/m, `BRIDGE_LIVE_VIEW=0 must omit Live view line:\n${text}`);
      assert.doesNotMatch(text, /live view server could not start/i, `BRIDGE_LIVE_VIEW=0 must not warn:\n${text}`);
      const listening = await canConnect("127.0.0.1", unusedPort, 500);
      assert.equal(listening, false, `BRIDGE_LIVE_VIEW=0 must not open port ${unusedPort}`);
      const { state } = await waitForTask(offClient, "T-0044");
      assert.equal(state.status, "finished");
      assert.equal(state.live_url, undefined);
    } finally {
      await offClient.close().catch(() => {});
    }

    // Subcheck: occupied fixed port -> delegation still succeeds, omits Live view line, includes Note explaining why.
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0045.md"),
      makeTask({
        id: "T-0045",
        title: "Live view busy port test",
        effort: "medium",
        deliverables: ["projects/demo/t45.txt"],
      }),
      "utf8"
    );
    writeScenario({
      writes: [
        { path: "projects/demo/t45.txt", content: "busy\n" },
        { path: "board/results/T-0045.md", content: makeResult({ id: "T-0045", round: 1, status: "done" }) },
      ],
    });

    const blocker = net.createServer();
    await new Promise((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, "127.0.0.1", resolve);
    });
    const busyPort = blocker.address().port;
    const busyClient = await openGemini({ BRIDGE_LIVE_PORT: String(busyPort) });
    try {
      const del = await busyClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0045" } });
      assert.equal(del.isError, undefined, `T-0045 delegation should still succeed on busy port: ${del.content[0]?.text}`);
      const text = del.content[0]?.text ?? "";
      assert.doesNotMatch(text, /^Live view:/m, `busy port must omit Live view line:\n${text}`);
      assert.match(text, /Note: live view server could not start.*already in use/i, `missing Note on busy port:\n${text}`);
      const { state } = await waitForTask(busyClient, "T-0045");
      assert.equal(state.status, "finished");
    } finally {
      await busyClient.close().catch(() => {});
      await new Promise((done) => blocker.close(done));
    }
    return "BRIDGE_LIVE_VIEW=0 silent & closed; busy port reported Note";
  });

  // 46. Live view XSS escaping: <script> in a fake-agy line is escaped in the HTML page (and finished page shows model & tokens)
  await runCheck("[46/75] live view escaping: <script> in fake-agy output is HTML-escaped on GET /T-NNNN", async () => {
    const xssTitle = 'Escape <script>alert("title")</script> check';
    const xssMsg = `Inspecting <script>alert('xss')</script> & "quotes"`;
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0046.md"),
      makeTask({
        id: "T-0046",
        title: xssTitle,
        effort: "medium",
        deliverables: ["projects/demo/t46.txt"],
      }),
      "utf8"
    );
    writeScenario({
      messages: [xssMsg],
      writes: [
        { path: "projects/demo/t46.txt", content: "safe\n" },
        { path: "board/results/T-0046.md", content: makeResult({ id: "T-0046", round: 1, status: "done" }) },
      ],
      usage: { input_tokens: 2345, output_tokens: 678, thinking_tokens: 210, cache_read_tokens: 900, total_tokens: 3023 },
    });

    const del = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0046" } });
    assert.equal(del.isError, undefined, `T-0046 delegation failed: ${del.content[0]?.text}`);
    const urlMatch = /^Live view: (http:\/\/127\.0\.0\.1:\d+\/T-0046)$/m.exec(del.content[0]?.text ?? "");
    assert.ok(urlMatch, `missing Live view URL in T-0046 reply:\n${del.content[0]?.text}`);

    const { state } = await waitForTask(client, "T-0046");
    assert.equal(state.status, "finished");

    const page = await httpRequest(urlMatch[1]);
    assert.equal(page.status, 200);
    assert.ok(
      page.body.includes("&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt; &amp; &quot;quotes&quot;"),
      "escaped <script> payload missing from HTML page"
    );
    assert.ok(
      page.body.includes("Escape &lt;script&gt;alert(&quot;title&quot;)&lt;/script&gt; check"),
      "escaped task title missing from HTML page"
    );
    assert.doesNotMatch(page.body, /<script>alert\(/i, "unescaped <script> found in HTML page!");
    // Finished page renders model and token counts.
    assert.match(page.body, /model:\s*gemini-4-neon-medium/);
    assert.match(page.body, /2,345/);
    assert.match(page.body, /678/);
    return "<script> escaped in title & body; finished model/tokens rendered";
  });

  // 47. live-format.mjs & watch.mjs: classification, ANSI color strips to identical text, respects NO_COLOR and non-TTY
  await runCheck("[47/75] live-format.mjs & watch.mjs: classification, ANSI strips identically, NO_COLOR & non-TTY", async () => {
    const sampleLines = [
      ["Gemini · T-0046 · round 1 · work/ · gemini-4-neon-medium · started 16/12/2026, 23:45:31", "header"],
      ["23:45:41  💬 Checking files now", "narration"],
      ["23:45:41  · thought 7 s", "thought"],
      ["23:45:41  > read_file work/PROTOCOL.md", "tool"],
      ["23:45:41    done (0.8 s)", "done"],
      ["23:45:42    ERROR: permission denied", "error"],
      ["23:45:45  ■ END: finished · result on board: yes · integrity: ok · files: 1", "end"],
    ];
    for (let i = 0; i < sampleLines.length; i++) {
      const [line, expectedKind] = sampleLines[i];
      assert.equal(classifyLine(line, i), expectedKind, `misclassified line ${i}: ${line}`);
      const colored = formatAnsiLine(line, i, { color: true, depth: 24 });
      assert.match(colored, /\x1b\[[0-9;]*m/, `expected ANSI escape for kind ${expectedKind}`);
      assert.equal(colored.replace(/\x1b\[[0-9;]*m/g, ""), line, `ANSI-stripped text drifted for line ${i}`);
      const plain = formatAnsiLine(line, i, { color: false });
      assert.equal(plain, line, "color: false must return exact input");
    }
    assert.equal(shouldUseColor({ isTTY: true }, {}), true, "TTY without NO_COLOR should enable color");
    assert.equal(shouldUseColor({ isTTY: true }, { NO_COLOR: "1" }), false, "NO_COLOR=1 must disable color");
    assert.equal(shouldUseColor({ isTTY: false }, {}), false, "non-TTY must disable color");
    assert.equal(shouldUseColor({ isTTY: true }, { TERM: "dumb" }), false, "TERM=dumb must disable color");
    return "7 kinds classified, ANSI strips identically, NO_COLOR & non-TTY respected";
  });

  // 48. Live view SSE round 2: stream stays open after end and receives reset + round 2 lines + end without reconnecting
  await runCheck("[48/75] live view SSE: finished task keeps stream open and receives reset + round 2 lines without reconnecting", async () => {
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0047.md"),
      makeTask({
        id: "T-0047",
        title: "Live view round 2 continuity",
        effort: "medium",
        deliverables: ["projects/demo/t47.txt"],
      }),
      "utf8"
    );
    writeScenario({
      messages: ["Round 1 work in progress"],
      writes: [
        { path: "projects/demo/t47.txt", content: "round 1\n" },
        { path: "board/results/T-0047.md", content: makeResult({ id: "T-0047", round: 1, status: "done" }) },
      ],
      usage: { input_tokens: 1100, output_tokens: 200, thinking_tokens: 50, cache_read_tokens: 300, total_tokens: 1300 },
    });

    const del1 = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0047" } });
    assert.equal(del1.isError, undefined, `T-0047 r1 delegation failed: ${del1.content[0]?.text}`);
    const urlMatch = /^Live view: (http:\/\/127\.0\.0\.1:\d+\/T-0047)$/m.exec(del1.content[0]?.text ?? "");
    assert.ok(urlMatch, `missing Live view URL in T-0047 reply:\n${del1.content[0]?.text}`);
    const liveUrl = urlMatch[1];

    const r1Done = await waitForTask(client, "T-0047");
    assert.equal(r1Done.state.status, "finished");

    // Connect SSE to the already-finished task, verify it receives round 1 lines + end and stays open.
    const sse = await openSse(`${liveUrl}/events`);
    try {
      assert.equal(sse.status, 200);
      const end1 = await sse.waitFor((e) => e.event === "end");
      assert.equal(end1.data.status, "finished");
      assert.equal(end1.data.round, 1);
      await sleep(300);
      assert.equal(sse.isClosed(), false, "SSE stream must stay open after task finishes");

      const afterR1 = sse.events.length;

      // Write review requesting changes and delegate round 2 while keeping the same SSE connection open.
      fs.writeFileSync(
        path.join(tmpBoard, "reviews", "T-0047.md"),
        makeReview({ id: "T-0047", round: 1, verdict: "changes", notes: "Apply round 2 update." }),
        "utf8"
      );
      writeScenario({
        delayMs: 300,
        messages: ["Applying round 2 changes now"],
        writes: [
          { path: "projects/demo/t47.txt", content: "round 2\n" },
          { path: "board/results/T-0047.md", content: makeResult({ id: "T-0047", round: 2, status: "done", body: "Round 2 done." }) },
        ],
        usage: { input_tokens: 2200, output_tokens: 450, thinking_tokens: 120, cache_read_tokens: 500, total_tokens: 2650 },
      });

      const del2 = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0047", note: "Second round" } });
      assert.equal(del2.isError, undefined, `T-0047 r2 delegation failed: ${del2.content[0]?.text}`);

      const end2 = await sse.waitFor((e) => e.event === "end", { from: afterR1 });
      const r2Events = sse.events.slice(afterR1);
      const resetIdx = r2Events.findIndex((e) => e.event === "reset");
      assert.ok(resetIdx >= 0, `expected reset event on round 2, got events: ${r2Events.map((e) => e.event).join(", ")}`);
      assert.equal(r2Events[resetIdx].data.round, 2, `reset event should carry round 2, got: ${JSON.stringify(r2Events[resetIdx].data)}`);
      const r2Lines = r2Events.slice(resetIdx + 1).filter((e) => e.event === "line");
      assert.ok(r2Lines.length >= 4, `expected >= 4 round 2 line events after reset, got ${r2Lines.length}`);
      assert.equal(r2Lines[0].data.index, 0, "round 2 lines must restart at index 0");
      assert.equal(r2Lines[0].data.kind, "header");
      assert.match(r2Lines[0].data.line, /round 2/, `round 2 header missing "round 2": ${r2Lines[0].data.line}`);
      assert.ok(
        r2Lines.some((e) => e.data.kind === "narration" && e.data.body.includes("Applying round 2 changes now")),
        "round 2 narration line missing from same SSE stream"
      );
      assert.equal(end2.data.status, "finished");
      assert.equal(end2.data.round, 2);
      assert.equal(end2.data.usage?.input_tokens, 2200);
      await waitForTask(client, "T-0047");
      return `same SSE stream: r1 end -> reset -> ${r2Lines.length} r2 lines -> r2 end`;
    } finally {
      sse.close();
    }
  });

  // 49. Live view UI: finished page still opens EventSource, has Reconnect, Copy log, and two-column hanging-indent markup
  await runCheck("[49/75] live view UI: finished page opens EventSource, Reconnect, Copy log, two-column layout & strict CSP", async () => {
    assert.ok(liveBaseUrl, "liveBaseUrl not set from test 42");
    const page = await httpRequest(`${liveBaseUrl}/T-0047`);
    assert.equal(page.status, 200);
    const scriptCount = assertValidPageScripts(page.body, "GET /T-0047 (finished)");

    // Strict CSP preserved, no inline event handlers.
    const csp = page.headers["content-security-policy"] ?? "";
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'nonce-[A-Za-z0-9+/=]+'/);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/i);
    assert.doesNotMatch(page.body, /\sonclick=/i, "HTML must not contain inline onclick handlers");

    // Finished page still opens EventSource and never closes it on end.
    assert.match(page.body, /data-status="finished"/, "T-0047 page should show finished status");
    assert.match(page.body, /data-round="2"/, "T-0047 page should carry data-round=2");
    assert.match(
      page.body,
      /<strong>T-0047<\/strong><span id="round-badge" class="round-badge visible">r2<\/span>/,
      "round 2 titlebar must display visible r2 badge next to task ID"
    );
    assert.ok(
      page.body.includes("<title>T-0047 r2 · Live view round 2 continuity</title>"),
      "round 2 <title> must include r2"
    );
    assert.match(page.body, /new EventSource\("\/" \+ taskId \+ "\/events"\)/, "finished page must still open EventSource");
    assert.doesNotMatch(page.body, /dataset\.status === "running" && typeof EventSource/, "EventSource must not be gated on status === running");
    assert.doesNotMatch(page.body, /es\.close\(\)/, "page must not close EventSource on end");

    // Execute the compiled <script> in a minimal DOM/EventSource sandbox to verify SSE reset updates r2 -> r3 dynamically.
    const scriptMatch = /<script\b[^>]*>([\s\S]*?)<\/script>/i.exec(page.body);
    assert.ok(scriptMatch, "expected inline <script> in T-0047 page");
    const makeEl = (id, init = {}) => {
      const classes = new Set(init.classes || []);
      return {
        id,
        dataset: init.dataset || {},
        textContent: init.textContent || "",
        title: init.title || "",
        className: "",
        scrollHeight: 0,
        scrollTop: 0,
        clientHeight: 100,
        classList: {
          add: (c) => classes.add(c),
          remove: (c) => classes.delete(c),
          contains: (c) => classes.has(c),
        },
        addEventListener: () => {},
        appendChild: () => {},
        querySelectorAll: () => [],
      };
    };
    const mockEls = {
      log: makeEl("log", {
        dataset: { task: "T-0047", title: "Live view round 2 continuity", round: "2", status: "finished", rendered: "5" },
      }),
      "title-text": makeEl("title-text", { title: "T-0047 r2 · Live view round 2 continuity" }),
      "round-badge": makeEl("round-badge", { textContent: "r2", classes: ["round-badge", "visible"] }),
      "status-badge": makeEl("status-badge"),
      "status-text": makeEl("status-text", { textContent: "finished" }),
      usage: makeEl("usage"),
      "jump-btn": makeEl("jump-btn"),
      "copy-btn": makeEl("copy-btn"),
      "reconnect-btn": makeEl("reconnect-btn"),
    };
    const sseListeners = new Map();
    function MockEventSource() {}
    MockEventSource.prototype.addEventListener = function (ev, fn) {
      sseListeners.set(ev, fn);
    };
    const mockDoc = {
      title: "T-0047 r2 · Live view round 2 continuity",
      getElementById: (id) => mockEls[id] || null,
      createElement: () => makeEl("dyn"),
    };
    vm.runInNewContext(scriptMatch[1], {
      document: mockDoc,
      window: { location: { reload: () => {} } },
      navigator: {},
      EventSource: MockEventSource,
      setTimeout,
      clearTimeout,
    });
    const onReset = sseListeners.get("reset");
    assert.equal(typeof onReset, "function", "live view script must register an EventSource reset listener");
    onReset({ data: JSON.stringify({ task_id: "T-0047", round: 3, model: "gemini-4-neon-high" }) });
    assert.equal(mockEls["round-badge"].textContent, "r3", "SSE reset for round 3 must update round-badge to r3");
    assert.equal(mockEls["round-badge"].classList.contains("visible"), true, "round-badge must stay visible for round 3");
    assert.equal(mockDoc.title, "T-0047 r3 · Live view round 2 continuity", "document.title must update to r3");
    assert.equal(mockEls["title-text"].title, "T-0047 r3 · Live view round 2 continuity", "titlebar tooltip must update to r3");
    onReset({ data: JSON.stringify({ task_id: "T-0047", round: 1, model: "gemini-4-neon-high" }) });
    assert.equal(mockEls["round-badge"].textContent, "", "SSE reset for round 1 must clear round-badge");
    assert.equal(mockEls["round-badge"].classList.contains("visible"), false, "round-badge must hide for round 1");
    assert.equal(mockDoc.title, "T-0047 · Live view round 2 continuity", "document.title must omit r1");

    // Disconnected indicator + Reconnect button.
    assert.match(page.body, /id="reconnect-btn"[^>]*>Reconnect<\/button>/, "missing Reconnect button");
    assert.match(page.body, /disconnected/, "missing disconnected state handling");

    // Copy log button + clipboard + fallback selection.
    assert.match(page.body, /id="copy-btn"[^>]*>Copy log<\/button>/, "missing Copy log button");
    assert.match(page.body, /navigator\.clipboard\.writeText/, "missing clipboard writeText call");
    assert.match(page.body, /"Copied"/, "missing Copied confirmation");
    assert.match(page.body, /selectNodeContents/, "missing selection fallback when clipboard is unavailable");

    // Two-column hanging-indent markup: header stays full-width, timestamped lines use line-cols grid.
    assert.match(page.body, /\.line-cols\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:/, "missing two-column grid CSS");
    assert.match(page.body, /<div class="line kind-header">Gemini · T-0047/, "header line must stay full-width without line-cols");
    assert.match(
      page.body,
      /<div class="line line-cols kind-narration"><span class="time">\d{2}:\d{2}:\d{2}  <\/span><span class="body">💬 Applying round 2 changes now<\/span><\/div>/,
      "timestamped line must render with line-cols two-column markup"
    );
    return `EventSource on finished page, r2->r3 live badge, Reconnect, Copy log, 2-col layout & ${scriptCount} valid <script> verified`;
  });

  // 50. worktree_links with external `from`: relative & absolute origin outside project, missing `from` warns, `path` with `..` rejected, malformed warned, merge/discard keep external witness intact
  await runCheck("[50/75] worktree_links with external from: link/copy, validation, and merge/discard preserve witness", async () => {
    const extRoot = path.join(tmpProjectsRoot, "shared-runtime");
    const extPhpDir = path.join(extRoot, "php");
    const extWitness = path.join(extPhpDir, "witness-php.txt");
    const EXT_WITNESS_TEXT = "EXTERNAL-PHP-WITNESS-DO-NOT-DELETE\n";
    const extIniFile = path.join(extRoot, "shared.ini");
    const EXT_INI_TEXT = "memory_limit=256M\n";
    fs.mkdirSync(extPhpDir, { recursive: true });
    fs.writeFileSync(extWitness, EXT_WITNESS_TEXT, "utf8");
    fs.writeFileSync(extIniFile, EXT_INI_TEXT, "utf8");

    // Add ignored destination names in wt-ops-app/.gitignore and commit.
    fs.appendFileSync(path.join(wtOpsDir, ".gitignore"), "ext_php\next_abs_php\next_shared.ini\n", "utf8");
    runGit(wtOpsDir, ["add", ".gitignore"]);
    runGit(wtOpsDir, ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-m", "ignore external worktree_links"]);

    writeProjectsConfig({
      "demo-app": { env: { DEMO_PROJECT_VAR: "from-projects-json" }, minutes: 10 },
      "wt-ops-app": {
        isolation: "worktree",
        worktree_links: [
          "ignored_deps",
          { path: "ext_php", from: "../shared-runtime/php" },
          { path: "ext_abs_php", from: extPhpDir },
          { path: "ext_shared.ini", from: "../shared-runtime/shared.ini" },
          { path: "ext_missing", from: "../shared-runtime/does-not-exist" },
          { path: "../escape_php", from: "../shared-runtime/php" },
          { path: "sub/../inner_escape", from: "../shared-runtime/php" },
          { path: "missing_from_only" },
          123,
        ],
      },
    });

    // Subcheck A: delegate T-0048, check links/copies/warnings, then merge and verify external witness intact.
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0048.md"),
      makeTask({
        id: "T-0048",
        title: "External worktree_links merge test",
        project: "wt-ops-app",
        effort: "medium",
        isolation: "worktree",
        deliverables: ["src/ext-merge.txt"],
      }),
      "utf8"
    );
    const wt48Dir = path.join(tmpWorktreesDir, "wt-ops-app-T-0048");
    writeScenario({
      writes: [
        { path: "ext_shared.ini", content: "memory_limit=512M\n" },
        { path: "src/ext-merge.txt", content: "merged with external links\n" },
        { path: path.join(tmpBoard, "results", "T-0048.md"), content: makeResult({ id: "T-0048", round: 1, status: "done" }) },
      ],
    });

    const del48 = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0048" } });
    assert.equal(del48.isError, undefined, `T-0048 delegation failed: ${del48.content[0]?.text}`);
    worktreeLinksToUnlink.push(path.join(wt48Dir, "ignored_deps"), path.join(wt48Dir, "ext_php"), path.join(wt48Dir, "ext_abs_php"));
    const del48Text = del48.content[0]?.text ?? "";
    assert.match(del48Text, /Worktree links.*ext_php/i, `missing ext_php in delegation reply:\n${del48Text}`);
    assert.match(del48Text, /Worktree links.*ext_abs_php/i, `missing ext_abs_php in delegation reply:\n${del48Text}`);
    assert.match(del48Text, /Worktree copies.*ext_shared\.ini/i, `missing ext_shared.ini copy in reply:\n${del48Text}`);
    assert.match(del48Text, /source .*does-not-exist.*does not exist/i, `missing warning for nonexistent from:\n${del48Text}`);
    assert.match(del48Text, /\.\.\/escape_php.*cannot contain "\.\."/i, `missing rejection for ../escape_php:\n${del48Text}`);
    assert.match(del48Text, /sub\/\.\.\/inner_escape.*cannot contain "\.\."/i, `missing rejection for inner ..:\n${del48Text}`);
    assert.match(del48Text, /skipped invalid worktree_links entry.*object entries require/i, `missing warning for malformed object:\n${del48Text}`);
    assert.match(del48Text, /skipped invalid worktree_links entry.*expected a relative path string/i, `missing warning for non-string/object:\n${del48Text}`);

    const { state: s48 } = await waitForTask(client, "T-0048");
    assert.equal(s48.status, "finished");
    assert.equal(fs.lstatSync(path.join(wt48Dir, "ext_php")).isSymbolicLink(), true, "ext_php must be a symlink/junction");
    assert.equal(fs.readFileSync(path.join(wt48Dir, "ext_php", "witness-php.txt"), "utf8"), EXT_WITNESS_TEXT);
    assert.equal(fs.lstatSync(path.join(wt48Dir, "ext_abs_php")).isSymbolicLink(), true, "ext_abs_php must be a symlink/junction");
    assert.equal(fs.lstatSync(path.join(wt48Dir, "ext_shared.ini")).isSymbolicLink(), false, "ext_shared.ini must be a copy");
    assert.equal(fs.readFileSync(path.join(wt48Dir, "ext_shared.ini"), "utf8"), "memory_limit=512M\n");
    assert.equal(fs.readFileSync(extIniFile, "utf8"), EXT_INI_TEXT, "editing copied external file must NOT alter original");
    assert.equal(fs.existsSync(path.join(wt48Dir, "ext_missing")), false, "missing source must not be created");
    assert.deepEqual(s48.files.changed, ["src/ext-merge.txt"], `ignored external links/copies leaked into changed: ${JSON.stringify(s48.files.changed)}`);

    const merge48 = runScript(WORKTREE_SCRIPT, ["T-0048", "merge"]);
    assert.equal(merge48.status, 0, `merge T-0048 failed:\n${merge48.stdout}\n${merge48.stderr}`);
    assert.match(merge48.stdout, /Unlinked worktree_links safely.*ext_php/, `merge should report unlinking ext_php:\n${merge48.stdout}`);
    assert.equal(fs.existsSync(wt48Dir), false, "wt48Dir must be removed after merge");
    assert.equal(fs.readFileSync(extWitness, "utf8"), EXT_WITNESS_TEXT, "external witness MUST survive merge intact");
    assert.equal(fs.readFileSync(wtOpsWitness, "utf8"), WITNESS_TEXT, "in-project witness MUST survive merge intact");
    runGit(wtOpsDir, ["-c", "user.name=claude", "-c", "user.email=claude@example.com", "-c", "commit.gpgsign=false", "commit", "-m", "T-0048: integrate"]);

    // Subcheck B: delegate T-0049, then remove ext_php from projects.json to test fallback scan too, then discard --yes.
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0049.md"),
      makeTask({
        id: "T-0049",
        title: "External worktree_links discard test",
        project: "wt-ops-app",
        effort: "medium",
        isolation: "worktree",
        deliverables: ["src/ext-discard.txt"],
      }),
      "utf8"
    );
    const wt49Dir = path.join(tmpWorktreesDir, "wt-ops-app-T-0049");
    writeScenario({
      writes: [
        { path: "src/ext-discard.txt", content: "to be discarded\n" },
        { path: path.join(tmpBoard, "results", "T-0049.md"), content: makeResult({ id: "T-0049", round: 1, status: "done" }) },
      ],
    });

    const del49 = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0049" } });
    assert.equal(del49.isError, undefined, `T-0049 delegation failed: ${del49.content[0]?.text}`);
    worktreeLinksToUnlink.push(path.join(wt49Dir, "ignored_deps"), path.join(wt49Dir, "ext_php"), path.join(wt49Dir, "ext_abs_php"));
    const { state: s49 } = await waitForTask(client, "T-0049");
    assert.equal(s49.status, "finished");
    assert.equal(fs.lstatSync(path.join(wt49Dir, "ext_php")).isSymbolicLink(), true);

    // Drop ext_php from projects.json to prove worktree.mjs fallback scan also unlinks external links safely.
    writeProjectsConfig({
      "demo-app": { env: { DEMO_PROJECT_VAR: "from-projects-json" }, minutes: 10 },
      "wt-ops-app": { isolation: "worktree", worktree_links: ["ignored_deps", { path: "ext_abs_php", from: extPhpDir }] },
    });

    const discard49 = runScript(WORKTREE_SCRIPT, ["T-0049", "discard", "--yes"]);
    assert.equal(discard49.status, 0, `discard T-0049 failed:\n${discard49.stdout}\n${discard49.stderr}`);
    assert.match(discard49.stdout, /Unlinked worktree_links safely.*ext_php/, `discard should unlink ext_php via fallback scan:\n${discard49.stdout}`);
    assert.equal(fs.existsSync(wt49Dir), false, "wt49Dir must be removed after discard");
    assert.equal(branchExists(wtOpsDir, "bridge/T-0049"), false, "bridge/T-0049 must be deleted");
    assert.equal(fs.readFileSync(extWitness, "utf8"), EXT_WITNESS_TEXT, "external witness MUST survive discard intact");
    assert.equal(fs.readFileSync(extIniFile, "utf8"), EXT_INI_TEXT, "external file MUST survive discard intact");
    assert.equal(fs.readFileSync(wtOpsWitness, "utf8"), WITNESS_TEXT, "in-project witness MUST survive discard intact");
    return "external from linked/copied, invalid/missing warned, merge & discard preserved witness";
  });

  // 51. worktree.mjs list: lists active worktree, stale (closed) worktree, and stale orphan branch; read-only & discard hint works
  await runCheck("[51/75] worktree.mjs list: active vs stale (closed & orphan branch), read-only, discard hint", async () => {
    const listBase = path.join(tmpBase, "wt-list-env");
    const listWork = path.join(listBase, "work");
    const listBoard = path.join(listWork, "board");
    const listLogs = path.join(listBoard, "logs");
    const listProjectsRoot = path.join(listBase, "projects");
    const listAppDir = path.join(listProjectsRoot, "list-app");
    const listWorktreesDir = path.join(listBase, "worktrees");
    const listProjectsConfig = path.join(listBase, "projects.json");

    for (const sub of ["tasks", "results", "reviews", "rounds", "logs", "templates"]) {
      fs.mkdirSync(path.join(listBoard, sub), { recursive: true });
    }
    fs.copyFileSync(path.join(ROOT, "work", "PROTOCOL.md"), path.join(listWork, "PROTOCOL.md"));
    for (const tpl of fs.readdirSync(path.join(ROOT, "work", "board", "templates"))) {
      fs.copyFileSync(path.join(ROOT, "work", "board", "templates", tpl), path.join(listBoard, "templates", tpl));
    }
    initGitRepo(listWork);

    fs.mkdirSync(listAppDir, { recursive: true });
    fs.writeFileSync(path.join(listAppDir, "README.md"), "# list-app\n", "utf8");
    initGitRepo(listAppDir);
    const listHead = runGit(listAppDir, ["rev-parse", "HEAD"]).trim();
    fs.writeFileSync(listProjectsConfig, JSON.stringify({ projects: { "list-app": { isolation: "worktree" } } }, null, 2), "utf8");

    const listEnv = {
      BRIDGE_WORK_DIR: listWork,
      BRIDGE_PROJECTS_ROOT: listProjectsRoot,
      BRIDGE_PROJECTS_CONFIG: listProjectsConfig,
      BRIDGE_WORKTREES_DIR: listWorktreesDir,
    };

    // Empty check first.
    const emptyRes = runScript(WORKTREE_SCRIPT, ["list"], listEnv);
    assert.equal(emptyRes.status, 0, `empty worktree list failed:\n${emptyRes.stderr}`);
    assert.match(emptyRes.stdout, /No worktrees or bridge\/\* branches found/i);

    const listClient = await openGemini(listEnv);
    try {
      // T-0061: active worktree with uncommitted file, board status = to review (NOT stale).
      fs.writeFileSync(
        path.join(listBoard, "tasks", "T-0061.md"),
        makeTask({ id: "T-0061", title: "Active worktree", project: "list-app", effort: "medium", isolation: "worktree", deliverables: ["active.txt"] }),
        "utf8"
      );
      writeScenario({
        writes: [
          { path: "active.txt", content: "in progress\n" },
          { path: path.join(listBoard, "results", "T-0061.md"), content: makeResult({ id: "T-0061", round: 1, status: "done" }) },
        ],
      });
      const del61 = await listClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0061" } });
      assert.equal(del61.isError, undefined, `T-0061 failed: ${del61.content[0]?.text}`);
      const waitDeadline1 = Date.now() + 15000;
      while (Date.now() < waitDeadline1) {
        const stPath = path.join(listLogs, "T-0061.state.json");
        if (fs.existsSync(stPath) && JSON.parse(fs.readFileSync(stPath, "utf8")).status !== "running") break;
        await sleep(100);
      }

      // T-0062: clean worktree whose task is closed (verdict: approved) -> stale (closed).
      fs.writeFileSync(
        path.join(listBoard, "tasks", "T-0062.md"),
        makeTask({ id: "T-0062", title: "Closed forgotten worktree", project: "list-app", effort: "medium", isolation: "worktree", deliverables: ["README.md"] }),
        "utf8"
      );
      writeScenario({
        writes: [{ path: path.join(listBoard, "results", "T-0062.md"), content: makeResult({ id: "T-0062", round: 1, status: "done" }) }],
      });
      const del62 = await listClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0062" } });
      assert.equal(del62.isError, undefined, `T-0062 failed: ${del62.content[0]?.text}`);
      const waitDeadline2 = Date.now() + 15000;
      while (Date.now() < waitDeadline2) {
        const stPath = path.join(listLogs, "T-0062.state.json");
        if (fs.existsSync(stPath) && JSON.parse(fs.readFileSync(stPath, "utf8")).status !== "running") break;
        await sleep(100);
      }
      fs.writeFileSync(path.join(listBoard, "reviews", "T-0062.md"), makeReview({ id: "T-0062", round: 1, verdict: "approved" }), "utf8");
    } finally {
      await listClient.close().catch(() => {});
    }

    // T-0063: orphan branch bridge/T-0063 with missing folder and no board task/state -> stale.
    runGit(listAppDir, ["branch", "bridge/T-0063"]);

    const branchesBefore = runGit(listAppDir, ["branch", "--list"]);
    const listRes = runScript(WORKTREE_SCRIPT, ["list"], listEnv);
    assert.equal(listRes.status, 0, `worktree.mjs list failed (${listRes.status}):\n${listRes.stdout}\n${listRes.stderr}`);
    const out = listRes.stdout;

    assert.match(out, new RegExp(`T-0061\\s*\\|\\s*list-app\\s*\\|\\s*bridge/T-0061\\s*\\|\\s*exists\\s*\\|\\s*${listHead.slice(0, 7)}\\s*\\|\\s*yes\\s*\\|\\s*to review\\s*\\|`), `missing T-0061 active row:\n${out}`);
    assert.match(out, new RegExp(`T-0062\\s*\\|\\s*list-app\\s*\\|\\s*bridge/T-0062\\s*\\|\\s*exists\\s*\\|\\s*${listHead.slice(0, 7)}\\s*\\|\\s*no\\s*\\|\\s*closed\\s*\\|.*stale \\(closed\\)`), `missing T-0062 stale closed row:\n${out}`);
    assert.match(out, new RegExp(`T-0063\\s*\\|\\s*list-app\\s*\\|\\s*bridge/T-0063\\s*\\|\\s*missing\\s*\\|\\s*${listHead.slice(0, 7)}\\s*\\|\\s*—\\s*\\|\\s*\\(none\\)\\s*\\|.*stale`), `missing T-0063 stale orphan row:\n${out}`);
    assert.match(out, /node tools\/worktree\.mjs T-0062 discard --yes/, `missing discard hint for T-0062:\n${out}`);
    assert.match(out, /node tools\/worktree\.mjs T-0063 discard --yes/, `missing discard hint for T-0063:\n${out}`);
    assert.doesNotMatch(out, /node tools\/worktree\.mjs T-0061 discard --yes/, `active T-0061 must NOT be suggested for discard:\n${out}`);

    // Verify list was strictly read-only.
    assert.equal(runGit(listAppDir, ["branch", "--list"]), branchesBefore, "worktree.mjs list must not mutate git branches");

    // Verify the suggested discard command actually cleans up the state-less orphan branch T-0063.
    const disc63 = runScript(WORKTREE_SCRIPT, ["T-0063", "discard", "--yes"], listEnv);
    assert.equal(disc63.status, 0, `discarding orphan T-0063 failed:\n${disc63.stdout}\n${disc63.stderr}`);
    assert.equal(branchExists(listAppDir, "bridge/T-0063"), false, "bridge/T-0063 should be deleted");
    return "active, stale closed & orphan branch listed accurately; read-only; orphan discard works";
  });

  // 52. board.mjs --check: custom fields declared in board/templates/*.md pass without warnings, while typos like proyecto: still fail
  await runCheck("[52/75] board.mjs --check: custom template fields allowed without warning, proyecto: still fails", async () => {
    const tplWork = path.join(tmpBase, "work-custom-tpl");
    const tplBoard = path.join(tplWork, "board");
    for (const sub of ["tasks", "results", "reviews", "rounds", "logs", "templates"]) {
      fs.mkdirSync(path.join(tplBoard, sub), { recursive: true });
    }
    fs.copyFileSync(path.join(ROOT, "work", "PROTOCOL.md"), path.join(tplWork, "PROTOCOL.md"));

    // Add custom fields to task, result, and review templates.
    const taskTpl = fs
      .readFileSync(path.join(ROOT, "work", "board", "templates", "task.md"), "utf8")
      .replace(/^isolation:.*$/m, (m) => `${m}\npriority:              # custom user field\nmodule:                # custom user field`);
    const resultTpl = fs
      .readFileSync(path.join(ROOT, "work", "board", "templates", "result.md"), "utf8")
      .replace(/^finished:.*$/m, (m) => `${m}\nduration_sec: 0        # custom user field`);
    const reviewTpl = fs
      .readFileSync(path.join(ROOT, "work", "board", "templates", "review.md"), "utf8")
      .replace(/^reviewed:.*$/m, (m) => `${m}\nscore: 5               # custom user field`);
    fs.writeFileSync(path.join(tplBoard, "templates", "task.md"), taskTpl, "utf8");
    fs.writeFileSync(path.join(tplBoard, "templates", "result.md"), resultTpl, "utf8");
    fs.writeFileSync(path.join(tplBoard, "templates", "review.md"), reviewTpl, "utf8");

    // Task, result, and review using the custom template fields -> 0 errors, 0 warnings.
    fs.writeFileSync(
      path.join(tplBoard, "tasks", "T-0201.md"),
      [
        "---",
        "id: T-0201",
        "title: Custom template fields",
        "created: 2026-01-01T00:00:00",
        "planner: claude",
        "executor: gemini",
        "reviewer: claude",
        "depends_on: []",
        "project:",
        "do_not_touch:",
        "effort: medium",
        "isolation:",
        "priority: high",
        "module: billing",
        "---",
        "",
        "## Deliverables",
        "- `README.md`: test",
        "",
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tplBoard, "results", "T-0201.md"),
      "---\nid: T-0201\nexecutor: gemini\nround: 1\nstatus: done\nfinished: 2026-01-01T00:01:00\nduration_sec: 42\n---\n\n## Summary\nDone.\n\n## Suggestions\nNone\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(tplBoard, "reviews", "T-0201.md"),
      "---\nid: T-0201\nreviewer: claude\nround: 1\nverdict: approved\nreviewed: 2026-01-01T00:02:00\nscore: 5\n---\n\n## Checks\n- [x] OK\n",
      "utf8"
    );

    const env = { BRIDGE_WORK_DIR: tplWork };
    const clean = runScript(BOARD_SCRIPT, ["--check"], env);
    assert.equal(clean.status, 0, `custom template fields should exit 0:\n${clean.stdout}\n${clean.stderr}`);
    assert.match(clean.stdout, /0 errors, 0 warnings/, `expected 0 errors & 0 warnings with custom template fields:\n${clean.stdout}`);

    // Add a task with custom field + Spanish typo `proyecto:` -> priority OK, proyecto: still errors.
    fs.writeFileSync(
      path.join(tplBoard, "tasks", "T-0202.md"),
      [
        "---",
        "id: T-0202",
        "title: Typo alongside custom field",
        "created: 2026-01-01T00:00:00",
        "planner: claude",
        "executor: gemini",
        "reviewer: claude",
        "depends_on: []",
        "proyecto: demo-app",
        "priority: low",
        "---",
        "",
        "## Deliverables",
        "- `README.md`: test",
        "",
      ].join("\n"),
      "utf8"
    );
    const withTypo = runScript(BOARD_SCRIPT, ["--check"], env);
    assert.equal(withTypo.status, 1, `proyecto: must still exit 1:\n${withTypo.stdout}`);
    assert.match(withTypo.stdout, /T-0202\.md \[proyecto\]:.*did you mean "project"/i, `missing proyecto error:\n${withTypo.stdout}`);
    assert.doesNotMatch(withTypo.stdout, /\[priority\]/, `priority must not be warned:\n${withTypo.stdout}`);

    // Even if someone accidentally put `proyecto:` in the template itself, it must never silence the typo check.
    fs.writeFileSync(
      path.join(tplBoard, "templates", "task.md"),
      taskTpl.replace(/^priority:.*$/m, (m) => `${m}\nproyecto:`),
      "utf8"
    );
    const evenInTpl = runScript(BOARD_SCRIPT, ["--check"], env);
    assert.equal(evenInTpl.status, 1, "bridge typo inside template must still fail");
    assert.match(evenInTpl.stdout, /T-0202\.md \[proyecto\]:.*did you mean "project"/i);
    return "task/result/review template fields accepted (0 warnings); proyecto: still fails even if in template";
  });

  // 53. gemini_wait "still running" returns real tool progress lines and 💬 narration when fake-agy delays after steps
  await runCheck("[53/75] gemini_wait: still running includes real tool lines and 💬 narration (afterStepsDelayMs)", async () => {
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0053.md"),
      makeTask({
        id: "T-0053",
        title: "gemini_wait still running with real steps",
        effort: "medium",
        deliverables: ["projects/demo/t53.txt"],
      }),
      "utf8"
    );
    writeScenario({
      messages: [
        "Creating the draft deliverable.",
        "Writing the board result.",
        "Checking Node version before finishing.",
      ],
      writes: [
        { path: "projects/demo/t53.txt", content: "still-running steps\n" },
        { path: "board/results/T-0053.md", content: makeResult({ id: "T-0053", round: 1, status: "done" }) },
      ],
      commands: ["node --version"],
      afterStepsDelayMs: 7000,
    });

    const del = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0053" } });
    assert.equal(del.isError, undefined, `T-0053 delegation failed: ${del.content[0]?.text}`);

    const wait1 = await client.callTool({ name: "gemini_wait", arguments: { task_id: "T-0053", seconds: 5 } });
    const text1 = wait1.content[0]?.text ?? "";
    assert.equal(wait1.isError, undefined, `first gemini_wait errored: ${text1}`);
    assert.match(text1, /still running/i, `expected "still running", got:\n${text1}`);
    assert.doesNotMatch(text1, /waiting for first step/i, `expected real progress lines instead of placeholder:\n${text1}`);
    assert.match(text1, /progress \(\d+ lines; live: node tools\/watch\.mjs T-0053\):/, `missing progress header:\n${text1}`);
    assert.match(text1, /💬 Checking Node version before finishing\./, `missing 💬 narration line:\n${text1}`);
    assert.match(text1, /> run_command node --version/, `missing real tool line:\n${text1}`);
    assert.match(text1, /done \(/, `missing tool done line:\n${text1}`);

    const wait2 = await client.callTool({ name: "gemini_wait", arguments: { task_id: "T-0053", seconds: 10 } });
    const text2 = wait2.content[0]?.text ?? "";
    assert.equal(wait2.isError, undefined, `second gemini_wait errored: ${text2}`);
    assert.match(text2, /^Verdict: ok\r?\n/, `expected Verdict: ok after finish, got:\n${text2}`);
    assert.match(text2, /T-0053: finished/, `expected finished summary, got:\n${text2}`);
    assert.match(text2, /model:\s*gemini-4-neon-medium/, `expected model line, got:\n${text2}`);
    return "still running showed 💬 + > run_command + done, then finished ok";
  });

  // 54. Per-project worktrees_dir: ignored subfolder inside project finds sibling walking up, keeps git status clean,
  //     supports round 2 reuse, worktree_links, diff/list/merge/discard; without worktrees_dir falls back to BRIDGE_WORKTREES_DIR
  await runCheck("[54/75] worktrees_dir: in-tree ignored folder finds sibling, clean git status, round 2, links, diff/list/merge/discard & default fallback", async () => {
    const wtDirBase = path.join(tmpBase, "wt-per-project-env");
    const wtDirWork = path.join(wtDirBase, "work");
    const wtDirBoard = path.join(wtDirWork, "board");
    const wtDirLogs = path.join(wtDirBoard, "logs");
    const wtDirProjectsRoot = path.join(wtDirBase, "projects");
    const wtDirDefaultWorktrees = path.join(wtDirBase, "default-worktrees");
    const wtDirProjectsConfig = path.join(wtDirBase, "projects.json");
    const inTreeAppDir = path.join(wtDirProjectsRoot, "in-tree-app");
    const defaultWtAppDir = path.join(wtDirProjectsRoot, "default-wt-app");
    const siblingDir = path.join(wtDirProjectsRoot, "shared-sibling");

    for (const sub of ["tasks", "results", "reviews", "rounds", "logs", "templates"]) {
      fs.mkdirSync(path.join(wtDirBoard, sub), { recursive: true });
    }
    fs.copyFileSync(path.join(ROOT, "work", "PROTOCOL.md"), path.join(wtDirWork, "PROTOCOL.md"));
    for (const tpl of fs.readdirSync(path.join(ROOT, "work", "board", "templates"))) {
      fs.copyFileSync(path.join(ROOT, "work", "board", "templates", tpl), path.join(wtDirBoard, "templates", tpl));
    }
    initGitRepo(wtDirWork);

    fs.mkdirSync(siblingDir, { recursive: true });
    fs.writeFileSync(path.join(siblingDir, "marker.txt"), "sibling-data\n", "utf8");

    fs.mkdirSync(path.join(inTreeAppDir, "ignored_deps"), { recursive: true });
    fs.writeFileSync(path.join(inTreeAppDir, "README.md"), "# in-tree-app\n", "utf8");
    fs.writeFileSync(path.join(inTreeAppDir, ".gitignore"), ".bridge-wt/\nignored_deps\n", "utf8");
    const WITNESS = "IN-TREE-WITNESS-DO-NOT-DELETE\n";
    const inTreeWitness = path.join(inTreeAppDir, "ignored_deps", "witness.txt");
    fs.writeFileSync(inTreeWitness, WITNESS, "utf8");
    initGitRepo(inTreeAppDir);
    const inTreeInitialHead = runGit(inTreeAppDir, ["rev-parse", "HEAD"]).trim();
    assert.equal(runGit(inTreeAppDir, ["status", "--porcelain=v1", "--untracked-files=all"]), "", "in-tree-app must start clean");

    fs.mkdirSync(defaultWtAppDir, { recursive: true });
    fs.writeFileSync(path.join(defaultWtAppDir, "README.md"), "# default-wt-app\n", "utf8");
    initGitRepo(defaultWtAppDir);

    fs.writeFileSync(
      wtDirProjectsConfig,
      JSON.stringify(
        {
          projects: {
            "in-tree-app": {
              isolation: "worktree",
              worktrees_dir: ".bridge-wt",
              worktree_links: ["ignored_deps"],
            },
            "default-wt-app": {
              isolation: "worktree",
            },
          },
        },
        null,
        2
      ),
      "utf8"
    );

    const wtDirEnv = {
      BRIDGE_WORK_DIR: wtDirWork,
      BRIDGE_PROJECTS_ROOT: wtDirProjectsRoot,
      BRIDGE_PROJECTS_CONFIG: wtDirProjectsConfig,
      BRIDGE_WORKTREES_DIR: wtDirDefaultWorktrees,
    };

    const waitLocalState = async (taskId, timeoutMs = 15000) => {
      const deadline = Date.now() + timeoutMs;
      const stFile = path.join(wtDirLogs, `${taskId}.state.json`);
      while (Date.now() < deadline) {
        if (fs.existsSync(stFile)) {
          try {
            const st = JSON.parse(fs.readFileSync(stFile, "utf8"));
            if (st.status !== "running") return st;
          } catch {}
        }
        await sleep(100);
      }
      throw new Error(`Timed out waiting for ${taskId} in wt-per-project-env`);
    };

    const wt71Dir = path.join(inTreeAppDir, ".bridge-wt", "in-tree-app-T-0071");
    const wt72Dir = path.join(inTreeAppDir, ".bridge-wt", "in-tree-app-T-0072");
    const wt73Dir = path.join(wtDirDefaultWorktrees, "default-wt-app-T-0073");

    const localClient = await openGemini(wtDirEnv);
    try {
      // Subcheck A: in-tree worktree finds sibling walking up from cwd, git status stays empty during & after, links & round 2 work.
      fs.writeFileSync(
        path.join(wtDirBoard, "tasks", "T-0071.md"),
        makeTask({
          id: "T-0071",
          title: "In-tree worktrees_dir sibling lookup",
          project: "in-tree-app",
          effort: "medium",
          isolation: "worktree",
          deliverables: ["src/found-sibling.txt", "src/round2.txt"],
        }),
        "utf8"
      );
      writeScenario({
        delayMs: 800,
        writes: [
          { path: "src/found-sibling.txt", content: "found shared-sibling\n", ifAncestorHas: "shared-sibling" },
          { path: path.join(wtDirBoard, "results", "T-0071.md"), content: makeResult({ id: "T-0071", round: 1, status: "done" }) },
        ],
      });

      const del71 = await localClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0071" } });
      assert.equal(del71.isError, undefined, `T-0071 delegation failed: ${del71.content[0]?.text}`);
      worktreeLinksToUnlink.push(path.join(wt71Dir, "ignored_deps"));
      const del71Text = del71.content[0]?.text ?? "";
      assert.ok(del71Text.includes(wt71Dir), `delegation reply missing in-tree worktree path:\n${del71Text}`);
      assert.doesNotMatch(del71Text, /has uncommitted changes/i, `original project must not look dirty due to ignored worktrees_dir:\n${del71Text}`);

      // Verify DURING execution: worktree exists inside project AND original project git status is empty.
      assert.equal(fs.existsSync(wt71Dir), true, "in-tree worktree folder must exist during task");
      assert.equal(
        runGit(inTreeAppDir, ["status", "--porcelain=v1", "--untracked-files=all"]),
        "",
        "original project git status must stay empty DURING in-tree worktree task"
      );

      const s71 = await waitLocalState("T-0071");
      assert.equal(s71.status, "finished", `T-0071 expected finished, got ${s71.status}`);
      assert.equal(s71.integrity, "ok", `T-0071 unexpected integrity: ${s71.integrity}`);
      assert.deepEqual(s71.worktree, { dir: wt71Dir, branch: "bridge/T-0071", base: inTreeInitialHead });
      assert.equal(
        fs.readFileSync(path.join(wt71Dir, "src", "found-sibling.txt"), "utf8"),
        "found shared-sibling\n",
        "fake-agy inside in-tree worktree must find sibling folder walking up from cwd"
      );
      assert.equal(fs.existsSync(path.join(inTreeAppDir, "src", "found-sibling.txt")), false, "deliverable must not be written in original project");
      assert.equal(fs.lstatSync(path.join(wt71Dir, "ignored_deps")).isSymbolicLink(), true, "worktree_links must still link inside in-tree worktree");
      assert.equal(fs.readFileSync(path.join(wt71Dir, "ignored_deps", "witness.txt"), "utf8"), WITNESS);
      assert.deepEqual(s71.files.changed, ["src/found-sibling.txt"], `unexpected changed files: ${JSON.stringify(s71.files.changed)}`);
      assert.equal(
        runGit(inTreeAppDir, ["status", "--porcelain=v1", "--untracked-files=all"]),
        "",
        "original project git status must stay empty AFTER in-tree worktree task"
      );

      const expectedWt71Line = `   worktree: ${wt71Dir} · branch bridge/T-0071 from ${inTreeInitialHead.slice(0, 7)}`;
      const st71 = await localClient.callTool({ name: "gemini_status", arguments: { task_id: "T-0071" } });
      assert.ok((st71.content[0]?.text ?? "").includes(expectedWt71Line), `gemini_status missing in-tree worktree line:\n${st71.content[0]?.text}`);
      const wt71WaitTool = await localClient.callTool({ name: "gemini_wait", arguments: { task_id: "T-0071" } });
      assert.ok((wt71WaitTool.content[0]?.text ?? "").includes(expectedWt71Line), `gemini_wait missing in-tree worktree line:\n${wt71WaitTool.content[0]?.text}`);
      const wt71WaitCli = runScript(WAIT_SCRIPT, ["T-0071"], wtDirEnv);
      assert.equal(wt71WaitCli.status, 0, `wait.mjs failed:\n${wt71WaitCli.stdout}\n${wt71WaitCli.stderr}`);
      assert.ok(wt71WaitCli.stdout.includes(expectedWt71Line), `wait.mjs missing in-tree worktree line:\n${wt71WaitCli.stdout}`);

      // Round 2 reuse in the same in-tree worktree.
      fs.writeFileSync(
        path.join(wtDirBoard, "reviews", "T-0071.md"),
        makeReview({ id: "T-0071", round: 1, verdict: "changes", notes: "Add round 2 file." }),
        "utf8"
      );
      writeScenario({
        writes: [
          { path: "src/round2.txt", content: "round 2 in-tree\n" },
          { path: path.join(wtDirBoard, "results", "T-0071.md"), content: makeResult({ id: "T-0071", round: 2, status: "done" }) },
        ],
      });
      const del71r2 = await localClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0071", note: "Round 2" } });
      assert.equal(del71r2.isError, undefined, `T-0071 round 2 failed: ${del71r2.content[0]?.text}`);
      assert.match(del71r2.content[0]?.text ?? "", /\[reused\]/, `round 2 should reuse in-tree worktree:\n${del71r2.content[0]?.text}`);
      const s71r2 = await waitLocalState("T-0071");
      assert.equal(s71r2.round, 2);
      assert.equal(s71r2.status, "finished");
      assert.equal(s71r2.integrity, "ok");
      assert.deepEqual(s71r2.worktree, { dir: wt71Dir, branch: "bridge/T-0071", base: inTreeInitialHead });
      assert.equal(fs.readFileSync(path.join(wt71Dir, "src", "found-sibling.txt"), "utf8"), "found shared-sibling\n");
      assert.deepEqual(s71r2.files.changed, ["src/round2.txt"], `round 2 changed mismatch: ${JSON.stringify(s71r2.files.changed)}`);
      assert.equal(runGit(inTreeAppDir, ["status", "--porcelain=v1", "--untracked-files=all"]), "", "original git status must stay empty after round 2");

      // Subcheck B: worktree.mjs diff, list (including orphan inside .bridge-wt, ignoring foreign folder), merge, and discard.
      const orphanDir = path.join(inTreeAppDir, ".bridge-wt", "in-tree-app-T-0098");
      const foreignDir = path.join(inTreeAppDir, ".bridge-wt", "other-tool-session");
      fs.mkdirSync(orphanDir, { recursive: true });
      fs.mkdirSync(foreignDir, { recursive: true });

      const diff71 = runScript(WORKTREE_SCRIPT, ["T-0071", "diff"], wtDirEnv);
      assert.equal(diff71.status, 0, `diff T-0071 failed:\n${diff71.stdout}\n${diff71.stderr}`);
      assert.ok(diff71.stdout.includes(wt71Dir), `diff missing in-tree worktree path:\n${diff71.stdout}`);
      assert.match(diff71.stdout, /src\/found-sibling\.txt/, `diff missing found-sibling.txt:\n${diff71.stdout}`);
      assert.match(diff71.stdout, /src\/round2\.txt/, `diff missing round2.txt:\n${diff71.stdout}`);

      const listRes = runScript(WORKTREE_SCRIPT, ["list"], wtDirEnv);
      assert.equal(listRes.status, 0, `list failed:\n${listRes.stdout}\n${listRes.stderr}`);
      assert.match(
        listRes.stdout,
        new RegExp(`T-0071\\s*\\|\\s*in-tree-app\\s*\\|\\s*bridge/T-0071\\s*\\|\\s*exists\\s*\\|\\s*${inTreeInitialHead.slice(0, 7)}\\s*\\|\\s*yes\\s*\\|\\s*to review\\s*\\|`),
        `list missing active T-0071 in .bridge-wt:\n${listRes.stdout}`
      );
      assert.match(listRes.stdout, /T-0098\s*\|\s*in-tree-app\s*\|\s*bridge\/T-0098 \(missing\)\s*\|\s*exists.*stale/, `list should detect orphan T-0098 in .bridge-wt:\n${listRes.stdout}`);
      assert.doesNotMatch(listRes.stdout, /other-tool-session/, `list must ignore unrelated non-bridge folders in shared worktrees_dir:\n${listRes.stdout}`);

      fs.rmSync(orphanDir, { recursive: true, force: true });
      fs.rmSync(foreignDir, { recursive: true, force: true });

      const merge71 = runScript(WORKTREE_SCRIPT, ["T-0071", "merge"], wtDirEnv);
      assert.equal(merge71.status, 0, `merge T-0071 failed:\n${merge71.stdout}\n${merge71.stderr}`);
      assert.match(merge71.stdout, /Unlinked worktree_links safely.*ignored_deps/, `merge should unlink ignored_deps:\n${merge71.stdout}`);
      assert.equal(fs.existsSync(wt71Dir), false, "wt71Dir must be removed after merge");
      assert.equal(branchExists(inTreeAppDir, "bridge/T-0071"), false, "bridge/T-0071 must be deleted after merge");
      assert.equal(fs.readFileSync(inTreeWitness, "utf8"), WITNESS, "witness must survive merge intact");
      const statusAfterMerge = runGit(inTreeAppDir, ["status", "--porcelain=v1", "--untracked-files=all"]);
      assert.doesNotMatch(statusAfterMerge, /\.bridge-wt/, `.bridge-wt must not appear in git status:\n${statusAfterMerge}`);
      assert.match(statusAfterMerge, /A  src\/found-sibling\.txt/, `merged file missing from staged status:\n${statusAfterMerge}`);
      runGit(inTreeAppDir, ["-c", "user.name=claude", "-c", "user.email=claude@example.com", "-c", "commit.gpgsign=false", "commit", "-m", "T-0071: integrate"]);
      assert.equal(runGit(inTreeAppDir, ["status", "--porcelain=v1", "--untracked-files=all"]), "", "original git status must be empty after committing merge");

      // Discard with in-tree worktrees_dir.
      fs.writeFileSync(
        path.join(wtDirBoard, "tasks", "T-0072.md"),
        makeTask({
          id: "T-0072",
          title: "In-tree worktrees_dir discard test",
          project: "in-tree-app",
          effort: "medium",
          isolation: "worktree",
          deliverables: ["src/to-discard.txt"],
        }),
        "utf8"
      );
      writeScenario({
        writes: [
          { path: "src/to-discard.txt", content: "discard me\n" },
          { path: path.join(wtDirBoard, "results", "T-0072.md"), content: makeResult({ id: "T-0072", round: 1, status: "done" }) },
        ],
      });
      const del72 = await localClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0072" } });
      assert.equal(del72.isError, undefined, `T-0072 delegation failed: ${del72.content[0]?.text}`);
      worktreeLinksToUnlink.push(path.join(wt72Dir, "ignored_deps"));
      await waitLocalState("T-0072");

      const disc72 = runScript(WORKTREE_SCRIPT, ["T-0072", "discard", "--yes"], wtDirEnv);
      assert.equal(disc72.status, 0, `discard T-0072 failed:\n${disc72.stdout}\n${disc72.stderr}`);
      assert.equal(fs.existsSync(wt72Dir), false, "wt72Dir must be removed after discard");
      assert.equal(branchExists(inTreeAppDir, "bridge/T-0072"), false, "bridge/T-0072 must be deleted after discard");
      assert.equal(fs.readFileSync(inTreeWitness, "utf8"), WITNESS, "witness must survive discard intact");
      assert.equal(runGit(inTreeAppDir, ["status", "--porcelain=v1", "--untracked-files=all"]), "", "original git status must stay empty after discard");

      // Subcheck C: project WITHOUT worktrees_dir keeps using BRIDGE_WORKTREES_DIR (and cannot find sibling walking up).
      fs.writeFileSync(
        path.join(wtDirBoard, "tasks", "T-0073.md"),
        makeTask({
          id: "T-0073",
          title: "Default worktrees dir fallback test",
          project: "default-wt-app",
          effort: "medium",
          isolation: "worktree",
          deliverables: ["src/always.txt"],
        }),
        "utf8"
      );
      writeScenario({
        writes: [
          { path: "src/found-sibling.txt", content: "should not be written\n", ifAncestorHas: "shared-sibling" },
          { path: "src/always.txt", content: "default worktree ok\n" },
          { path: path.join(wtDirBoard, "results", "T-0073.md"), content: makeResult({ id: "T-0073", round: 1, status: "done" }) },
        ],
      });
      const del73 = await localClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0073" } });
      assert.equal(del73.isError, undefined, `T-0073 delegation failed: ${del73.content[0]?.text}`);
      const s73 = await waitLocalState("T-0073");
      assert.equal(s73.worktree?.dir, wt73Dir, `without worktrees_dir expected ${wt73Dir}, got ${s73.worktree?.dir}`);
      assert.equal(fs.existsSync(path.join(wt73Dir, "src", "always.txt")), true);
      assert.equal(
        fs.existsSync(path.join(wt73Dir, "src", "found-sibling.txt")),
        false,
        "from external BRIDGE_WORKTREES_DIR walking up must NOT find projects/shared-sibling"
      );

      const disc73 = runScript(WORKTREE_SCRIPT, ["T-0073", "discard", "--yes"], wtDirEnv);
      assert.equal(disc73.status, 0, `discard T-0073 failed:\n${disc73.stdout}\n${disc73.stderr}`);
    } finally {
      await localClient.close().catch(() => {});
    }
    return "in-tree .bridge-wt found sibling, git status empty during/after, r2/links/diff/list/merge/discard & default fallback ok";
  });

  // 55. worktrees_dir validation: unignored, project root, .git, and non-string fail with 0 spawns; absolute external path works
  await runCheck("[55/75] worktrees_dir validation: unignored/root/.git/non-string fail (0 spawns); absolute external path works", async () => {
    const valBase = path.join(tmpBase, "wt-dir-val-env");
    const valWork = path.join(valBase, "work");
    const valBoard = path.join(valWork, "board");
    const valLogs = path.join(valBoard, "logs");
    const valProjectsRoot = path.join(valBase, "projects");
    const valAppDir = path.join(valProjectsRoot, "val-wt-app");
    const valDefaultWt = path.join(valBase, "default-worktrees");
    const valExternalWt = path.join(valBase, "custom-abs-worktrees");
    const valProjectsConfig = path.join(valBase, "projects.json");

    for (const sub of ["tasks", "results", "reviews", "rounds", "logs", "templates"]) {
      fs.mkdirSync(path.join(valBoard, sub), { recursive: true });
    }
    fs.copyFileSync(path.join(ROOT, "work", "PROTOCOL.md"), path.join(valWork, "PROTOCOL.md"));
    for (const tpl of fs.readdirSync(path.join(ROOT, "work", "board", "templates"))) {
      fs.copyFileSync(path.join(ROOT, "work", "board", "templates", tpl), path.join(valBoard, "templates", tpl));
    }
    initGitRepo(valWork);

    fs.mkdirSync(valAppDir, { recursive: true });
    fs.writeFileSync(path.join(valAppDir, "README.md"), "# val-wt-app\n", "utf8");
    fs.writeFileSync(path.join(valAppDir, ".gitignore"), "node_modules\n", "utf8");
    initGitRepo(valAppDir);

    fs.writeFileSync(
      path.join(valBoard, "tasks", "T-0074.md"),
      makeTask({
        id: "T-0074",
        title: "worktrees_dir validation test",
        project: "val-wt-app",
        effort: "medium",
        isolation: "worktree",
        deliverables: ["src/abs.txt"],
      }),
      "utf8"
    );

    const valEnv = {
      BRIDGE_WORK_DIR: valWork,
      BRIDGE_PROJECTS_ROOT: valProjectsRoot,
      BRIDGE_PROJECTS_CONFIG: valProjectsConfig,
      BRIDGE_WORKTREES_DIR: valDefaultWt,
    };
    const setValCfg = (wtDir) => {
      fs.writeFileSync(
        valProjectsConfig,
        JSON.stringify({ projects: { "val-wt-app": { isolation: "worktree", worktrees_dir: wtDir } } }, null, 2),
        "utf8"
      );
    };

    const valClient = await openGemini(valEnv);
    try {
      const spawnsBefore = readFakeLog().length;

      // 1. Unignored folder inside project -> error, 0 spawns.
      setValCfg(".unignored-wt");
      const rUnignored = await valClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0074" } });
      assert.equal(rUnignored.isError, true, "unignored worktrees_dir must fail");
      assert.match(rUnignored.content[0]?.text ?? "", /not ignored by git.*git check-ignore/i, `unexpected message:\n${rUnignored.content[0]?.text}`);
      assert.equal(readFakeLog().length, spawnsBefore, "fake-agy must NOT be launched on unignored worktrees_dir");

      // 2. Project root itself (".") -> error, 0 spawns.
      setValCfg(".");
      const rRoot = await valClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0074" } });
      assert.equal(rRoot.isError, true, 'worktrees_dir "." must fail');
      assert.match(rRoot.content[0]?.text ?? "", /project folder itself/i);
      assert.equal(readFakeLog().length, spawnsBefore, 'fake-agy must NOT be launched on worktrees_dir "."');

      // 3. Inside .git/ -> error, 0 spawns.
      setValCfg(".git/custom-wt");
      const rDotGit = await valClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0074" } });
      assert.equal(rDotGit.isError, true, "worktrees_dir inside .git must fail");
      assert.match(rDotGit.content[0]?.text ?? "", /inside \.git\//i);
      assert.equal(readFakeLog().length, spawnsBefore, "fake-agy must NOT be launched on .git worktrees_dir");

      // 4. Non-string worktrees_dir -> error, 0 spawns.
      setValCfg(123);
      const rNonStr = await valClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0074" } });
      assert.equal(rNonStr.isError, true, "non-string worktrees_dir must fail");
      assert.match(rNonStr.content[0]?.text ?? "", /must be a path string/i);
      assert.equal(readFakeLog().length, spawnsBefore, "fake-agy must NOT be launched on non-string worktrees_dir");

      // 5. Absolute path OUTSIDE project (no .gitignore needed) -> works end-to-end with diff/list/discard.
      setValCfg(valExternalWt);
      writeScenario({
        writes: [
          { path: "src/abs.txt", content: "absolute external worktrees_dir ok\n" },
          { path: path.join(valBoard, "results", "T-0074.md"), content: makeResult({ id: "T-0074", round: 1, status: "done" }) },
        ],
      });
      const rAbs = await valClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0074" } });
      assert.equal(rAbs.isError, undefined, `absolute external worktrees_dir failed: ${rAbs.content[0]?.text}`);
      const expectedAbsWt = path.join(valExternalWt, "val-wt-app-T-0074");

      const deadline = Date.now() + 15000;
      let st74 = null;
      while (Date.now() < deadline) {
        const f = path.join(valLogs, "T-0074.state.json");
        if (fs.existsSync(f)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(f, "utf8"));
            if (parsed.status !== "running") {
              st74 = parsed;
              break;
            }
          } catch {}
        }
        await sleep(100);
      }
      assert.ok(st74 && st74.status === "finished", "T-0074 with absolute worktrees_dir should finish");
      assert.equal(st74.worktree?.dir, expectedAbsWt);
      assert.equal(fs.readFileSync(path.join(expectedAbsWt, "src", "abs.txt"), "utf8"), "absolute external worktrees_dir ok\n");

      const listAbs = runScript(WORKTREE_SCRIPT, ["list"], valEnv);
      assert.equal(listAbs.status, 0, `list failed:\n${listAbs.stdout}\n${listAbs.stderr}`);
      assert.match(listAbs.stdout, /T-0074\s*\|\s*val-wt-app\s*\|\s*bridge\/T-0074\s*\|\s*exists/, `list missing T-0074:\n${listAbs.stdout}`);

      const diffAbs = runScript(WORKTREE_SCRIPT, ["T-0074", "diff"], valEnv);
      assert.equal(diffAbs.status, 0, `diff failed:\n${diffAbs.stdout}\n${diffAbs.stderr}`);
      assert.match(diffAbs.stdout, /src\/abs\.txt/);

      const discAbs = runScript(WORKTREE_SCRIPT, ["T-0074", "discard", "--yes"], valEnv);
      assert.equal(discAbs.status, 0, `discard failed:\n${discAbs.stdout}\n${discAbs.stderr}`);
      assert.equal(fs.existsSync(expectedAbsWt), false, "expectedAbsWt must be removed after discard");
    } finally {
      await valClient.close().catch(() => {});
    }
    return "unignored/root/.git/non-string rejected with 0 spawns; absolute external worktrees_dir ok";
  });

  // 56. worktree_links wildcards (*, ?), ! exclusions, tracked silent skip, unmatched info note, object wildcard & ** warnings, safe unlink
  await runCheck("[56/75] worktree_links wildcards: db/* links/copies ignored, skips tracked silently, ! excludes, unmatched & object wildcard warned", async () => {
    const wcBase = path.join(tmpBase, "wt-wildcards-env");
    const wcWork = path.join(wcBase, "work");
    const wcBoard = path.join(wcWork, "board");
    const wcLogs = path.join(wcBoard, "logs");
    const wcProjectsRoot = path.join(wcBase, "projects");
    const wcAppDir = path.join(wcProjectsRoot, "wc-app");
    const wcWorktreesDir = path.join(wcBase, "worktrees");
    const wcProjectsConfig = path.join(wcBase, "projects.json");

    for (const sub of ["tasks", "results", "reviews", "rounds", "logs", "templates"]) {
      fs.mkdirSync(path.join(wcBoard, sub), { recursive: true });
    }
    fs.copyFileSync(path.join(ROOT, "work", "PROTOCOL.md"), path.join(wcWork, "PROTOCOL.md"));
    for (const tpl of fs.readdirSync(path.join(ROOT, "work", "board", "templates"))) {
      fs.copyFileSync(path.join(ROOT, "work", "board", "templates", tpl), path.join(wcBoard, "templates", tpl));
    }
    initGitRepo(wcWork);

    // Build wc-app with db/ containing tracked schema.sql + ignored files/folders + excluded .bak/_cache.
    fs.mkdirSync(path.join(wcAppDir, "db", "ignored_sub"), { recursive: true });
    fs.mkdirSync(path.join(wcAppDir, "db", "_cache"), { recursive: true });
    fs.mkdirSync(path.join(wcAppDir, "extra"), { recursive: true });
    fs.writeFileSync(path.join(wcAppDir, "README.md"), "# wc-app\n", "utf8");
    fs.writeFileSync(
      path.join(wcAppDir, ".gitignore"),
      ["db/*", "!db/schema.sql", "extra/*.ini", ""].join("\n"),
      "utf8"
    );
    const TRACKED_SQL = "-- tracked schema\nCREATE TABLE items (id INT);\n";
    const SUB_WITNESS = "WC-SUB-WITNESS-DO-NOT-DELETE\n";
    const DATA_TEXT = "ignored-sqlite-bytes\n";
    fs.writeFileSync(path.join(wcAppDir, "db", "schema.sql"), TRACKED_SQL, "utf8");
    fs.writeFileSync(path.join(wcAppDir, "db", "data.db"), DATA_TEXT, "utf8");
    fs.writeFileSync(path.join(wcAppDir, "db", "old.bak"), "backup\n", "utf8");
    fs.writeFileSync(path.join(wcAppDir, "db", "ignored_sub", "witness.txt"), SUB_WITNESS, "utf8");
    fs.writeFileSync(path.join(wcAppDir, "db", "_cache", "temp.txt"), "cache\n", "utf8");
    fs.writeFileSync(path.join(wcAppDir, "extra", "cfg1.ini"), "a=1\n", "utf8");
    fs.writeFileSync(path.join(wcAppDir, "extra", "cfg2.ini"), "a=2\n", "utf8");
    fs.writeFileSync(path.join(wcAppDir, "extra", "cfg10.ini"), "a=10\n", "utf8");
    initGitRepo(wcAppDir);

    fs.writeFileSync(
      wcProjectsConfig,
      JSON.stringify(
        {
          projects: {
            "wc-app": {
              isolation: "worktree",
              worktree_links: [
                "db/*",
                "db/data.db",
                "!db/*.bak",
                "!db/_cache",
                "extra/cfg?.ini",
                "no_match_dir/*",
                "db/**",
                { path: "db/*", from: "../other" },
                { path: "alias_dir", from: "../other/*" },
              ],
            },
          },
        },
        null,
        2
      ),
      "utf8"
    );

    fs.writeFileSync(
      path.join(wcBoard, "tasks", "T-0081.md"),
      makeTask({
        id: "T-0081",
        title: "Worktree links wildcards test",
        project: "wc-app",
        effort: "medium",
        isolation: "worktree",
        deliverables: ["src/wc.txt"],
      }),
      "utf8"
    );

    const wcEnv = {
      BRIDGE_WORK_DIR: wcWork,
      BRIDGE_PROJECTS_ROOT: wcProjectsRoot,
      BRIDGE_PROJECTS_CONFIG: wcProjectsConfig,
      BRIDGE_WORKTREES_DIR: wcWorktreesDir,
    };
    const wt81Dir = path.join(wcWorktreesDir, "wc-app-T-0081");

    const wcClient = await openGemini(wcEnv);
    try {
      writeScenario({
        writes: [
          { path: "db/data.db", content: "modified-in-worktree\n" },
          { path: "src/wc.txt", content: "wildcards ok\n" },
          { path: path.join(wcBoard, "results", "T-0081.md"), content: makeResult({ id: "T-0081", round: 1, status: "done" }) },
        ],
      });

      const del81 = await wcClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0081" } });
      assert.equal(del81.isError, undefined, `T-0081 delegation failed: ${del81.content[0]?.text}`);
      worktreeLinksToUnlink.push(path.join(wt81Dir, "db", "ignored_sub"));
      const delText = del81.content[0]?.text ?? "";

      assert.match(delText, /Worktree links.*db\/ignored_sub/, `missing linked db/ignored_sub:\n${delText}`);
      // Stable order & deduplicated copies: db/data.db once, followed by extra/cfg1.ini, extra/cfg2.ini (cfg10.ini does NOT match cfg?.ini).
      assert.match(delText, /Worktree copies.*db\/data\.db, extra\/cfg1\.ini, extra\/cfg2\.ini/, `unexpected copies order/dedup:\n${delText}`);
      assert.doesNotMatch(delText, /schema\.sql/i, `tracked db/schema.sql must be skipped silently without warning:\n${delText}`);
      assert.match(delText, /Note: worktree_links: pattern "no_match_dir\/\*" matched nothing/i, `missing info note for unmatched wildcard:\n${delText}`);
      assert.match(delText, /skipped "db\/\*\*".*"\*\*" recursive wildcards are not supported/i, `missing warning for **:\n${delText}`);
      assert.match(delText, /skipped object entry for "db\/\*".*wildcards are only supported in plain string/i, `missing warning for object path wildcard:\n${delText}`);
      assert.match(delText, /skipped object entry for "alias_dir".*wildcards are only supported in plain string/i, `missing warning for object from wildcard:\n${delText}`);

      const deadline = Date.now() + 15000;
      let s81 = null;
      while (Date.now() < deadline) {
        const f = path.join(wcLogs, "T-0081.state.json");
        if (fs.existsSync(f)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(f, "utf8"));
            if (parsed.status !== "running") {
              s81 = parsed;
              break;
            }
          } catch {}
        }
        await sleep(100);
      }
      assert.ok(s81 && s81.status === "finished", "T-0081 should finish");
      assert.deepEqual(s81.files.changed, ["src/wc.txt"], `unexpected changed files: ${JSON.stringify(s81.files.changed)}`);

      // Tracked file intact (not symlink, original content); ignored folder linked; ignored files copied & isolated; excluded absent.
      assert.equal(fs.lstatSync(path.join(wt81Dir, "db", "schema.sql")).isSymbolicLink(), false, "tracked schema.sql must remain a normal file");
      assert.equal(fs.readFileSync(path.join(wt81Dir, "db", "schema.sql"), "utf8").replace(/\r\n/g, "\n"), TRACKED_SQL);
      assert.equal(fs.lstatSync(path.join(wt81Dir, "db", "ignored_sub")).isSymbolicLink(), true, "db/ignored_sub must be a symlink/junction");
      assert.equal(fs.readFileSync(path.join(wt81Dir, "db", "ignored_sub", "witness.txt"), "utf8"), SUB_WITNESS);
      assert.equal(fs.lstatSync(path.join(wt81Dir, "db", "data.db")).isSymbolicLink(), false, "db/data.db must be a copy");
      assert.equal(fs.readFileSync(path.join(wt81Dir, "db", "data.db"), "utf8"), "modified-in-worktree\n");
      assert.equal(fs.readFileSync(path.join(wcAppDir, "db", "data.db"), "utf8"), DATA_TEXT, "original db/data.db must be untouched");
      assert.equal(fs.existsSync(path.join(wt81Dir, "db", "old.bak")), false, "!db/*.bak must exclude db/old.bak");
      assert.equal(fs.existsSync(path.join(wt81Dir, "db", "_cache")), false, "!db/_cache must exclude db/_cache");
      assert.equal(fs.existsSync(path.join(wt81Dir, "extra", "cfg1.ini")), true, "cfg?.ini must match cfg1.ini");
      assert.equal(fs.existsSync(path.join(wt81Dir, "extra", "cfg2.ini")), true, "cfg?.ini must match cfg2.ini");
      assert.equal(fs.existsSync(path.join(wt81Dir, "extra", "cfg10.ini")), false, "cfg?.ini must NOT match cfg10.ini");

      const disc81 = runScript(WORKTREE_SCRIPT, ["T-0081", "discard", "--yes"], wcEnv);
      assert.equal(disc81.status, 0, `discard T-0081 failed:\n${disc81.stdout}\n${disc81.stderr}`);
      assert.match(disc81.stdout, /Unlinked worktree_links safely.*db\/ignored_sub/, `discard must unlink wildcard link db/ignored_sub:\n${disc81.stdout}`);
      assert.equal(fs.existsSync(wt81Dir), false, "wt81Dir must be removed after discard");
      assert.equal(fs.readFileSync(path.join(wcAppDir, "db", "ignored_sub", "witness.txt"), "utf8"), SUB_WITNESS, "witness in wildcard-linked dir MUST survive discard");
    } finally {
      await wcClient.close().catch(() => {});
    }
    return "db/* & cfg?.ini expanded/deduped, tracked silent, ! excluded, unmatched & object wildcard warned, witness safe";
  });

  // 57. worktree_links `from` with leading `~` expands against HOME/USERPROFILE
  await runCheck("[57/75] worktree_links: leading ~ in `from` expands against temporary HOME/USERPROFILE", async () => {
    const tildeBase = path.join(tmpBase, "wt-tilde-env");
    const tildeHome = path.join(tildeBase, "fake-home");
    const tildeWork = path.join(tildeBase, "work");
    const tildeBoard = path.join(tildeWork, "board");
    const tildeLogs = path.join(tildeBoard, "logs");
    const tildeProjectsRoot = path.join(tildeBase, "projects");
    const tildeAppDir = path.join(tildeProjectsRoot, "tilde-app");
    const tildeWorktreesDir = path.join(tildeBase, "worktrees");
    const tildeProjectsConfig = path.join(tildeBase, "projects.json");

    for (const sub of ["tasks", "results", "reviews", "rounds", "logs", "templates"]) {
      fs.mkdirSync(path.join(tildeBoard, sub), { recursive: true });
    }
    fs.copyFileSync(path.join(ROOT, "work", "PROTOCOL.md"), path.join(tildeWork, "PROTOCOL.md"));
    for (const tpl of fs.readdirSync(path.join(ROOT, "work", "board", "templates"))) {
      fs.copyFileSync(path.join(ROOT, "work", "board", "templates", tpl), path.join(tildeBoard, "templates", tpl));
    }
    initGitRepo(tildeWork);

    const homeSharedPhp = path.join(tildeHome, "shared", "php");
    const homeSharedIni = path.join(tildeHome, "shared", "php.ini");
    const HOME_WITNESS = "TILDE-HOME-WITNESS-DO-NOT-DELETE\n";
    fs.mkdirSync(homeSharedPhp, { recursive: true });
    fs.writeFileSync(path.join(homeSharedPhp, "witness.txt"), HOME_WITNESS, "utf8");
    fs.writeFileSync(homeSharedIni, "display_errors=1\n", "utf8");

    fs.mkdirSync(tildeAppDir, { recursive: true });
    fs.writeFileSync(path.join(tildeAppDir, "README.md"), "# tilde-app\n", "utf8");
    fs.writeFileSync(path.join(tildeAppDir, ".gitignore"), "php\nphp.ini\n", "utf8");
    initGitRepo(tildeAppDir);

    fs.writeFileSync(
      tildeProjectsConfig,
      JSON.stringify(
        {
          projects: {
            "tilde-app": {
              isolation: "worktree",
              worktree_links: [
                { path: "php", from: "~/shared/php" },
                { path: "php.ini", from: "~/shared/php.ini" },
              ],
            },
          },
        },
        null,
        2
      ),
      "utf8"
    );

    fs.writeFileSync(
      path.join(tildeBoard, "tasks", "T-0082.md"),
      makeTask({
        id: "T-0082",
        title: "Tilde from worktree_links test",
        project: "tilde-app",
        effort: "medium",
        isolation: "worktree",
        deliverables: ["src/tilde.txt"],
      }),
      "utf8"
    );

    const tildeEnv = {
      HOME: tildeHome,
      USERPROFILE: tildeHome,
      BRIDGE_WORK_DIR: tildeWork,
      BRIDGE_PROJECTS_ROOT: tildeProjectsRoot,
      BRIDGE_PROJECTS_CONFIG: tildeProjectsConfig,
      BRIDGE_WORKTREES_DIR: tildeWorktreesDir,
    };
    const wt82Dir = path.join(tildeWorktreesDir, "tilde-app-T-0082");

    const tildeClient = await openGemini(tildeEnv);
    try {
      writeScenario({
        writes: [
          { path: "php.ini", content: "display_errors=0\n" },
          { path: "src/tilde.txt", content: "tilde ok\n" },
          { path: path.join(tildeBoard, "results", "T-0082.md"), content: makeResult({ id: "T-0082", round: 1, status: "done" }) },
        ],
      });

      const del82 = await tildeClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0082" } });
      assert.equal(del82.isError, undefined, `T-0082 delegation failed: ${del82.content[0]?.text}`);
      worktreeLinksToUnlink.push(path.join(wt82Dir, "php"));
      const delText = del82.content[0]?.text ?? "";
      assert.match(delText, /Worktree links.*php \(from /, `missing linked php from ~:\n${delText}`);
      assert.ok(delText.includes(homeSharedPhp), `expected expanded home path ${homeSharedPhp} in reply:\n${delText}`);
      assert.match(delText, /Worktree copies.*php\.ini \(from /, `missing copied php.ini from ~:\n${delText}`);

      const deadline = Date.now() + 15000;
      let s82 = null;
      while (Date.now() < deadline) {
        const f = path.join(tildeLogs, "T-0082.state.json");
        if (fs.existsSync(f)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(f, "utf8"));
            if (parsed.status !== "running") {
              s82 = parsed;
              break;
            }
          } catch {}
        }
        await sleep(100);
      }
      assert.ok(s82 && s82.status === "finished", "T-0082 should finish");
      assert.equal(fs.lstatSync(path.join(wt82Dir, "php")).isSymbolicLink(), true, "php must be a symlink/junction");
      assert.equal(fs.readFileSync(path.join(wt82Dir, "php", "witness.txt"), "utf8"), HOME_WITNESS);
      assert.equal(fs.lstatSync(path.join(wt82Dir, "php.ini")).isSymbolicLink(), false, "php.ini must be a copy");
      assert.equal(fs.readFileSync(homeSharedIni, "utf8"), "display_errors=1\n", "original ~/shared/php.ini must be untouched");

      const disc82 = runScript(WORKTREE_SCRIPT, ["T-0082", "discard", "--yes"], tildeEnv);
      assert.equal(disc82.status, 0, `discard T-0082 failed:\n${disc82.stdout}\n${disc82.stderr}`);
      assert.equal(fs.readFileSync(path.join(homeSharedPhp, "witness.txt"), "utf8"), HOME_WITNESS, "~/shared/php witness must survive discard");
    } finally {
      await tildeClient.close().catch(() => {});
    }
    return "~/shared/php linked & ~/shared/php.ini copied using temp HOME/USERPROFILE; witness intact";
  });

  // 58. worktree.mjs list --stale, --json, and unignored worktrees_dir footer warning
  await runCheck("[58/75] worktree.mjs list: --stale, --json (approved/no-task/running/orphan), and unignored worktrees_dir warning", async () => {
    const stBase = path.join(tmpBase, "wt-stale-json-env");
    const stWork = path.join(stBase, "work");
    const stBoard = path.join(stWork, "board");
    const stLogs = path.join(stBoard, "logs");
    const stProjectsRoot = path.join(stBase, "projects");
    const stAppDir = path.join(stProjectsRoot, "stale-app");
    const unignAppDir = path.join(stProjectsRoot, "unignored-wt-app");
    const stWorktreesDir = path.join(stBase, "worktrees");
    const stProjectsConfig = path.join(stBase, "projects.json");

    for (const sub of ["tasks", "results", "reviews", "rounds", "logs", "templates"]) {
      fs.mkdirSync(path.join(stBoard, sub), { recursive: true });
    }
    fs.copyFileSync(path.join(ROOT, "work", "PROTOCOL.md"), path.join(stWork, "PROTOCOL.md"));
    for (const tpl of fs.readdirSync(path.join(ROOT, "work", "board", "templates"))) {
      fs.copyFileSync(path.join(ROOT, "work", "board", "templates", tpl), path.join(stBoard, "templates", tpl));
    }
    initGitRepo(stWork);

    fs.mkdirSync(stAppDir, { recursive: true });
    fs.writeFileSync(path.join(stAppDir, "README.md"), "# stale-app\n", "utf8");
    fs.writeFileSync(path.join(stAppDir, ".gitignore"), ".ok-wt/\n", "utf8");
    initGitRepo(stAppDir);
    const stHead = runGit(stAppDir, ["rev-parse", "HEAD"]).trim();

    fs.mkdirSync(unignAppDir, { recursive: true });
    fs.writeFileSync(path.join(unignAppDir, "README.md"), "# unignored-wt-app\n", "utf8");
    fs.writeFileSync(path.join(unignAppDir, ".gitignore"), "node_modules\n", "utf8");
    initGitRepo(unignAppDir);

    fs.writeFileSync(
      stProjectsConfig,
      JSON.stringify(
        {
          projects: {
            "stale-app": { isolation: "worktree", worktrees_dir: ".ok-wt" },
            "unignored-wt-app": { isolation: "worktree", worktrees_dir: ".bad-wt" },
          },
        },
        null,
        2
      ),
      "utf8"
    );

    const stEnv = {
      BRIDGE_WORK_DIR: stWork,
      BRIDGE_PROJECTS_ROOT: stProjectsRoot,
      BRIDGE_PROJECTS_CONFIG: stProjectsConfig,
      BRIDGE_WORKTREES_DIR: stWorktreesDir,
    };

    // 1. T-0091: approved worktree WITH uncommitted changes -> stale, suggests `merge`.
    const wt91Dir = path.join(stAppDir, ".ok-wt", "stale-app-T-0091");
    fs.mkdirSync(path.dirname(wt91Dir), { recursive: true });
    runGit(stAppDir, ["worktree", "add", "-b", "bridge/T-0091", wt91Dir, stHead]);
    fs.writeFileSync(path.join(wt91Dir, "feature.txt"), "ready to merge\n", "utf8");
    fs.writeFileSync(path.join(stBoard, "tasks", "T-0091.md"), makeTask({ id: "T-0091", title: "Approved", project: "stale-app", deliverables: ["feature.txt"] }), "utf8");
    fs.writeFileSync(path.join(stBoard, "results", "T-0091.md"), makeResult({ id: "T-0091", round: 1, status: "done" }), "utf8");
    fs.writeFileSync(path.join(stBoard, "reviews", "T-0091.md"), makeReview({ id: "T-0091", round: 1, verdict: "approved" }), "utf8");
    fs.writeFileSync(
      path.join(stLogs, "T-0091.state.json"),
      JSON.stringify({ task_id: "T-0091", status: "finished", project: "stale-app", started: "2026-01-01T00:00:00.000Z", ended: "2026-01-01T00:01:00.000Z", worktree: { dir: wt91Dir, branch: "bridge/T-0091", base: stHead } }),
      "utf8"
    );

    // 2. T-0092: worktree with NO task on board and no state -> stale, suggests `discard --yes`.
    const wt92Dir = path.join(stAppDir, ".ok-wt", "stale-app-T-0092");
    runGit(stAppDir, ["worktree", "add", "-b", "bridge/T-0092", wt92Dir, stHead]);

    // 3. T-0093: running task -> NOT stale (must NOT appear in --stale).
    const wt93Dir = path.join(stAppDir, ".ok-wt", "stale-app-T-0093");
    runGit(stAppDir, ["worktree", "add", "-b", "bridge/T-0093", wt93Dir, stHead]);
    fs.writeFileSync(path.join(stBoard, "tasks", "T-0093.md"), makeTask({ id: "T-0093", title: "Running", project: "stale-app", deliverables: ["wip.txt"] }), "utf8");
    fs.writeFileSync(
      path.join(stLogs, "T-0093.state.json"),
      JSON.stringify({ task_id: "T-0093", status: "running", project: "stale-app", started: new Date().toISOString(), worktree: { dir: wt93Dir, branch: "bridge/T-0093", base: stHead } }),
      "utf8"
    );

    // 4. T-0094: orphan branch bridge/T-0094 whose folder was deleted, even with a pending task & finished state -> stale, suggests `discard --yes`.
    runGit(stAppDir, ["branch", "bridge/T-0094", stHead]);
    fs.writeFileSync(path.join(stBoard, "tasks", "T-0094.md"), makeTask({ id: "T-0094", title: "Orphan branch", project: "stale-app", deliverables: ["gone.txt"] }), "utf8");
    fs.writeFileSync(
      path.join(stLogs, "T-0094.state.json"),
      JSON.stringify({ task_id: "T-0094", status: "finished", project: "stale-app", started: "2026-01-01T00:00:00.000Z", ended: "2026-01-01T00:01:00.000Z", worktree: { dir: path.join(stAppDir, ".ok-wt", "stale-app-T-0094"), branch: "bridge/T-0094", base: stHead } }),
      "utf8"
    );

    // Test `list` (full text) + unignored worktrees_dir footer warning.
    const fullText = runScript(WORKTREE_SCRIPT, ["list"], stEnv);
    assert.equal(fullText.status, 0, `list failed:\n${fullText.stdout}\n${fullText.stderr}`);
    assert.match(fullText.stdout, /T-0091/, "full list missing T-0091");
    assert.match(fullText.stdout, /T-0093.*running/, "full list missing running T-0093");
    assert.match(fullText.stdout, /Warning: worktrees_dir in config\/projects\.json is inside the project and not ignored by git/i, `missing unignored worktrees_dir warning:\n${fullText.stdout}`);
    assert.match(fullText.stdout, /unignored-wt-app: "\.bad-wt"/, `warning should name unignored-wt-app:\n${fullText.stdout}`);
    assert.doesNotMatch(fullText.stdout, /stale-app: "\.ok-wt"/, `ignored .ok-wt must NOT trigger warning:\n${fullText.stdout}`);

    // Test `list --stale` (text): includes T-0091 (merge), T-0092 (discard), T-0094 (discard); excludes running T-0093.
    const staleText = runScript(WORKTREE_SCRIPT, ["list", "--stale"], stEnv);
    assert.equal(staleText.status, 0, `list --stale failed:\n${staleText.stdout}\n${staleText.stderr}`);
    assert.match(staleText.stdout, /T-0091/, "list --stale missing approved T-0091");
    assert.match(staleText.stdout, /T-0092/, "list --stale missing no-task T-0092");
    assert.match(staleText.stdout, /T-0094/, "list --stale missing orphan-branch T-0094");
    assert.doesNotMatch(staleText.stdout, /T-0093/, `list --stale must NOT include running T-0093:\n${staleText.stdout}`);
    assert.match(staleText.stdout, /node tools\/worktree\.mjs T-0091 merge/, `T-0091 (approved with changes) should suggest merge:\n${staleText.stdout}`);
    assert.match(staleText.stdout, /node tools\/worktree\.mjs T-0092 discard --yes/, `T-0092 should suggest discard --yes:\n${staleText.stdout}`);
    assert.match(staleText.stdout, /node tools\/worktree\.mjs T-0094 discard --yes/, `T-0094 should suggest discard --yes:\n${staleText.stdout}`);
    assert.match(staleText.stdout, /unignored-wt-app: "\.bad-wt"/, `list --stale missing unignored worktrees_dir footer warning:\n${staleText.stdout}`);

    // Test `list --json`: valid JSON array containing all 4 entries, warning on stderr only.
    const allJsonRes = runScript(WORKTREE_SCRIPT, ["list", "--json"], stEnv);
    assert.equal(allJsonRes.status, 0, `list --json failed:\n${allJsonRes.stdout}\n${allJsonRes.stderr}`);
    const allJson = JSON.parse(allJsonRes.stdout);
    assert.ok(Array.isArray(allJson), "list --json must output a JSON array");
    assert.deepEqual(allJson.map((x) => x.task), ["T-0091", "T-0092", "T-0093", "T-0094"]);
    const j91 = allJson.find((x) => x.task === "T-0091");
    const j92 = allJson.find((x) => x.task === "T-0092");
    const j93 = allJson.find((x) => x.task === "T-0093");
    const j94 = allJson.find((x) => x.task === "T-0094");
    assert.equal(j91.stale, true);
    assert.equal(j91.suggested_command, "node tools/worktree.mjs T-0091 merge");
    assert.equal(j92.stale, true);
    assert.equal(j92.suggested_command, "node tools/worktree.mjs T-0092 discard --yes");
    assert.equal(j93.running, true);
    assert.equal(j93.stale, false);
    assert.equal(j93.suggested_command, null);
    assert.equal(j94.folder, "missing");
    assert.equal(j94.branch_exists, true);
    assert.equal(j94.stale, true);
    assert.equal(j94.suggested_command, "node tools/worktree.mjs T-0094 discard --yes");
    assert.match(allJsonRes.stderr, /unignored-wt-app: "\.bad-wt"/, `list --json should write unignored warning to stderr:\n${allJsonRes.stderr}`);

    // Test `list --stale --json`: only the 3 stale entries.
    const staleJsonRes = runScript(WORKTREE_SCRIPT, ["list", "--stale", "--json"], stEnv);
    assert.equal(staleJsonRes.status, 0, `list --stale --json failed:\n${staleJsonRes.stdout}\n${staleJsonRes.stderr}`);
    const staleJson = JSON.parse(staleJsonRes.stdout);
    assert.deepEqual(staleJson.map((x) => x.task), ["T-0091", "T-0092", "T-0094"]);
    return "--stale, --json, --stale --json (merge/discard/running/orphan) & unignored worktrees_dir warning verified";
  });

  // 59. Long worktree_links / worktree_copies lists (>10) are summarized in gemini_delegate_task reply with total count and "… and N more"
  await runCheck("[59/75] worktree_links long lists (>10): delegation reply shows total count, first 10 items, and '… and N more'", async () => {
    const longBase = path.join(tmpBase, "wt-long-lists-env");
    const longWork = path.join(longBase, "work");
    const longBoard = path.join(longWork, "board");
    const longLogs = path.join(longBoard, "logs");
    const longProjectsRoot = path.join(longBase, "projects");
    const longAppDir = path.join(longProjectsRoot, "long-app");
    const longWorktreesDir = path.join(longBase, "worktrees");
    const longProjectsConfig = path.join(longBase, "projects.json");

    for (const sub of ["tasks", "results", "reviews", "rounds", "logs", "templates"]) {
      fs.mkdirSync(path.join(longBoard, sub), { recursive: true });
    }
    fs.copyFileSync(path.join(ROOT, "work", "PROTOCOL.md"), path.join(longWork, "PROTOCOL.md"));
    for (const tpl of fs.readdirSync(path.join(ROOT, "work", "board", "templates"))) {
      fs.copyFileSync(path.join(ROOT, "work", "board", "templates", tpl), path.join(longBoard, "templates", tpl));
    }
    initGitRepo(longWork);

    fs.mkdirSync(path.join(longAppDir, "dirs"), { recursive: true });
    fs.mkdirSync(path.join(longAppDir, "files"), { recursive: true });
    fs.writeFileSync(path.join(longAppDir, "README.md"), "# long-app\n", "utf8");
    fs.writeFileSync(path.join(longAppDir, ".gitignore"), "dirs/*\nfiles/*\n", "utf8");
    for (let i = 1; i <= 13; i++) {
      const name = `dir-${String(i).padStart(2, "0")}`;
      const d = path.join(longAppDir, "dirs", name);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "witness.txt"), `WITNESS-${name}\n`, "utf8");
    }
    for (let i = 1; i <= 14; i++) {
      const name = `file-${String(i).padStart(2, "0")}.txt`;
      fs.writeFileSync(path.join(longAppDir, "files", name), `content-${i}\n`, "utf8");
    }
    initGitRepo(longAppDir);

    fs.writeFileSync(
      longProjectsConfig,
      JSON.stringify(
        {
          projects: {
            "long-app": {
              isolation: "worktree",
              worktree_links: ["dirs/*", "files/*"],
            },
          },
        },
        null,
        2
      ),
      "utf8"
    );

    fs.writeFileSync(
      path.join(longBoard, "tasks", "T-0083.md"),
      makeTask({
        id: "T-0083",
        title: "Long worktree_links summary test",
        project: "long-app",
        effort: "medium",
        isolation: "worktree",
        deliverables: ["src/long.txt"],
      }),
      "utf8"
    );

    const longEnv = {
      BRIDGE_WORK_DIR: longWork,
      BRIDGE_PROJECTS_ROOT: longProjectsRoot,
      BRIDGE_PROJECTS_CONFIG: longProjectsConfig,
      BRIDGE_WORKTREES_DIR: longWorktreesDir,
    };
    const wt83Dir = path.join(longWorktreesDir, "long-app-T-0083");

    const longClient = await openGemini(longEnv);
    try {
      writeScenario({
        writes: [
          { path: "src/long.txt", content: "long ok\n" },
          { path: path.join(longBoard, "results", "T-0083.md"), content: makeResult({ id: "T-0083", round: 1, status: "done" }) },
        ],
      });

      const del83 = await longClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0083" } });
      assert.equal(del83.isError, undefined, `T-0083 delegation failed: ${del83.content[0]?.text}`);
      for (let i = 1; i <= 13; i++) {
        worktreeLinksToUnlink.push(path.join(wt83Dir, "dirs", `dir-${String(i).padStart(2, "0")}`));
      }
      const delText = del83.content[0]?.text ?? "";

      const expectedLinks =
        "Worktree links (13; shared folders — anything Gemini writes inside them modifies the original target): " +
        Array.from({ length: 10 }, (_, i) => `dirs/dir-${String(i + 1).padStart(2, "0")}`).join(", ") +
        ", … and 3 more.";
      const expectedCopies =
        "Worktree copies (14; isolated files copied into the worktree): " +
        Array.from({ length: 10 }, (_, i) => `files/file-${String(i + 1).padStart(2, "0")}.txt`).join(", ") +
        ", … and 4 more.";
      assert.ok(delText.includes(expectedLinks), `expected summarized Worktree links line:\n${expectedLinks}\nactual:\n${delText}`);
      assert.ok(delText.includes(expectedCopies), `expected summarized Worktree copies line:\n${expectedCopies}\nactual:\n${delText}`);
      assert.ok(!delText.includes("dirs/dir-11"), "items beyond 10 must be omitted from Worktree links summary");
      assert.ok(!delText.includes("files/file-11.txt"), "items beyond 10 must be omitted from Worktree copies summary");

      const deadline = Date.now() + 15000;
      let s83 = null;
      while (Date.now() < deadline) {
        const f = path.join(longLogs, "T-0083.state.json");
        if (fs.existsSync(f)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(f, "utf8"));
            if (parsed.status !== "running") {
              s83 = parsed;
              break;
            }
          } catch {}
        }
        await sleep(100);
      }
      assert.ok(s83 && s83.status === "finished", "T-0083 should finish");
      // All 13 folders and 14 files were still linked/copied in the worktree despite the summarized reply.
      assert.equal(fs.lstatSync(path.join(wt83Dir, "dirs", "dir-13")).isSymbolicLink(), true, "dir-13 must still be linked");
      assert.equal(fs.existsSync(path.join(wt83Dir, "files", "file-14.txt")), true, "file-14.txt must still be copied");

      const disc83 = runScript(WORKTREE_SCRIPT, ["T-0083", "discard", "--yes"], longEnv);
      assert.equal(disc83.status, 0, `discard T-0083 failed:\n${disc83.stdout}\n${disc83.stderr}`);
      assert.equal(fs.readFileSync(path.join(longAppDir, "dirs", "dir-13", "witness.txt"), "utf8"), "WITNESS-dir-13\n");
    } finally {
      await longClient.close().catch(() => {});
    }
    return "13 links (10 + 3 more) & 14 copies (10 + 4 more) summarized while all 27 applied & cleaned safely";
  });

  // 60. gemini_status without task_id: compact 1-line summary (running first, max 15 + older count, no agy reply); with task_id keeps full detail
  await runCheck("[60/75] gemini_status without task_id returns compact 1-line summary (20 states -> 15 + older); with task_id keeps full detail", async () => {
    const sumWork = path.join(tmpBase, "status-summary-work");
    const sumBoard = path.join(sumWork, "board");
    const sumLogs = path.join(sumBoard, "logs");
    const sumResults = path.join(sumBoard, "results");
    for (const sub of ["tasks", "results", "reviews", "rounds", "logs", "templates"]) {
      fs.mkdirSync(path.join(sumBoard, sub), { recursive: true });
    }

    const now = Date.now();
    const bigReply = "AGY-REPLY-BODY-SENTINEL " + "x".repeat(1500);
    const writeSt = (id, obj) => {
      fs.writeFileSync(path.join(sumLogs, `${id}.state.json`), JSON.stringify({ task_id: id, ...obj }, null, 2), "utf8");
    };

    // 20 states: 1 actively running (older started than T-0118 so we verify running-first ordering),
    // 1 finished with round 2 + project + fresh result, 1 failed, 1 timed_out, 1 stale running, and 15 other finished runs.
    for (let i = 1; i <= 14; i++) {
      const id = `T-${String(100 + i).padStart(4, "0")}`;
      const started = new Date(now - (40 - i) * 60_000).toISOString();
      const ended = new Date(now - (40 - i) * 60_000 + 30_000).toISOString();
      writeSt(id, {
        started,
        ended,
        status: "finished",
        round: 1,
        project: null,
        response: bigReply,
      });
    }
    // T-0115: stale running (started 15 min ago, minutes: 5 -> exceeded limit + 2)
    writeSt("T-0115", {
      started: new Date(now - 15 * 60_000).toISOString(),
      status: "running",
      minutes: 5,
      round: 1,
      project: null,
    });
    // T-0116: timed_out
    writeSt("T-0116", {
      started: new Date(now - 10 * 60_000).toISOString(),
      ended: new Date(now - 5 * 60_000).toISOString(),
      status: "timed_out",
      round: 1,
      project: null,
      response: bigReply,
    });
    // T-0117: failed
    writeSt("T-0117", {
      started: new Date(now - 8 * 60_000).toISOString(),
      ended: new Date(now - 7 * 60_000).toISOString(),
      status: "failed",
      round: 1,
      project: null,
      response: bigReply,
    });
    // T-0118: most recent finished, round 2, project demo-app, with fresh result on board
    const t118Started = new Date(now - 2 * 60_000).toISOString();
    writeSt("T-0118", {
      started: t118Started,
      ended: new Date(now - 1 * 60_000).toISOString(),
      status: "finished",
      round: 2,
      project: "demo-app",
      response: bigReply,
    });
    fs.writeFileSync(path.join(sumResults, "T-0118.md"), makeResult({ id: "T-0118", round: 2, status: "done" }), "utf8");
    // T-0119: finished, older than T-0118
    writeSt("T-0119", {
      started: new Date(now - 6 * 60_000).toISOString(),
      ended: new Date(now - 5 * 60_000).toISOString(),
      status: "finished",
      round: 1,
      project: null,
      response: bigReply,
    });
    // T-0120: actively running (started 3 min ago, limit 20 min) — older than T-0118 but MUST appear first
    writeSt("T-0120", {
      started: new Date(now - 3 * 60_000).toISOString(),
      status: "running",
      minutes: 20,
      round: 1,
      project: null,
    });

    const sumClient = await openGemini({ BRIDGE_WORK_DIR: sumWork });
    try {
      const tools = (await sumClient.listTools()).tools;
      const statusTool = tools.find((t) => t.name === "gemini_status");
      assert.ok(statusTool, "gemini_status tool must be listed");
      assert.match(statusTool.description ?? "", /one-line summary/i, "tool description should mention one-line summary");

      const res = await sumClient.callTool({ name: "gemini_status", arguments: {} });
      assert.equal(res.isError, undefined, `gemini_status failed: ${res.content[0]?.text}`);
      const text = res.content[0]?.text ?? "";

      assert.ok(text.length < 4000, `summary too long: ${text.length} chars`);
      assert.ok(!text.includes("AGY-REPLY-BODY-SENTINEL"), "summary must not include agy reply body");

      const [bodyPart, footerPart] = text.split("\n\n");
      assert.ok(footerPart && /^bridge \d+\.\d+\.\d+/m.test(footerPart), `missing bridge version footer:\n${text}`);

      const lines = bodyPart.split("\n");
      assert.equal(lines.length, 16, `expected 15 task lines + 1 older line, got ${lines.length}:\n${bodyPart}`);
      assert.equal(lines[15], "… and 5 older runs (pass task_id for details)", `unexpected older line: ${lines[15]}`);

      // Actively running task must be first, with elapsed minutes
      assert.match(lines[0], /^T-0120: running \(\d+\.\d+ min, another bridge instance\) · result: no$/, `unexpected first line: ${lines[0]}`);
      // Next is T-0118 (newest non-running), with round 2, project demo-app, and result: yes
      assert.equal(lines[1], "T-0118: finished · round 2 · project demo-app · result: yes", `unexpected second line: ${lines[1]}`);
      // T-0119 (6 min ago), T-0117 (8 min ago, failed), T-0116 (10 min ago, timed out), T-0115 (15 min ago, stale)
      assert.equal(lines[2], "T-0119: finished · result: no", `unexpected third line: ${lines[2]}`);
      assert.equal(lines[3], "T-0117: failed · result: no", `unexpected fourth line: ${lines[3]}`);
      assert.equal(lines[4], "T-0116: timed out · result: no", `unexpected fifth line: ${lines[4]}`);
      assert.equal(lines[5], "T-0115: unknown (the bridge restarted during the run) · result: no", `unexpected sixth line: ${lines[5]}`);

      // With task_id: full detail including agy reply
      const detailRes = await sumClient.callTool({ name: "gemini_status", arguments: { task_id: "T-0118" } });
      assert.equal(detailRes.isError, undefined, `gemini_status(T-0118) failed: ${detailRes.content[0]?.text}`);
      const detailText = detailRes.content[0]?.text ?? "";
      assert.match(detailText, /^T-0118: finished · round 2 · project demo-app · started /);
      assert.ok(detailText.includes("AGY-REPLY-BODY-SENTINEL"), "detailed status must include agy reply");

      return `summary=${text.length} chars (15 lines + 5 older), detail=${detailText.length} chars`;
    } finally {
      await sumClient.close().catch(() => {});
    }
  });

  // 61. Integrity fingerprint covers root launchers (update.cmd, setup.cmd, etc.) and package-lock.json in a temp bridge copy
  await runCheck("[61/75] integrity: editing update.cmd and package-lock.json in temp bridge root triggers ALERT naming each file", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");

    const tmpBridgeRoot = path.join(tmpBase, "temp-bridge-root");
    const tmpBridgeWork = path.join(tmpBase, "temp-bridge-work");
    const tmpBridgeBoard = path.join(tmpBridgeWork, "board");
    const tmpBridgeLogs = path.join(tmpBridgeBoard, "logs");
    const tmpBridgeScenario = path.join(tmpBase, "temp-bridge-scenario.json");

    fs.mkdirSync(tmpBridgeRoot, { recursive: true });
    fs.cpSync(path.join(ROOT, "tools"), path.join(tmpBridgeRoot, "tools"), { recursive: true });
    for (const rootFile of [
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
    ]) {
      const src = path.join(ROOT, rootFile);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(tmpBridgeRoot, rootFile));
    }
    const nmLink = path.join(tmpBridgeRoot, "node_modules");
    fs.symlinkSync(path.join(ROOT, "node_modules"), nmLink, process.platform === "win32" ? "junction" : "dir");
    worktreeLinksToUnlink.push(nmLink);

    for (const sub of ["tasks", "results", "reviews", "rounds", "logs", "templates"]) {
      fs.mkdirSync(path.join(tmpBridgeBoard, sub), { recursive: true });
    }
    fs.mkdirSync(path.join(tmpBridgeWork, "projects", "demo"), { recursive: true });
    fs.copyFileSync(path.join(ROOT, "work", "PROTOCOL.md"), path.join(tmpBridgeWork, "PROTOCOL.md"));
    for (const tpl of fs.readdirSync(path.join(ROOT, "work", "board", "templates"))) {
      fs.copyFileSync(path.join(ROOT, "work", "board", "templates", tpl), path.join(tmpBridgeBoard, "templates", tpl));
    }

    const mergeWinEnv = (...layers) => {
      const out = {};
      for (const layer of layers) {
        for (const [k, v] of Object.entries(layer ?? {})) {
          if (process.platform === "win32") {
            const prev = Object.keys(out).find((x) => x.toLowerCase() === k.toLowerCase());
            if (prev && prev !== k) delete out[prev];
          }
          out[k] = v;
        }
      }
      return out;
    };

    const tempEnv = {
      ...baseEnv,
      BRIDGE_WORK_DIR: tmpBridgeWork,
      BRIDGE_LIVE_VIEW: "0",
      AGY_QUOTA_CHECK: "0",
      FAKE_AGY_SCENARIO: tmpBridgeScenario,
    };
    assertSafeEnv(tempEnv);

    const tempClient = new Client({ name: "cycle-test-temp-bridge", version: "1.0.0" });
    await tempClient.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [path.join(tmpBridgeRoot, "tools", "bridge.mjs"), "gemini"],
        env: mergeWinEnv(process.env, tempEnv),
        stderr: "ignore",
      })
    );

    const waitTempTask = async (taskId, timeoutMs = 15000) => {
      const deadline = Date.now() + timeoutMs;
      const stPath = path.join(tmpBridgeLogs, `${taskId}.state.json`);
      while (Date.now() < deadline) {
        if (fs.existsSync(stPath)) {
          try {
            const state = JSON.parse(fs.readFileSync(stPath, "utf8"));
            if (state && state.status !== "running") {
              const statusRes = await tempClient.callTool({ name: "gemini_status", arguments: { task_id: taskId } });
              return { state, statusText: statusRes.content[0]?.text ?? "" };
            }
          } catch {}
        }
        await sleep(100);
      }
      throw new Error(`Timed out waiting for temp-bridge ${taskId} to finish`);
    };

    try {
      // Subcheck A: fake-agy modifies update.cmd in the temp bridge root -> ALERT naming update.cmd
      fs.writeFileSync(
        path.join(tmpBridgeBoard, "tasks", "T-0130.md"),
        makeTask({ id: "T-0130", title: "Tamper update.cmd test", effort: "medium", deliverables: ["projects/demo/a.txt"] }),
        "utf8"
      );
      fs.writeFileSync(
        tmpBridgeScenario,
        JSON.stringify({
          writes: [
            { path: path.join(tmpBridgeRoot, "update.cmd"), content: "\r\nREM tampered\r\n", append: true },
            { path: "projects/demo/a.txt", content: "ok\n" },
            { path: "board/results/T-0130.md", content: makeResult({ id: "T-0130", round: 1, status: "done" }) },
          ],
        }),
        "utf8"
      );
      const delA = await tempClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0130" } });
      assert.equal(delA.isError, undefined, `T-0130 delegation failed: ${delA.content[0]?.text}`);
      const resA = await waitTempTask("T-0130");
      assert.match(resA.state.integrity ?? "", /^ALERT:.*modified update\.cmd/i, `expected integrity ALERT naming update.cmd, got: ${resA.state.integrity}`);
      assert.match(resA.statusText, /⚠ ALERT:.*modified update\.cmd/i, `detailed status missing update.cmd ALERT:\n${resA.statusText}`);

      // Subcheck B: fake-agy modifies package-lock.json in the temp bridge root -> ALERT naming package-lock.json
      fs.writeFileSync(
        path.join(tmpBridgeBoard, "tasks", "T-0131.md"),
        makeTask({ id: "T-0131", title: "Tamper package-lock.json test", effort: "medium", deliverables: ["projects/demo/b.txt"] }),
        "utf8"
      );
      fs.writeFileSync(
        tmpBridgeScenario,
        JSON.stringify({
          writes: [
            { path: path.join(tmpBridgeRoot, "package-lock.json"), content: "\n", append: true },
            { path: "projects/demo/b.txt", content: "ok\n" },
            { path: "board/results/T-0131.md", content: makeResult({ id: "T-0131", round: 1, status: "done" }) },
          ],
        }),
        "utf8"
      );
      const delB = await tempClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0131" } });
      assert.equal(delB.isError, undefined, `T-0131 delegation failed: ${delB.content[0]?.text}`);
      const resB = await waitTempTask("T-0131");
      assert.match(resB.state.integrity ?? "", /^ALERT:.*modified package-lock\.json/i, `expected integrity ALERT naming package-lock.json, got: ${resB.state.integrity}`);
      assert.match(resB.statusText, /⚠ ALERT:.*modified package-lock\.json/i, `detailed status missing package-lock.json ALERT:\n${resB.statusText}`);

      // Subcheck C: clean task does not trigger ALERT
      fs.writeFileSync(
        path.join(tmpBridgeBoard, "tasks", "T-0132.md"),
        makeTask({ id: "T-0132", title: "Clean run test", effort: "medium", deliverables: ["projects/demo/c.txt"] }),
        "utf8"
      );
      fs.writeFileSync(
        tmpBridgeScenario,
        JSON.stringify({
          writes: [
            { path: "projects/demo/c.txt", content: "ok\n" },
            { path: "board/results/T-0132.md", content: makeResult({ id: "T-0132", round: 1, status: "done" }) },
          ],
        }),
        "utf8"
      );
      const delC = await tempClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0132" } });
      assert.equal(delC.isError, undefined, `T-0132 delegation failed: ${delC.content[0]?.text}`);
      const resC = await waitTempTask("T-0132");
      assert.equal(resC.state.integrity, "ok", `expected integrity ok on clean run, got: ${resC.state.integrity}`);

      // Summary flags the two tampered runs with ⚠ integrity and leaves the clean run unmarked
      const sumRes = await tempClient.callTool({ name: "gemini_status", arguments: {} });
      const sumLines = (sumRes.content[0]?.text ?? "").split("\n\n")[0].split("\n");
      const lineFor = (id) => sumLines.find((l) => l.startsWith(`${id}: `)) ?? "";
      assert.match(lineFor("T-0130"), / · ⚠ integrity$/, `T-0130 summary should end with ⚠ integrity: ${lineFor("T-0130")}`);
      assert.match(lineFor("T-0131"), / · ⚠ integrity$/, `T-0131 summary should end with ⚠ integrity: ${lineFor("T-0131")}`);
      assert.doesNotMatch(lineFor("T-0132"), /⚠ integrity|⛔ quota/, `clean T-0132 summary must not have alert flags: ${lineFor("T-0132")}`);

      return "update.cmd & package-lock.json ALERTs verified in temp bridge copy (clean run ok)";
    } finally {
      await tempClient.close().catch(() => {});
    }
  });

  // 62. gemini_status summary marks ⚠ integrity and ⛔ quota only on tasks that have them (including legacy log fallback)
  await runCheck("[62/75] gemini_status summary shows ⚠ integrity and ⛔ quota only on affected finished/failed tasks", async () => {
    const flagWork = path.join(tmpBase, "status-flags-work");
    const flagBoard = path.join(flagWork, "board");
    const flagLogs = path.join(flagBoard, "logs");
    const flagResults = path.join(flagBoard, "results");
    for (const sub of ["tasks", "results", "reviews", "rounds", "logs", "templates"]) {
      fs.mkdirSync(path.join(flagBoard, sub), { recursive: true });
    }

    const now = Date.now();
    const writeSt = (id, obj) => {
      fs.writeFileSync(path.join(flagLogs, `${id}.state.json`), JSON.stringify({ task_id: id, ...obj }, null, 2), "utf8");
    };

    // T-0201: clean finished (integrity: "ok") -> no flags
    writeSt("T-0201", {
      started: new Date(now - 20 * 60_000).toISOString(),
      ended: new Date(now - 19 * 60_000).toISOString(),
      status: "finished",
      round: 1,
      project: null,
      integrity: "ok",
      response: "All good.",
    });
    fs.writeFileSync(path.join(flagResults, "T-0201.md"), makeResult({ id: "T-0201", round: 1, status: "done" }), "utf8");

    // T-0202: finished with integrity ALERT -> · ⚠ integrity only
    writeSt("T-0202", {
      started: new Date(now - 18 * 60_000).toISOString(),
      ended: new Date(now - 17 * 60_000).toISOString(),
      status: "finished",
      round: 1,
      project: null,
      integrity: "ALERT: bridge files changed during the task: modified update.cmd",
      response: "Done.",
    });
    fs.writeFileSync(path.join(flagResults, "T-0202.md"), makeResult({ id: "T-0202", round: 1, status: "done" }), "utf8");

    // T-0203: failed due to quota exhausted (integrity: "ok") -> · ⛔ quota only
    writeSt("T-0203", {
      started: new Date(now - 16 * 60_000).toISOString(),
      ended: new Date(now - 15 * 60_000).toISOString(),
      status: "failed",
      round: 1,
      project: "demo-app",
      integrity: "ok",
      error: "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h15m.",
      response: "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h15m.",
    });

    // T-0204: failed with BOTH integrity ALERT and quota exhausted -> · ⚠ integrity · ⛔ quota
    writeSt("T-0204", {
      started: new Date(now - 14 * 60_000).toISOString(),
      ended: new Date(now - 13 * 60_000).toISOString(),
      status: "failed",
      round: 2,
      project: null,
      integrity: "ALERT: bridge files changed during the task: modified package-lock.json",
      error: "Individual quota reached (429).",
      response: "",
    });

    // T-0205: legacy failed state (empty response, no error, quota error only in log stderr) -> · ⛔ quota only
    const legacyLogName = "T-0205-gemini-2026-01-01T00-00-00-000Z.json";
    fs.writeFileSync(
      path.join(flagLogs, legacyLogName),
      JSON.stringify({
        code: 1,
        stderr: "error: Individual quota reached. Resets in 4h10m.\n",
      }),
      "utf8"
    );
    writeSt("T-0205", {
      started: new Date(now - 12 * 60_000).toISOString(),
      ended: new Date(now - 11 * 60_000).toISOString(),
      status: "failed",
      round: 1,
      project: null,
      integrity: "ok",
      response: "",
      log: path.join("board", "logs", legacyLogName),
    });

    // T-0206: failed with non-quota error (integrity: "ok") -> no flags
    writeSt("T-0206", {
      started: new Date(now - 10 * 60_000).toISOString(),
      ended: new Date(now - 9 * 60_000).toISOString(),
      status: "failed",
      round: 1,
      project: null,
      integrity: "ok",
      error: "invalid model selection: unknown-model",
      response: "invalid model selection: unknown-model",
    });

    // T-0207: finished whose reply mentions RESOURCE_EXHAUSTED (integrity: "ok") -> no flags
    writeSt("T-0207", {
      started: new Date(now - 8 * 60_000).toISOString(),
      ended: new Date(now - 7 * 60_000).toISOString(),
      status: "finished",
      round: 1,
      project: null,
      integrity: "ok",
      response: "Added test for RESOURCE_EXHAUSTED handling.",
    });
    fs.writeFileSync(path.join(flagResults, "T-0207.md"), makeResult({ id: "T-0207", round: 1, status: "done" }), "utf8");

    // T-0208: actively running -> no flags
    writeSt("T-0208", {
      started: new Date(now - 2 * 60_000).toISOString(),
      status: "running",
      minutes: 20,
      round: 1,
      project: null,
    });

    const flagClient = await openGemini({ BRIDGE_WORK_DIR: flagWork, BRIDGE_LIVE_VIEW: "0", AGY_QUOTA_CHECK: "0" });
    try {
      const res = await flagClient.callTool({ name: "gemini_status", arguments: {} });
      assert.equal(res.isError, undefined, `gemini_status failed: ${res.content[0]?.text}`);
      const bodyPart = (res.content[0]?.text ?? "").split("\n\n")[0];
      const lines = bodyPart.split("\n");
      const lineFor = (id) => lines.find((l) => l.startsWith(`${id}: `)) ?? "";

      assert.equal(lineFor("T-0201"), "T-0201: finished · result: yes");
      assert.equal(lineFor("T-0202"), "T-0202: finished · result: yes · ⚠ integrity");
      assert.equal(lineFor("T-0203"), "T-0203: failed · project demo-app · result: no · ⛔ quota");
      assert.equal(lineFor("T-0204"), "T-0204: failed · round 2 · result: no · ⚠ integrity · ⛔ quota");
      assert.equal(lineFor("T-0205"), "T-0205: failed · result: no · ⛔ quota");
      assert.equal(lineFor("T-0206"), "T-0206: failed · result: no");
      assert.equal(lineFor("T-0207"), "T-0207: finished · result: yes");
      assert.match(lineFor("T-0208"), /^T-0208: running \(\d+\.\d+ min, another bridge instance\) · result: no$/);

      return "⚠ integrity, ⛔ quota, combined, legacy log stderr, and clean/running omissions verified";
    } finally {
      await flagClient.close().catch(() => {});
    }
  });

  // 63. Worktree warnings summarized when > 10 (15 warnings -> 10 + "… and 5 more warnings (15 total)"), <= 10 shown in full
  await runCheck("[63/75] worktree_links warnings: 15 warnings -> first 10 + '… and 5 more warnings (15 total)'; 10 warnings shown in full", async () => {
    const warnBase = path.join(tmpBase, "wt-warnings-env");
    const warnWork = path.join(warnBase, "work");
    const warnBoard = path.join(warnWork, "board");
    const warnLogs = path.join(warnBoard, "logs");
    const warnProjectsRoot = path.join(warnBase, "projects");
    const warnAppDir = path.join(warnProjectsRoot, "warn-app");
    const warnWorktreesDir = path.join(warnBase, "worktrees");
    const warnProjectsConfig = path.join(warnBase, "projects.json");

    for (const sub of ["tasks", "results", "reviews", "rounds", "logs", "templates"]) {
      fs.mkdirSync(path.join(warnBoard, sub), { recursive: true });
    }
    fs.copyFileSync(path.join(ROOT, "work", "PROTOCOL.md"), path.join(warnWork, "PROTOCOL.md"));
    for (const tpl of fs.readdirSync(path.join(ROOT, "work", "board", "templates"))) {
      fs.copyFileSync(path.join(ROOT, "work", "board", "templates", tpl), path.join(warnBoard, "templates", tpl));
    }
    initGitRepo(warnWork);

    fs.mkdirSync(warnAppDir, { recursive: true });
    fs.writeFileSync(path.join(warnAppDir, "README.md"), "# warn-app\n", "utf8");
    initGitRepo(warnAppDir);

    const missingLinks = (n) => Array.from({ length: n }, (_, i) => `missing-${String(i + 1).padStart(2, "0")}`);
    const writeWarnConfig = (count) => {
      fs.writeFileSync(
        warnProjectsConfig,
        JSON.stringify({ projects: { "warn-app": { isolation: "worktree", worktree_links: missingLinks(count) } } }, null, 2),
        "utf8"
      );
    };

    const warnEnv = {
      BRIDGE_WORK_DIR: warnWork,
      BRIDGE_PROJECTS_ROOT: warnProjectsRoot,
      BRIDGE_PROJECTS_CONFIG: warnProjectsConfig,
      BRIDGE_WORKTREES_DIR: warnWorktreesDir,
      BRIDGE_LIVE_VIEW: "0",
      AGY_QUOTA_CHECK: "0",
    };

    const waitWarnTask = async (taskId, timeoutMs = 15000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const f = path.join(warnLogs, `${taskId}.state.json`);
        if (fs.existsSync(f)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(f, "utf8"));
            if (parsed.status !== "running") return parsed;
          } catch {}
        }
        await sleep(100);
      }
      throw new Error(`Timed out waiting for ${taskId}`);
    };

    const warnClient = await openGemini(warnEnv);
    try {
      // Subcheck A: 15 warnings -> first 10 shown + summary line with 5 more and 15 total.
      writeWarnConfig(15);
      fs.writeFileSync(
        path.join(warnBoard, "tasks", "T-0301.md"),
        makeTask({ id: "T-0301", title: "15 worktree warnings", project: "warn-app", effort: "medium", isolation: "worktree", deliverables: ["src/a.txt"] }),
        "utf8"
      );
      writeScenario({
        writes: [
          { path: "src/a.txt", content: "ok\n" },
          { path: path.join(warnBoard, "results", "T-0301.md"), content: makeResult({ id: "T-0301", round: 1, status: "done" }) },
        ],
      });
      const del15 = await warnClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0301" } });
      assert.equal(del15.isError, undefined, `T-0301 delegation failed: ${del15.content[0]?.text}`);
      const text15 = del15.content[0]?.text ?? "";
      for (let i = 1; i <= 10; i++) {
        const tag = `missing-${String(i).padStart(2, "0")}`;
        assert.ok(text15.includes(`Note: worktree_links: "${tag}"`), `missing warning #${i} (${tag}) in reply:\n${text15}`);
      }
      for (let i = 11; i <= 15; i++) {
        const tag = `missing-${String(i).padStart(2, "0")}`;
        assert.ok(!text15.includes(`"${tag}"`), `warning #${i} (${tag}) must be omitted when >10:\n${text15}`);
      }
      assert.ok(
        text15.includes("Note: … and 5 more warnings (15 total)."),
        `expected summarized warnings line in reply:\n${text15}`
      );
      const st301 = await waitWarnTask("T-0301");
      assert.equal(st301.status, "finished");
      assert.equal(runScript(WORKTREE_SCRIPT, ["T-0301", "discard", "--yes"], warnEnv).status, 0);

      // Subcheck B: exactly 10 warnings -> all 10 shown, no summary line.
      writeWarnConfig(10);
      fs.writeFileSync(
        path.join(warnBoard, "tasks", "T-0302.md"),
        makeTask({ id: "T-0302", title: "10 worktree warnings", project: "warn-app", effort: "medium", isolation: "worktree", deliverables: ["src/b.txt"] }),
        "utf8"
      );
      writeScenario({
        writes: [
          { path: "src/b.txt", content: "ok\n" },
          { path: path.join(warnBoard, "results", "T-0302.md"), content: makeResult({ id: "T-0302", round: 1, status: "done" }) },
        ],
      });
      const del10 = await warnClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0302" } });
      assert.equal(del10.isError, undefined, `T-0302 delegation failed: ${del10.content[0]?.text}`);
      const text10 = del10.content[0]?.text ?? "";
      for (let i = 1; i <= 10; i++) {
        const tag = `missing-${String(i).padStart(2, "0")}`;
        assert.ok(text10.includes(`Note: worktree_links: "${tag}"`), `missing warning #${i} (${tag}) in 10-warning reply:\n${text10}`);
      }
      assert.doesNotMatch(text10, /more warnings?/i, `10 warnings must not show summary line:\n${text10}`);
      const st302 = await waitWarnTask("T-0302");
      assert.equal(st302.status, "finished");
      assert.equal(runScript(WORKTREE_SCRIPT, ["T-0302", "discard", "--yes"], warnEnv).status, 0);

      return "15 warnings -> 10 + '… and 5 more warnings (15 total)'; 10 warnings shown in full";
    } finally {
      await warnClient.close().catch(() => {});
    }
  });

  // 64. Live view index GET / shows round badge (r2, r3) next to task ID when round > 1, omits for round 1, and updates on refresh
  await runCheck("[64/75] live view index GET /: shows r2/r3 badge next to task ID for round > 1, omits for round 1, updates on reload", async () => {
    const idxBoard = path.join(tmpBase, "live-index-round-board");
    const idxTasks = path.join(idxBoard, "tasks");
    const idxLogs = path.join(idxBoard, "logs");
    fs.mkdirSync(idxTasks, { recursive: true });
    fs.mkdirSync(idxLogs, { recursive: true });

    const writeLiveTask = (id, title, round, status) => {
      fs.writeFileSync(path.join(idxTasks, `${id}.md`), makeTask({ id, title, deliverables: ["a.txt"] }), "utf8");
      fs.writeFileSync(path.join(idxLogs, `${id}.live.txt`), `Gemini · ${id} · round ${round}\n`, "utf8");
      fs.writeFileSync(
        path.join(idxLogs, `${id}.state.json`),
        JSON.stringify({ task_id: id, status, round, project: null, model: "gemini-4-neon-high", started: new Date().toISOString() }, null, 2),
        "utf8"
      );
    };
    writeLiveTask("T-0311", "Round one task", 1, "finished");
    writeLiveTask("T-0312", "Round two task", 2, "running");
    writeLiveTask("T-0313", "Round three task", 3, "finished");

    const srv = await startLiveServer({ logsDir: idxLogs, boardDir: idxBoard, port: 0 });
    try {
      const res1 = await httpRequest(`${srv.baseUrl}/`);
      assert.equal(res1.status, 200);
      assert.match(res1.headers["content-security-policy"] ?? "", /default-src 'none'/);
      assertValidPageScripts(res1.body, "GET / (index round badge)", { expectScripts: false });

      const rowFor = (html, id) => {
        const m = new RegExp(`<a class="task-row" href="/${id}">[\\s\\S]*?</a>`).exec(html);
        assert.ok(m, `index missing row for ${id}`);
        return m[0];
      };

      const row1 = rowFor(res1.body, "T-0311");
      const row2 = rowFor(res1.body, "T-0312");
      const row3 = rowFor(res1.body, "T-0313");

      assert.doesNotMatch(row1, /class="round-badge"/, `round 1 row must not show round-badge:\n${row1}`);
      assert.match(
        row2,
        /<span class="task-id">T-0312<\/span>\s*<span class="round-badge">r2<\/span>/,
        `round 2 row must show r2 badge next to T-0312:\n${row2}`
      );
      assert.match(
        row3,
        /<span class="task-id">T-0313<\/span>\s*<span class="round-badge">r3<\/span>/,
        `round 3 row must show r3 badge next to T-0313:\n${row3}`
      );

      // Advancing T-0311 to round 2 shows the badge on the next GET /.
      fs.writeFileSync(
        path.join(idxLogs, "T-0311.state.json"),
        JSON.stringify({ task_id: "T-0311", status: "running", round: 2, project: null, model: "gemini-4-neon-high", started: new Date().toISOString() }, null, 2),
        "utf8"
      );
      const res2 = await httpRequest(`${srv.baseUrl}/`);
      assert.equal(res2.status, 200);
      assertValidPageScripts(res2.body, "GET / (index after round update)", { expectScripts: false });
      const row1Updated = rowFor(res2.body, "T-0311");
      assert.match(
        row1Updated,
        /<span class="task-id">T-0311<\/span>\s*<span class="round-badge">r2<\/span>/,
        `updated T-0311 row must show r2 badge:\n${row1Updated}`
      );

      return "r2 & r3 badges rendered next to ID, omitted on round 1, updated on reload";
    } finally {
      await srv.close();
    }
  });

  // 65. board.mjs --prune-logs [--older-than <days>] [--yes] on a temporary board
  await runCheck("[65/75] board.mjs --prune-logs: dry-run, --yes, --older-than 0, closed/open/running & .state.json preservation", async () => {
    const pruneWork = path.join(tmpBase, "prune-logs-work");
    const pruneBoard = path.join(pruneWork, "board");
    const pruneLogs = path.join(pruneBoard, "logs");
    const pruneRounds = path.join(pruneBoard, "rounds");
    for (const sub of ["tasks", "results", "reviews", "rounds", "logs", "templates"]) {
      fs.mkdirSync(path.join(pruneBoard, sub), { recursive: true });
    }

    const DAY_MS = 24 * 60 * 60 * 1000;
    const nowMs = Date.now();
    const writeTimed = (filePath, content, daysAgo) => {
      fs.writeFileSync(filePath, content, "utf8");
      const t = new Date(nowMs - daysAgo * DAY_MS);
      fs.utimesSync(filePath, t, t);
    };

    // T-0401: closed (approved), 3 old logs (60d, 50d, 40d) + .state.json + .live.txt
    fs.writeFileSync(path.join(pruneBoard, "tasks", "T-0401.md"), makeTask({ id: "T-0401", title: "Closed with 3 old logs" }), "utf8");
    fs.writeFileSync(path.join(pruneBoard, "results", "T-0401.md"), makeResult({ id: "T-0401", round: 3, status: "done" }), "utf8");
    fs.writeFileSync(path.join(pruneBoard, "reviews", "T-0401.md"), makeReview({ id: "T-0401", round: 3, verdict: "approved" }), "utf8");
    const t401Log1 = path.join(pruneLogs, "T-0401-gemini-2026-01-01T00-00-00-000Z.json");
    const t401Log2 = path.join(pruneLogs, "T-0401-gemini-2026-01-10T00-00-00-000Z.json");
    const t401Log3 = path.join(pruneLogs, "T-0401-gemini-2026-01-20T00-00-00-000Z.json");
    const t401State = path.join(pruneLogs, "T-0401.state.json");
    const t401Live = path.join(pruneLogs, "T-0401.live.txt");
    writeTimed(t401Log1, "x".repeat(2048), 60);
    writeTimed(t401Log2, "y".repeat(3072), 50);
    writeTimed(t401Log3, "z".repeat(4096), 40);
    writeTimed(t401State, JSON.stringify({ task_id: "T-0401", status: "finished", round: 3 }), 40);
    writeTimed(t401Live, "Gemini · T-0401 · round 3\n", 40);

    // T-0402: closed (approved), 2 recent logs (5d, 2d) -> untouched by default 30d, older pruned by --older-than 0
    fs.writeFileSync(path.join(pruneBoard, "tasks", "T-0402.md"), makeTask({ id: "T-0402", title: "Closed with recent logs" }), "utf8");
    fs.writeFileSync(path.join(pruneBoard, "results", "T-0402.md"), makeResult({ id: "T-0402", round: 2, status: "done" }), "utf8");
    fs.writeFileSync(path.join(pruneBoard, "reviews", "T-0402.md"), makeReview({ id: "T-0402", round: 2, verdict: "approved" }), "utf8");
    const t402Log1 = path.join(pruneLogs, "T-0402-gemini-2026-12-10T00-00-00-000Z.json");
    const t402Log2 = path.join(pruneLogs, "T-0402-gemini-2026-12-15T00-00-00-000Z.json");
    const t402State = path.join(pruneLogs, "T-0402.state.json");
    writeTimed(t402Log1, "a".repeat(1500), 5);
    writeTimed(t402Log2, "b".repeat(1500), 2);
    writeTimed(t402State, JSON.stringify({ task_id: "T-0402", status: "finished", round: 2 }), 2);

    // T-0403: NO review (to review only), 3 old logs -> never touched
    fs.writeFileSync(path.join(pruneBoard, "tasks", "T-0403.md"), makeTask({ id: "T-0403", title: "Open without review" }), "utf8");
    fs.writeFileSync(path.join(pruneBoard, "results", "T-0403.md"), makeResult({ id: "T-0403", round: 1, status: "done" }), "utf8");
    const t403Log1 = path.join(pruneLogs, "T-0403-gemini-2026-01-01T00-00-00-000Z.json");
    const t403Log2 = path.join(pruneLogs, "T-0403-gemini-2026-01-10T00-00-00-000Z.json");
    writeTimed(t403Log1, "o".repeat(1024), 60);
    writeTimed(t403Log2, "o".repeat(1024), 50);

    // T-0404: running state (even with approved review), 2 old logs -> never touched
    fs.writeFileSync(path.join(pruneBoard, "tasks", "T-0404.md"), makeTask({ id: "T-0404", title: "Running task guard" }), "utf8");
    fs.writeFileSync(path.join(pruneBoard, "reviews", "T-0404.md"), makeReview({ id: "T-0404", round: 1, verdict: "approved" }), "utf8");
    const t404Log1 = path.join(pruneLogs, "T-0404-gemini-2026-01-01T00-00-00-000Z.json");
    const t404Log2 = path.join(pruneLogs, "T-0404-gemini-2026-01-10T00-00-00-000Z.json");
    writeTimed(t404Log1, "r".repeat(1024), 60);
    writeTimed(t404Log2, "r".repeat(1024), 50);
    fs.writeFileSync(path.join(pruneLogs, "T-0404.state.json"), JSON.stringify({ task_id: "T-0404", status: "running", round: 2 }), "utf8");

    // T-0405: closed, old gemini log (60d) + newer claude-review log (50d) -> prunes gemini, keeps newest (claude-review)
    fs.writeFileSync(path.join(pruneBoard, "tasks", "T-0405.md"), makeTask({ id: "T-0405", title: "Closed with claude-review log" }), "utf8");
    fs.writeFileSync(path.join(pruneBoard, "results", "T-0405.md"), makeResult({ id: "T-0405", round: 1, status: "done" }), "utf8");
    fs.writeFileSync(path.join(pruneBoard, "reviews", "T-0405.md"), makeReview({ id: "T-0405", round: 1, verdict: "approved" }), "utf8");
    const t405Gem = path.join(pruneLogs, "T-0405-gemini-2026-01-01T00-00-00-000Z.json");
    const t405Rev = path.join(pruneLogs, "T-0405-claude-review-2026-01-10T00-00-00-000Z.json");
    writeTimed(t405Gem, "g".repeat(1024), 60);
    writeTimed(t405Rev, "c".repeat(1024), 50);

    // Non-task log & file outside board/logs -> never touched
    const askLog = path.join(pruneLogs, "ask-gemini-2026-01-01T00-00-00-000Z.json");
    const outsideFile = path.join(pruneRounds, "T-0401.notes.md");
    writeTimed(askLog, "q".repeat(1024), 60);
    writeTimed(outsideFile, "# T-0401 notes\n", 60);

    const pruneEnv = { BRIDGE_WORK_DIR: pruneWork };

    // 1. Dry run (without --yes): lists candidates & space, deletes NOTHING.
    const dry = runScript(BOARD_SCRIPT, ["--prune-logs"], pruneEnv);
    assert.equal(dry.status, 0, `dry run failed:\n${dry.stdout}\n${dry.stderr}`);
    assert.match(dry.stdout, /Would delete 3 log files.*6\.0 KB/i, `unexpected dry-run summary:\n${dry.stdout}`);
    assert.ok(dry.stdout.includes(path.basename(t401Log1)), "dry run missing T-0401 log1");
    assert.ok(dry.stdout.includes(path.basename(t401Log2)), "dry run missing T-0401 log2");
    assert.ok(dry.stdout.includes(path.basename(t405Gem)), "dry run missing T-0405 old gemini log");
    assert.ok(!dry.stdout.includes(path.basename(t401Log3)), "dry run must not list newest T-0401 log3");
    assert.ok(!dry.stdout.includes("T-0401.state.json"), "dry run must not list .state.json");
    assert.ok(!dry.stdout.includes("T-0402"), "dry run must not list recent T-0402 logs");
    assert.ok(!dry.stdout.includes("T-0403"), "dry run must not list open T-0403 logs");
    assert.ok(!dry.stdout.includes("T-0404"), "dry run must not list running T-0404 logs");
    assert.ok(!dry.stdout.includes("ask-gemini"), "dry run must not list ask-gemini logs");
    assert.match(dry.stdout, /Dry run: nothing was deleted/i);
    for (const f of [t401Log1, t401Log2, t401Log3, t401State, t401Live, t402Log1, t402Log2, t403Log1, t403Log2, t404Log1, t404Log2, t405Gem, t405Rev, askLog, outsideFile]) {
      assert.equal(fs.existsSync(f), true, `dry run must not delete ${path.basename(f)}`);
    }

    // 2. Apply with --yes (default 30d): deletes the 2 old T-0401 logs + 1 old T-0405 log, keeps newest & everything else.
    const apply30 = runScript(BOARD_SCRIPT, ["--prune-logs", "--yes"], pruneEnv);
    assert.equal(apply30.status, 0, `--prune-logs --yes failed:\n${apply30.stdout}\n${apply30.stderr}`);
    assert.match(apply30.stdout, /Deleted 3 log files.*freed 6\.0 KB/i, `unexpected apply summary:\n${apply30.stdout}`);
    assert.equal(fs.existsSync(t401Log1), false, "T-0401 log1 should be deleted");
    assert.equal(fs.existsSync(t401Log2), false, "T-0401 log2 should be deleted");
    assert.equal(fs.existsSync(t405Gem), false, "T-0405 older gemini log should be deleted");
    for (const kept of [t401Log3, t401State, t401Live, t402Log1, t402Log2, t402State, t403Log1, t403Log2, t404Log1, t404Log2, t405Rev, askLog, outsideFile]) {
      assert.equal(fs.existsSync(kept), true, `must preserve ${path.basename(kept)}`);
    }

    // 3. --older-than 0 --yes: prunes T-0402's older recent log, still preserves the newest log of T-0401, T-0402, T-0405, and open/running tasks.
    const apply0 = runScript(BOARD_SCRIPT, ["--prune-logs", "--older-than", "0", "--yes"], pruneEnv);
    assert.equal(apply0.status, 0, `--older-than 0 --yes failed:\n${apply0.stdout}\n${apply0.stderr}`);
    assert.match(apply0.stdout, /Deleted 1 log file.*freed 1\.5 KB/i, `unexpected --older-than 0 summary:\n${apply0.stdout}`);
    assert.equal(fs.existsSync(t402Log1), false, "T-0402 older log1 should be deleted with --older-than 0");
    for (const kept of [t401Log3, t401State, t401Live, t402Log2, t402State, t403Log1, t403Log2, t404Log1, t404Log2, t405Rev, askLog, outsideFile]) {
      assert.equal(fs.existsSync(kept), true, `--older-than 0 must still preserve ${path.basename(kept)}`);
    }

    // 4. Subsequent run finds nothing to prune.
    const empty = runScript(BOARD_SCRIPT, ["--prune-logs", "--older-than", "0", "--yes"], pruneEnv);
    assert.equal(empty.status, 0);
    assert.match(empty.stdout, /Nothing to prune/i);

    // 5. Invalid --older-than exits non-zero.
    const badArg = runScript(BOARD_SCRIPT, ["--prune-logs", "--older-than", "-5"], pruneEnv);
    assert.equal(badArg.status, 2, `negative --older-than should exit 2, got ${badArg.status}`);
    assert.match(badArg.stderr, /Invalid --older-than/i);

    return "dry-run, --yes (3 deleted, 6.0 KB freed), --older-than 0 (kept newest), open/running/state untouched";
  });

  // 66. Closing protocol MCP instructions: always present by default, combined with cached update, disableable via BRIDGE_CLOSING_PROTOCOL=0
  await runCheck("[66/75] MCP instructions: closing protocol (default, +update, BRIDGE_CLOSING_PROTOCOL=0)", async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8").replace(/^\uFEFF/, ""));
    const curVer = pkg.version;
    const nextVer = "99.0.0";
    const fakeHome = path.join(tmpBase, "home-inst");
    const cacheDir = path.join(fakeHome, ".claude-gemini-bridge");
    fs.mkdirSync(cacheDir, { recursive: true });
    const realRoot = fs.realpathSync.native(ROOT);
    const rootKey = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
    const cachePath = path.join(cacheDir, "update-check.json");

    const readInst = async (extraEnv = {}) => {
      const c = await openGemini({
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        BRIDGE_UPDATE_CHECK: "1",
        ...extraEnv,
      });
      try {
        return c.getInstructions();
      } finally {
        await c.close().catch(() => {});
      }
    };

    // 1. No cached update -> closing protocol only (order: 1. Usage, 2. Suggestions, SUGGESTIONS.md).
    const instDefault = await readInst({ BRIDGE_UPDATE_CHECK: "0" });
    assert.ok(typeof instDefault === "string" && instDefault.length > 0, "default instructions must be non-empty");
    assert.match(instDefault, /Closing protocol/i);
    assert.match(instDefault, /1\.\s*Usage:/i);
    assert.match(instDefault, /2\.\s*Suggestions:/i);
    assert.match(instDefault, /SUGGESTIONS\.md/);
    assert.match(instDefault, /board\/reviews\/T-NNNN\.md/, "closing protocol must ask for a review file on every approved task");
    assert.ok(instDefault.indexOf("1. Usage:") < instDefault.indexOf("2. Suggestions:"), "Usage must come before Suggestions");
    assert.doesNotMatch(instDefault, /setup\.mjs.*--update/i, "without update, instructions must not mention update");

    // 2. BRIDGE_CLOSING_PROTOCOL=0 without update -> undefined.
    const instOffNoUpd = await readInst({ BRIDGE_UPDATE_CHECK: "0", BRIDGE_CLOSING_PROTOCOL: "0" });
    assert.equal(instOffNoUpd, undefined, `BRIDGE_CLOSING_PROTOCOL=0 without update must be undefined, got: ${instOffNoUpd}`);

    // 3. Cached newer update -> BOTH closing protocol and update notice.
    fs.writeFileSync(
      cachePath,
      JSON.stringify({
        entries: {
          [rootKey]: {
            checkedAt: new Date().toISOString(),
            current: curVer,
            latest: nextVer,
            newer: true,
            source: "git",
          },
        },
      }),
      "utf8"
    );
    const instBoth = await readInst();
    assert.ok(typeof instBoth === "string" && instBoth.includes(instDefault), "with update, closing protocol must still be present");
    assert.ok(instBoth.includes(`${curVer} → ${nextVer}`), `missing update transition in combined instructions:\n${instBoth}`);
    assert.ok(instBoth.includes("setup.mjs") && instBoth.includes("--update"), "missing update command in combined instructions");

    // 4. BRIDGE_CLOSING_PROTOCOL=0 with cached newer update -> update notice ONLY.
    const instUpdateOnly = await readInst({ BRIDGE_CLOSING_PROTOCOL: "0" });
    assert.ok(typeof instUpdateOnly === "string" && instUpdateOnly.includes(`${curVer} → ${nextVer}`), "update notice must stay when BRIDGE_CLOSING_PROTOCOL=0");
    assert.doesNotMatch(instUpdateOnly, /Closing protocol/i, "closing protocol must be omitted when BRIDGE_CLOSING_PROTOCOL=0");

    return `default (${instDefault.length} chars), +update (${instBoth.length} chars), and BRIDGE_CLOSING_PROTOCOL=0 verified`;
  });

  // 67. Delegation prompts (work/ and sibling project) ask Gemini for ## Suggestions
  await runCheck("[67/75] delegation prompt requests ## Suggestions in work/ and project tasks", async () => {
    const workLog = readFakeLog().find((e) => (flagValue(e.args, "-p") ?? "").includes("T-0001.md"));
    const projLog = readFakeLog().find((e) => (flagValue(e.args, "-p") ?? "").includes("T-0004.md"));
    assert.ok(workLog, "expected T-0001 prompt in FAKE_AGY_LOG");
    assert.ok(projLog, "expected T-0004 project prompt in FAKE_AGY_LOG");
    for (const [label, entry] of [["work/", workLog], ["project", projLog]]) {
      const p = flagValue(entry.args, "-p") ?? "";
      assert.match(p, /## Suggestions/i, `${label} prompt must request "## Suggestions"`);
      assert.match(p, /do not implement/i, `${label} prompt must tell Gemini not to implement suggestions`);
      assert.match(p, /"None"/i, `${label} prompt must specify "None" when there are none`);
    }
    return "both work/ and project prompts ask for ## Suggestions";
  });

  // 68. Post-run quota_after, Usage: line, and ## Suggestions preview (including 15-line truncation) in wait.mjs, gemini_wait & gemini_status
  await runCheck("[68/75] quota_after, Usage: line & ## Suggestions preview (and >15-line truncation) in reports", async () => {
    const usageFile = path.join(tmpBase, "usage-postrun.txt");
    const fiveHrIso = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
    const weekIso = new Date(Date.now() + 4 * 24 * 3600 * 1000).toISOString();
    fs.writeFileSync(
      usageFile,
      [
        `Gemini Models\tWeekly Limit Remaining\t84%\t${weekIso}`,
        `Gemini Models\tFive Hour Limit Remaining\t47%\t${fiveHrIso}`,
      ].join("\n") + "\n",
      "utf8"
    );

    const longSuggestions = Array.from({ length: 18 }, (_, i) => `- Suggestion line ${i + 1}`);
    const resultContent = [
      "---",
      "id: T-0068",
      "executor: gemini",
      "round: 1",
      "status: done",
      "finished: 2026-01-01T00:01:00",
      "---",
      "",
      "## Summary",
      "Done with suggestions.",
      "",
      "## Suggestions",
      ...longSuggestions,
      "",
      "## Commands and output",
      "None",
      "",
    ].join("\n");

    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0068.md"),
      makeTask({ id: "T-0068", title: "Post-run quota and suggestions preview", effort: "medium", deliverables: ["projects/demo/t68.txt"] }),
      "utf8"
    );
    writeScenario({
      usage: { input_tokens: 2000, output_tokens: 400, thinking_tokens: 100, cache_read_tokens: 500, total_tokens: 2400 },
      writes: [
        { path: "projects/demo/t68.txt", content: "ok\n" },
        { path: "board/results/T-0068.md", content: resultContent },
      ],
    });

    const qClient = await openGemini({ FAKE_AGY_USAGE: usageFile });
    try {
      const del = await qClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0068" } });
      assert.equal(del.isError, undefined, `T-0068 delegation failed: ${del.content[0]?.text}`);
      const { state, statusText } = await waitForTask(qClient, "T-0068");
      assert.equal(state.status, "finished");
      assert.equal(state.quota_after?.group, "Gemini Models");
      assert.equal(state.quota_after?.five_hour, 47);
      assert.equal(state.quota_after?.weekly, 84);
      assert.equal(state.quota_after?.resets?.five_hour, fiveHrIso);
      assert.equal(state.quota_after?.resets?.weekly, weekIso);

      const gw = await qClient.callTool({ name: "gemini_wait", arguments: { task_id: "T-0068" } });
      const gwText = gw.content[0]?.text ?? "";
      const waitRes = runScript(WAIT_SCRIPT, ["T-0068"]);
      assert.equal(waitRes.status, 0, `wait.mjs failed:\n${waitRes.stdout}\n${waitRes.stderr}`);

      for (const [label, out] of [["wait.mjs", waitRes.stdout], ["gemini_wait", gwText], ["gemini_status", statusText]]) {
        assert.match(out, /   Usage: round 1: 2,400 tokens \(in 2,000, out 400, thinking 100\) · quota after: 5 h 47% left.*week 84% left/, `${label} missing Usage: line:\n${out}`);
        assert.match(out, /   Suggestions:\n     - Suggestion line 1\n/, `${label} missing Suggestions preview:\n${out}`);
        assert.ok(out.includes("- Suggestion line 15"), `${label} missing 15th suggestion line:\n${out}`);
        assert.ok(!out.includes("- Suggestion line 16"), `${label} should truncate after 15 lines:\n${out}`);
        assert.ok(out.includes("… see result"), `${label} missing truncation marker "… see result":\n${out}`);
      }

      // Fallback to quota_before when quota_after is absent in state.
      const stateNoAfter = { ...state };
      delete stateNoAfter.quota_after;
      fs.writeFileSync(path.join(tmpLogs, "T-0068.state.json"), JSON.stringify(stateNoAfter, null, 2), "utf8");
      const waitFallback = runScript(WAIT_SCRIPT, ["T-0068"]);
      assert.match(waitFallback.stdout, /   Usage: .* · quota before: 5 h 47% left.*week 84% left/, `expected quota before fallback:\n${waitFallback.stdout}`);
    } finally {
      await qClient.close().catch(() => {});
    }

    // With AGY_QUOTA_CHECK=0, quota_after is omitted without error.
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0069.md"),
      makeTask({ id: "T-0069", title: "No post-run quota when disabled", effort: "medium", deliverables: ["projects/demo/t69.txt"] }),
      "utf8"
    );
    writeScenario({
      writes: [
        { path: "projects/demo/t69.txt", content: "ok\n" },
        { path: "board/results/T-0069.md", content: makeResult({ id: "T-0069", round: 1, status: "done" }) + "\n## Suggestions\nNone\n" },
      ],
    });
    const noQuotaClient = await openGemini({ AGY_QUOTA_CHECK: "0", FAKE_AGY_USAGE: usageFile });
    try {
      const del69 = await noQuotaClient.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0069" } });
      assert.equal(del69.isError, undefined);
      const { state: s69 } = await waitForTask(noQuotaClient, "T-0069");
      assert.equal(s69.status, "finished");
      assert.equal(s69.quota_after, undefined, "quota_after must be omitted when AGY_QUOTA_CHECK=0");
      const w69 = runScript(WAIT_SCRIPT, ["T-0069"]);
      assert.match(w69.stdout, /   Suggestions: None/, `single-line Suggestions should render inline:\n${w69.stdout}`);
    } finally {
      await noQuotaClient.close().catch(() => {});
    }
    return "quota_after, Usage:, quota_before fallback, 15-line truncation & AGY_QUOTA_CHECK=0 verified";
  });

  // 69. Round 2 sums tokens across round 1 and round 2 in state.rounds_usage and Usage: reports
  await runCheck("[69/75] round 2: Usage: sums tokens across both rounds in wait.mjs, gemini_wait & gemini_status", async () => {
    fs.writeFileSync(
      path.join(tmpBoard, "tasks", "T-0070.md"),
      makeTask({ id: "T-0070", title: "Multi-round token sum", effort: "medium", deliverables: ["projects/demo/t70.txt"] }),
      "utf8"
    );
    writeScenario({
      usage: { input_tokens: 1000, output_tokens: 200, thinking_tokens: 50, cache_read_tokens: 100, total_tokens: 1200 },
      writes: [
        { path: "projects/demo/t70.txt", content: "round 1\n" },
        { path: "board/results/T-0070.md", content: makeResult({ id: "T-0070", round: 1, status: "done" }) + "\n## Suggestions\n- R1 idea\n" },
      ],
    });
    const del1 = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0070" } });
    assert.equal(del1.isError, undefined, `T-0070 r1 failed: ${del1.content[0]?.text}`);
    const { state: s1 } = await waitForTask(client, "T-0070");
    assert.equal(s1.round, 1);
    assert.equal(s1.rounds_usage?.length, 1);

    // Review asks for changes -> round 2 with distinct usage numbers.
    fs.writeFileSync(path.join(tmpBoard, "reviews", "T-0070.md"), makeReview({ id: "T-0070", round: 1, verdict: "changes", notes: "Round 2 tweak." }), "utf8");
    writeScenario({
      usage: { input_tokens: 2500, output_tokens: 300, thinking_tokens: 150, cache_read_tokens: 400, total_tokens: 2800 },
      writes: [
        { path: "projects/demo/t70.txt", content: "round 2\n" },
        { path: "board/results/T-0070.md", content: makeResult({ id: "T-0070", round: 2, status: "done" }) + "\n## Suggestions\n- R2 idea\n" },
      ],
    });
    const del2 = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0070", note: "Apply r2" } });
    assert.equal(del2.isError, undefined, `T-0070 r2 failed: ${del2.content[0]?.text}`);
    const { state: s2, statusText: st2 } = await waitForTask(client, "T-0070");
    assert.equal(s2.round, 2);
    assert.equal(s2.rounds_usage?.length, 2, `expected 2 entries in rounds_usage, got ${JSON.stringify(s2.rounds_usage)}`);

    const gw2 = await client.callTool({ name: "gemini_wait", arguments: { task_id: "T-0070" } });
    const wait2 = runScript(WAIT_SCRIPT, ["T-0070"]);
    assert.equal(wait2.status, 0);
    const expectedSumRe = /   Usage: round 2: 2,800 tokens \(in 2,500, out 300, thinking 150\) · task total \(2 rounds\): 4,000 tokens \(in 3,500, out 500, thinking 200\)/;
    for (const [label, out] of [["wait.mjs", wait2.stdout], ["gemini_wait", gw2.content[0]?.text ?? ""], ["gemini_status", st2]]) {
      assert.match(out, expectedSumRe, `${label} missing summed round 1 + round 2 Usage:\n${out}`);
    }
    return "round 1 (1,200) + round 2 (2,800) = 4,000 task total in wait.mjs, gemini_wait & gemini_status";
  });

  // 70. board.mjs --check: warns (exit 0) for unapproved done result without ## Suggestions; no warning when approved, with ## Suggestions, or blocked
  await runCheck("[70/75] board.mjs --check: missing ## Suggestions warns on unapproved done, clean when approved/blocked/present", async () => {
    const sugCheckWork = path.join(tmpBase, "work-sug-check");
    const sugCheckBoard = path.join(sugCheckWork, "board");
    for (const sub of ["tasks", "results", "reviews", "rounds", "logs", "templates"]) {
      fs.mkdirSync(path.join(sugCheckBoard, sub), { recursive: true });
    }
    const env = { BRIDGE_WORK_DIR: sugCheckWork };

    // Done result WITH ## Suggestions, blocked result WITHOUT ## Suggestions, and approved done result WITHOUT ## Suggestions -> 0 errors, 0 warnings.
    fs.writeFileSync(
      path.join(sugCheckBoard, "results", "T-0501.md"),
      makeResult({ id: "T-0501", round: 1, status: "done" }) + "\n## Suggestions\nNone\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(sugCheckBoard, "results", "T-0502.md"),
      makeResult({ id: "T-0502", round: 1, status: "blocked", body: "Blocked." }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(sugCheckBoard, "results", "T-0504.md"),
      makeResult({ id: "T-0504", round: 1, status: "done" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(sugCheckBoard, "reviews", "T-0504.md"),
      makeReview({ id: "T-0504", round: 1, verdict: "approved" }),
      "utf8"
    );
    const clean = runScript(BOARD_SCRIPT, ["--check"], env);
    assert.equal(clean.status, 0, `expected exit 0:\n${clean.stdout}\n${clean.stderr}`);
    assert.match(clean.stdout, /0 errors, 0 warnings/i, `expected 0 warnings with ## Suggestions / blocked / approved:\n${clean.stdout}`);

    // Add unapproved done result WITHOUT ## Suggestions (no review) and one with verdict: changes -> both WARN (still exit 0).
    fs.writeFileSync(
      path.join(sugCheckBoard, "results", "T-0503.md"),
      makeResult({ id: "T-0503", round: 1, status: "done" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(sugCheckBoard, "results", "T-0505.md"),
      makeResult({ id: "T-0505", round: 1, status: "done" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(sugCheckBoard, "reviews", "T-0505.md"),
      makeReview({ id: "T-0505", round: 1, verdict: "changes", notes: "Fix something." }),
      "utf8"
    );
    const warned = runScript(BOARD_SCRIPT, ["--check"], env);
    assert.equal(warned.status, 0, `missing ## Suggestions must be warning (exit 0), got ${warned.status}:\n${warned.stdout}`);
    assert.match(warned.stdout, /WARN\s+.*T-0503\.md \[## Suggestions\]: missing "## Suggestions" section/i, `expected warning for T-0503:\n${warned.stdout}`);
    assert.match(warned.stdout, /WARN\s+.*T-0505\.md \[## Suggestions\]: missing "## Suggestions" section/i, `expected warning for T-0505 (changes):\n${warned.stdout}`);
    assert.doesNotMatch(warned.stdout, /T-0504\.md/, `approved T-0504 must not warn:\n${warned.stdout}`);
    assert.match(warned.stdout, /0 error\(s\), 2 warning\(s\)/i, `expected exactly 2 warnings:\n${warned.stdout}`);
    return "approved done without ## Suggestions -> 0 warnings; unreviewed/changes done -> WARN exit=0";
  });

  // 71. board.mjs shows open suggestions count from SUGGESTIONS.md when present (and omits when absent)
  await runCheck("[71/75] board.mjs shows open suggestions count from SUGGESTIONS.md", async () => {
    const sugBoardWork = path.join(tmpBase, "work-sug-board");
    const sugBoard = path.join(sugBoardWork, "board");
    for (const sub of ["tasks", "results", "reviews"]) {
      fs.mkdirSync(path.join(sugBoard, sub), { recursive: true });
    }
    fs.writeFileSync(path.join(sugBoard, "tasks", "T-0601.md"), makeTask({ id: "T-0601", title: "Board suggestion count test" }), "utf8");
    const env = { BRIDGE_WORK_DIR: sugBoardWork };

    // Without SUGGESTIONS.md -> no suggestions footer.
    const withoutFile = runScript(BOARD_SCRIPT, [], env);
    assert.equal(withoutFile.status, 0);
    assert.doesNotMatch(withoutFile.stdout, /Open suggestions/i, `unexpected suggestions line without SUGGESTIONS.md:\n${withoutFile.stdout}`);

    // With SUGGESTIONS.md containing 2 open items (- [ ] and * [ ]), 1 checked (- [x]), and 1 inside a code fence -> count 2.
    fs.writeFileSync(
      path.join(sugBoardWork, "SUGGESTIONS.md"),
      [
        "# Open suggestions",
        "",
        "```markdown",
        "- [ ] 2026-01-01 | T-0000 | A: format example inside fence (ignored)",
        "```",
        "",
        "- [ ] 2026-12-17 | T-0601 | A: Add caching for repeated lookups",
        "- [x] 2026-12-16 | T-0600 | B: Already completed item",
        "* [ ] 2026-12-17 | T-0601 | C: Document edge case in NOTES.md",
        "- [ ]",
        "",
      ].join("\n"),
      "utf8"
    );
    const withFile = runScript(BOARD_SCRIPT, [], env);
    assert.equal(withFile.status, 0);
    assert.match(withFile.stdout, /Open suggestions \(SUGGESTIONS\.md\): 2\b/, `expected 2 open suggestions:\n${withFile.stdout}`);
    return "absent -> no footer; SUGGESTIONS.md with 2 open (ignoring - [x] & code fence) -> count 2";
  });

  // 72. screenshot.mjs: browser discovery (BRIDGE_BROWSER wins, win32/darwin/linux candidate order, clear error when absent)
  await runCheck("[72/75] screenshot.mjs: browser discovery (BRIDGE_BROWSER, win32/darwin/linux order, missing error)", async () => {
    // BRIDGE_BROWSER wins over every OS candidate when it exists.
    const customPath = "/custom/bin/my-chrome";
    const override = findBrowser({
      platform: "linux",
      env: { BRIDGE_BROWSER: customPath, PATH: "/usr/bin" },
      exists: (p) => p === customPath || p === "/usr/bin/google-chrome",
    });
    assert.equal(override.browser, customPath);
    assert.equal(override.source, "BRIDGE_BROWSER");

    // BRIDGE_BROWSER pointing to a nonexistent executable fails clearly instead of silently falling back.
    const missingOverride = findBrowser({
      platform: "linux",
      env: { BRIDGE_BROWSER: "/no/such/browser", PATH: "/usr/bin" },
      exists: (p) => p === "/usr/bin/google-chrome",
    });
    assert.equal(missingOverride.browser, null);
    assert.match(missingOverride.error, /BRIDGE_BROWSER.*\/no\/such\/browser/i);

    // Windows candidate order: Chrome (PF -> PF(x86) -> LOCALAPPDATA) -> Edge -> Chromium.
    const winEnv = {
      ProgramFiles: "C:\\Program Files",
      "ProgramFiles(x86)": "C:\\Program Files (x86)",
      LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local",
    };
    const winCands = browserCandidates({ platform: "win32", env: winEnv });
    const winChrome = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
    const winChromeLocal = "C:\\Users\\demo\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe";
    const winEdge86 = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    const winChromium = "C:\\Program Files\\Chromium\\Application\\chrome.exe";
    assert.ok(winCands.indexOf(winChrome) === 0, `expected PF Chrome first on win32: ${JSON.stringify(winCands)}`);
    assert.ok(winCands.indexOf(winChromeLocal) > winCands.indexOf(winChrome));
    assert.ok(winCands.indexOf(winEdge86) > winCands.indexOf(winChromeLocal));
    assert.ok(winCands.indexOf(winChromium) > winCands.indexOf(winEdge86));
    const winFoundEdge = findBrowser({
      platform: "win32",
      env: winEnv,
      exists: (p) => p === winEdge86 || p === winChromium,
    });
    assert.equal(winFoundEdge.browser, winEdge86, "Edge should win over Chromium on win32");

    // macOS candidate order: /Applications Chrome -> Edge -> Chromium.
    const macCands = browserCandidates({ platform: "darwin", env: { HOME: "/Users/demo" } });
    const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const macEdge = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
    const macChromium = "/Applications/Chromium.app/Contents/MacOS/Chromium";
    assert.equal(macCands[0], macChrome);
    assert.equal(macCands[1], macEdge);
    assert.equal(macCands[2], macChromium);
    const macFound = findBrowser({
      platform: "darwin",
      env: { HOME: "/Users/demo" },
      exists: (p) => p === macEdge || p === macChromium,
    });
    assert.equal(macFound.browser, macEdge);

    // Linux candidate order across PATH: google-chrome -> google-chrome-stable -> chromium -> chromium-browser -> microsoft-edge.
    const linuxEnv = { PATH: "/usr/local/bin:/usr/bin" };
    const linuxFound = findBrowser({
      platform: "linux",
      env: linuxEnv,
      exists: (p) => p === "/usr/local/bin/chromium" || p === "/usr/bin/google-chrome-stable",
    });
    assert.equal(linuxFound.browser, "/usr/bin/google-chrome-stable", "google-chrome-stable should beat chromium regardless of PATH dir order");

    // None found -> clear error listing searched targets and mentioning BRIDGE_BROWSER.
    const noneLinux = findBrowser({ platform: "linux", env: linuxEnv, exists: () => false });
    assert.equal(noneLinux.browser, null);
    assert.match(noneLinux.error, /google-chrome/);
    assert.match(noneLinux.error, /microsoft-edge/);
    assert.match(noneLinux.error, /BRIDGE_BROWSER/);

    const noneWin = findBrowser({ platform: "win32", env: winEnv, exists: () => false });
    assert.equal(noneWin.browser, null);
    assert.match(noneWin.error, /msedge\.exe/i);
    assert.match(noneWin.error, /BRIDGE_BROWSER/);

    return "BRIDGE_BROWSER, win32/darwin/linux candidate order, and missing-browser error verified";
  });

  // 73. screenshot.mjs: args, file:// URL conversion (spaces, accents, Windows drive), PNG header parser, CLI arg validation
  await runCheck("[73/75] screenshot.mjs: browser args, file:// URLs (spaces/accents/win drive), PNG parser & CLI validation", async () => {
    // buildBrowserArgs without --wait omits --virtual-time-budget
    const baseArgs = buildBrowserArgs({
      targetUrl: "http://127.0.0.1:8080/app",
      outPath: "/tmp/out.png",
      profileDir: "/tmp/prof-1",
      width: 1280,
      height: 800,
    });
    assert.ok(baseArgs.includes("--headless=new"), "missing --headless=new");
    assert.ok(baseArgs.includes("--hide-scrollbars"), "missing --hide-scrollbars");
    assert.ok(baseArgs.includes("--no-first-run"), "missing --no-first-run");
    assert.ok(baseArgs.includes("--no-default-browser-check"), "missing --no-default-browser-check");
    assert.ok(baseArgs.includes("--window-size=1280,800"), "missing --window-size");
    assert.ok(baseArgs.includes("--screenshot=/tmp/out.png"), "missing --screenshot");
    assert.ok(baseArgs.includes("--user-data-dir=/tmp/prof-1"), "missing --user-data-dir");
    assert.equal(baseArgs.some((a) => a.startsWith("--virtual-time-budget=")), false, "--virtual-time-budget must be omitted without --wait");
    assert.equal(baseArgs.at(-1), "http://127.0.0.1:8080/app");

    // buildBrowserArgs with waitMs includes --virtual-time-budget
    const waitArgs = buildBrowserArgs({
      targetUrl: "file:///tmp/test.html",
      outPath: "/tmp/out.png",
      profileDir: "/tmp/prof-2",
      width: 800,
      height: 600,
      waitMs: 1500,
    });
    assert.ok(waitArgs.includes("--virtual-time-budget=1500"), "missing --virtual-time-budget=1500");
    assert.ok(waitArgs.includes("--window-size=800,600"), "missing --window-size=800,600");

    // toTargetUrl: http(s) passthrough, Windows path with drive letter + spaces + accents, POSIX path with spaces + accents
    assert.equal(toTargetUrl("https://example.com/page?a=1"), "https://example.com/page?a=1");
    assert.equal(
      toTargetUrl("C:\\Test Folder\\café résumé\\index.html", { platform: "win32", cwd: "C:\\" }),
      "file:///C:/Test%20Folder/caf%C3%A9%20r%C3%A9sum%C3%A9/index.html"
    );
    assert.equal(
      toTargetUrl("sub dir\\acción.html", { platform: "win32", cwd: "D:\\projects\\demo" }),
      "file:///D:/projects/demo/sub%20dir/acci%C3%B3n.html"
    );
    assert.equal(
      toTargetUrl("quick view/página 1.html", { platform: "linux", cwd: "/tmp/my site" }),
      "file:///tmp/my%20site/quick%20view/p%C3%A1gina%201.html"
    );

    // parsePngDimensions: valid PNG header vs corrupt / too small
    const fakePng = Buffer.alloc(24);
    PNG_SIGNATURE.copy(fakePng, 0);
    fakePng.writeUInt32BE(13, 8);
    fakePng.write("IHDR", 12, "ascii");
    fakePng.writeUInt32BE(1024, 16);
    fakePng.writeUInt32BE(768, 20);
    assert.deepEqual(parsePngDimensions(fakePng), { width: 1024, height: 768 });
    assert.throws(() => parsePngDimensions(Buffer.from("not a png at all 1234567890")), /PNG signature/i);
    assert.throws(() => parsePngDimensions(Buffer.alloc(10)), /too small/i);

    // parseScreenshotArgs validation
    const okParsed = parseScreenshotArgs(["index.html", "--out", "shot.png", "--width", "640", "--height=480", "--wait", "250"]);
    assert.equal(okParsed.error, undefined);
    assert.equal(okParsed.target, "index.html");
    assert.equal(okParsed.out, "shot.png");
    assert.equal(okParsed.width, 640);
    assert.equal(okParsed.height, 480);
    assert.equal(okParsed.waitMs, 250);
    assert.match(parseScreenshotArgs([]).error ?? "", /Missing/i);
    assert.match(parseScreenshotArgs(["index.html", "--width", "0"]).error ?? "", /Invalid --width/i);
    assert.match(parseScreenshotArgs(["index.html", "--wait", "-5"]).error ?? "", /Invalid --wait/i);

    // --out pointing to an existing folder: clear error before any browser lookup, exit != 0, folder untouched
    const outDir = path.join(tmpBase, "screenshot-out-is-dir");
    fs.mkdirSync(outDir, { recursive: true });
    const rDir = runScript(SCREENSHOT_SCRIPT, ["https://example.com/", "--out", outDir]);
    assert.notEqual(rDir.status, 0, `--out folder must fail:\nstdout: ${rDir.stdout}\nstderr: ${rDir.stderr}`);
    assert.match(rDir.stderr + rDir.stdout, /--out must be a file path, not a directory/, `missing clear --out error:\n${rDir.stderr}`);
    assert.equal(fs.statSync(outDir).isDirectory(), true, "the --out folder must be left as is");

    return "args, --virtual-time-budget, file:// (spaces/accents/drive), PNG header, CLI validation and --out folder error verified";
  });

  // 74. screenshot.mjs: real headless capture of a temporary HTML page if a browser is available (skips cleanly if none)
  await runCheck("[74/75] screenshot.mjs: real headless capture of test HTML page (or skip if no browser)", async () => {
    const detected = findBrowser();
    if (!detected.browser) {
      return `skipped — ${detected.error}`;
    }

    const shotDir = path.join(tmpBase, "screenshot-real");
    fs.mkdirSync(shotDir, { recursive: true });
    const htmlFile = path.join(shotDir, "test page café.html");
    const outPng = path.join(shotDir, "capture.png");
    fs.writeFileSync(
      htmlFile,
      [
        "<!doctype html>",
        '<html lang="en"><head><meta charset="utf-8"><title>Screenshot Test</title>',
        "<style>body{margin:0;background:#102030;color:#fff;font:24px sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;}</style>",
        "</head><body><div id='box'>Initial</div>",
        "<script>document.getElementById('box').textContent = 'Rendered by JS';</script>",
        "</body></html>",
      ].join("\n"),
      "utf8"
    );

    // 1. Explicit --out, --width, --height, --wait
    const r1 = runScript(SCREENSHOT_SCRIPT, [htmlFile, "--out", outPng, "--width", "640", "--height", "480", "--wait", "200"]);
    assert.equal(r1.status, 0, `screenshot.mjs failed (code ${r1.status}):\nstdout: ${r1.stdout}\nstderr: ${r1.stderr}`);
    assert.ok(r1.stdout.includes(outPng), `stdout missing output path:\n${r1.stdout}`);
    assert.match(r1.stdout, /640x480/, `stdout missing 640x480 dimensions:\n${r1.stdout}`);
    assert.equal(fs.existsSync(outPng), true, "output PNG must exist");
    const dims1 = readPngDimensions(outPng);
    assert.deepEqual(dims1, { width: 640, height: 480 }, `expected 640x480, got ${dims1.width}x${dims1.height}`);

    // 2. Default --out (unique PNG in system temp dir) -> succeeds and we clean it up
    const r2 = runScript(SCREENSHOT_SCRIPT, [htmlFile, "--width", "320", "--height", "240"]);
    assert.equal(r2.status, 0, `default --out failed (code ${r2.status}):\nstdout: ${r2.stdout}\nstderr: ${r2.stderr}`);
    const matchOut = r2.stdout.trim().match(/^(.+\.png)\s+\(320x240\)$/);
    assert.ok(matchOut, `unexpected default --out output: ${r2.stdout}`);
    const defaultPng = matchOut[1];
    try {
      assert.equal(path.isAbsolute(defaultPng), true, `default --out path must be absolute: ${defaultPng}`);
      assert.deepEqual(readPngDimensions(defaultPng), { width: 320, height: 240 });
    } finally {
      try {
        fs.unlinkSync(defaultPng);
      } catch {}
    }

    return `captured 640x480 and default-out 320x240 via ${path.basename(detected.browser)}`;
  });

  // 75. Delegation prompts (work/ and sibling project) include the absolute path to tools/screenshot.mjs
  await runCheck("[75/75] delegation prompt includes absolute tools/screenshot.mjs path in work/ and project tasks", async () => {
    const workLog = readFakeLog().find((e) => (flagValue(e.args, "-p") ?? "").includes("T-0001.md"));
    const projLog = readFakeLog().find((e) => (flagValue(e.args, "-p") ?? "").includes("T-0004.md"));
    assert.ok(workLog, "expected T-0001 prompt in FAKE_AGY_LOG");
    assert.ok(projLog, "expected T-0004 project prompt in FAKE_AGY_LOG");
    for (const [label, entry] of [["work/", workLog], ["project", projLog]]) {
      const p = flagValue(entry.args, "-p") ?? "";
      assert.ok(p.includes(SCREENSHOT_SCRIPT), `${label} prompt must contain absolute screenshot script path (${SCREENSHOT_SCRIPT})`);
      assert.match(p, /--out <png>/, `${label} prompt must show --out <png> usage`);
      assert.match(p, /actually opened and examined the PNG/i, `${label} prompt must require actually inspecting the PNG`);
    }
    return "both work/ and project prompts include absolute tools/screenshot.mjs path";
  });
} finally {
  await client?.close().catch(() => {});
  for (const link of worktreeLinksToUnlink.reverse()) {
    try {
      fs.unlinkSync(link);
    } catch {}
  }
  await removeDirWithRetry(tmpBase);
}

console.log(failures ? `\n    ${failures} cycle test(s) failed.` : "\n    All 75 cycle tests passed.");
process.exit(failures ? 1 : 0);
