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
}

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
  await runCheck("[1/5] fresh install (no prior config) writes expected config files", async () => {
    const ctx = makeTempRepo("case1-fresh");
    const r = runSetup(ctx);
    assert.equal(r.status, 0, `setup.mjs exited ${r.status}:\n${r.stdout}\n${r.stderr}`);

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
  await runCheck("[2/5] existing non-default config with --yes leaves every file unchanged (no .bak)", async () => {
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
  await runCheck("[3/5] Claude Desktop with bridge as 'myboard' & 'gemini' via linked path adds no duplicates", async () => {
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
  await runCheck("[4/5] foreign 'gemini' server in Claude Desktop registers bridge as 'gemini-bridge'", async () => {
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
  await runCheck("[5/5] interactive edit preserves unknown vars, guards workspace switch, writes .bak, updates Desktop in place", async () => {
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
} finally {
  await cleanup();
}

console.log(failures ? `\n    ${failures} setup check(s) failed.` : "\n    All setup checks passed.");
process.exit(failures ? 1 : 0);
