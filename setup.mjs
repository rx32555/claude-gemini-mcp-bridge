#!/usr/bin/env node
// Setup wizard for the Claude ⇄ Gemini MCP bridge.
//
//   node setup.mjs             interactive (press Enter to accept each default)
//   node setup.mjs --yes       accept every default without asking
//
// Options: --no-install (skip npm), --no-desktop (do not touch Claude Desktop's config), --no-claude-code (do not
// register in the Claude Code CLI), --no-sample (no sample task), --no-test (skip the self-test).
//
// What it does: checks Node and git, installs the pinned dependencies, finds agy and claude, asks a few options, writes
// config/mcp-servers.json and .agents/mcp_config.json, optionally adds the servers to Claude Desktop (with a backup) and
// to the Claude Code CLI, creates a sample task and runs a self-test. It never installs agy or claude for you and never
// reads their credentials.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const WIN = process.platform === "win32";
const MAC = process.platform === "darwin";
const HOME = os.homedir();
const flags = new Set(process.argv.slice(2));
const interactive = process.stdin.isTTY && !flags.has("--yes");
const rl = interactive ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;

let step = 0;
const title = (t) => console.log(`\n\x1b[1m[${++step}] ${t}\x1b[0m`);
const info = (t) => console.log(`    ${t}`);
const good = (t) => console.log(`    \x1b[32m✓\x1b[0m ${t}`);
const warn = (t) => console.log(`    \x1b[33m!\x1b[0m ${t}`);
const bad = (t) => console.log(`    \x1b[31m✗\x1b[0m ${t}`);

async function ask(question, def = "") {
  if (!rl) {
    info(`${question} → ${def === "" ? "(empty)" : def}`);
    return def;
  }
  const a = (await rl.question(`    ${question}${def !== "" ? ` [${def}]` : ""}: `)).trim();
  return a === "" ? def : a;
}

async function confirm(question, def = true) {
  const a = await ask(`${question} (${def ? "Y/n" : "y/N"})`, def ? "y" : "n");
  return /^y/i.test(a);
}

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: "utf8", windowsHide: true, ...opts });
}

function which(name) {
  const r = run(WIN ? "where" : "which", [name]);
  return r.status === 0 ? r.stdout.split(/\r?\n/).find(Boolean)?.trim() ?? null : null;
}

function findExe(envVar, candidates, name) {
  if (process.env[envVar] && fs.existsSync(process.env[envVar])) return process.env[envVar];
  return candidates.find((c) => c && fs.existsSync(c)) ?? which(name);
}

