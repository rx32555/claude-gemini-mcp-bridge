#!/usr/bin/env node
// Isolated tests for setup.mjs (no network, no real agy/claude, never touches real %APPDATA% or this repo's config/).
// Runs entirely in a temporary folder under os.tmpdir() and cleans up afterward.
//
//   node tools/setup-test.mjs    (also: npm run test:setup, or npm test)

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_AGY = path.resolve(ROOT, "tools", "fake-agy.mjs");
const FAKE_CLAUDE = path.resolve(ROOT, "tools", "fake-claude.mjs");
const WIN = process.platform === "win32";
const MAC = process.platform === "darwin";
const TMP_ROOT = fs.realpathSync.native(os.tmpdir());
const REAL_APPDATA = process.env.APPDATA ? path.resolve(process.env.APPDATA) : null;
const REAL_LOCALAPPDATA = process.env.LOCALAPPDATA ? path.resolve(process.env.LOCALAPPDATA) : null;
const REAL_HOME = path.resolve(os.homedir());
const REAL_UPDATE_CACHE = path.join(REAL_HOME, ".claude-gemini-bridge", "update-check.json");
const REAL_UPDATE_CACHE_BEFORE = fs.existsSync(REAL_UPDATE_CACHE)
  ? { exists: true, content: fs.readFileSync(REAL_UPDATE_CACHE, "utf8") }
  : { exists: false, content: null };

const {
  checkForUpdate,
  formatUpdateInstructions,
  formatUpdateNotice,
  githubTagsApiUrl,
  markUpdateCacheUpToDate,
  parseGitHubRepo,
  readCachedUpdate,
  cacheFilePath,
} = await import(pathToFileURL(path.join(ROOT, "tools", "update-check.mjs")).href);
const { findRunningBridgeProcesses } = await import(pathToFileURL(path.join(ROOT, "setup.mjs")).href);

if (!fs.existsSync(FAKE_AGY) || !fs.existsSync(FAKE_CLAUDE)) {
  console.error(`Safety abort: missing test double(s) under ${path.join(ROOT, "tools")}`);
  process.exit(1);
}

let failures = 0;
const good = (t) => console.log(`    \x1b[32m✓\x1b[0m ${t}`);
const skipMsg = (t) => console.log(`    \x1b[33m-\x1b[0m ${t}`);
const bad = (t) => {
  failures++;
  console.log(`    \x1b[31m✗\x1b[0m ${t}`);
};

function normCmp(p) {
  return WIN ? p.toLowerCase() : p;
}

function resolveWithExistingAncestor(p) {
  const abs = path.resolve(p);
  const parts = [];
  let cur = abs;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    parts.unshift(path.basename(cur));
    cur = parent;
  }
  return path.join(fs.realpathSync.native(cur), ...parts);
}

// Safety guard: abort if any path that setup.mjs could write to is outside os.tmpdir() (or inside real user config).
function assertUnderTmp(label, targetPath, baseDir = TMP_ROOT) {
  const resolvedBase = fs.realpathSync.native(baseDir);
  const resolved = resolveWithExistingAncestor(targetPath);
  const rel = path.relative(resolvedBase, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Safety abort: ${label} (${resolved}) is not inside ${resolvedBase}`);
  }
  const relRoot = path.relative(fs.realpathSync.native(ROOT), resolved);
  if (relRoot === "" || (!relRoot.startsWith("..") && !path.isAbsolute(relRoot))) {
    throw new Error(`Safety abort: ${label} (${resolved}) points inside the real repository`);
  }
}

// Strip any PATH entries containing real agy or claude binaries so setup.mjs can never discover or launch them.
function sanitizePath(rawPath) {
  const bins = WIN ? ["agy.exe", "agy.cmd", "claude.exe", "claude.cmd"] : ["agy", "claude"];
  return (rawPath ?? "")
    .split(path.delimiter)
    .filter((dir) => {
      if (!dir) return false;
      try {
        return !bins.some((b) => fs.existsSync(path.join(dir, b)));
      } catch {
        return true;
      }
    })
    .join(path.delimiter);
}

function desktopConfigPath(fakeAppData, fakeHome) {
  if (WIN) return path.join(fakeAppData, "Claude", "claude_desktop_config.json");
  if (MAC) return path.join(fakeHome, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  return path.join(fakeHome, ".config", "Claude", "claude_desktop_config.json");
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function listBackups(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /\.bak-/.test(f));
}

function runGit(dir, args) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${dir}: ${r.stderr || r.stdout}`);
  return r.stdout;
}

function gitCommit(dir, message) {
  runGit(dir, ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", message]);
}

const PKG_VERSION = readJson(path.join(ROOT, "package.json")).version;
// The version a simulated update brings: the current one with the minor number bumped (stays valid after each release).
const NEXT_VERSION = PKG_VERSION.replace(/^(\d+)\.(\d+)\.\d+.*$/, (_, maj, min) => `${maj}.${Number(min) + 1}.0`);

const tmpBase = fs.realpathSync.native(fs.mkdtempSync(path.join(TMP_ROOT, "bridge-setup-test-")));
assertUnderTmp("tmpBase", tmpBase, TMP_ROOT);
const linksToUnlink = [];

function makeTempRepo(caseName, { withGit = false, keepRepository = false } = {}) {
  const caseDir = path.join(tmpBase, caseName);
  const repoDir = path.join(caseDir, "repo");
  const fakeHome = path.join(caseDir, "home");
  const fakeAppData = path.join(caseDir, "appdata");
  const fakeLocalAppData = path.join(caseDir, "localappdata");
  const fakeAgy = path.join(caseDir, "__nonexistent-agy__");
  const fakeClaude = path.join(caseDir, "__nonexistent-claude__");
  const desktopFile = desktopConfigPath(fakeAppData, fakeHome);

  for (const [label, p] of [
    ["caseDir", caseDir],
    ["repoDir", repoDir],
    ["fakeHome", fakeHome],
    ["fakeAppData", fakeAppData],
    ["fakeLocalAppData", fakeLocalAppData],
    ["fakeAgy", fakeAgy],
    ["fakeClaude", fakeClaude],
    ["desktopFile", desktopFile],
  ]) {
    assertUnderTmp(label, p, tmpBase);
  }
  if (REAL_APPDATA && normCmp(fakeAppData) === normCmp(REAL_APPDATA)) {
    throw new Error("Safety abort: fakeAppData equals real APPDATA");
  }
  if (REAL_LOCALAPPDATA && normCmp(fakeLocalAppData) === normCmp(REAL_LOCALAPPDATA)) {
    throw new Error("Safety abort: fakeLocalAppData equals real LOCALAPPDATA");
  }
  if (normCmp(fakeHome) === normCmp(REAL_HOME)) {
    throw new Error("Safety abort: fakeHome equals real HOME");
  }
  if (fs.existsSync(fakeAgy) || fs.existsSync(fakeClaude)) {
    throw new Error("Safety abort: AGY_PATH and CLAUDE_PATH must point to nonexistent paths");
  }

  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(fakeAppData, { recursive: true });
  fs.mkdirSync(fakeLocalAppData, { recursive: true });

  fs.copyFileSync(path.join(ROOT, "setup.mjs"), path.join(repoDir, "setup.mjs"));
  const pkgCopy = readJson(path.join(ROOT, "package.json"));
  // Never leave the real GitHub URL in non-git temp repos so offline tests never contact the network.
  if (!withGit && !keepRepository) delete pkgCopy.repository;
  writeJson(path.join(repoDir, "package.json"), pkgCopy);
  fs.cpSync(path.join(ROOT, "tools"), path.join(repoDir, "tools"), { recursive: true });

  // Copy only the clean protocol and templates from work/.
  fs.mkdirSync(path.join(repoDir, "work", "board", "templates"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "work", "PROTOCOL.md"), path.join(repoDir, "work", "PROTOCOL.md"));
  for (const tpl of fs.readdirSync(path.join(ROOT, "work", "board", "templates"))) {
    fs.copyFileSync(path.join(ROOT, "work", "board", "templates", tpl), path.join(repoDir, "work", "board", "templates", tpl));
  }

  const nmLink = path.join(repoDir, "node_modules");
  fs.symlinkSync(path.join(ROOT, "node_modules"), nmLink, WIN ? "junction" : "dir");
  linksToUnlink.push(nmLink);

  if (withGit) runGit(repoDir, ["init", "-q", "-b", "main"]);

  return { caseDir, repoDir, fakeHome, fakeAppData, fakeLocalAppData, fakeAgy, fakeClaude, desktopFile };
}

// Build a clean child env: removes duplicate PATH/Path keys on Windows, strips inherited BRIDGE_* workspace vars,
// and strips real agy/claude directories.
function buildSafeEnv(overrides = {}, { pathPrepend = null } = {}) {
  const base = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (WIN && /^path$/i.test(k)) continue;
    if (/^BRIDGE_(WORK_DIR|PROJECTS_ROOT|PROJECTS_CONFIG|WORKTREES_DIR|PROTECT)$/i.test(k)) continue;
    base[k] = v;
  }
  const cleanPath = sanitizePath(process.env.PATH);
  const nextPath = pathPrepend ? `${pathPrepend}${path.delimiter}${cleanPath}` : cleanPath;
  return {
    ...base,
    PATH: nextPath,
    ...overrides,
  };
}

