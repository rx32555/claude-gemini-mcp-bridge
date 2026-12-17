#!/usr/bin/env node
// Isolated tests for setup.mjs (no network, no real agy/claude, never touches real %APPDATA% or this repo's config/).
// Runs entirely in a temporary folder under os.tmpdir() and cleans up afterward.
//
//   node tools/setup-test.mjs    (also: npm run test:setup, or npm test)

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WIN = process.platform === "win32";
const MAC = process.platform === "darwin";
const TMP_ROOT = fs.realpathSync.native(os.tmpdir());
const REAL_APPDATA = process.env.APPDATA ? path.resolve(process.env.APPDATA) : null;
const REAL_LOCALAPPDATA = process.env.LOCALAPPDATA ? path.resolve(process.env.LOCALAPPDATA) : null;
const REAL_HOME = path.resolve(os.homedir());

let failures = 0;
const good = (t) => console.log(`    \x1b[32m✓\x1b[0m ${t}`);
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

const tmpBase = fs.realpathSync.native(fs.mkdtempSync(path.join(TMP_ROOT, "bridge-setup-test-")));
assertUnderTmp("tmpBase", tmpBase, TMP_ROOT);
const linksToUnlink = [];

function makeTempRepo(caseName, { withGit = false } = {}) {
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
  fs.copyFileSync(path.join(ROOT, "package.json"), path.join(repoDir, "package.json"));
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

function runSetup(ctx, { extraArgs = [], input = undefined } = {}) {
  const setupScript = path.join(ctx.repoDir, "setup.mjs");
  assertUnderTmp("setupScript", setupScript, tmpBase);
  assertUnderTmp("APPDATA", ctx.fakeAppData, tmpBase);
  assertUnderTmp("LOCALAPPDATA", ctx.fakeLocalAppData, tmpBase);
  assertUnderTmp("HOME", ctx.fakeHome, tmpBase);
  assertUnderTmp("desktopFile", ctx.desktopFile, tmpBase);
  if (fs.existsSync(ctx.fakeAgy) || fs.existsSync(ctx.fakeClaude)) {
    throw new Error("Safety abort: AGY_PATH/CLAUDE_PATH unexpectedly exist");
  }

  const env = {
    ...process.env,
    PATH: sanitizePath(process.env.PATH),
    APPDATA: ctx.fakeAppData,
    LOCALAPPDATA: ctx.fakeLocalAppData,
    HOME: ctx.fakeHome,
    USERPROFILE: ctx.fakeHome,
    AGY_PATH: ctx.fakeAgy,
    CLAUDE_PATH: ctx.fakeClaude,
    BRIDGE_DEPTH: "0",
  };
  const args = [
    setupScript,
    ...(extraArgs.length ? extraArgs : ["--yes"]),
    "--no-tools",
    "--no-install",
    "--no-claude-code",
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

function runUpdate(ctx, { extraArgs = ["--yes"], input = undefined } = {}) {
  const setupScript = path.join(ctx.repoDir, "setup.mjs");
  assertUnderTmp("setupScript", setupScript, tmpBase);
  assertUnderTmp("APPDATA", ctx.fakeAppData, tmpBase);
  assertUnderTmp("LOCALAPPDATA", ctx.fakeLocalAppData, tmpBase);
  assertUnderTmp("HOME", ctx.fakeHome, tmpBase);

  const env = {
    ...process.env,
    PATH: sanitizePath(process.env.PATH),
    APPDATA: ctx.fakeAppData,
    LOCALAPPDATA: ctx.fakeLocalAppData,
    HOME: ctx.fakeHome,
    USERPROFILE: ctx.fakeHome,
    AGY_PATH: ctx.fakeAgy,
    CLAUDE_PATH: ctx.fakeClaude,
    BRIDGE_DEPTH: "0",
  };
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
    good(detail ? `${label} (${detail})` : label);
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
  await runCheck("[1/14] fresh install (no prior config) writes expected config files and shows version", async () => {
    const ctx = makeTempRepo("case1-fresh");
    const r = runSetup(ctx);
    assert.equal(r.status, 0, `setup.mjs exited ${r.status}:\n${r.stdout}\n${r.stderr}`);
    assert.ok(r.stdout.includes(`v${PKG_VERSION}`), `setup header should include v${PKG_VERSION}:\n${r.stdout}`);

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
    assert.deepEqual(mcp.mcpServers.gemini.env, { AGY_MODE: "accept-edits", AGY_MINUTES: "20" });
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
  await runCheck("[2/14] existing non-default config with --yes leaves every file unchanged (no .bak)", async () => {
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
  await runCheck("[3/14] Claude Desktop with bridge as 'myboard' & 'gemini' via linked path adds no duplicates", async () => {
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
          env: { AGY_MODE: "accept-edits", AGY_MINUTES: "20" },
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
  await runCheck("[4/14] foreign 'gemini' server in Claude Desktop registers bridge as 'gemini-bridge'", async () => {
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
  await runCheck("[5/14] interactive edit preserves unknown vars, guards workspace switch, writes .bak, updates Desktop in place", async () => {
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
  await runCheck("[6/14] bridge.mjs startup stderr and empty gemini_status show version from package.json", async () => {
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
        BRIDGE_WORK_DIR: emptyWork,
        BRIDGE_DEPTH: "0",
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
  await runCheck("[7/14] --update reports up to date without changes when remote has no new commits", async () => {
    const ctx = makeTempUpdatePair("case7-uptodate");
    const beforeHead = runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim();

    const r = runUpdate(ctx);
    assert.equal(r.status, 0, `setup.mjs --update exited ${r.status}:\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /up to date/i, `expected "up to date" message:\n${r.stdout}`);
    assert.equal(runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim(), beforeHead, "HEAD must not change");
    return `up to date at v${PKG_VERSION}, HEAD unchanged`;
  });

  // 8. --update shows new version & CHANGELOG section, respects cancel, then fast-forwards and runs selftest
  await runCheck("[8/14] --update previews new version + CHANGELOG, fast-forwards, runs selftest, reminds restart", async () => {
    const ctx = makeTempUpdatePair("case8-advance");
    const beforeHead = runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim();
    const newHead = bumpSeedRelease(ctx.seedDir, {
      newVersion: "1.2.0",
      changelogEntry: [
        "## [1.2.0] - 2026-12-20",
        "",
        "### Added",
        "- Sample shiny feature for update test.",
      ].join("\n"),
    });

    // First decline interactively: HEAD and package.json must stay at old version.
    const cancel = runUpdate(ctx, { extraArgs: ["--interactive", "--timeout=0"], input: "n\n" });
    assert.equal(cancel.status, 0, `cancelled update exited ${cancel.status}:\n${cancel.stdout}\n${cancel.stderr}`);
    assert.ok(cancel.stdout.includes(`${PKG_VERSION} → 1.2.0`), `missing version transition:\n${cancel.stdout}`);
    assert.ok(cancel.stdout.includes("Sample shiny feature for update test."), `missing new changelog entry:\n${cancel.stdout}`);
    assert.ok(!cancel.stdout.includes(`## [${PKG_VERSION}]`), `should not show already-installed version section:\n${cancel.stdout}`);
    assert.equal(runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim(), beforeHead, "declined update must not advance HEAD");

    // Now accept with --yes (without --no-test so selftest.mjs actually runs).
    const r = runUpdate(ctx, { extraArgs: ["--yes"] });
    assert.equal(r.status, 0, `setup.mjs --update exited ${r.status}:\n${r.stdout}\n${r.stderr}`);
    assert.ok(r.stdout.includes(`${PKG_VERSION} → 1.2.0`), `missing version transition:\n${r.stdout}`);
    assert.ok(r.stdout.includes("Sample shiny feature for update test."), `missing new changelog entry:\n${r.stdout}`);
    assert.match(r.stdout, /All checks passed/i, `expected selftest.mjs to run and pass:\n${r.stdout}`);
    assert.match(r.stdout, /Quit Claude Desktop completely/i, `expected Claude Desktop restart reminder:\n${r.stdout}`);
    assert.equal(runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim(), newHead, "HEAD should match remote");
    assert.equal(readJson(path.join(ctx.repoDir, "package.json")).version, "1.2.0", "package.json should be updated to 1.2.0");
    return `${PKG_VERSION} → 1.2.0, changelog shown, selftest passed`;
  });

  // 9. --update preserves config/mcp-servers.json and config/projects.json and warns on external BRIDGE_WORK_DIR
  await runCheck("[9/14] --update leaves config intact and warns external BRIDGE_WORK_DIR when PROTOCOL/templates change", async () => {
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
      newVersion: "1.2.0",
      changelogEntry: "## [1.2.0] - 2026-12-20\n\n### Changed\n- Updated protocol and task template.",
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
  await runCheck("[10/14] --update rejects uncommitted changes in tracked files without touching anything", async () => {
    const ctx = makeTempUpdatePair("case10-dirty");
    const beforeHead = runGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim();
    bumpSeedRelease(ctx.seedDir, {
      newVersion: "1.2.0",
      changelogEntry: "## [1.2.0] - 2026-12-20\n\n### Added\n- Remote change.",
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
  await runCheck("[11/14] --update rejects diverged branches without touching anything", async () => {
    const ctx = makeTempUpdatePair("case11-diverged");
    bumpSeedRelease(ctx.seedDir, {
      newVersion: "1.2.0",
      changelogEntry: "## [1.2.0] - 2026-12-20\n\n### Added\n- Remote commit.",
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
  await runCheck("[12/14] --update without git (and git init without origin) prints ZIP update guidance", async () => {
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
  await runCheck("[13/14] --update announces npm ci when package-lock.json changes (--no-install skips real install)", async () => {
    const ctx = makeTempUpdatePair("case13-lockfile", { withLock: true });
    const newHead = bumpSeedRelease(ctx.seedDir, {
      newVersion: "1.2.0",
      changelogEntry: "## [1.2.0] - 2026-12-20\n\n### Changed\n- Bumped dependency lockfile.",
      extraEdits: (dir) => {
        writeJson(path.join(dir, "package-lock.json"), {
          name: "claude-gemini-mcp-bridge",
          version: "1.2.0",
          lockfileVersion: 3,
          packages: { "": { version: "1.2.0" } },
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
  await runCheck("[14/14] BRIDGE_WORKTREES_DIR offered interactively and preserved with --yes and re-runs", async () => {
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
} finally {
  await cleanup();
}

console.log(failures ? `\n    ${failures} setup check(s) failed.` : "\n    All setup checks passed.");
process.exit(failures ? 1 : 0);