function version(exe) {
  // .cmd/.bat shims (npm installs) need a shell on Windows; the arguments here are fixed.
  const r = run(exe, ["--version"], { shell: WIN && /\.(cmd|bat)$/i.test(exe), timeout: 30000 });
  return r.status === 0 ? (r.stdout || r.stderr).trim().split(/\r?\n/)[0] : null;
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

console.log("\x1b[1mClaude ⇄ Gemini MCP bridge — setup\x1b[0m");
console.log(`Folder: ${ROOT}`);
if (!interactive) console.log("(non-interactive: using defaults)");

// ------------------------------------------------------------------ 1. Node and git
title("Node.js and git");
const major = Number(process.versions.node.split(".")[0]);
if (major < 20) {
  bad(`Node ${process.versions.node} is too old: version 20 or newer is required (https://nodejs.org).`);
  process.exit(1);
}
good(`Node ${process.versions.node} (${process.execPath})`);
const gitVersion = version("git");
if (gitVersion) good(gitVersion);
else warn("git not found: the bridge works, but it cannot measure which files Gemini changed. Install it from https://git-scm.com.");
if (gitVersion && run("git", ["rev-parse", "--is-inside-work-tree"], { cwd: ROOT }).status !== 0)
  warn("This folder is not a git repository yet: run `git init` (or add it in GitHub Desktop) so file changes can be measured.");

// ------------------------------------------------------------------ 2. Dependencies
title("Dependencies (npm)");
if (flags.has("--no-install")) info("Skipped (--no-install).");
else {
  const lock = fs.existsSync(path.join(ROOT, "package-lock.json"));
  info(`Running npm ${lock ? "ci" : "install"} (versions pinned in package.json)…`);
  const r = run("npm", [lock ? "ci" : "install", "--no-audit", "--no-fund"], { cwd: ROOT, stdio: "inherit", shell: WIN });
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
const agy = findExe("AGY_PATH", [WIN ? path.join(process.env.LOCALAPPDATA ?? "", "agy", "bin", "agy.exe") : "", path.join(HOME, ".local", "bin", "agy")], "agy");
const agyVersion = agy ? version(agy) : null;
if (agyVersion) {
  good(`agy ${agyVersion} (${agy})`);
  const u = run(agy, ["usage"], { timeout: 60000, shell: WIN && /\.(cmd|bat)$/i.test(agy) });
  if (u.status === 0) good("agy answers `agy usage`: it looks signed in.");
  else warn("`agy usage` failed: run `agy` once in a terminal and sign in with your Google account, then run setup again.");
} else {
  bad("agy not found.");
  info("Install the official Google Antigravity CLI from https://antigravity.google, run `agy` once to sign in,");
  info("and run this setup again (or set AGY_PATH). The rest of the setup can continue without it.");
  if (!(await confirm("Continue anyway?", true))) process.exit(1);
}

title("Claude Code CLI (claude) — optional, for the reverse direction (Antigravity → Claude)");
const claude = findExe("CLAUDE_PATH", [path.join(HOME, ".local", "bin", WIN ? "claude.exe" : "claude")], "claude");
const claudeVersion = claude ? version(claude) : null;
if (claudeVersion) good(`claude ${claudeVersion} (${claude})`);
else info("Not found. Only needed if you want Antigravity to ask Claude (claude_ask / claude_review_task). See https://claude.com/claude-code.");

// ------------------------------------------------------------------ 4. Options
title("Options (Enter = default)");
info("agy mode for delegated tasks: accept-edits (edits files), auto, plan (read-only).");
const mode = await ask("AGY_MODE", "accept-edits");
const minutes = await ask("AGY_MINUTES (time limit per task)", "20");
const model = await ask("AGY_MODEL (empty = agy's default)", "");
info("AGY_SKIP_PERMISSIONS=1 passes --dangerously-skip-permissions: Gemini runs commands (tests, builds) without asking,");
info("and on Windows without a sandbox. Leave it off unless you accept that risk; read the README first.");
const skip = await confirm("Let Gemini run commands without asking?", false);
const projectsRoot = await ask("Folder that holds your projects (tasks with `project:` work in its subfolders)", path.resolve(ROOT, ".."));
info("Workspace: where PROTOCOL.md, the board (tasks, results, reviews) and projects/ live. The default is work/ inside");
info("this repository; choose another folder to keep your own tasks and rules in your own repo while this one stays updatable.");
const workDir = path.resolve(await ask("Workspace folder", path.join(ROOT, "work")));
const defaultWork = workDir === path.join(ROOT, "work");

// ------------------------------------------------------------------ 5. Config files
title("Configuration files");
const node = process.execPath;
const geminiEnv = { AGY_MODE: mode, AGY_MINUTES: String(minutes) };
if (model) geminiEnv.AGY_MODEL = model;
if (skip) geminiEnv.AGY_SKIP_PERMISSIONS = "1";
if (agy && agy !== "agy" && path.isAbsolute(agy)) geminiEnv.AGY_PATH = agy;
if (path.resolve(projectsRoot) !== path.resolve(ROOT, "..")) geminiEnv.BRIDGE_PROJECTS_ROOT = path.resolve(projectsRoot);
const claudeEnv = { CLAUDE_MINUTES: "10" };
if (claude && path.isAbsolute(claude) && !/\.(cmd|bat)$/i.test(claude)) claudeEnv.CLAUDE_PATH = claude;
if (!defaultWork) geminiEnv.BRIDGE_WORK_DIR = claudeEnv.BRIDGE_WORK_DIR = workDir;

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

const servers = {
  board: {
    command: node,
    args: [
      path.join(ROOT, "node_modules", "@modelcontextprotocol", "server-filesystem", "dist", "index.js"),
      path.join(workDir, "board"),
      path.join(workDir, "projects"),
    ],
  },
  gemini: { command: node, args: [path.join(ROOT, "tools", "bridge.mjs"), "gemini"], env: geminiEnv },
  claude: { command: node, args: [path.join(ROOT, "tools", "bridge.mjs"), "claude"], env: claudeEnv },
};
writeJson(path.join(ROOT, "config", "mcp-servers.json"), { mcpServers: servers });
good("config/mcp-servers.json (all three servers, with absolute paths for this machine)");
writeJson(path.join(ROOT, "config", "claude-desktop.snippet.json"), { mcpServers: { board: servers.board, gemini: servers.gemini } });
good("config/claude-desktop.snippet.json (what Claude needs: board + gemini)");
writeJson(path.join(ROOT, ".agents", "mcp_config.json"), { mcpServers: { board: servers.board, claude: servers.claude } });
good(".agents/mcp_config.json (what Antigravity needs when it opens this folder: board + claude)");
const projectsConfig = path.join(ROOT, "config", "projects.json");
if (!fs.existsSync(projectsConfig)) {
  writeJson(projectsConfig, {
    _help: "Per-project environment passed to Gemini for tasks with `project:`. See config/projects.example.json. Never put passwords or tokens here.",
    projects: {},
  });
  good("config/projects.json (empty; see projects.example.json)");
} else info("config/projects.json already exists: left as is.");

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
    if (!(await confirm(`Add the "board" and "gemini" servers to ${file}?`, true))) continue;
    let conf = {};
    if (fs.existsSync(file)) {
      try {
        conf = readJson(file);
      } catch (e) {
        bad(`Could not read it as JSON (${e.message}); not touched. Merge config/claude-desktop.snippet.json by hand.`);
        continue;
      }
      fs.copyFileSync(file, `${file}.bak-${stamp()}`);
      good(`Backup: ${path.basename(file)}.bak-…`);
    }
    conf.mcpServers ??= {};
    for (const name of ["board", "gemini"]) {
      let key = name;
      const existing = conf.mcpServers[name];
      if (existing && JSON.stringify(existing) !== JSON.stringify(servers[name])) {
        if (!(await confirm(`A different "${name}" server is already configured there. Replace it?`, false))) {
          key = `${name}-bridge`;
          if (conf.mcpServers[key] && JSON.stringify(conf.mcpServers[key]) !== JSON.stringify(servers[name])) {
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
      if (key !== name) good(`Added as "${key}".`);
    }
    writeJson(file, conf);
    good(`Updated ${file}`);
    desktopDone = true;
  }

// ------------------------------------------------------------------ 7. Claude Code CLI
title("Claude Code CLI");
if (flags.has("--no-claude-code")) info("Skipped (--no-claude-code).");
else if (!claudeVersion) info("claude not found: skipped.");
else if (await confirm("Also register \"board\" and \"gemini\" in the Claude Code CLI (user scope)?", false)) {
  for (const name of ["board", "gemini"]) {
    const r = run(claude, ["mcp", "add-json", "--scope", "user", name, JSON.stringify({ type: "stdio", ...servers[name] })], {
      shell: WIN && /\.(cmd|bat)$/i.test(claude),
    });
    if (r.status === 0) good(`claude mcp add-json ${name}`);
    else warn(`Could not add "${name}" (${(r.stderr || r.stdout).trim().split(/\r?\n/)[0]}). Add it by hand with \`claude mcp add-json\`.`);
  }
}

// ------------------------------------------------------------------ 8. Sample task
title("Sample task");
const sample = path.join(workDir, "board", "tasks", "T-0001.md");
if (flags.has("--no-sample")) info("Skipped (--no-sample).");
else if (fs.readdirSync(path.join(workDir, "board", "tasks")).some((f) => /^T-\d{4}\.md$/.test(f))) info("The board already has tasks: no sample created.");
else if (await confirm("Create sample task T-0001 (Gemini writes one small file)?", true)) {
  fs.copyFileSync(path.join(ROOT, "work", "board", "templates", "example-task.md"), sample);
  good(`${path.relative(ROOT, sample)}`);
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
rl?.close();
process.exit(testOk ? 0 : 1);