function readNdjson(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function makeFakeNpm(baseDir) {
  const binDir = path.join(baseDir, "fake-npm-bin");
  assertUnderTmp("fakeNpmBin", binDir, tmpBase);
  fs.mkdirSync(binDir, { recursive: true });
  const scriptPath = path.join(binDir, "fake-npm.mjs");
  const scriptCode = [
    'import fs from "node:fs";',
    'import path from "node:path";',
    "const args = process.argv.slice(2);",
    "const logFile = process.env.FAKE_NPM_LOG;",
    "if (logFile) {",
    "  fs.mkdirSync(path.dirname(logFile), { recursive: true });",
    '  fs.appendFileSync(logFile, JSON.stringify({ ts: new Date().toISOString(), args, cwd: process.cwd(), mode: process.env.FAKE_NPM_MODE ?? "" }) + "\\n", "utf8");',
    "}",
    'const mode = process.env.FAKE_NPM_MODE || "ok";',
    'if (mode === "ebusy") {',
    '  process.stderr.write("npm error code EBUSY\\nnpm error syscall unlink\\nnpm error path node_modules/locked.node\\n");',
    "  process.exit(1);",
    "}",
    'if (mode === "error") {',
    '  process.stderr.write("npm error code ENOTFOUND\\nnpm error network request failed\\n");',
    "  process.exit(1);",
    "}",
    'if (mode === "ok") {',
    '  process.stdout.write("fake-npm: simulated ci ok\\n");',
    "  process.exit(0);",
    "}",
    'process.stderr.write(`fake-npm: unexpected mode ${mode}\\n`);',
    "process.exit(2);",
    "",
  ].join("\n");
  fs.writeFileSync(scriptPath, scriptCode, "utf8");

  const shimPath = path.join(binDir, WIN ? "npm.cmd" : "npm");
  if (WIN) {
    fs.writeFileSync(shimPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\nexit /b %ERRORLEVEL%\r\n`, "utf8");
  } else {
    fs.writeFileSync(shimPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, "utf8");
    fs.chmodSync(shimPath, 0o755);
  }
  return { binDir, shimPath };
}

function runSetup(ctx, { extraArgs = [], input = undefined, includeClaudeCode = false, agyPath = null, claudePath = null, extraEnv = {} } = {}) {
  const setupScript = path.join(ctx.repoDir, "setup.mjs");
  assertUnderTmp("setupScript", setupScript, tmpBase);
  assertUnderTmp("APPDATA", ctx.fakeAppData, tmpBase);
  assertUnderTmp("LOCALAPPDATA", ctx.fakeLocalAppData, tmpBase);
  assertUnderTmp("HOME", ctx.fakeHome, tmpBase);
  assertUnderTmp("desktopFile", ctx.desktopFile, tmpBase);

  const resolvedAgy = agyPath ? path.resolve(agyPath) : ctx.fakeAgy;
  const resolvedClaude = claudePath ? path.resolve(claudePath) : ctx.fakeClaude;
  if (agyPath) {
    if (resolvedAgy !== FAKE_AGY) throw new Error(`Safety abort: agyPath must be ${FAKE_AGY}, got ${resolvedAgy}`);
  } else if (fs.existsSync(ctx.fakeAgy)) {
    throw new Error("Safety abort: AGY_PATH unexpectedly exists");
  }
  if (claudePath) {
    if (resolvedClaude !== FAKE_CLAUDE) throw new Error(`Safety abort: claudePath must be ${FAKE_CLAUDE}, got ${resolvedClaude}`);
    if (!extraEnv.FAKE_CLAUDE_CONFIG) throw new Error("Safety abort: FAKE_CLAUDE_CONFIG must be set when using fake-claude");
    assertUnderTmp("FAKE_CLAUDE_CONFIG", extraEnv.FAKE_CLAUDE_CONFIG, tmpBase);
  } else if (fs.existsSync(ctx.fakeClaude)) {
    throw new Error("Safety abort: CLAUDE_PATH unexpectedly exists");
  }

  const env = buildSafeEnv({
    APPDATA: ctx.fakeAppData,
    LOCALAPPDATA: ctx.fakeLocalAppData,
    HOME: ctx.fakeHome,
    USERPROFILE: ctx.fakeHome,
    AGY_PATH: resolvedAgy,
    CLAUDE_PATH: resolvedClaude,
    BRIDGE_DEPTH: "0",
    BRIDGE_UPDATE_CHECK: "0",
    ...extraEnv,
  });
  const args = [
    setupScript,
    ...(extraArgs.length ? extraArgs : ["--yes"]),
    "--no-tools",
    "--no-install",
    ...(includeClaudeCode ? [] : ["--no-claude-code"]),
    "--no-sample",
    "--no-test",
  ];
  return spawnSync(process.execPath, args, {
    cwd: ctx.repoDir,
    env,
    input,
    encoding: "utf8",
    windowsHide: true,
    timeout: 30000,
  });
}

function makeTempUpdatePair(caseName, { withLock = false } = {}) {
  const caseDir = path.join(tmpBase, caseName);
  const bareDir = path.join(caseDir, "origin.git");
  const seedDir = path.join(caseDir, "seed");
  const repoDir = path.join(caseDir, "clone");
  const fakeHome = path.join(caseDir, "home");
  const fakeAppData = path.join(caseDir, "appdata");
  const fakeLocalAppData = path.join(caseDir, "localappdata");
  const fakeAgy = path.join(caseDir, "__nonexistent-agy__");
  const fakeClaude = path.join(caseDir, "__nonexistent-claude__");
  const desktopFile = desktopConfigPath(fakeAppData, fakeHome);

  for (const [label, p] of [
    ["caseDir", caseDir],
    ["bareDir", bareDir],
    ["seedDir", seedDir],
    ["repoDir", repoDir],
    ["fakeHome", fakeHome],
    ["fakeAppData", fakeAppData],
    ["fakeLocalAppData", fakeLocalAppData],
    ["fakeAgy", fakeAgy],
    ["fakeClaude", fakeClaude],
    ["desktopFile", desktopFile],
  ]) {
    assertUnderTmp(label, p, tmpBase);
  }

  fs.mkdirSync(bareDir, { recursive: true });
  fs.mkdirSync(seedDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(fakeAppData, { recursive: true });
  fs.mkdirSync(fakeLocalAppData, { recursive: true });

  runGit(bareDir, ["init", "--bare", "-q"]);
  runGit(seedDir, ["init", "-q", "-b", "main"]);

  fs.copyFileSync(path.join(ROOT, "setup.mjs"), path.join(seedDir, "setup.mjs"));
  fs.copyFileSync(path.join(ROOT, "package.json"), path.join(seedDir, "package.json"));
  fs.copyFileSync(path.join(ROOT, "CHANGELOG.md"), path.join(seedDir, "CHANGELOG.md"));
  fs.copyFileSync(path.join(ROOT, "README.md"), path.join(seedDir, "README.md"));
  fs.copyFileSync(path.join(ROOT, ".gitignore"), path.join(seedDir, ".gitignore"));
  fs.cpSync(path.join(ROOT, "tools"), path.join(seedDir, "tools"), { recursive: true });

  for (const sub of ["tasks", "results", "reviews", "rounds"]) {
    fs.mkdirSync(path.join(seedDir, "work", "board", sub), { recursive: true });
    fs.writeFileSync(path.join(seedDir, "work", "board", sub, ".gitkeep"), "", "utf8");
  }
  fs.mkdirSync(path.join(seedDir, "work", "projects"), { recursive: true });
  fs.writeFileSync(path.join(seedDir, "work", "projects", ".gitkeep"), "", "utf8");
  fs.mkdirSync(path.join(seedDir, "work", "board", "templates"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "work", "PROTOCOL.md"), path.join(seedDir, "work", "PROTOCOL.md"));
  for (const tpl of fs.readdirSync(path.join(ROOT, "work", "board", "templates"))) {
    fs.copyFileSync(path.join(ROOT, "work", "board", "templates", tpl), path.join(seedDir, "work", "board", "templates", tpl));
  }
  if (withLock) {
    writeJson(path.join(seedDir, "package-lock.json"), { name: "claude-gemini-mcp-bridge", version: PKG_VERSION, lockfileVersion: 3 });
  }

  runGit(seedDir, ["add", "."]);
  gitCommit(seedDir, `Release ${PKG_VERSION}`);
  runGit(seedDir, ["remote", "add", "origin", bareDir]);
  runGit(seedDir, ["push", "-q", "-u", "origin", "main"]);
  runGit(bareDir, ["symbolic-ref", "HEAD", "refs/heads/main"]);

  runGit(caseDir, ["clone", "-q", bareDir, repoDir]);

  const nmLink = path.join(repoDir, "node_modules");
  fs.symlinkSync(path.join(ROOT, "node_modules"), nmLink, WIN ? "junction" : "dir");
  linksToUnlink.push(nmLink);

  return { caseDir, bareDir, seedDir, repoDir, fakeHome, fakeAppData, fakeLocalAppData, fakeAgy, fakeClaude, desktopFile };
}

function runUpdate(ctx, { extraArgs = ["--yes"], input = undefined, pathPrepend = null, extraEnv = {} } = {}) {
  const setupScript = path.join(ctx.repoDir, "setup.mjs");
  assertUnderTmp("setupScript", setupScript, tmpBase);
  assertUnderTmp("APPDATA", ctx.fakeAppData, tmpBase);
  assertUnderTmp("LOCALAPPDATA", ctx.fakeLocalAppData, tmpBase);
  assertUnderTmp("HOME", ctx.fakeHome, tmpBase);
  if (pathPrepend) assertUnderTmp("pathPrepend", pathPrepend, tmpBase);

  const env = buildSafeEnv(
    {
      APPDATA: ctx.fakeAppData,
      LOCALAPPDATA: ctx.fakeLocalAppData,
      HOME: ctx.fakeHome,
      USERPROFILE: ctx.fakeHome,
      AGY_PATH: ctx.fakeAgy,
      CLAUDE_PATH: ctx.fakeClaude,
      BRIDGE_DEPTH: "0",
      BRIDGE_UPDATE_CHECK: "0",
      BRIDGE_TEST_PROCESSES: "[]",
      ...extraEnv,
    },
    { pathPrepend }
  );

  // Pre-flight guard: when running without --no-install via a fake npm bin, verify `npm` resolves to our shim first.
  if (pathPrepend) {
    const expectedShim = fs.realpathSync.native(path.join(pathPrepend, WIN ? "npm.cmd" : "npm"));
    const probe = spawnSync(WIN ? "where" : "which", ["npm"], { env, encoding: "utf8", windowsHide: true });
    const firstFound = (probe.stdout ?? "").split(/\r?\n/).find(Boolean)?.trim() ?? "";
    const resolvedFound = firstFound && fs.existsSync(firstFound) ? fs.realpathSync.native(firstFound) : firstFound;
    if (probe.status !== 0 || normCmp(resolvedFound) !== normCmp(expectedShim)) {
      throw new Error(`Safety abort: npm resolved to "${resolvedFound}" instead of fake shim "${expectedShim}"`);
    }
  }

  return spawnSync(process.execPath, [setupScript, "--update", ...extraArgs], {
    cwd: ctx.repoDir,
    env,
    input,
    encoding: "utf8",
    windowsHide: true,
    timeout: 45000,
  });
}

function bumpSeedRelease(seedDir, { newVersion, changelogEntry, extraEdits = null, commitMsg = `Release ${newVersion}` }) {
  const pkgPath = path.join(seedDir, "package.json");
  const pkg = readJson(pkgPath);
  pkg.version = newVersion;
  writeJson(pkgPath, pkg);
  if (changelogEntry) {
    const clPath = path.join(seedDir, "CHANGELOG.md");
    const prev = fs.readFileSync(clPath, "utf8");
    const next = prev.replace(/^## \[/m, `${changelogEntry.trim()}\n\n## [`);
    fs.writeFileSync(clPath, next, "utf8");
  }
  if (extraEdits) extraEdits(seedDir);
  runGit(seedDir, ["add", "."]);
  gitCommit(seedDir, commitMsg);
  runGit(seedDir, ["push", "-q", "origin", "main"]);
  return runGit(seedDir, ["rev-parse", "HEAD"]).trim();
}

async function runCheck(label, fn) {
  try {
    const detail = await fn();
    if (detail && typeof detail === "object" && detail.skipped) {
      skipMsg(`${label} (skipped: ${detail.skipped})`);
    } else {
      good(detail ? `${label} (${detail})` : label);
    }
  } catch (e) {
    bad(`${label}: ${e.message}`);
  }
}

async function cleanup() {
  // Always unlink junctions/symlinks first so removal never traverses into the real node_modules.
  for (const link of linksToUnlink.reverse()) {
    try {
      fs.unlinkSync(link);
    } catch {}
  }
  for (let i = 0; i < 6; i++) {
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {}
}

try {
  // 1. Fresh install (no prior config) writes expected config files identically to factory behavior
  await runCheck("[1/34] fresh install (no prior config) writes expected config files and shows version", async () => {
    const ctx = makeTempRepo("case1-fresh");
    const r = runSetup(ctx);
    assert.equal(r.status, 0, `setup.mjs exited ${r.status}:\n${r.stdout}\n${r.stderr}`);
    assert.ok(r.stdout.includes(`v${PKG_VERSION}`), `setup header should include v${PKG_VERSION}:\n${r.stdout}`);
    assert.match(r.stdout, /AGY_MODEL:.*reasoning effort per task/i, `setup output missing AGY_MODEL effort hint:\n${r.stdout}`);

    const mcpFile = path.join(ctx.repoDir, "config", "mcp-servers.json");
    const snippetFile = path.join(ctx.repoDir, "config", "claude-desktop.snippet.json");
    const agentsFile = path.join(ctx.repoDir, ".agents", "mcp_config.json");
    const projectsFile = path.join(ctx.repoDir, "config", "projects.json");

    for (const f of [mcpFile, snippetFile, agentsFile, projectsFile]) {
      assert.ok(fs.existsSync(f), `missing expected file: ${path.relative(ctx.repoDir, f)}`);
    }

    const mcp = readJson(mcpFile);
    const snippet = readJson(snippetFile);
    const agents = readJson(agentsFile);
    const projects = readJson(projectsFile);

    assert.deepEqual(Object.keys(mcp.mcpServers), ["board", "gemini", "claude"]);
    assert.deepEqual(mcp.mcpServers.gemini.env, { AGY_MODE: "accept-edits", AGY_MINUTES: "20", AGY_MODEL: "gemini-4-neon-high" });
    assert.equal(snippet.mcpServers.gemini.env.AGY_MODEL, "gemini-4-neon-high", "Claude Desktop snippet must include default AGY_MODEL");
    assert.deepEqual(mcp.mcpServers.claude.env, { CLAUDE_MINUTES: "10" });
    assert.equal(
      mcp.mcpServers.board.args[0],
      path.join(ctx.repoDir, "node_modules", "@modelcontextprotocol", "server-filesystem", "dist", "index.js")
    );
    assert.equal(mcp.mcpServers.board.args[1], path.join(ctx.repoDir, "work", "board"));
    assert.equal(mcp.mcpServers.board.args[2], path.join(ctx.repoDir, "work", "projects"));
    assert.equal(mcp.mcpServers.gemini.args[0], path.join(ctx.repoDir, "tools", "bridge.mjs"));
    assert.equal(mcp.mcpServers.gemini.args[1], "gemini");
    assert.deepEqual(snippet, { mcpServers: { board: mcp.mcpServers.board, gemini: mcp.mcpServers.gemini } });
    assert.deepEqual(agents, { mcpServers: { board: mcp.mcpServers.board, claude: mcp.mcpServers.claude } });
    assert.deepEqual(projects.projects, {});
    assert.deepEqual(listBackups(path.join(ctx.repoDir, "config")), [], "no backups on fresh install");
    assert.deepEqual(listBackups(path.join(ctx.repoDir, ".agents")), [], "no backups on fresh install");
    return "4 config files created, 0 backups";
  });

  // 2. Existing non-default config with --yes changes nothing (identical bytes, no .bak)
  await runCheck("[2/34] existing non-default config with --yes leaves every file unchanged (no .bak)", async () => {
    const ctx = makeTempRepo("case2-existing", { withGit: true });
    const customWork = path.join(ctx.caseDir, "my-custom-work");
    const customProjectsConfig = path.join(ctx.caseDir, "my-projects.json");
    const protectPath = path.join(customWork, "PROTOCOL.md");
    const savedAgyPath = path.join(ctx.caseDir, "saved-agy-bin");

    const servers = {
      board: {
        command: process.execPath,
        args: [
          path.join(ctx.repoDir, "node_modules", "@modelcontextprotocol", "server-filesystem", "dist", "index.js"),
          path.join(customWork, "board"),
          path.join(customWork, "projects"),
        ],
      },
      gemini: {
        command: process.execPath,
        args: [path.join(ctx.repoDir, "tools", "bridge.mjs"), "gemini"],
        env: {
          AGY_MODE: "auto",
          AGY_MINUTES: "35",
          AGY_MODEL: "gemini-4-neon-high",
          AGY_SKIP_PERMISSIONS: "1",
          AGY_PATH: savedAgyPath,
          BRIDGE_WORK_DIR: customWork,
          BRIDGE_PROJECTS_CONFIG: customProjectsConfig,
          BRIDGE_PROTECT: protectPath,
          AGY_NARRATE: "0",
          INVENTED_CUSTOM_VAR: "keep-this-value",
        },
      },
      claude: {
        command: process.execPath,
        args: [path.join(ctx.repoDir, "tools", "bridge.mjs"), "claude"],
        env: {
          CLAUDE_MINUTES: "15",
          BRIDGE_WORK_DIR: customWork,
          CLAUDE_CUSTOM_VAR: "stay",
        },
      },
    };

    const mcpFile = path.join(ctx.repoDir, "config", "mcp-servers.json");
    const snippetFile = path.join(ctx.repoDir, "config", "claude-desktop.snippet.json");
    const agentsFile = path.join(ctx.repoDir, ".agents", "mcp_config.json");
    const projectsFile = path.join(ctx.repoDir, "config", "projects.json");

    writeJson(mcpFile, { mcpServers: servers });
    writeJson(snippetFile, { mcpServers: { board: servers.board, gemini: servers.gemini } });
    writeJson(agentsFile, { mcpServers: { board: servers.board, claude: servers.claude } });
    writeJson(projectsFile, { projects: { demo: { minutes: 12 } } });

    const before = new Map(
      [mcpFile, snippetFile, agentsFile, projectsFile].map((f) => [f, fs.readFileSync(f, "utf8")])
    );

    const r = runSetup(ctx);
    assert.equal(r.status, 0, `setup.mjs exited ${r.status}:\n${r.stdout}\n${r.stderr}`);

    for (const [file, content] of before) {
      assert.equal(
        fs.readFileSync(file, "utf8"),
        content,
        `${path.relative(ctx.repoDir, file)} was modified under --yes`
      );
    }
    assert.deepEqual(listBackups(path.join(ctx.repoDir, "config")), [], "unexpected .bak in config/");
    assert.deepEqual(listBackups(path.join(ctx.repoDir, ".agents")), [], "unexpected .bak in .agents/");
    assert.equal(fs.existsSync(customWork), false, "must not create workspace folders when keeping existing config");
    return "all 4 files byte-identical, 0 .bak files";
  });

  // 3. Claude Desktop already has this bridge as "myboard" and "gemini" via a linked path + a foreign server
  await runCheck("[3/34] Claude Desktop with bridge as 'myboard' & 'gemini' via linked path adds no duplicates", async () => {
    const ctx = makeTempRepo("case3-desktop-alias", { withGit: true });
    // Pre-create work/board and work/projects so file-identity checks resolve both paths to the same directories.
    fs.mkdirSync(path.join(ctx.repoDir, "work", "board"), { recursive: true });
    fs.mkdirSync(path.join(ctx.repoDir, "work", "projects"), { recursive: true });

    const aliasDir = path.join(ctx.caseDir, "alias-link");
    assertUnderTmp("aliasDir", aliasDir, tmpBase);
    fs.symlinkSync(ctx.repoDir, aliasDir, WIN ? "junction" : "dir");
    linksToUnlink.push(aliasDir);

    const foreignServer = { command: "other-mcp-binary", args: ["--port", "8080"], env: { MODE: "ro" } };
    const initialDesktop = {
      mcpServers: {
        myboard: {
          command: process.execPath,
          args: [
            path.join(aliasDir, "node_modules", "@modelcontextprotocol", "server-filesystem", "dist", "index.js"),
            path.join(aliasDir, "work", "board"),
            path.join(aliasDir, "work", "projects"),
          ],
        },
        gemini: {
          command: process.execPath,
          args: [path.join(aliasDir, "tools", "bridge.mjs"), "gemini"],
          env: { AGY_MODE: "accept-edits", AGY_MINUTES: "20", AGY_MODEL: "gemini-4-neon-high" },
        },
        "foreign-server": foreignServer,
      },
    };
    writeJson(ctx.desktopFile, initialDesktop);
    const desktopBefore = fs.readFileSync(ctx.desktopFile, "utf8");

    const r = runSetup(ctx);
    assert.equal(r.status, 0, `setup.mjs exited ${r.status}:\n${r.stdout}\n${r.stderr}`);

    const after = readJson(ctx.desktopFile);
    assert.equal(after.mcpServers["gemini-bridge"], undefined, "must not add gemini-bridge");
    assert.equal(after.mcpServers["board-bridge"], undefined, "must not add board-bridge");
    assert.equal(after.mcpServers.board, undefined, "must not add board alongside myboard");
    assert.deepEqual(after.mcpServers.myboard, initialDesktop.mcpServers.myboard, "myboard should stay unchanged");
    assert.deepEqual(after.mcpServers.gemini, initialDesktop.mcpServers.gemini, "gemini should stay unchanged");
    assert.deepEqual(after.mcpServers["foreign-server"], foreignServer, "foreign server should stay unchanged");
    assert.equal(fs.readFileSync(ctx.desktopFile, "utf8"), desktopBefore, "desktop config should not be rewritten");
    assert.deepEqual(listBackups(path.dirname(ctx.desktopFile)), [], "no backup needed when Desktop config did not change");
    return "no gemini-bridge/board-bridge/board added, foreign server intact";
  });

  // 4. Foreign server named "gemini" -> bridge adds itself as "gemini-bridge"
  await runCheck("[4/34] foreign 'gemini' server in Claude Desktop registers bridge as 'gemini-bridge'", async () => {
    const ctx = makeTempRepo("case4-foreign-gemini", { withGit: true });
    const foreignGemini = { command: "unrelated-gemini-cli", args: ["--serve"] };
    writeJson(ctx.desktopFile, { mcpServers: { gemini: foreignGemini } });

    const r = runSetup(ctx);
    assert.equal(r.status, 0, `setup.mjs exited ${r.status}:\n${r.stdout}\n${r.stderr}`);

    const after = readJson(ctx.desktopFile);
    assert.deepEqual(after.mcpServers.gemini, foreignGemini, "foreign gemini server must remain intact");
    assert.ok(after.mcpServers["gemini-bridge"], "bridge gemini server must be added as gemini-bridge");
    assert.equal(after.mcpServers["gemini-bridge"].args[0], path.join(ctx.repoDir, "tools", "bridge.mjs"));
    assert.equal(after.mcpServers["gemini-bridge"].args[1], "gemini");
    assert.ok(after.mcpServers.board, "bridge board server must be added as board");
    assert.equal(
      after.mcpServers.board.args[0],
      path.join(ctx.repoDir, "node_modules", "@modelcontextprotocol", "server-filesystem", "dist", "index.js")
    );
    assert.equal(listBackups(path.dirname(ctx.desktopFile)).length, 1, "desktop config should be backed up before write");
    return "foreign gemini kept, bridge added as gemini-bridge + board, 1 backup";
  });

  // 5. Interactive edit preserves unknown env vars, declines workspace switch, backs up only changed files, updates Desktop in place
  await runCheck("[5/34] interactive edit preserves unknown vars, guards workspace switch, writes .bak, updates Desktop in place", async () => {
    const ctx = makeTempRepo("case5-interactive", { withGit: true });
    const customWork = path.join(ctx.caseDir, "custom-work");
    const attemptedWork = path.join(ctx.caseDir, "attempted-other-work");
    fs.mkdirSync(path.join(customWork, "board"), { recursive: true });
    fs.mkdirSync(path.join(customWork, "projects"), { recursive: true });

    const aliasDir = path.join(ctx.caseDir, "alias-link");
    fs.symlinkSync(ctx.repoDir, aliasDir, WIN ? "junction" : "dir");
    linksToUnlink.push(aliasDir);

    const savedAgyPath = path.join(ctx.caseDir, "saved-agy-exe");
    const protectPath = path.join(customWork, "PROTOCOL.md");
    const projectsCfgPath = path.join(ctx.caseDir, "ext-projects.json");

    const servers = {
      board: {
        command: process.execPath,
        args: [
          path.join(ctx.repoDir, "node_modules", "@modelcontextprotocol", "server-filesystem", "dist", "index.js"),
          path.join(customWork, "board"),
          path.join(customWork, "projects"),
        ],
      },
      gemini: {
        command: process.execPath,
        args: [path.join(ctx.repoDir, "tools", "bridge.mjs"), "gemini"],
        env: {
          AGY_MODE: "accept-edits",
          AGY_MINUTES: "25",
          AGY_MODEL: "gemini-4-neon-high",
          AGY_PATH: savedAgyPath,
          BRIDGE_WORK_DIR: customWork,
          BRIDGE_PROJECTS_CONFIG: projectsCfgPath,
          BRIDGE_PROTECT: protectPath,
          AGY_NARRATE: "0",
          INVENTED_VAR: "still-here",
        },
      },
      claude: {
        command: process.execPath,
        args: [path.join(ctx.repoDir, "tools", "bridge.mjs"), "claude"],
        env: {
          CLAUDE_MINUTES: "12",
          BRIDGE_WORK_DIR: customWork,
        },
      },
    };

    const mcpFile = path.join(ctx.repoDir, "config", "mcp-servers.json");
    const snippetFile = path.join(ctx.repoDir, "config", "claude-desktop.snippet.json");
    const agentsFile = path.join(ctx.repoDir, ".agents", "mcp_config.json");
    writeJson(mcpFile, { mcpServers: servers });
    writeJson(snippetFile, { mcpServers: { board: servers.board, gemini: servers.gemini } });
    writeJson(agentsFile, { mcpServers: { board: servers.board, claude: servers.claude } });

    writeJson(ctx.desktopFile, {
      mcpServers: {
        myboard: {
          command: process.execPath,
          args: [
            path.join(aliasDir, "node_modules", "@modelcontextprotocol", "server-filesystem", "dist", "index.js"),
            path.join(customWork, "board"),
            path.join(customWork, "projects"),
          ],
        },
        "my-gemini": {
          command: process.execPath,
          args: [path.join(aliasDir, "tools", "bridge.mjs"), "gemini"],
          env: { ...servers.gemini.env },
        },
      },
    });

    const answers = [
      "y", // Continue anyway without agy
      "n", // Keep the current configuration?
      "", // AGY_MODE -> keep
      "45", // AGY_MINUTES -> 25 -> 45
      "", // AGY_MODEL -> keep
      "", // AGY_SKIP_PERMISSIONS -> keep
      "", // projectsRoot -> keep
      attemptedWork, // Workspace folder -> try changing
      "n", // Switch to the new workspace folder? -> decline!
      "", // Worktrees folder -> keep default
      "y", // Save these changes (backups will be created first)?
      "y", // Update "my-gemini" in claude_desktop_config.json?
    ].join("\n") + "\n";

    const r = runSetup(ctx, { extraArgs: ["--interactive", "--timeout=0"], input: answers });
    assert.equal(r.status, 0, `setup.mjs exited ${r.status}:\n${r.stdout}\n${r.stderr}`);

    const updatedMcp = readJson(mcpFile);
    const gEnv = updatedMcp.mcpServers.gemini.env;
    assert.equal(gEnv.AGY_MINUTES, "45", "AGY_MINUTES should be updated to 45");
    assert.equal(gEnv.AGY_MODEL, "gemini-4-neon-high", "AGY_MODEL should be kept");
    assert.equal(gEnv.AGY_PATH, savedAgyPath, "saved AGY_PATH should be preserved when no valid agy is detected");
    assert.equal(gEnv.BRIDGE_WORK_DIR, customWork, "workspace switch should have been declined");
    assert.equal(gEnv.BRIDGE_PROJECTS_CONFIG, projectsCfgPath, "BRIDGE_PROJECTS_CONFIG should be preserved");
    assert.equal(gEnv.BRIDGE_PROTECT, protectPath, "BRIDGE_PROTECT should be preserved");
    assert.equal(gEnv.AGY_NARRATE, "0", "AGY_NARRATE should be preserved");
    assert.equal(gEnv.INVENTED_VAR, "still-here", "unknown custom var should be preserved");
    assert.equal(updatedMcp.mcpServers.claude.env.CLAUDE_MINUTES, "12", "existing CLAUDE_MINUTES should be preserved");
    assert.equal(fs.existsSync(attemptedWork), false, "declined workspace folder must not be created");

    const cfgBackups = listBackups(path.join(ctx.repoDir, "config"));
    assert.ok(cfgBackups.some((b) => b.startsWith("mcp-servers.json.bak-")), "missing mcp-servers.json backup");
    assert.ok(cfgBackups.some((b) => b.startsWith("claude-desktop.snippet.json.bak-")), "missing snippet backup");
    assert.deepEqual(listBackups(path.join(ctx.repoDir, ".agents")), [], "unchanged .agents/mcp_config.json should not be backed up");

    const updatedDesktop = readJson(ctx.desktopFile);
    assert.equal(updatedDesktop.mcpServers["gemini-bridge"], undefined, "must not add gemini-bridge");
    assert.equal(updatedDesktop.mcpServers["board-bridge"], undefined, "must not add board-bridge");
    assert.equal(updatedDesktop.mcpServers.board, undefined, "must not add board");
    assert.equal(updatedDesktop.mcpServers.gemini, undefined, "must not add gemini alongside my-gemini");
    assert.equal(updatedDesktop.mcpServers["my-gemini"].env.AGY_MINUTES, "45", "my-gemini should be updated in place");
    assert.equal(updatedDesktop.mcpServers["my-gemini"].env.INVENTED_VAR, "still-here", "my-gemini should keep custom var");
    assert.equal(listBackups(path.dirname(ctx.desktopFile)).length, 1, "desktop config should be backed up once");
    return "unknown vars preserved, workspace switch declined, .bak created, my-gemini updated in place";
  });

  // 6. Visible bridge version in bridge.mjs startup stderr and empty gemini_status
  await runCheck("[6/34] bridge.mjs startup stderr and empty gemini_status show version from package.json", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const ctx = makeTempRepo("case6-version");
    const emptyWork = path.join(ctx.caseDir, "empty-work");
    fs.mkdirSync(path.join(emptyWork, "board", "logs"), { recursive: true });

    const stderrChunks = [];
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(ctx.repoDir, "tools", "bridge.mjs"), "gemini"],
      env: {
        ...process.env,
        PATH: sanitizePath(process.env.PATH),
        HOME: ctx.fakeHome,
        USERPROFILE: ctx.fakeHome,
        BRIDGE_WORK_DIR: emptyWork,
        BRIDGE_DEPTH: "0",
        BRIDGE_UPDATE_CHECK: "0",
        AGY_PATH: ctx.fakeAgy,
        CLAUDE_PATH: ctx.fakeClaude,
      },
      stderr: "pipe",
    });
    const client = new Client({ name: "setup-test-version", version: "1.0.0" });
    transport.stderr?.on("data", (chunk) => stderrChunks.push(chunk.toString("utf8")));
    try {
      await client.connect(transport);
      const res = await client.callTool({ name: "gemini_status", arguments: {} });
      const statusText = res.content?.[0]?.text ?? "";
      assert.ok(statusText.includes(`bridge ${PKG_VERSION}`), `gemini_status should mention bridge ${PKG_VERSION}: ${statusText}`);
    } finally {
      await client.close().catch(() => {});
    }
    const stderrText = stderrChunks.join("");
    assert.ok(stderrText.includes(`bridge ${PKG_VERSION}`), `bridge stderr should mention bridge ${PKG_VERSION}: ${stderrText}`);
    return `stderr and gemini_status report bridge ${PKG_VERSION}`;
  });

  // 7. --update when already up to date reports up to date without modifying HEAD or files
  await runCheck("[7/34] --update reports up to date without changes when remote has no new commits", async () => {
    const ctx = makeTempUpdatePair("case7-uptodate");
    const beforeHead = runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim();

    const r = runUpdate(ctx);
    assert.equal(r.status, 0, `setup.mjs --update exited ${r.status}:\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /up to date/i, `expected "up to date" message:\n${r.stdout}`);
    assert.equal(runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim(), beforeHead, "HEAD must not change");
    return `up to date at v${PKG_VERSION}, HEAD unchanged`;
  });

  // 8. --update shows new version & CHANGELOG section, respects cancel, then fast-forwards and runs selftest
  await runCheck("[8/34] --update previews new version + CHANGELOG, fast-forwards, runs selftest, reminds restart", async () => {
    const ctx = makeTempUpdatePair("case8-advance");
    const beforeHead = runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim();
    const newHead = bumpSeedRelease(ctx.seedDir, {
      newVersion: NEXT_VERSION,
      changelogEntry: [
        `## [${NEXT_VERSION}] - 2026-12-20`,
        "",
        "### Added",
        "- Sample shiny feature for update test.",
      ].join("\n"),
    });

    // First decline interactively: HEAD and package.json must stay at old version.
    const cancel = runUpdate(ctx, { extraArgs: ["--interactive", "--timeout=0"], input: "n\n" });
    assert.equal(cancel.status, 0, `cancelled update exited ${cancel.status}:\n${cancel.stdout}\n${cancel.stderr}`);
    assert.ok(cancel.stdout.includes(`${PKG_VERSION} → ${NEXT_VERSION}`), `missing version transition:\n${cancel.stdout}`);
    assert.ok(cancel.stdout.includes("Sample shiny feature for update test."), `missing new changelog entry:\n${cancel.stdout}`);
    assert.ok(!cancel.stdout.includes(`## [${PKG_VERSION}]`), `should not show already-installed version section:\n${cancel.stdout}`);
    assert.equal(runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim(), beforeHead, "declined update must not advance HEAD");

    // Now accept with --yes (without --no-test so selftest.mjs actually runs).
    const r = runUpdate(ctx, { extraArgs: ["--yes"] });
    assert.equal(r.status, 0, `setup.mjs --update exited ${r.status}:\n${r.stdout}\n${r.stderr}`);
    assert.ok(r.stdout.includes(`${PKG_VERSION} → ${NEXT_VERSION}`), `missing version transition:\n${r.stdout}`);
    assert.ok(r.stdout.includes("Sample shiny feature for update test."), `missing new changelog entry:\n${r.stdout}`);
    assert.match(r.stdout, /All checks passed/i, `expected selftest.mjs to run and pass:\n${r.stdout}`);
    assert.match(r.stdout, /Quit Claude Desktop completely/i, `expected Claude Desktop restart reminder:\n${r.stdout}`);
    assert.equal(runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim(), newHead, "HEAD should match remote");
    assert.equal(readJson(path.join(ctx.repoDir, "package.json")).version, NEXT_VERSION, `package.json should be updated to ${NEXT_VERSION}`);
    return `${PKG_VERSION} → ${NEXT_VERSION}, changelog shown, selftest passed`;
  });

  // 9. --update preserves config/mcp-servers.json and config/projects.json and warns on external BRIDGE_WORK_DIR
  await runCheck("[9/34] --update leaves config intact and warns external BRIDGE_WORK_DIR when PROTOCOL/templates change", async () => {
    const ctx = makeTempUpdatePair("case9-config-intact");
    const extWork = path.join(ctx.caseDir, "external-work");
    fs.mkdirSync(path.join(extWork, "board", "tasks"), { recursive: true });
    fs.mkdirSync(path.join(extWork, "board", "results"), { recursive: true });
    fs.mkdirSync(path.join(extWork, "board", "reviews"), { recursive: true });
    fs.mkdirSync(path.join(extWork, "projects"), { recursive: true });
    const extProto = path.join(extWork, "PROTOCOL.md");
    fs.writeFileSync(extProto, "# My custom protocol\n", "utf8");

    const mcpFile = path.join(ctx.repoDir, "config", "mcp-servers.json");
    const snippetFile = path.join(ctx.repoDir, "config", "claude-desktop.snippet.json");
    const projectsFile = path.join(ctx.repoDir, "config", "projects.json");
    const agentsFile = path.join(ctx.repoDir, ".agents", "mcp_config.json");

    writeJson(mcpFile, {
      mcpServers: {
        board: {
          command: process.execPath,
          args: [
            path.join(ctx.repoDir, "node_modules", "@modelcontextprotocol", "server-filesystem", "dist", "index.js"),
            path.join(extWork, "board"),
            path.join(extWork, "projects"),
          ],
        },
        gemini: {
          command: process.execPath,
          args: [path.join(ctx.repoDir, "tools", "bridge.mjs"), "gemini"],
          env: { AGY_MODE: "auto", AGY_MINUTES: "30", BRIDGE_WORK_DIR: extWork, CUSTOM_FLAG: "keep-me" },
        },
        claude: {
          command: process.execPath,
          args: [path.join(ctx.repoDir, "tools", "bridge.mjs"), "claude"],
          env: { CLAUDE_MINUTES: "10", BRIDGE_WORK_DIR: extWork },
        },
      },
    });
    writeJson(snippetFile, { mcpServers: { gemini: { custom: true } } });
    writeJson(projectsFile, { projects: { alpha: { minutes: 15, env: { FOO: "bar" } } } });
    writeJson(agentsFile, { mcpServers: { claude: { custom: true } } });

    const before = new Map(
      [mcpFile, snippetFile, projectsFile, agentsFile, extProto].map((f) => [f, fs.readFileSync(f, "utf8")])
    );

    bumpSeedRelease(ctx.seedDir, {
      newVersion: NEXT_VERSION,
      changelogEntry: `## [${NEXT_VERSION}] - 2026-12-20\n\n### Changed\n- Updated protocol and task template.`,
      extraEdits: (dir) => {
        fs.appendFileSync(path.join(dir, "work", "PROTOCOL.md"), "\n<!-- updated -->\n", "utf8");
        fs.appendFileSync(path.join(dir, "work", "board", "templates", "task.md"), "\n<!-- updated -->\n", "utf8");
      },
    });

    const r = runUpdate(ctx, { extraArgs: ["--yes"] });
    assert.equal(r.status, 0, `setup.mjs --update exited ${r.status}:\n${r.stdout}\n${r.stderr}`);
    for (const [file, content] of before) {
      assert.equal(fs.readFileSync(file, "utf8"), content, `${path.basename(file)} must stay byte-identical`);
    }
    assert.ok(r.stdout.includes("work/PROTOCOL.md"), `expected warning listing work/PROTOCOL.md:\n${r.stdout}`);
    assert.ok(r.stdout.includes("work/board/templates/task.md"), `expected warning listing task template:\n${r.stdout}`);
    assert.match(r.stdout, /not updated automatically/i, `expected external workspace warning:\n${r.stdout}`);
    assert.deepEqual(listBackups(path.join(ctx.repoDir, "config")), [], "no config backups expected");
    return "config & external PROTOCOL.md byte-identical, workspace notice shown";
  });

  // 10. --update rejects uncommitted changes in tracked files without touching anything
  await runCheck("[10/34] --update rejects uncommitted changes in tracked files without touching anything", async () => {
    const ctx = makeTempUpdatePair("case10-dirty");
    const beforeHead = runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim();
    bumpSeedRelease(ctx.seedDir, {
      newVersion: NEXT_VERSION,
      changelogEntry: `## [${NEXT_VERSION}] - 2026-12-20\n\n### Added\n- Remote change.`,
    });

    const readmePath = path.join(ctx.repoDir, "README.md");
    const dirtyContent = fs.readFileSync(readmePath, "utf8") + "\n<!-- local edit -->\n";
    fs.writeFileSync(readmePath, dirtyContent, "utf8");

    const r = runUpdate(ctx);
    assert.notEqual(r.status, 0, "update must fail when tracked files have uncommitted changes");
    assert.match(r.stdout + r.stderr, /uncommitted changes/i, `expected uncommitted changes error:\n${r.stdout}\n${r.stderr}`);
    assert.equal(runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim(), beforeHead, "HEAD must not change");
    assert.equal(fs.readFileSync(readmePath, "utf8"), dirtyContent, "local edit must not be touched");
    return "rejected cleanly, HEAD and local edit intact";
  });

  // 11. --update rejects diverged branches (local commit + remote commit) without touching anything
  await runCheck("[11/34] --update rejects diverged branches without touching anything", async () => {
    const ctx = makeTempUpdatePair("case11-diverged");
    bumpSeedRelease(ctx.seedDir, {
      newVersion: NEXT_VERSION,
      changelogEntry: `## [${NEXT_VERSION}] - 2026-12-20\n\n### Added\n- Remote commit.`,
    });

    fs.appendFileSync(path.join(ctx.repoDir, "README.md"), "\n<!-- local commit -->\n", "utf8");
    runGit(ctx.repoDir, ["add", "README.md"]);
    gitCommit(ctx.repoDir, "Local diverging commit");
    const localHead = runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim();

    const r = runUpdate(ctx);
    assert.notEqual(r.status, 0, "update must fail when branches have diverged");
    assert.match(r.stdout + r.stderr, /diverged|fast-forward/i, `expected divergence message:\n${r.stdout}\n${r.stderr}`);
    assert.equal(runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim(), localHead, "HEAD must stay at local commit");
    return "rejected diverged branch cleanly, HEAD intact";
  });

  // 12. --update without git (or without origin remote) prints ZIP manual update message
  await runCheck("[12/34] --update without git (and git init without origin) prints ZIP update guidance", async () => {
    const noGit = makeTempRepo("case12-nogit", { withGit: false });
    const r1 = runUpdate(noGit);
    assert.notEqual(r1.status, 0, "update must fail without git");
    assert.match(r1.stdout + r1.stderr, /ZIP/i, `expected ZIP guidance when .git is absent:\n${r1.stdout}`);
    assert.match(r1.stdout + r1.stderr, /manually/i, `expected manual update steps:\n${r1.stdout}`);

    const noOrigin = makeTempRepo("case12-noorigin", { withGit: true });
    const r2 = runUpdate(noOrigin);
    assert.notEqual(r2.status, 0, "update must fail without origin remote");
    assert.match(r2.stdout + r2.stderr, /origin/i, `expected missing origin message:\n${r2.stdout}`);
    assert.match(r2.stdout + r2.stderr, /ZIP/i, `expected ZIP guidance when origin is absent:\n${r2.stdout}`);
    return "both no-.git and no-origin rejected with manual ZIP instructions";
  });

  // 13. --update announces npm ci when package-lock.json changes (using --no-install to avoid real npm/network)
  await runCheck("[13/34] --update announces npm ci when package-lock.json changes (--no-install skips real install)", async () => {
    const ctx = makeTempUpdatePair("case13-lockfile", { withLock: true });
    const newHead = bumpSeedRelease(ctx.seedDir, {
      newVersion: NEXT_VERSION,
      changelogEntry: `## [${NEXT_VERSION}] - 2026-12-20\n\n### Changed\n- Bumped dependency lockfile.`,
      extraEdits: (dir) => {
        writeJson(path.join(dir, "package-lock.json"), {
          name: "claude-gemini-mcp-bridge",
          version: NEXT_VERSION,
          lockfileVersion: 3,
          packages: { "": { version: NEXT_VERSION } },
        });
      },
    });

    const r = runUpdate(ctx, { extraArgs: ["--yes", "--no-install", "--no-test"] });
    assert.equal(r.status, 0, `setup.mjs --update exited ${r.status}:\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /package-lock\.json changed.*npm ci/i, `expected npm ci announcement:\n${r.stdout}`);
    assert.match(r.stdout, /--no-install/i, `expected --no-install skip note:\n${r.stdout}`);
    assert.equal(runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim(), newHead, "HEAD should advance");
    return "announced npm ci for changed package-lock.json without installing";
  });

  // 14. BRIDGE_WORKTREES_DIR: offered interactively, written to config, and preserved on --yes and interactive re-runs
  await runCheck("[14/34] BRIDGE_WORKTREES_DIR offered interactively and preserved with --yes and re-runs", async () => {
    const ctx = makeTempRepo("case14-worktrees-dir", { withGit: true });
    const customWorktrees = path.join(ctx.caseDir, "custom-worktrees");
    assertUnderTmp("customWorktrees", customWorktrees, tmpBase);

    // Subcheck A: interactive fresh setup sets custom BRIDGE_WORKTREES_DIR.
    const answersFresh = [
      "y", // Continue anyway without agy
      "", // AGY_MODE -> default
      "", // AGY_MINUTES -> default
      "", // AGY_MODEL -> default
      "", // AGY_SKIP_PERMISSIONS -> default
      "", // projectsRoot -> default
      "", // Workspace folder -> default
      customWorktrees, // Worktrees folder (BRIDGE_WORKTREES_DIR) -> custom!
      "n", // Add to Claude Desktop -> skip
    ].join("\n") + "\n";

    const r1 = runSetup(ctx, { extraArgs: ["--interactive", "--timeout=0"], input: answersFresh });
    assert.equal(r1.status, 0, `interactive setup exited ${r1.status}:\n${r1.stdout}\n${r1.stderr}`);
    assert.match(r1.stdout, /Worktrees folder/i, `missing worktrees prompt:\n${r1.stdout}`);

    const mcpFile = path.join(ctx.repoDir, "config", "mcp-servers.json");
    const snippetFile = path.join(ctx.repoDir, "config", "claude-desktop.snippet.json");
    const mcp1 = readJson(mcpFile);
    const snippet1 = readJson(snippetFile);
    assert.equal(mcp1.mcpServers.gemini.env.AGY_MODEL, "gemini-4-neon-high", "fresh interactive Enter must pick default AGY_MODEL");
    assert.equal(mcp1.mcpServers.gemini.env.BRIDGE_WORKTREES_DIR, customWorktrees, "BRIDGE_WORKTREES_DIR must be saved in mcp-servers.json");
    assert.equal(snippet1.mcpServers.gemini.env.BRIDGE_WORKTREES_DIR, customWorktrees, "BRIDGE_WORKTREES_DIR must be saved in snippet");

    // Subcheck B: re-running with --yes preserves BRIDGE_WORKTREES_DIR byte-for-byte (0 .bak files).
    const beforeBytes = fs.readFileSync(mcpFile, "utf8");
    const r2 = runSetup(ctx);
    assert.equal(r2.status, 0, `setup --yes exited ${r2.status}:\n${r2.stdout}\n${r2.stderr}`);
    assert.ok(r2.stdout.includes(customWorktrees), `current config summary should show BRIDGE_WORKTREES_DIR:\n${r2.stdout}`);
    assert.equal(fs.readFileSync(mcpFile, "utf8"), beforeBytes, "mcp-servers.json must stay byte-identical on --yes");
    assert.deepEqual(listBackups(path.join(ctx.repoDir, "config")), [], "no backups expected on --yes");

    // Subcheck C: re-running interactively, choosing 'n' to keep current, pressing Enter on worktrees keeps custom value.
    const answersKeep = [
      "y", // Continue anyway without agy
      "n", // Keep the current configuration? -> edit
      "", // AGY_MODE -> keep
      "30", // AGY_MINUTES -> 20 -> 30
      "", // AGY_MODEL -> keep
      "", // AGY_SKIP_PERMISSIONS -> keep
      "", // projectsRoot -> keep
      "", // Workspace folder -> keep
      "", // Worktrees folder -> Enter keeps customWorktrees
      "y", // Save these changes?
      "n", // Add to Claude Desktop -> skip
    ].join("\n") + "\n";
    const r3 = runSetup(ctx, { extraArgs: ["--interactive", "--timeout=0"], input: answersKeep });
    assert.equal(r3.status, 0, `interactive re-run exited ${r3.status}:\n${r3.stdout}\n${r3.stderr}`);
    const mcp3 = readJson(mcpFile);
    assert.equal(mcp3.mcpServers.gemini.env.AGY_MINUTES, "30");
    assert.equal(mcp3.mcpServers.gemini.env.BRIDGE_WORKTREES_DIR, customWorktrees, "BRIDGE_WORKTREES_DIR must be preserved on Enter");
    return "set interactively, preserved byte-identical with --yes and on interactive Enter";
  });

  // 15. Claude Code CLI (with fake-claude.mjs): update existing bridge entry (remove + add-json), leave identical untouched, add -bridge on foreign conflict
  await runCheck("[15/34] Claude Code CLI: update via remove+add-json, unchanged untouched, foreign -> gemini-bridge", async () => {
    const ctx = makeTempRepo("case15-claude-cli", { withGit: true });
    fs.mkdirSync(path.join(ctx.repoDir, "work", "board"), { recursive: true });
    fs.mkdirSync(path.join(ctx.repoDir, "work", "projects"), { recursive: true });

    const claudeJson = path.join(ctx.fakeHome, ".claude.json");
    const claudeLog = path.join(ctx.caseDir, "fake-claude.ndjson");
    const boardDef = {
      command: process.execPath,
      args: [
        path.join(ctx.repoDir, "node_modules", "@modelcontextprotocol", "server-filesystem", "dist", "index.js"),
        path.join(ctx.repoDir, "work", "board"),
        path.join(ctx.repoDir, "work", "projects"),
      ],
    };
    const desiredGemini = {
      command: process.execPath,
      args: [path.join(ctx.repoDir, "tools", "bridge.mjs"), "gemini"],
      env: { AGY_MODE: "auto", AGY_MINUTES: "45" },
    };
    const outdatedGemini = {
      type: "stdio",
      command: process.execPath,
      args: [path.join(ctx.repoDir, "tools", "bridge.mjs"), "gemini"],
      env: { AGY_MODE: "accept-edits", AGY_MINUTES: "20" },
    };
    writeJson(path.join(ctx.repoDir, "config", "mcp-servers.json"), {
      mcpServers: {
        board: boardDef,
        gemini: desiredGemini,
        claude: { command: process.execPath, args: [path.join(ctx.repoDir, "tools", "bridge.mjs"), "claude"], env: { CLAUDE_MINUTES: "10" } },
      },
    });
    writeJson(claudeJson, {
      numStartups: 7,
      mcpServers: {
        board: { type: "stdio", ...boardDef },
        gemini: outdatedGemini,
      },
    });

    // Verify fake-claude reproduces Claude Code 2.1.183 refusing duplicate add-json.
    const dupProbe = spawnSync(
      process.execPath,
      [FAKE_CLAUDE, "mcp", "add-json", "--scope", "user", "gemini", JSON.stringify({ type: "stdio", ...desiredGemini })],
      { env: buildSafeEnv({ FAKE_CLAUDE_CONFIG: claudeJson }), encoding: "utf8", windowsHide: true }
    );
    assert.equal(dupProbe.status, 1, "fake-claude must reject add-json on existing server name with exit 1");
    assert.match(dupProbe.stderr, /MCP server gemini already exists in user config/, `unexpected duplicate error:\n${dupProbe.stderr}`);

    // Subcheck A: board is identical (untouched), gemini differs -> user answers 'y' -> remove + add-json succeeds.
    const answersUpdate = [
      "y", // Continue anyway without agy
      "y", // Keep the current configuration?
      "y", // Also register "board" and "gemini" in the Claude Code CLI (user scope)?
      "y", // Update "gemini" in the Claude Code CLI?
    ].join("\n") + "\n";
    const rA = runSetup(ctx, {
      extraArgs: ["--interactive", "--timeout=0", "--no-desktop"],
      input: answersUpdate,
      includeClaudeCode: true,
      claudePath: FAKE_CLAUDE,
      extraEnv: { FAKE_CLAUDE_CONFIG: claudeJson, FAKE_CLAUDE_LOG: claudeLog },
    });
    assert.equal(rA.status, 0, `setup.mjs exited ${rA.status}:\n${rA.stdout}\n${rA.stderr}`);
    assert.match(rA.stdout, /"board" is already configured for this bridge \(no changes\)/, `board should be untouched:\n${rA.stdout}`);
    assert.match(rA.stdout, /Updated "gemini" in the Claude Code CLI \(remove \+ add-json\)/, `missing update confirmation:\n${rA.stdout}`);

    const logA = readNdjson(claudeLog);
    const mcpCallsA = logA.filter((e) => e.args[0] === "mcp");
    assert.equal(mcpCallsA.length, 2, `expected exactly remove + add-json, got: ${JSON.stringify(mcpCallsA)}`);
    assert.deepEqual(mcpCallsA[0].args, ["mcp", "remove", "--scope", "user", "gemini"], "first call must remove existing gemini");
    assert.equal(mcpCallsA[1].args[1], "add-json");
    assert.equal(mcpCallsA[1].args[4], "gemini");

    const cfgAfterA = readJson(claudeJson);
    assert.equal(cfgAfterA.numStartups, 7, "other ~/.claude.json fields must be preserved");
    assert.deepEqual(cfgAfterA.mcpServers.gemini.env, { AGY_MODE: "auto", AGY_MINUTES: "45" }, "gemini env must be updated");
    assert.deepEqual(cfgAfterA.mcpServers.board, { type: "stdio", ...boardDef }, "board must stay untouched");

    const getA = spawnSync(process.execPath, [FAKE_CLAUDE, "mcp", "get", "gemini"], {
      env: buildSafeEnv({ FAKE_CLAUDE_CONFIG: claudeJson }),
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(getA.status, 0, `fake-claude mcp get gemini failed:\n${getA.stderr}`);
    assert.match(getA.stdout, /AGY_MINUTES=45/);
    assert.match(getA.stdout, /AGY_MODE=auto/);

    // Subcheck B: re-run with both board and gemini already matching -> 0 mcp calls.
    fs.rmSync(claudeLog, { force: true });
    const answersNoop = [
      "y", // Continue anyway without agy
      "y", // Keep the current configuration?
      "y", // Also register in Claude Code CLI?
    ].join("\n") + "\n";
    const rB = runSetup(ctx, {
      extraArgs: ["--interactive", "--timeout=0", "--no-desktop"],
      input: answersNoop,
      includeClaudeCode: true,
      claudePath: FAKE_CLAUDE,
      extraEnv: { FAKE_CLAUDE_CONFIG: claudeJson, FAKE_CLAUDE_LOG: claudeLog },
    });
    assert.equal(rB.status, 0, `noop setup exited ${rB.status}:\n${rB.stdout}\n${rB.stderr}`);
    assert.match(rB.stdout, /"gemini" is already configured for this bridge \(no changes\)/);
    assert.equal(readNdjson(claudeLog).filter((e) => e.args[0] === "mcp").length, 0, "matching servers must trigger 0 mcp calls");

    // Subcheck C: foreign server owns "gemini" -> decline replace, accept "gemini-bridge" -> add-json only, foreign intact.
    fs.rmSync(claudeLog, { force: true });
    const foreignGemini = { type: "stdio", command: "unrelated-gemini-cli", args: ["--serve"] };
    writeJson(claudeJson, { mcpServers: { board: { type: "stdio", ...boardDef }, gemini: foreignGemini } });
    const answersForeign = [
      "y", // Continue anyway without agy
      "y", // Keep the current configuration?
      "y", // Also register in Claude Code CLI?
      "n", // A different "gemini" server is already configured... Replace it?
      "y", // Add it as "gemini-bridge" instead?
    ].join("\n") + "\n";
    const rC = runSetup(ctx, {
      extraArgs: ["--interactive", "--timeout=0", "--no-desktop"],
      input: answersForeign,
      includeClaudeCode: true,
      claudePath: FAKE_CLAUDE,
      extraEnv: { FAKE_CLAUDE_CONFIG: claudeJson, FAKE_CLAUDE_LOG: claudeLog },
    });
    assert.equal(rC.status, 0, `foreign setup exited ${rC.status}:\n${rC.stdout}\n${rC.stderr}`);
    const mcpCallsC = readNdjson(claudeLog).filter((e) => e.args[0] === "mcp");
    assert.equal(mcpCallsC.length, 1, `foreign fallback should issue only add-json (no remove), got: ${JSON.stringify(mcpCallsC)}`);
    assert.equal(mcpCallsC[0].args[1], "add-json");
    assert.equal(mcpCallsC[0].args[4], "gemini-bridge");
    const cfgAfterC = readJson(claudeJson);
    assert.deepEqual(cfgAfterC.mcpServers.gemini, foreignGemini, "foreign gemini server must stay intact");
    assert.equal(cfgAfterC.mcpServers["gemini-bridge"].args[0], path.join(ctx.repoDir, "tools", "bridge.mjs"));
    return "remove+add-json updated gemini, unchanged skipped, foreign kept with gemini-bridge added";
  });

  // 16. Claude Code CLI update errors: remove failure aborts safely; add-json failure after remove warns clearly
  await runCheck("[16/34] Claude Code CLI errors: failed remove stops safely; failed add-json warns server is removed", async () => {
    const ctx = makeTempRepo("case16-claude-cli-errors", { withGit: true });
    fs.mkdirSync(path.join(ctx.repoDir, "work", "board"), { recursive: true });
    fs.mkdirSync(path.join(ctx.repoDir, "work", "projects"), { recursive: true });

    const claudeJson = path.join(ctx.fakeHome, ".claude.json");
    const claudeLog = path.join(ctx.caseDir, "fake-claude-err.ndjson");
    const boardDef = {
      command: process.execPath,
      args: [
        path.join(ctx.repoDir, "node_modules", "@modelcontextprotocol", "server-filesystem", "dist", "index.js"),
        path.join(ctx.repoDir, "work", "board"),
        path.join(ctx.repoDir, "work", "projects"),
      ],
    };
    const desiredGemini = {
      command: process.execPath,
      args: [path.join(ctx.repoDir, "tools", "bridge.mjs"), "gemini"],
      env: { AGY_MODE: "auto", AGY_MINUTES: "50" },
    };
    const outdatedGemini = {
      type: "stdio",
      command: process.execPath,
      args: [path.join(ctx.repoDir, "tools", "bridge.mjs"), "gemini"],
      env: { AGY_MODE: "accept-edits", AGY_MINUTES: "20" },
    };
    writeJson(path.join(ctx.repoDir, "config", "mcp-servers.json"), {
      mcpServers: {
        board: boardDef,
        gemini: desiredGemini,
        claude: { command: process.execPath, args: [path.join(ctx.repoDir, "tools", "bridge.mjs"), "claude"], env: { CLAUDE_MINUTES: "10" } },
      },
    });

    const answers = ["y", "y", "y", "y"].join("\n") + "\n";

    // Subcheck A: remove fails -> add-json is NOT called, old entry stays intact.
    writeJson(claudeJson, { mcpServers: { board: { type: "stdio", ...boardDef }, gemini: outdatedGemini } });
    const rRmFail = runSetup(ctx, {
      extraArgs: ["--interactive", "--timeout=0", "--no-desktop"],
      input: answers,
      includeClaudeCode: true,
      claudePath: FAKE_CLAUDE,
      extraEnv: { FAKE_CLAUDE_CONFIG: claudeJson, FAKE_CLAUDE_LOG: claudeLog, FAKE_CLAUDE_FAIL_REMOVE: "gemini" },
    });
    assert.equal(rRmFail.status, 0, `setup exited ${rRmFail.status}:\n${rRmFail.stdout}\n${rRmFail.stderr}`);
    assert.match(rRmFail.stdout, /Could not remove existing "gemini".*update skipped/i, `missing remove-failure warning:\n${rRmFail.stdout}`);
    const callsRmFail = readNdjson(claudeLog).filter((e) => e.args[0] === "mcp");
    assert.equal(callsRmFail.length, 1, `must stop after remove failure (no add-json), got: ${JSON.stringify(callsRmFail)}`);
    assert.equal(callsRmFail[0].args[1], "remove");
    assert.deepEqual(readJson(claudeJson).mcpServers.gemini, outdatedGemini, "existing entry must remain intact when remove fails");

    // Subcheck B: remove succeeds, then add-json fails -> clear warning that server is removed + snippet hint.
    fs.rmSync(claudeLog, { force: true });
    writeJson(claudeJson, { mcpServers: { board: { type: "stdio", ...boardDef }, gemini: outdatedGemini } });
    const rAddFail = runSetup(ctx, {
      extraArgs: ["--interactive", "--timeout=0", "--no-desktop"],
      input: answers,
      includeClaudeCode: true,
      claudePath: FAKE_CLAUDE,
      extraEnv: { FAKE_CLAUDE_CONFIG: claudeJson, FAKE_CLAUDE_LOG: claudeLog, FAKE_CLAUDE_FAIL_ADD: "gemini" },
    });
    assert.equal(rAddFail.status, 0, `setup exited ${rAddFail.status}:\n${rAddFail.stdout}\n${rAddFail.stderr}`);
    assert.match(rAddFail.stdout, /Removed "gemini".*currently removed/i, `missing removed-state warning:\n${rAddFail.stdout}`);
    assert.match(rAddFail.stdout, /claude mcp add-json --scope user gemini/i, `missing manual add-json hint:\n${rAddFail.stdout}`);
    assert.match(rAddFail.stdout, /config\/claude-desktop\.snippet\.json/, `missing snippet reference:\n${rAddFail.stdout}`);
    const callsAddFail = readNdjson(claudeLog).filter((e) => e.args[0] === "mcp");
    assert.deepEqual(callsAddFail.map((c) => c.args[1]), ["remove", "add-json"]);
    assert.equal(readJson(claudeJson).mcpServers.gemini, undefined, "gemini should be absent after failed re-add");
    return "remove failure stopped safely; post-remove add-json failure warned with manual snippet hint";
  });

  // 17. agy login step with fake-agy.mjs: signed in prints account & switch hint; signed out without TTY prints login warning
  await runCheck("[17/34] agy login step (fake-agy.mjs): signed-in account + switch hint, signed-out warning", async () => {
    // Subcheck A: signed in
    const ctxIn = makeTempRepo("case17-agy-signed-in", { withGit: true });
    const logIn = path.join(ctxIn.caseDir, "fake-agy-in.ndjson");
    const rIn = runSetup(ctxIn, {
      extraArgs: ["--yes", "--no-desktop"],
      agyPath: FAKE_AGY,
      extraEnv: { FAKE_AGY_LOG: logIn },
    });
    assert.equal(rIn.status, 0, `signed-in setup exited ${rIn.status}:\n${rIn.stdout}\n${rIn.stderr}`);
    assert.match(rIn.stdout, /agy is signed in \(Signed in: fake-user@example\.test \(offline test stub\)\)/, `missing signed-in account:\n${rIn.stdout}`);
    assert.match(rIn.stdout, /gemini-account\.cmd/, `missing gemini-account.cmd hint:\n${rIn.stdout}`);
    assert.match(rIn.stdout, /agy logout.*agy login/, `missing agy logout + agy login hint:\n${rIn.stdout}`);
    const callsIn = readNdjson(logIn).map((e) => e.args);
    assert.ok(callsIn.some((a) => a[0] === "login" && a.includes("--status")), `expected login --status call: ${JSON.stringify(callsIn)}`);
    assert.ok(!callsIn.some((a) => a[0] === "login" && !a.includes("--status")), "must not run interactive agy login when signed in");

    // Subcheck B: signed out without a terminal (--yes)
    const ctxOut = makeTempRepo("case17-agy-signed-out", { withGit: true });
    const logOut = path.join(ctxOut.caseDir, "fake-agy-out.ndjson");
    const rOut = runSetup(ctxOut, {
      extraArgs: ["--yes", "--no-desktop"],
      agyPath: FAKE_AGY,
      extraEnv: { FAKE_AGY_LOG: logOut, FAKE_AGY_LOGIN_STATUS: "signed-out" },
    });
    assert.equal(rOut.status, 0, `signed-out setup exited ${rOut.status}:\n${rOut.stdout}\n${rOut.stderr}`);
    assert.match(rOut.stdout, /agy is not signed in: run `agy login` in a terminal/i, `missing sign-in warning:\n${rOut.stdout}`);
    assert.doesNotMatch(rOut.stdout, /gemini-account\.cmd/, `must not show account-switch hint when signed out:\n${rOut.stdout}`);
    const callsOut = readNdjson(logOut).map((e) => e.args);
    assert.ok(callsOut.some((a) => a[0] === "login" && a.includes("--status")), `expected login --status call: ${JSON.stringify(callsOut)}`);
    assert.ok(!callsOut.some((a) => a[0] === "login" && !a.includes("--status")), "must not launch interactive agy login without terminal");
    return "signed-in account + switch hint verified; signed-out non-TTY warning verified";
  });

  // 18. --update with fake npm in temp PATH (without --no-install): EBUSY, generic error (with rollback), and success
  await runCheck("[18/34] --update with fake npm (no --no-install): EBUSY guidance, generic error + rollback, and success", async () => {
    const setupLockUpdate = (caseName) => {
      const ctx = makeTempUpdatePair(caseName, { withLock: true });
      const beforeHead = runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim();
      bumpSeedRelease(ctx.seedDir, {
        newVersion: NEXT_VERSION,
        changelogEntry: `## [${NEXT_VERSION}] - 2026-12-20\n\n### Changed\n- Updated package-lock.json.`,
        extraEdits: (dir) => {
          writeJson(path.join(dir, "package-lock.json"), {
            name: "claude-gemini-mcp-bridge",
            version: NEXT_VERSION,
            lockfileVersion: 3,
            packages: { "": { version: NEXT_VERSION } },
          });
        },
      });
      const fakeNpm = makeFakeNpm(ctx.caseDir);
      const npmLog = path.join(ctx.caseDir, "fake-npm.ndjson");
      return { ctx, beforeHead, fakeNpm, npmLog };
    };

    // Subcheck A: EBUSY -> quit Claude Desktop message, automatic rollback (default yes), exit 1
    const a = setupLockUpdate("case18-npm-ebusy");
    const rA = runUpdate(a.ctx, {
      extraArgs: ["--yes", "--no-test"],
      pathPrepend: a.fakeNpm.binDir,
      extraEnv: { FAKE_NPM_MODE: "ebusy", FAKE_NPM_LOG: a.npmLog },
    });
    assert.equal(rA.status, 1, `EBUSY update should exit 1, got ${rA.status}:\n${rA.stdout}\n${rA.stderr}`);
    assert.match(rA.stdout + rA.stderr, /EBUSY\/EPERM/i, `missing EBUSY/EPERM message:\n${rA.stdout}\n${rA.stderr}`);
    assert.match(rA.stdout + rA.stderr, /Quit Claude Desktop completely/i, `missing Claude Desktop quit guidance:\n${rA.stdout}`);
    assert.equal(runGit(a.ctx.repoDir, ["rev-parse", "HEAD"]).trim(), a.beforeHead, "EBUSY rollback should restore previous commit");
    assert.match(rA.stdout, /Run manually: `npm ci`/i, `failed rollback npm ci should print manual command:\n${rA.stdout}`);
    const logA = readNdjson(a.npmLog);
    assert.equal(logA.length, 2, "fake npm should be called for update and rollback");
    assert.deepEqual(logA[0].args, ["ci", "--no-audit", "--no-fund", "--loglevel=error"]);
    assert.deepEqual(logA[1].args, ["ci", "--no-audit", "--no-fund", "--loglevel=error"]);

    // Subcheck B: generic error -> generic connection/proxy message, automatic rollback, exit 1
    const b = setupLockUpdate("case18-npm-error");
    const rB = runUpdate(b.ctx, {
      extraArgs: ["--yes", "--no-test"],
      pathPrepend: b.fakeNpm.binDir,
      extraEnv: { FAKE_NPM_MODE: "error", FAKE_NPM_LOG: b.npmLog },
    });
    assert.equal(rB.status, 1, `generic npm error should exit 1, got ${rB.status}:\n${rB.stdout}\n${rB.stderr}`);
    assert.match(rB.stdout + rB.stderr, /npm ci failed\. Check your connection or proxy/i, `missing generic npm error:\n${rB.stdout}`);
    assert.doesNotMatch(rB.stdout + rB.stderr, /Quit Claude Desktop completely/i, `generic error must not show EBUSY message:\n${rB.stdout}`);
    assert.equal(runGit(b.ctx.repoDir, ["rev-parse", "HEAD"]).trim(), b.beforeHead, "generic error rollback should restore previous commit");
    const logB = readNdjson(b.npmLog);
    assert.equal(logB.length, 2, "fake npm should be called for update and rollback");
    assert.deepEqual(logB[0].args, ["ci", "--no-audit", "--no-fund", "--loglevel=error"]);

    // Subcheck C: success -> proceeds without --no-install through selftest, exit 0
    const c = setupLockUpdate("case18-npm-ok");
    const rC = runUpdate(c.ctx, {
      extraArgs: ["--yes"],
      pathPrepend: c.fakeNpm.binDir,
      extraEnv: { FAKE_NPM_MODE: "ok", FAKE_NPM_LOG: c.npmLog },
    });
    assert.equal(rC.status, 0, `success update exited ${rC.status}:\n${rC.stdout}\n${rC.stderr}`);
    assert.match(rC.stdout, /Dependencies updated in node_modules\//, `missing success npm ci confirmation:\n${rC.stdout}`);
    assert.match(rC.stdout, /All checks passed/i, `expected selftest to run after fake npm ci:\n${rC.stdout}`);
    const logC = readNdjson(c.npmLog);
    assert.equal(logC.length, 1, "fake npm must be called once for ok case");
    assert.deepEqual(logC[0].args, ["ci", "--no-audit", "--no-fund", "--loglevel=error"]);
    return "EBUSY & generic error rolled back with manual npm ci hint; ok continued through selftest";
  });

  // Helper to run an async function with temporary process.env overrides restored afterward.
  async function withEnv(overrides, fn) {
    const prev = {};
    for (const k of Object.keys(overrides)) {
      prev[k] = process.env[k];
      if (overrides[k] === undefined) delete process.env[k];
      else process.env[k] = overrides[k];
    }
    try {
      return await fn();
    } finally {
      for (const k of Object.keys(overrides)) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    }
  }

  function addGitTag(dir, tag, message = null) {
    if (message) {
      runGit(dir, ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "tag.gpgSign=false", "tag", "-a", tag, "-m", message]);
    } else {
      runGit(dir, ["tag", tag]);
    }
    runGit(dir, ["push", "-q", "origin", tag]);
  }

  // 19. update-check.mjs source 1 (local bare remote): semver tags, no newer tags, missing remote, 24h cache, force, BRIDGE_UPDATE_CHECK=0
  await runCheck("[19/34] update-check.mjs source 1 (bare remote): tags, cache, force, missing remote, BRIDGE_UPDATE_CHECK=0", async () => {
    const ctx = makeTempUpdatePair("case19-update-git");
    addGitTag(ctx.seedDir, "v1.0.0", "Release 1.0.0");
    addGitTag(ctx.seedDir, `v${PKG_VERSION}`, `Release ${PKG_VERSION}`);
    addGitTag(ctx.seedDir, "v9.8.7", "Release 9.8.7");
    addGitTag(ctx.seedDir, "v10.0.0-beta.1", "Prerelease ignored");
    addGitTag(ctx.seedDir, "not-a-version");

    const cacheFile = cacheFilePath(ctx.fakeHome);
    assertUnderTmp("updateCache", cacheFile, tmpBase);

    await withEnv({ HOME: ctx.fakeHome, USERPROFILE: ctx.fakeHome, BRIDGE_UPDATE_CHECK: undefined, BRIDGE_UPDATE_API: undefined }, async () => {
      // First check hits local bare remote -> detects v9.8.7 (ignores prerelease & non-semver)
      const r1 = await checkForUpdate({ root: ctx.repoDir });
      assert.ok(r1, "expected update-check result from local bare remote");
      assert.equal(r1.current, PKG_VERSION);
      assert.equal(r1.latest, "9.8.7");
      assert.equal(r1.newer, true);
      assert.equal(r1.source, "git");
      assert.ok(typeof r1.checkedAt === "string" && !Number.isNaN(Date.parse(r1.checkedAt)));
      assert.ok(fs.existsSync(cacheFile), "cache file must be created in temporary HOME");

      // Push a newer tag v9.9.9: cached call (force=false) must keep 9.8.7 without querying git
      addGitTag(ctx.seedDir, "v9.9.9", "Release 9.9.9");
      const rCached = await checkForUpdate({ root: ctx.repoDir });
      assert.equal(rCached?.latest, "9.8.7", "cached result must be returned without re-querying remote");
      assert.equal(rCached?.checkedAt, r1.checkedAt, "checkedAt must stay identical on cache hit");

      // force=true bypasses cache and discovers v9.9.9
      const rForced = await checkForUpdate({ root: ctx.repoDir, force: true });
      assert.equal(rForced?.latest, "9.9.9", "force=true must bypass cache and fetch v9.9.9");
      assert.equal(rForced?.newer, true);

      // BRIDGE_UPDATE_CHECK=0 disables check completely (returns null, does not touch remote or cache)
      const ctxOff = makeTempUpdatePair("case19-update-off");
      addGitTag(ctxOff.seedDir, "v9.9.9", "Release 9.9.9");
      const offCache = cacheFilePath(ctxOff.fakeHome);
      await withEnv({ HOME: ctxOff.fakeHome, USERPROFILE: ctxOff.fakeHome, BRIDGE_UPDATE_CHECK: "0" }, async () => {
        const rOff = await checkForUpdate({ root: ctxOff.repoDir, force: true });
        assert.equal(rOff, null, "BRIDGE_UPDATE_CHECK=0 must return null");
        assert.equal(fs.existsSync(offCache), false, "BRIDGE_UPDATE_CHECK=0 must not create cache");
      });

      // Repo with no tags newer than installed -> newer: false
      const ctxSame = makeTempUpdatePair("case19-update-same");
      addGitTag(ctxSame.seedDir, "v1.0.0", "Release 1.0.0");
      addGitTag(ctxSame.seedDir, `v${PKG_VERSION}`, `Release ${PKG_VERSION}`);
      await withEnv({ HOME: ctxSame.fakeHome, USERPROFILE: ctxSame.fakeHome, BRIDGE_UPDATE_CHECK: undefined }, async () => {
        const rSame = await checkForUpdate({ root: ctxSame.repoDir });
        assert.ok(rSame, "expected non-null result when tags exist");
        assert.equal(rSame.latest, PKG_VERSION);
        assert.equal(rSame.newer, false);
        assert.equal(formatUpdateNotice(rSame, ctxSame.repoDir), "", "no update notice when newer is false");
      });

      // Missing/broken remote -> returns null without throwing, caches failure, force retries when fixed
      const ctxBad = makeTempUpdatePair("case19-update-broken");
      const brokenOrigin = path.join(ctxBad.caseDir, "does-not-exist.git");
      runGit(ctxBad.repoDir, ["remote", "set-url", "origin", brokenOrigin]);
      await withEnv({ HOME: ctxBad.fakeHome, USERPROFILE: ctxBad.fakeHome, BRIDGE_UPDATE_CHECK: undefined }, async () => {
        const rFail = await checkForUpdate({ root: ctxBad.repoDir });
        assert.equal(rFail, null, "missing remote must return null without throwing");
        const badCache = cacheFilePath(ctxBad.fakeHome);
        assert.ok(fs.existsSync(badCache), "failure must be recorded in cache");

        // Fix remote and add tag: non-forced call must still return cached null
        runGit(ctxBad.repoDir, ["remote", "set-url", "origin", ctxBad.bareDir]);
        addGitTag(ctxBad.seedDir, "v9.1.0", "Release 9.1.0");
        const rFailCached = await checkForUpdate({ root: ctxBad.repoDir });
        assert.equal(rFailCached, null, "cached failure must prevent immediate retry");

        // force=true retries and succeeds
        const rRecovered = await checkForUpdate({ root: ctxBad.repoDir, force: true });
        assert.equal(rRecovered?.latest, "9.1.0");
        assert.equal(rRecovered?.newer, true);
      });
    });
    return "bare remote tags, cache hit, force bypass, no-newer, missing remote cached null, BRIDGE_UPDATE_CHECK=0";
  });

  // 20. update-check.mjs source 2 (no git / ZIP install) with local HTTP server via BRIDGE_UPDATE_API
  await runCheck("[20/34] update-check.mjs source 2 (ZIP / HTTP tags API): headers, semver, cache, force, 500 error", async () => {
    // Verify repository URL parsing against package.json metadata
    const pkg = readJson(path.join(ROOT, "package.json"));
    assert.deepEqual(parseGitHubRepo(pkg.repository?.url), { owner: "rx32555", repo: "claude-gemini-mcp-bridge" });
    assert.equal(
      githubTagsApiUrl(pkg.repository?.url),
      "https://api.github.com/repos/rx32555/claude-gemini-mcp-bridge/tags?per_page=100"
    );
    assert.equal(
      githubTagsApiUrl("git@github.com:example-org/example-repo.git"),
      "https://api.github.com/repos/example-org/example-repo/tags?per_page=100"
    );

    const ctx = makeTempRepo("case20-zip-api", { withGit: false });
    let requestCount = 0;
    let lastHeaders = null;
    let lastUrl = null;
    let mode = "ok";
    const srv = http.createServer((req, res) => {
      requestCount++;
      lastHeaders = req.headers;
      lastUrl = req.url;
      if (mode === "ok") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify([
            { name: "v1.0.0" },
            { name: "v2.5.0" },
            { name: "v3.0.0-rc1" },
            { name: "nightly" },
          ])
        );
      } else if (mode === "newer") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ name: "v2.6.0" }]));
      } else if (mode === "error") {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("server error");
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{not json");
      }
    });
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const apiUrl = `http://127.0.0.1:${srv.address().port}/tags`;
    try {
      await withEnv({ HOME: ctx.fakeHome, USERPROFILE: ctx.fakeHome, BRIDGE_UPDATE_API: apiUrl, BRIDGE_UPDATE_CHECK: undefined }, async () => {
        const r1 = await checkForUpdate({ root: ctx.repoDir });
        assert.ok(r1, "expected update-check result from local HTTP API");
        assert.equal(r1.latest, "2.5.0");
        assert.equal(r1.newer, true);
        assert.equal(r1.source, "github");
        assert.equal(requestCount, 1);
        assert.equal(lastUrl, "/tags?per_page=100", `expected per_page=100 on BRIDGE_UPDATE_API request, got ${lastUrl}`);
        assert.equal(lastHeaders["user-agent"], "claude-gemini-mcp-bridge", "expected generic User-Agent");
        assert.equal(lastHeaders.authorization, undefined, "must not send Authorization header");

        // BRIDGE_UPDATE_API with existing query params appends per_page=100; explicit per_page is preserved
        await withEnv({ BRIDGE_UPDATE_API: `${apiUrl}?foo=bar` }, async () => {
          const rQuery = await checkForUpdate({ root: ctx.repoDir, force: true });
          assert.equal(rQuery?.latest, "2.5.0");
          assert.equal(lastUrl, "/tags?foo=bar&per_page=100", `expected per_page=100 appended, got ${lastUrl}`);
        });
        await withEnv({ BRIDGE_UPDATE_API: `${apiUrl}?per_page=50` }, async () => {
          const rCustom = await checkForUpdate({ root: ctx.repoDir, force: true });
          assert.equal(rCustom?.latest, "2.5.0");
          assert.equal(lastUrl, "/tags?per_page=50", `expected explicit per_page=50 preserved, got ${lastUrl}`);
        });
        assert.equal(requestCount, 3);

        // Second call hits cache -> 0 new HTTP requests
        mode = "newer";
        const r2 = await checkForUpdate({ root: ctx.repoDir });
        assert.equal(r2?.latest, "2.5.0");
        assert.equal(requestCount, 3, "cached call must not hit HTTP server");

        // force=true bypasses cache -> next HTTP request
        const r3 = await checkForUpdate({ root: ctx.repoDir, force: true });
        assert.equal(r3?.latest, "2.6.0");
        assert.equal(requestCount, 4, "force=true must hit HTTP server");

        // BRIDGE_UPDATE_CHECK=0 -> 0 HTTP requests
        await withEnv({ BRIDGE_UPDATE_CHECK: "0" }, async () => {
          const rOff = await checkForUpdate({ root: ctx.repoDir, force: true });
          assert.equal(rOff, null);
          assert.equal(requestCount, 4, "BRIDGE_UPDATE_CHECK=0 must not hit HTTP server");
        });

        // HTTP 500 -> returns null and caches failure
        mode = "error";
        const rErr = await checkForUpdate({ root: ctx.repoDir, force: true });
        assert.equal(rErr, null, "HTTP 500 must return null");
        assert.equal(requestCount, 5);
        const rErrCached = await checkForUpdate({ root: ctx.repoDir });
        assert.equal(rErrCached, null);
        assert.equal(requestCount, 5, "cached HTTP error must not re-hit server");

        // Malformed JSON -> returns null
        mode = "garbage";
        const rBadJson = await checkForUpdate({ root: ctx.repoDir, force: true });
        assert.equal(rBadJson, null, "malformed JSON must return null");
        assert.equal(requestCount, 6);
      });
    } finally {
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
    }
    return "GitHub API URL + BRIDGE_UPDATE_API per_page=100 verified, User-Agent/cache/force/500/bad-JSON handled";
  });

  // 21. bridge.mjs: Update available line in gemini_status and gemini_delegate_task (and absent when up to date)
  await runCheck("[21/34] bridge.mjs: Update available line in gemini_status and gemini_delegate_task", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");

    // Subcheck A: newer tag on local bare remote -> line appears in gemini_status (empty & populated) and gemini_delegate_task
    const ctx = makeTempUpdatePair("case21-bridge-newer");
    addGitTag(ctx.seedDir, `v${NEXT_VERSION}`, `Release ${NEXT_VERSION}`);
    const workDir = path.join(ctx.caseDir, "work");
    const boardDir = path.join(workDir, "board");
    for (const d of ["tasks", "results", "reviews", "rounds", "logs", "templates"]) {
      fs.mkdirSync(path.join(boardDir, d), { recursive: true });
    }
    fs.mkdirSync(path.join(workDir, "projects"), { recursive: true });
    fs.writeFileSync(path.join(workDir, "PROTOCOL.md"), "# Protocol\n", "utf8");
    fs.writeFileSync(path.join(boardDir, "templates", "result.md"), "---\nid: T-0000\n---\n", "utf8");
    fs.writeFileSync(
      path.join(boardDir, "tasks", "T-0001.md"),
      [
        "---",
        "id: T-0001",
        "title: Update notice delegation check",
        "created: 2026-01-01T00:00:00",
        "planner: claude",
        "executor: gemini",
        "reviewer: claude",
        "depends_on: []",
        "project:",
        "effort: medium",
        "---",
        "",
        "## Deliverables",
        "- `projects/out.txt`: test output",
        "",
      ].join("\n"),
      "utf8"
    );
    const scenarioFile = path.join(ctx.caseDir, "scenario.json");
    writeJson(scenarioFile, {
      writes: [
        { path: "projects/out.txt", content: "ok\n" },
        { path: "board/results/T-0001.md", content: "---\nid: T-0001\nexecutor: gemini\nround: 1\nstatus: done\nfinished: 2026-01-01T00:01:00\n---\n\n## Summary\nDone.\n" },
      ],
    });
    const expectedLine = formatUpdateNotice({ current: PKG_VERSION, latest: NEXT_VERSION, newer: true }, ctx.repoDir);
    assert.ok(expectedLine.includes(`Update available: bridge ${NEXT_VERSION} (installed ${PKG_VERSION}).`));
    assert.ok(expectedLine.includes(WIN ? "update.cmd" : "bash update.sh"));

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(ctx.repoDir, "tools", "bridge.mjs"), "gemini"],
      env: buildSafeEnv({
        HOME: ctx.fakeHome,
        USERPROFILE: ctx.fakeHome,
        BRIDGE_WORK_DIR: workDir,
        BRIDGE_DEPTH: "0",
        BRIDGE_LIVE_VIEW: "0",
        AGY_QUOTA_CHECK: "0",
        AGY_PATH: FAKE_AGY,
        AGY_MODEL: "gemini-4-neon-high",
        CLAUDE_PATH: ctx.fakeClaude,
        FAKE_AGY_SCENARIO: scenarioFile,
      }),
      stderr: "pipe",
    });
    const client = new Client({ name: "setup-test-update-notice", version: "1.0.0" });
    try {
      await client.connect(transport);
      // Wait briefly for the background git ls-remote against the local bare repo to finish.
      let emptyStatus = "";
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const res = await client.callTool({ name: "gemini_status", arguments: {} });
        emptyStatus = res.content?.[0]?.text ?? "";
        if (emptyStatus.includes("Update available:")) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(emptyStatus.includes(expectedLine), `empty gemini_status missing update notice:\n${emptyStatus}`);

      const del = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "T-0001" } });
      assert.equal(del.isError, undefined, `delegation failed: ${del.content?.[0]?.text}`);
      const delText = del.content?.[0]?.text ?? "";
      assert.ok(delText.includes(expectedLine), `gemini_delegate_task missing update notice:\n${delText}`);

      const popStatus = (await client.callTool({ name: "gemini_status", arguments: { task_id: "T-0001" } })).content?.[0]?.text ?? "";
      assert.ok(popStatus.includes(expectedLine), `populated gemini_status missing update notice:\n${popStatus}`);
    } finally {
      await client.close().catch(() => {});
    }

    // Subcheck B: no newer tags -> no Update available line
    const ctxSame = makeTempUpdatePair("case21-bridge-same");
    addGitTag(ctxSame.seedDir, `v${PKG_VERSION}`, `Release ${PKG_VERSION}`);
    const emptyWork2 = path.join(ctxSame.caseDir, "work");
    fs.mkdirSync(path.join(emptyWork2, "board", "logs"), { recursive: true });
    const cacheSame = cacheFilePath(ctxSame.fakeHome);
    const transport2 = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(ctxSame.repoDir, "tools", "bridge.mjs"), "gemini"],
      env: buildSafeEnv({
        HOME: ctxSame.fakeHome,
        USERPROFILE: ctxSame.fakeHome,
        BRIDGE_WORK_DIR: emptyWork2,
        BRIDGE_DEPTH: "0",
        BRIDGE_LIVE_VIEW: "0",
        AGY_PATH: ctxSame.fakeAgy,
        CLAUDE_PATH: ctxSame.fakeClaude,
      }),
      stderr: "pipe",
    });
    const client2 = new Client({ name: "setup-test-update-none", version: "1.0.0" });
    try {
      await client2.connect(transport2);
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(cacheSame) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(fs.existsSync(cacheSame), "background check should have written cache for up-to-date repo");
      const status2 = (await client2.callTool({ name: "gemini_status", arguments: {} })).content?.[0]?.text ?? "";
      assert.doesNotMatch(status2, /Update available:/, `up-to-date repo must not show update notice:\n${status2}`);
    } finally {
      await client2.close().catch(() => {});
    }
    return `Update available shown in gemini_status + gemini_delegate_task for ${NEXT_VERSION}; omitted when up to date`;
  });

  // 22. bridge.mjs startup and tools are NOT delayed by a slow remote (4 s delay)
  await runCheck("[22/34] bridge.mjs startup & gemini_status are not delayed by a slow remote (4 s)", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");

    const ctx = makeTempUpdatePair("case22-slow-remote");
    const workDir = path.join(ctx.caseDir, "work");
    fs.mkdirSync(path.join(workDir, "board", "logs"), { recursive: true });

    let remoteHits = 0;
    const pendingTimers = [];
    const slowSrv = http.createServer((req, res) => {
      remoteHits++;
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(503, { "Content-Type": "text/plain" });
          res.end("slow remote unavailable");
        }
      }, 4000);
      t.unref?.();
      pendingTimers.push(t);
    });
    await new Promise((resolve) => slowSrv.listen(0, "127.0.0.1", resolve));
    const slowOrigin = `http://127.0.0.1:${slowSrv.address().port}/repo.git`;
    runGit(ctx.repoDir, ["remote", "set-url", "origin", slowOrigin]);

    let startAndStatusMs = 0;
    let closeMs = 0;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(ctx.repoDir, "tools", "bridge.mjs"), "gemini"],
      env: buildSafeEnv({
        HOME: ctx.fakeHome,
        USERPROFILE: ctx.fakeHome,
        BRIDGE_WORK_DIR: workDir,
        BRIDGE_DEPTH: "0",
        BRIDGE_LIVE_VIEW: "0",
        AGY_PATH: ctx.fakeAgy,
        CLAUDE_PATH: ctx.fakeClaude,
      }),
      stderr: "pipe",
    });
    const client = new Client({ name: "setup-test-slow-remote", version: "1.0.0" });
    try {
      const t0 = Date.now();
      await client.connect(transport);
      const statusRes = await client.callTool({ name: "gemini_status", arguments: {} });
      startAndStatusMs = Date.now() - t0;

      const text = statusRes.content?.[0]?.text ?? "";
      assert.equal(statusRes.isError, undefined);
      assert.ok(text.includes(`bridge ${PKG_VERSION}`), `unexpected gemini_status: ${text}`);
      assert.doesNotMatch(text, /Update available:/);
      assert.ok(
        startAndStatusMs < 2500,
        `startup + gemini_status took ${startAndStatusMs} ms (should not wait on 4000 ms slow remote)`
      );

      // Wait briefly (still well under 4000 ms) to confirm the background check actually contacted the slow remote.
      const hitDeadline = Date.now() + 1500;
      while (remoteHits === 0 && Date.now() < hitDeadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(remoteHits >= 1, "expected background git ls-remote to contact the slow remote");
    } finally {
      const tClose = Date.now();
      await client.close().catch(() => {});
      closeMs = Date.now() - tClose;
      for (const t of pendingTimers) clearTimeout(t);
      slowSrv.closeAllConnections?.();
      await new Promise((resolve) => slowSrv.close(resolve));
    }
    assert.ok(closeMs < 2000, `closing bridge took ${closeMs} ms (should abort in-flight update check promptly)`);
    return `startup+status ${startAndStatusMs} ms, close ${closeMs} ms while remote stalls 4000 ms (${remoteHits} hit)`;
  });

  // 23. setup.mjs normal run update notice (forced), printManualZipUpdateHint URL from package.json, update.cmd/update.sh
  await runCheck("[23/34] setup.mjs normal-run notice (force), ZIP hint URL from package.json, update.cmd & update.sh", async () => {
    // Subcheck A: normal setup run prints Update available even if cache held an older version (force=true)
    const ctx = makeTempUpdatePair("case23-setup-notice");
    addGitTag(ctx.seedDir, `v${NEXT_VERSION}`, `Release ${NEXT_VERSION}`);
    // Pre-populate cache with an older "no update" result to prove setup.mjs uses force: true.
    writeJson(cacheFilePath(ctx.fakeHome), {
      entries: {
        [WIN ? fs.realpathSync.native(ctx.repoDir).toLowerCase() : fs.realpathSync.native(ctx.repoDir)]: {
          checkedAt: new Date().toISOString(),
          current: PKG_VERSION,
          latest: PKG_VERSION,
          newer: false,
          source: "git",
        },
      },
    });
    const rNewer = runSetup(ctx, { extraEnv: { BRIDGE_UPDATE_CHECK: "1" } });
    assert.equal(rNewer.status, 0, `setup.mjs exited ${rNewer.status}:\n${rNewer.stdout}\n${rNewer.stderr}`);
    const expectedLine = formatUpdateNotice({ current: PKG_VERSION, latest: NEXT_VERSION, newer: true }, ctx.repoDir);
    assert.ok(rNewer.stdout.includes(expectedLine), `setup.mjs missing update notice:\n${rNewer.stdout}`);

    // Subcheck B: normal setup run with no newer tags prints no Update available
    const ctxSame = makeTempUpdatePair("case23-setup-same");
    addGitTag(ctxSame.seedDir, `v${PKG_VERSION}`, `Release ${PKG_VERSION}`);
    const rSame = runSetup(ctxSame, { extraEnv: { BRIDGE_UPDATE_CHECK: "1" } });
    assert.equal(rSame.status, 0, `setup.mjs exited ${rSame.status}:\n${rSame.stdout}\n${rSame.stderr}`);
    assert.doesNotMatch(rSame.stdout, /Update available:/, `setup.mjs should not show update notice when up to date:\n${rSame.stdout}`);

    // Subcheck C: printManualZipUpdateHint reads repository URL from package.json (not hardcoded); decline conversion so no network is used
    const ctxZip = makeTempRepo("case23-zip-url", { withGit: false });
    const customPkgPath = path.join(ctxZip.repoDir, "package.json");
    const customPkg = readJson(customPkgPath);
    customPkg.repository = { type: "git", url: "git+https://example.invalid/custom/bridge-fork.git" };
    writeJson(customPkgPath, customPkg);
    const rZip = runUpdate(ctxZip, { extraArgs: ["--interactive", "--timeout=0"], input: "n\n" });
    assert.notEqual(rZip.status, 0);
    assert.ok(
      rZip.stdout.includes("git clone https://example.invalid/custom/bridge-fork.git"),
      `ZIP hint should use repository URL from package.json:\n${rZip.stdout}`
    );

    // Subcheck D: update.cmd (ASCII + CRLF) and update.sh (LF) exist and invoke setup.mjs --update
    const updateCmdPath = path.join(ROOT, "update.cmd");
    const updateShPath = path.join(ROOT, "update.sh");
    assert.ok(fs.existsSync(updateCmdPath), "update.cmd must exist");
    assert.ok(fs.existsSync(updateShPath), "update.sh must exist");
    const cmdText = fs.readFileSync(updateCmdPath, "utf8");
    const shText = fs.readFileSync(updateShPath, "utf8");
    assert.ok(/\r\n/.test(cmdText) && !/(?<!\r)\n/.test(cmdText), "update.cmd must use CRLF line endings");
    assert.equal([...cmdText].some((ch) => ch.charCodeAt(0) > 127), false, "update.cmd must be pure ASCII");
    assert.match(cmdText, /setup\.mjs"\s+--update\s+%\*/, "update.cmd must forward args to setup.mjs --update");
    assert.match(cmdText, /timeout\s+\/t\s+60/i, "update.cmd must wait at the end like setup.cmd");
    assert.equal(/\r/.test(shText), false, "update.sh must use LF line endings");
    assert.match(shText, /setup\.mjs"\s+--update\s+"\$@"/, "update.sh must forward args to setup.mjs --update");
    return "setup force-check verified, ZIP URL read from package.json, update.cmd (ASCII/CRLF) & update.sh (LF) verified";
  });

  // 24. --update rejects incoming release requiring a newer Node.js (engines.node) without changing any files
  await runCheck("[24/34] --update rejects newer engines.node in incoming release without changing HEAD or files", async () => {
    const ctx = makeTempUpdatePair("case24-engines");
    const beforeHead = runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim();
    bumpSeedRelease(ctx.seedDir, {
      newVersion: NEXT_VERSION,
      changelogEntry: `## [${NEXT_VERSION}] - 2026-12-20\n\n### Changed\n- Requires Node 99.`,
      extraEdits: (dir) => {
        const p = path.join(dir, "package.json");
        const pkg = readJson(p);
        pkg.engines = { node: ">=99" };
        writeJson(p, pkg);
      },
    });

    const r = runUpdate(ctx, { extraArgs: ["--yes"] });
    assert.equal(r.status, 1, `expected exit 1 for unsatisfied engines.node, got ${r.status}:\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /requires Node\.js >=99/i, `missing engines.node requirement message:\n${r.stdout}`);
    assert.match(r.stdout, /Install Node\.js >=99/i, `missing Node install guidance:\n${r.stdout}`);
    assert.equal(runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim(), beforeHead, "HEAD must not change");
    assert.equal(runGit(ctx.repoDir, ["status", "--porcelain=v1", "--untracked-files=no"]).trim(), "", "working tree must stay clean");
    assert.equal(readJson(path.join(ctx.repoDir, "package.json")).version, PKG_VERSION, "package.json must stay at old version");
    return "rejected >=99 cleanly, HEAD and files untouched";
  });

  // 25. --update rejects when a task is running in the workspace (unless --force); stale running state is ignored
  await runCheck("[25/34] --update rejects running workspace task without changes; ignores stale task; --force bypasses", async () => {
    const ctx = makeTempUpdatePair("case25-running-task");
    const beforeHead = runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim();
    const newHead = bumpSeedRelease(ctx.seedDir, {
      newVersion: NEXT_VERSION,
      changelogEntry: `## [${NEXT_VERSION}] - 2026-12-20\n\n### Added\n- Safe update guard.`,
    });

    const logsDir = path.join(ctx.repoDir, "work", "board", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    // Stale running task (started 2 hours ago, 10 min limit) must NOT block updates.
    writeJson(path.join(logsDir, "T-0008.state.json"), {
      task_id: "T-0008",
      status: "running",
      project: "stale-proj",
      minutes: 10,
      started: new Date(Date.now() - 120 * 60 * 1000).toISOString(),
    });
    // Active running task (started 1 min ago, 20 min limit) MUST block updates.
    writeJson(path.join(logsDir, "T-0009.state.json"), {
      task_id: "T-0009",
      status: "running",
      project: "demo-app",
      minutes: 20,
      started: new Date(Date.now() - 60 * 1000).toISOString(),
    });

    // Without --force -> rejected before merge, HEAD and files untouched.
    const blocked = runUpdate(ctx, { extraArgs: ["--yes", "--no-test"] });
    assert.equal(blocked.status, 1, `expected exit 1 with running task, got ${blocked.status}:\n${blocked.stdout}\n${blocked.stderr}`);
    assert.ok(blocked.stdout.includes("T-0009"), `should list running task T-0009:\n${blocked.stdout}`);
    assert.ok(!blocked.stdout.includes("T-0008"), `should not flag stale task T-0008:\n${blocked.stdout}`);
    assert.match(blocked.stdout, /--force/, `should mention --force override:\n${blocked.stdout}`);
    assert.equal(runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim(), beforeHead, "HEAD must not change when rejected");
    assert.equal(runGit(ctx.repoDir, ["status", "--porcelain=v1", "--untracked-files=no"]).trim(), "", "tracked files must stay clean");

    // With --force -> warns and proceeds to update cleanly.
    const forced = runUpdate(ctx, { extraArgs: ["--yes", "--force", "--no-test"] });
    assert.equal(forced.status, 0, `--force update failed (${forced.status}):\n${forced.stdout}\n${forced.stderr}`);
    assert.match(forced.stdout, /Ignoring 1 running task.*--force.*T-0009/i, `expected --force warning:\n${forced.stdout}`);
    assert.equal(runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim(), newHead, "HEAD should advance under --force");
    return "blocked T-0009 (ignored stale T-0008), --force updated cleanly";
  });

  // 26. --update with changed package-lock.json rejects running bridge process of THIS folder (injectable); allows others & fallback
  await runCheck("[26/34] --update rejects simulated bridge process of this folder when lock changes; ignores other folder & fallback", async () => {
    const ctx = makeTempUpdatePair("case26-bridge-proc", { withLock: true });
    const beforeHead = runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim();
    const newHead = bumpSeedRelease(ctx.seedDir, {
      newVersion: NEXT_VERSION,
      changelogEntry: `## [${NEXT_VERSION}] - 2026-12-20\n\n### Changed\n- Lockfile bump.`,
      extraEdits: (dir) => {
        writeJson(path.join(dir, "package-lock.json"), {
          name: "claude-gemini-mcp-bridge",
          version: NEXT_VERSION,
          lockfileVersion: 3,
          packages: { "": { version: NEXT_VERSION } },
        });
      },
    });

    const thisBridgeScript = path.join(ctx.repoDir, "tools", "bridge.mjs");
    const otherBridgeScript = path.join(ctx.caseDir, "other-bridge", "tools", "bridge.mjs");

    // Subcheck A: bridge running from THIS folder + lock changed -> rejected before merge, HEAD untouched.
    const blocked = runUpdate(ctx, {
      extraArgs: ["--yes", "--no-install", "--no-test"],
      extraEnv: {
        BRIDGE_TEST_PROCESSES: JSON.stringify([
          { pid: 4242, commandLine: `"${process.execPath}" "${thisBridgeScript}" gemini` },
        ]),
      },
    });
    assert.equal(blocked.status, 1, `expected exit 1 when this bridge is running, got ${blocked.status}:\n${blocked.stdout}`);
    assert.match(blocked.stdout, /Quit Claude Desktop completely/i, `expected Claude Desktop quit guidance:\n${blocked.stdout}`);
    assert.ok(blocked.stdout.includes("4242"), `should display matching PID:\n${blocked.stdout}`);
    assert.equal(runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim(), beforeHead, "HEAD must not change when rejected");
    assert.equal(runGit(ctx.repoDir, ["status", "--porcelain=v1", "--untracked-files=no"]).trim(), "", "working tree must stay clean");

    // Subcheck B: bridge running from THIS folder when lock did NOT change -> allowed.
    const ctxNoLock = makeTempUpdatePair("case26-nolock-proc", { withLock: false });
    const noLockNewHead = bumpSeedRelease(ctxNoLock.seedDir, {
      newVersion: NEXT_VERSION,
      changelogEntry: `## [${NEXT_VERSION}] - 2026-12-20\n\n### Changed\n- Docs only.`,
    });
    const allowedNoLock = runUpdate(ctxNoLock, {
      extraArgs: ["--yes", "--no-test"],
      extraEnv: {
        BRIDGE_TEST_PROCESSES: JSON.stringify([
          { pid: 4243, commandLine: `"${process.execPath}" "${path.join(ctxNoLock.repoDir, "tools", "bridge.mjs")}" gemini` },
        ]),
      },
    });
    assert.equal(allowedNoLock.status, 0, `unchanged lockfile should not be blocked:\n${allowedNoLock.stdout}\n${allowedNoLock.stderr}`);
    assert.equal(runGit(ctxNoLock.repoDir, ["rev-parse", "HEAD"]).trim(), noLockNewHead);

    // Subcheck C: process check unavailable -> warns and proceeds as before.
    const ctxFallback = makeTempUpdatePair("case26-proc-fallback", { withLock: true });
    const fallbackHead = bumpSeedRelease(ctxFallback.seedDir, {
      newVersion: NEXT_VERSION,
      changelogEntry: `## [${NEXT_VERSION}] - 2026-12-20\n\n### Changed\n- Lockfile bump.`,
      extraEdits: (dir) => {
        writeJson(path.join(dir, "package-lock.json"), { name: "claude-gemini-mcp-bridge", version: NEXT_VERSION, lockfileVersion: 3 });
      },
    });
    const rFallback = runUpdate(ctxFallback, {
      extraArgs: ["--yes", "--no-install", "--no-test"],
      extraEnv: { BRIDGE_TEST_PROCESSES: "error" },
    });
    assert.equal(rFallback.status, 0, `unavailable process list should warn and continue:\n${rFallback.stdout}\n${rFallback.stderr}`);
    assert.match(rFallback.stdout, /Could not check whether bridge processes.*continuing anyway/i, `missing fallback warning:\n${rFallback.stdout}`);
    assert.equal(runGit(ctxFallback.repoDir, ["rev-parse", "HEAD"]).trim(), fallbackHead);

    // Subcheck D: bridge running from ANOTHER folder -> ignored, update succeeds.
    const allowedOther = runUpdate(ctx, {
      extraArgs: ["--yes", "--no-install", "--no-test"],
      extraEnv: {
        BRIDGE_TEST_PROCESSES: JSON.stringify([
          { pid: 5555, commandLine: `"${process.execPath}" "${otherBridgeScript}" gemini` },
        ]),
      },
    });
    assert.equal(allowedOther.status, 0, `other folder bridge should not block:\n${allowedOther.stdout}\n${allowedOther.stderr}`);
    assert.equal(runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim(), newHead);
    return "this-folder blocked before merge, no-lock/other-folder allowed, unavailable warned & continued";
  });

  // 27. --update rollback when incoming selftest.mjs fails (exits 1): restores previous commit and re-runs npm ci when lock changed
  await runCheck("[27/34] --update rolls back to previous commit (and runs npm ci if lock changed) when selftest fails", async () => {
    // Subcheck A: selftest fails with lockfile changed -> default yes rolls back HEAD + runs npm ci twice (update + rollback)
    const ctx = makeTempUpdatePair("case27-rollback-selftest", { withLock: true });
    const beforeHead = runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim();
    const fakeNpm = makeFakeNpm(ctx.caseDir);
    const npmLog = path.join(ctx.caseDir, "fake-npm.ndjson");

    bumpSeedRelease(ctx.seedDir, {
      newVersion: NEXT_VERSION,
      changelogEntry: `## [${NEXT_VERSION}] - 2026-12-20\n\n### Changed\n- Broken selftest release.`,
      extraEdits: (dir) => {
        writeJson(path.join(dir, "package-lock.json"), {
          name: "claude-gemini-mcp-bridge",
          version: NEXT_VERSION,
          lockfileVersion: 3,
          packages: { "": { version: NEXT_VERSION } },
        });
        fs.writeFileSync(path.join(dir, "tools", "selftest.mjs"), 'console.error("simulated selftest failure"); process.exit(1);\n', "utf8");
      },
    });

    const r = runUpdate(ctx, {
      extraArgs: ["--yes"],
      pathPrepend: fakeNpm.binDir,
      extraEnv: { FAKE_NPM_MODE: "ok", FAKE_NPM_LOG: npmLog },
    });
    assert.equal(r.status, 1, `failed selftest update should exit 1, got ${r.status}:\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /Rolled back tracked files to/i, `missing rollback confirmation:\n${r.stdout}`);
    assert.match(r.stdout, /Previous dependencies restored in node_modules\//i, `missing rollback npm ci confirmation:\n${r.stdout}`);
    assert.equal(runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim(), beforeHead, "HEAD must be restored to previous commit");
    assert.equal(readJson(path.join(ctx.repoDir, "package.json")).version, PKG_VERSION, "package.json must be restored");
    assert.equal(runGit(ctx.repoDir, ["status", "--porcelain=v1", "--untracked-files=no"]).trim(), "", "working tree must be clean after rollback");
    assert.equal(readNdjson(npmLog).length, 2, "fake npm ci should have run for update and again for rollback");

    // Subcheck B: declining rollback interactively leaves new commit and prints manual reset command.
    const ctxDecline = makeTempUpdatePair("case27-rollback-decline");
    const beforeHeadB = runGit(ctxDecline.repoDir, ["rev-parse", "HEAD"]).trim();
    const brokenHeadB = bumpSeedRelease(ctxDecline.seedDir, {
      newVersion: NEXT_VERSION,
      changelogEntry: `## [${NEXT_VERSION}] - 2026-12-20\n\n### Changed\n- Broken selftest.`,
      extraEdits: (dir) => {
        fs.writeFileSync(path.join(dir, "tools", "selftest.mjs"), 'process.exit(1);\n', "utf8");
      },
    });
    const rDecline = runUpdate(ctxDecline, { extraArgs: ["--interactive", "--timeout=0"], input: "y\nn\n" });
    assert.equal(rDecline.status, 1);
    assert.ok(rDecline.stdout.includes(`git reset --hard ${beforeHeadB}`), `should print manual rollback command:\n${rDecline.stdout}`);
    assert.equal(runGit(ctxDecline.repoDir, ["rev-parse", "HEAD"]).trim(), brokenHeadB, "declining rollback should leave new commit");
    return "selftest failure rolled back commit + npm ci; decline printed manual command";
  });

  // Helper to create a tagged local bare remote (v1 = PKG_VERSION, v2 = NEXT_VERSION) and an extracted ZIP-style folder without .git.
  function makeTempZipScenario(caseName, { tagV1 = true } = {}) {
    const ctx = makeTempUpdatePair(caseName);
    // Point package.json's repository.url to the local bare remote so ZIP conversion stays 100% offline.
    const seedPkgPath = path.join(ctx.seedDir, "package.json");
    const seedPkg = readJson(seedPkgPath);
    seedPkg.repository = { type: "git", url: ctx.bareDir };
    writeJson(seedPkgPath, seedPkg);
    runGit(ctx.seedDir, ["add", "package.json"]);
    gitCommit(ctx.seedDir, `Point repository to local bare remote for ${PKG_VERSION}`);
    runGit(ctx.seedDir, ["push", "-q", "origin", "main"]);
    const v1Sha = runGit(ctx.seedDir, ["rev-parse", "HEAD"]).trim();
    if (tagV1) addGitTag(ctx.seedDir, `v${PKG_VERSION}`, `Release ${PKG_VERSION}`);

    // Extract a clean ZIP-like copy of v1 (no .git directory).
    const zipDir = path.join(ctx.caseDir, "zip-install");
    assertUnderTmp("zipDir", zipDir, tmpBase);
    fs.cpSync(ctx.seedDir, zipDir, {
      recursive: true,
      filter: (src) => path.basename(src) !== ".git",
    });
    const zipNm = path.join(zipDir, "node_modules");
    fs.symlinkSync(path.join(ROOT, "node_modules"), zipNm, WIN ? "junction" : "dir");
    linksToUnlink.push(zipNm);

    // Push v2 release to the local bare remote.
    const v2Sha = bumpSeedRelease(ctx.seedDir, {
      newVersion: NEXT_VERSION,
      changelogEntry: `## [${NEXT_VERSION}] - 2026-12-20\n\n### Added\n- Updated from converted ZIP.`,
    });
    addGitTag(ctx.seedDir, `v${NEXT_VERSION}`, `Release ${NEXT_VERSION}`);

    return { ...ctx, repoDir: zipDir, v1Sha, v2Sha };
  }

  // 28. Clean ZIP of v1 from local bare remote with tags -> converts to git repo on main tracking origin/main and updates to v2
  await runCheck("[28/34] clean ZIP install converts to git repo tracking origin/main and updates (--update and setup)", async () => {
    // Subcheck A: --update converts clean v1 ZIP and updates to v2
    const ctx = makeTempZipScenario("case28-zip-clean");
    assert.equal(fs.existsSync(path.join(ctx.repoDir, ".git")), false, "ZIP install must start without .git");

    const r = runUpdate(ctx, { extraArgs: ["--yes"] });
    assert.equal(r.status, 0, `ZIP --update failed (${r.status}):\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /Converted ZIP install into a git repository/i, `missing ZIP conversion message:\n${r.stdout}`);
    assert.match(r.stdout, /All checks passed/i, `expected selftest to pass after ZIP update:\n${r.stdout}`);
    assert.equal(fs.existsSync(path.join(ctx.repoDir, ".git")), true, ".git should exist after conversion");
    assert.equal(runGit(ctx.repoDir, ["symbolic-ref", "--short", "HEAD"]).trim(), "main", "branch must be main");
    assert.equal(runGit(ctx.repoDir, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).trim(), "origin/main", "upstream must be origin/main");
    assert.equal(runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim(), ctx.v2Sha, "HEAD should be updated to v2");
    assert.equal(readJson(path.join(ctx.repoDir, "package.json")).version, NEXT_VERSION);

    // Subcheck B: normal setup.mjs converts a clean v1 ZIP into a git repo anchored at v1 tracking origin/main
    const ctxSetup = makeTempZipScenario("case28-zip-setup");
    assert.equal(fs.existsSync(path.join(ctxSetup.repoDir, ".git")), false);
    const rSetup = runSetup(ctxSetup, { extraArgs: ["--yes", "--no-desktop"] });
    assert.equal(rSetup.status, 0, `setup.mjs ZIP conversion failed (${rSetup.status}):\n${rSetup.stdout}\n${rSetup.stderr}`);
    assert.match(rSetup.stdout, /Converted ZIP install into a git repository/i, `missing setup ZIP conversion confirmation:\n${rSetup.stdout}`);
    assert.equal(runGit(ctxSetup.repoDir, ["symbolic-ref", "--short", "HEAD"]).trim(), "main");
    assert.equal(runGit(ctxSetup.repoDir, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).trim(), "origin/main");
    assert.equal(runGit(ctxSetup.repoDir, ["rev-parse", "HEAD"]).trim(), ctxSetup.v1Sha, "normal setup should anchor at installed v1 tag");
    return "ZIP converted & updated v1→v2; normal setup anchored v1 on main tracking origin/main";
  });

  // 29. Dirty ZIP (modified file) or missing release tag -> aborts, removes newly created .git, prints manual ZIP instructions
  await runCheck("[29/34] dirty ZIP (and missing tag) aborts without leaving new .git and prints manual instructions", async () => {
    // Subcheck A: one modified tracked file -> aborts, removes temporary .git, keeps local edit intact
    const ctxDirty = makeTempZipScenario("case29-zip-dirty");
    const readmePath = path.join(ctxDirty.repoDir, "README.md");
    const edited = fs.readFileSync(readmePath, "utf8") + "\n<!-- local zip edit -->\n";
    fs.writeFileSync(readmePath, edited, "utf8");

    const rDirty = runUpdate(ctxDirty, { extraArgs: ["--yes"] });
    assert.equal(rDirty.status, 1, `dirty ZIP --update must fail, got ${rDirty.status}:\n${rDirty.stdout}`);
    assert.match(rDirty.stdout, /differ from release tag/i, `expected dirty ZIP message:\n${rDirty.stdout}`);
    assert.match(rDirty.stdout, /To update a ZIP install manually/i, `expected manual ZIP instructions:\n${rDirty.stdout}`);
    assert.equal(fs.existsSync(path.join(ctxDirty.repoDir, ".git")), false, "newly created .git must be removed on abort");
    assert.equal(fs.readFileSync(readmePath, "utf8"), edited, "user's modified file must remain untouched");

    // Subcheck B: release tag v<version> missing on remote -> aborts, removes temporary .git, prints manual instructions
    const ctxNoTag = makeTempZipScenario("case29-zip-notag", { tagV1: false });
    const rNoTag = runUpdate(ctxNoTag, { extraArgs: ["--yes"] });
    assert.equal(rNoTag.status, 1, `missing-tag ZIP --update must fail, got ${rNoTag.status}:\n${rNoTag.stdout}`);
    assert.match(rNoTag.stdout, /was not found on origin/i, `expected missing tag message:\n${rNoTag.stdout}`);
    assert.match(rNoTag.stdout, /To update a ZIP install manually/i, `expected manual ZIP instructions:\n${rNoTag.stdout}`);
    assert.equal(fs.existsSync(path.join(ctxNoTag.repoDir, ".git")), false, "newly created .git must be removed when tag is missing");
    return "both dirty ZIP and missing-tag ZIP aborted cleanly with no .git left behind";
  });

  // 30. MCP server startup instructions: closing protocol always present by default, combined with update prompt when cached, disableable via BRIDGE_CLOSING_PROTOCOL=0
  await runCheck("[30/34] bridge.mjs gemini MCP instructions: closing protocol + cached update notice + env toggles", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");

    const connectAndReadInstructions = async (ctx, extraEnv = {}) => {
      const workDir = path.join(ctx.caseDir, "work");
      fs.mkdirSync(path.join(workDir, "board", "logs"), { recursive: true });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [path.join(ctx.repoDir, "tools", "bridge.mjs"), "gemini"],
        env: buildSafeEnv({
          HOME: ctx.fakeHome,
          USERPROFILE: ctx.fakeHome,
          BRIDGE_WORK_DIR: workDir,
          BRIDGE_DEPTH: "0",
          BRIDGE_LIVE_VIEW: "0",
          AGY_PATH: ctx.fakeAgy,
          CLAUDE_PATH: ctx.fakeClaude,
          ...extraEnv,
        }),
        stderr: "pipe",
      });
      const client = new Client({ name: "setup-test-instructions", version: "1.0.0" });
      try {
        await client.connect(transport);
        return client.getInstructions();
      } finally {
        await client.close().catch(() => {});
      }
    };

    const writeCache = (ctx, entry) => {
      const realRoot = fs.realpathSync.native(ctx.repoDir);
      const key = WIN ? realRoot.toLowerCase() : realRoot;
      writeJson(cacheFilePath(ctx.fakeHome), { entries: { [key]: entry } });
    };

    const assertClosingProtocol = (inst, label) => {
      assert.ok(typeof inst === "string" && inst.length > 0, `${label}: expected non-empty instructions, got: ${inst}`);
      assert.match(inst, /Closing protocol/i, `${label}: missing Closing protocol header:\n${inst}`);
      assert.match(inst, /1\.\s*Usage:/i, `${label}: missing Usage step:\n${inst}`);
      assert.match(inst, /2\.\s*Suggestions:/i, `${label}: missing Suggestions step:\n${inst}`);
      assert.match(inst, /SUGGESTIONS\.md/, `${label}: missing SUGGESTIONS.md rule:\n${inst}`);
    };

    // Subcheck A: cached newer version -> instructions include BOTH closing protocol and update prompt
    const ctxNewer = makeTempUpdatePair("case30-inst-newer");
    writeCache(ctxNewer, {
      checkedAt: new Date().toISOString(),
      current: PKG_VERSION,
      latest: NEXT_VERSION,
      newer: true,
      source: "git",
    });
    const instNewer = await connectAndReadInstructions(ctxNewer);
    const expectedUpdate = formatUpdateInstructions({ current: PKG_VERSION, latest: NEXT_VERSION, newer: true }, ctxNewer.repoDir);
    assertClosingProtocol(instNewer, "newer cache");
    assert.ok(instNewer.includes(expectedUpdate), `newer cache must include update instructions:\n${instNewer}`);
    assert.ok(instNewer.includes(`${PKG_VERSION} → ${NEXT_VERSION}`), `missing version transition in instructions:\n${instNewer}`);
    assert.ok(instNewer.includes("setup.mjs") && instNewer.includes("--update"), `missing update command in instructions:\n${instNewer}`);
    assert.match(instNewer, /ask the user/i, `should instruct Claude to ask the user:\n${instNewer}`);
    assert.match(instNewer, /quit and reopen Claude Desktop/i, `should mention quitting & reopening Claude Desktop:\n${instNewer}`);

    // Subcheck B: BRIDGE_CLOSING_PROTOCOL=0 with cached newer version -> update prompt ONLY (no closing protocol)
    const instUpdateOnly = await connectAndReadInstructions(ctxNewer, { BRIDGE_CLOSING_PROTOCOL: "0" });
    assert.equal(instUpdateOnly, expectedUpdate, `BRIDGE_CLOSING_PROTOCOL=0 with newer cache must emit only update instructions`);
    assert.doesNotMatch(instUpdateOnly ?? "", /Closing protocol/i);

    // Subcheck C: BRIDGE_UPDATE_CHECK=0 -> closing protocol ONLY (no update notice); both 0 -> undefined
    const instNoUpdate = await connectAndReadInstructions(ctxNewer, { BRIDGE_UPDATE_CHECK: "0" });
    assertClosingProtocol(instNoUpdate, "BRIDGE_UPDATE_CHECK=0");
    assert.ok(!instNoUpdate.includes(`${PKG_VERSION} → ${NEXT_VERSION}`), `BRIDGE_UPDATE_CHECK=0 must omit update notice:\n${instNoUpdate}`);
    const instBothOff = await connectAndReadInstructions(ctxNewer, { BRIDGE_UPDATE_CHECK: "0", BRIDGE_CLOSING_PROTOCOL: "0" });
    assert.equal(instBothOff, undefined, `both disabled must omit instructions, got: ${instBothOff}`);

    // Subcheck D: no cache -> closing protocol only; with BRIDGE_CLOSING_PROTOCOL=0 -> undefined
    const ctxEmpty = makeTempUpdatePair("case30-inst-nocache");
    const instEmpty = await connectAndReadInstructions(ctxEmpty);
    assertClosingProtocol(instEmpty, "no cache");
    assert.doesNotMatch(instEmpty, /setup\.mjs.*--update/i, `no cache must not include update notice:\n${instEmpty}`);
    const instEmptyOff = await connectAndReadInstructions(ctxEmpty, { BRIDGE_CLOSING_PROTOCOL: "0" });
    assert.equal(instEmptyOff, undefined, `without cache and BRIDGE_CLOSING_PROTOCOL=0, instructions must be undefined, got: ${instEmptyOff}`);

    // Subcheck E: cached up-to-date version (latest === current) -> closing protocol only; with BRIDGE_CLOSING_PROTOCOL=0 -> undefined
    const ctxSame = makeTempUpdatePair("case30-inst-same");
    writeCache(ctxSame, {
      checkedAt: new Date().toISOString(),
      current: PKG_VERSION,
      latest: PKG_VERSION,
      newer: false,
      source: "git",
    });
    const instSame = await connectAndReadInstructions(ctxSame);
    assertClosingProtocol(instSame, "up-to-date cache");
    assert.doesNotMatch(instSame, /setup\.mjs.*--update/i, `up-to-date cache must not include update notice:\n${instSame}`);
    const instSameOff = await connectAndReadInstructions(ctxSame, { BRIDGE_CLOSING_PROTOCOL: "0" });
    assert.equal(instSameOff, undefined, `with up-to-date cache and BRIDGE_CLOSING_PROTOCOL=0, instructions must be undefined, got: ${instSameOff}`);
    return `closing protocol + newer (${PKG_VERSION} → ${NEXT_VERSION}), update-only, protocol-only, and both-off verified`;
  });

  // 31. --update rewrites ~/.claude-gemini-bridge/update-check.json on success & up-to-date, leaves it untouched on failure/rollback
  await runCheck("[31/34] --update updates version cache on success & up-to-date, leaves it untouched on failure/rollback", async () => {
    const cacheKeyFor = (dir) => {
      const real = fs.realpathSync.native(dir);
      return WIN ? real.toLowerCase() : real;
    };

    // Subcheck A: successful update rewrites this folder's cache entry (current = latest = NEXT_VERSION, newer = false) and keeps other entries
    const ctxOk = makeTempUpdatePair("case31-cache-ok");
    bumpSeedRelease(ctxOk.seedDir, {
      newVersion: NEXT_VERSION,
      changelogEntry: `## [${NEXT_VERSION}] - 2026-12-20\n\n### Changed\n- Cache refresh after update.`,
    });
    const okCacheFile = cacheFilePath(ctxOk.fakeHome);
    const okKey = cacheKeyFor(ctxOk.repoDir);
    const otherEntry = {
      checkedAt: "2026-01-01T00:00:00.000Z",
      current: "1.0.0",
      latest: "2.0.0",
      newer: true,
      source: "git",
    };
    writeJson(okCacheFile, {
      entries: {
        [okKey]: {
          checkedAt: "2026-01-02T00:00:00.000Z",
          current: PKG_VERSION,
          latest: NEXT_VERSION,
          newer: true,
          source: "git",
        },
        "/other/bridge/install": otherEntry,
      },
    });
    const rOk = runUpdate(ctxOk, { extraArgs: ["--yes"], extraEnv: { BRIDGE_UPDATE_CHECK: "1" } });
    assert.equal(rOk.status, 0, `expected --update success, got ${rOk.status}:\n${rOk.stdout}\n${rOk.stderr}`);
    assert.match(rOk.stdout, /All checks passed/i, `expected selftest to pass:\n${rOk.stdout}`);
    const afterOk = readJson(okCacheFile);
    assert.equal(afterOk.entries[okKey]?.current, NEXT_VERSION, "cache current should be updated to new version");
    assert.equal(afterOk.entries[okKey]?.latest, NEXT_VERSION, "cache latest should be updated to new version");
    assert.equal(afterOk.entries[okKey]?.newer, false, "cache newer must be false after update");
    assert.notEqual(afterOk.entries[okKey]?.checkedAt, "2026-01-02T00:00:00.000Z", "checkedAt should be refreshed");
    assert.deepEqual(afterOk.entries["/other/bridge/install"], otherEntry, "other folder cache entry must stay intact");
    await withEnv({ HOME: ctxOk.fakeHome, USERPROFILE: ctxOk.fakeHome, BRIDGE_UPDATE_CHECK: "1" }, () => {
      const readBack = readCachedUpdate({ root: ctxOk.repoDir, homeDir: ctxOk.fakeHome });
      assert.equal(readBack?.current, NEXT_VERSION);
      assert.equal(readBack?.latest, NEXT_VERSION);
      assert.equal(readBack?.newer, false);
    });

    // Subcheck B: already up to date still refreshes stale cache entry to newer: false
    writeJson(okCacheFile, {
      entries: {
        [okKey]: {
          checkedAt: "2026-01-03T00:00:00.000Z",
          current: PKG_VERSION,
          latest: "9.9.9",
          newer: true,
          source: "git",
        },
      },
    });
    const rAlready = runUpdate(ctxOk, { extraArgs: ["--yes"], extraEnv: { BRIDGE_UPDATE_CHECK: "1" } });
    assert.equal(rAlready.status, 0, `expected already-up-to-date exit 0, got ${rAlready.status}:\n${rAlready.stdout}`);
    assert.match(rAlready.stdout, /Already up to date/i);
    const afterAlready = readJson(okCacheFile);
    assert.equal(afterAlready.entries[okKey]?.current, NEXT_VERSION);
    assert.equal(afterAlready.entries[okKey]?.latest, NEXT_VERSION);
    assert.equal(afterAlready.entries[okKey]?.newer, false);

    // Subcheck C: selftest failure with rollback must NOT touch the cache
    const ctxFail = makeTempUpdatePair("case31-cache-rollback");
    bumpSeedRelease(ctxFail.seedDir, {
      newVersion: NEXT_VERSION,
      changelogEntry: `## [${NEXT_VERSION}] - 2026-12-20\n\n### Changed\n- Broken selftest.`,
      extraEdits: (dir) => {
        fs.writeFileSync(path.join(dir, "tools", "selftest.mjs"), 'console.error("forced fail"); process.exit(1);\n', "utf8");
      },
    });
    const failCacheFile = cacheFilePath(ctxFail.fakeHome);
    const failKey = cacheKeyFor(ctxFail.repoDir);
    const initialFailEntry = {
      checkedAt: "2026-01-04T00:00:00.000Z",
      current: PKG_VERSION,
      latest: NEXT_VERSION,
      newer: true,
      source: "git",
    };
    writeJson(failCacheFile, { entries: { [failKey]: initialFailEntry } });
    const failCacheBefore = fs.readFileSync(failCacheFile, "utf8");
    const rFail = runUpdate(ctxFail, { extraArgs: ["--yes"], extraEnv: { BRIDGE_UPDATE_CHECK: "1" } });
    assert.equal(rFail.status, 1, `expected exit 1 on failed selftest, got ${rFail.status}:\n${rFail.stdout}`);
    assert.match(rFail.stdout, /Rolled back tracked files to/i);
    assert.equal(fs.readFileSync(failCacheFile, "utf8"), failCacheBefore, "cache must remain unchanged after failed update/rollback");

    // Subcheck D: markUpdateCacheUpToDate respects BRIDGE_UPDATE_CHECK=0
    const offCache = path.join(ctxFail.caseDir, "off-cache.json");
    await withEnv({ BRIDGE_UPDATE_CHECK: "0" }, () => {
      const resOff = markUpdateCacheUpToDate({ root: ctxFail.repoDir, cacheFile: offCache });
      assert.equal(resOff, null);
      assert.equal(fs.existsSync(offCache), false, "BRIDGE_UPDATE_CHECK=0 must not write cache");
    });
    return `updated & already-up-to-date set ${NEXT_VERSION} (newer=false); rollback left cache byte-identical`;
  });

  // 32. Real process detection (no BRIDGE_TEST_PROCESSES): detects real node bridge process for its folder only, then gone after kill
  await runCheck("[32/34] findRunningBridgeProcesses (real OS query): detects spawned node bridge in its folder only, clears after kill", async () => {
    const caseDir = path.join(tmpBase, "case32-real-proc");
    const dirA = path.join(caseDir, "bridge-a");
    const dirB = path.join(caseDir, "bridge-b");
    const scriptA = path.join(dirA, "tools", "bridge.mjs");
    const scriptB = path.join(dirB, "tools", "bridge.mjs");
    assertUnderTmp("dirA", dirA, tmpBase);
    assertUnderTmp("dirB", dirB, tmpBase);

    fs.mkdirSync(path.dirname(scriptA), { recursive: true });
    fs.mkdirSync(path.dirname(scriptB), { recursive: true });
    const dummyBody = 'const t = setInterval(() => {}, 1000);\nprocess.stdout.write("READY\\n");\n';
    fs.writeFileSync(scriptA, dummyBody, "utf8");
    fs.writeFileSync(scriptB, dummyBody, "utf8");

    const child = spawn(process.execPath, [scriptA, "gemini"], {
      cwd: dirA,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    assert.ok(child.pid, "expected spawned dummy bridge process to have a PID");

    const closePromise = new Promise((resolve) => {
      child.once("close", (code, signal) => resolve({ code, signal }));
    });

    const killAndWait = async () => {
      if (child.exitCode === null && child.signalCode === null) {
        if (WIN && child.pid) {
          spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
        } else {
          try {
            child.kill("SIGTERM");
          } catch {}
        }
        const closed = await Promise.race([
          closePromise.then(() => true),
          new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
        ]);
        if (!closed && child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {}
          await Promise.race([closePromise, new Promise((resolve) => setTimeout(resolve, 2000))]);
        }
      } else {
        await closePromise;
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    try {
      // Wait until the child prints READY so its command line is fully visible to CIM/ps.
      await new Promise((resolve, reject) => {
        let out = "";
        let err = "";
        const timer = setTimeout(() => reject(new Error(`dummy bridge did not become ready (stdout=${out}, stderr=${err})`)), 10000);
        child.stdout.on("data", (d) => {
          out += d.toString("utf8");
          if (out.includes("READY")) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.stderr.on("data", (d) => {
          err += d.toString("utf8");
        });
        child.once("error", (e) => {
          clearTimeout(timer);
          reject(e);
        });
        child.once("close", (code) => {
          clearTimeout(timer);
          if (!out.includes("READY")) reject(new Error(`dummy bridge exited early with code ${code}: ${err}`));
        });
      });

      const result = await withEnv({ BRIDGE_TEST_PROCESSES: undefined }, async () => {
        const resA = findRunningBridgeProcesses(dirA);
        if (!resA.ok) {
          return { skipped: resA.reason };
        }
        assert.ok(
          resA.processes.some((p) => p.pid === child.pid),
          `expected real process list for ${dirA} to include PID ${child.pid}, got: ${JSON.stringify(resA.processes)}`
        );

        const resB = findRunningBridgeProcesses(dirB);
        assert.equal(resB.ok, true, `process list for other folder failed: ${resB.reason}`);
        assert.equal(
          resB.processes.some((p) => p.pid === child.pid),
          false,
          `other folder ${dirB} must not match PID ${child.pid}: ${JSON.stringify(resB.processes)}`
        );
        assert.equal(resB.processes.length, 0, `expected 0 matches for ${dirB}, got: ${JSON.stringify(resB.processes)}`);

        await killAndWait();

        const resAfter = findRunningBridgeProcesses(dirA);
        assert.equal(resAfter.ok, true, `process list after kill failed: ${resAfter.reason}`);
        assert.equal(
          resAfter.processes.some((p) => p.pid === child.pid),
          false,
          `killed PID ${child.pid} must no longer appear in ${dirA}: ${JSON.stringify(resAfter.processes)}`
        );
        assert.equal(resAfter.processes.length, 0, `expected 0 matches after kill, got: ${JSON.stringify(resAfter.processes)}`);
        return `found PID ${child.pid} in bridge-a (${WIN ? "CIM" : "ps"}), 0 in bridge-b, 0 after kill`;
      });
      return result;
    } finally {
      await killAndWait();
    }
  });

  // 33. AGY_MODEL defaults to gemini-4-neon-high on fresh --yes (including Desktop), preserves custom AGY_MODEL, and "-" clears it
  await runCheck("[33/34] AGY_MODEL default on fresh --yes (mcp-servers + snippet + Desktop), custom preserved, '-' clears", async () => {
    const ctx = makeTempRepo("case33-agy-model-default", { withGit: true });
    // Ensure Claude Desktop's config folder exists so setup.mjs writes claude_desktop_config.json too.
    fs.mkdirSync(path.dirname(ctx.desktopFile), { recursive: true });

    const rFresh = runSetup(ctx);
    assert.equal(rFresh.status, 0, `fresh setup --yes exited ${rFresh.status}:\n${rFresh.stdout}\n${rFresh.stderr}`);
    assert.match(rFresh.stdout, /AGY_MODEL:.*reasoning effort per task/i, `missing AGY_MODEL info hint:\n${rFresh.stdout}`);

    const mcpFile = path.join(ctx.repoDir, "config", "mcp-servers.json");
    const snippetFile = path.join(ctx.repoDir, "config", "claude-desktop.snippet.json");
    assert.equal(readJson(mcpFile).mcpServers.gemini.env.AGY_MODEL, "gemini-4-neon-high", "mcp-servers.json missing default AGY_MODEL");
    assert.equal(readJson(snippetFile).mcpServers.gemini.env.AGY_MODEL, "gemini-4-neon-high", "snippet missing default AGY_MODEL");
    assert.equal(readJson(ctx.desktopFile).mcpServers.gemini.env.AGY_MODEL, "gemini-4-neon-high", "Claude Desktop config missing default AGY_MODEL");

    // Replace AGY_MODEL with another model and confirm --yes preserves it untouched.
    const customMcp = readJson(mcpFile);
    customMcp.mcpServers.gemini.env.AGY_MODEL = "gemini-4-carbon-medium";
    writeJson(mcpFile, customMcp);
    const beforeCustom = fs.readFileSync(mcpFile, "utf8");

    const rKeep = runSetup(ctx, { extraArgs: ["--yes", "--no-desktop"] });
    assert.equal(rKeep.status, 0, `setup --yes with custom AGY_MODEL exited ${rKeep.status}:\n${rKeep.stdout}\n${rKeep.stderr}`);
    assert.equal(readJson(mcpFile).mcpServers.gemini.env.AGY_MODEL, "gemini-4-carbon-medium", "custom AGY_MODEL must be preserved on --yes");
    assert.equal(fs.readFileSync(mcpFile, "utf8"), beforeCustom, "mcp-servers.json should stay byte-identical on --yes");

    // Interactive edit: Enter keeps custom AGY_MODEL; "-" clears it to agy's default.
    const answersKeepCustom = [
      "y", // Continue anyway without agy
      "n", // Keep the current configuration?
      "", // AGY_MODE
      "25", // AGY_MINUTES (force a diff so file is rewritten)
      "", // AGY_MODEL -> Enter keeps gemini-4-carbon-medium
      "", // AGY_SKIP_PERMISSIONS
      "", // projectsRoot
      "", // Workspace folder
      "", // Worktrees folder
      "y", // Save these changes?
    ].join("\n") + "\n";
    const rEditKeep = runSetup(ctx, { extraArgs: ["--interactive", "--timeout=0", "--no-desktop"], input: answersKeepCustom });
    assert.equal(rEditKeep.status, 0, `interactive keep exited ${rEditKeep.status}:\n${rEditKeep.stdout}\n${rEditKeep.stderr}`);
    assert.equal(readJson(mcpFile).mcpServers.gemini.env.AGY_MODEL, "gemini-4-carbon-medium", "Enter must keep existing custom AGY_MODEL");

    const answersClear = [
      "y", // Continue anyway without agy
      "n", // Keep the current configuration?
      "", // AGY_MODE
      "", // AGY_MINUTES
      "-", // AGY_MODEL -> "-" clears to agy's default
      "", // AGY_SKIP_PERMISSIONS
      "", // projectsRoot
      "", // Workspace folder
      "", // Worktrees folder
      "y", // Save these changes?
    ].join("\n") + "\n";
    const rClear = runSetup(ctx, { extraArgs: ["--interactive", "--timeout=0", "--no-desktop"], input: answersClear });
    assert.equal(rClear.status, 0, `interactive clear exited ${rClear.status}:\n${rClear.stdout}\n${rClear.stderr}`);
    assert.equal(readJson(mcpFile).mcpServers.gemini.env.AGY_MODEL, undefined, '"-" must leave AGY_MODEL unset (agy default)');
    assert.equal(readJson(snippetFile).mcpServers.gemini.env.AGY_MODEL, undefined, '"-" must leave AGY_MODEL unset in snippet');
    return "fresh=gemini-4-neon-high (mcp-servers+snippet+Desktop), custom kept, '-' clears";
  });

  // 34. Real ~/.claude-gemini-bridge/update-check.json was never created or modified
  await runCheck("[34/34] real ~/.claude-gemini-bridge/update-check.json untouched by test suite", async () => {
    const existsNow = fs.existsSync(REAL_UPDATE_CACHE);
    assert.equal(existsNow, REAL_UPDATE_CACHE_BEFORE.exists, "real update-check.json existence changed");
    if (existsNow) {
      assert.equal(
        fs.readFileSync(REAL_UPDATE_CACHE, "utf8"),
        REAL_UPDATE_CACHE_BEFORE.content,
        "real update-check.json content was modified"
      );
    }
    return REAL_UPDATE_CACHE_BEFORE.exists ? "pre-existing real cache byte-identical" : "real cache never created";
  });
} finally {
  await cleanup();
}

console.log(failures ? `\n    ${failures} setup check(s) failed.` : "\n    All setup checks passed.");
process.exit(failures ? 1 : 0);
