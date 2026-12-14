#!/usr/bin/env node
// Setup wizard for the Claude ⇄ Gemini MCP bridge.
//
//   node setup.mjs             interactive: Enter accepts each default, and with no answer in 10 s the default is taken,
//                              so it also runs unattended
//   node setup.mjs --yes       accept every default without asking or waiting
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

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const WIN = process.platform === "win32";
const MAC = process.platform === "darwin";
const HOME = os.homedir();
const flags = new Set(process.argv.slice(2));
const interactive = (process.stdin.isTTY || flags.has("--interactive")) && !flags.has("--yes");
// Seconds to wait for each answer before taking the default (--timeout=N; 0 = wait forever).
const timeoutArg = process.argv.slice(2).find((a) => a.startsWith("--timeout="));
const TIMEOUT = timeoutArg ? Math.max(0, Number(timeoutArg.split("=")[1]) || 0) : 10;
const rl = interactive ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;

let step = 0;
const title = (t) => console.log(`\n\x1b[1m[${++step}] ${t}\x1b[0m`);
// The classic Windows console font has no ✓/✗: plain ASCII there, symbols in Windows Terminal and elsewhere.
const fancy = !WIN || !!process.env.WT_SESSION || !!process.env.TERM_PROGRAM;
const info = (t) => console.log(`    ${t}`);
const good = (t) => console.log(`    \x1b[32m${fancy ? "✓" : "[ok]"}\x1b[0m ${t}`);
const warn = (t) => console.log(`    \x1b[33m${fancy ? "!" : "[!]"}\x1b[0m ${t}`);
const bad = (t) => console.log(`    \x1b[31m${fancy ? "✗" : "[x]"}\x1b[0m ${t}`);

async function ask(question, def = "") {
  if (!rl) {
    info(`${question} → ${def === "" ? "(empty)" : def}`);
    return def;
  }
  const prompt = `    ${question}${def !== "" ? ` [${def}]` : ""}${TIMEOUT ? ` (${TIMEOUT} s)` : ""}: `;
  try {
    const a = (await rl.question(prompt, TIMEOUT ? { signal: AbortSignal.timeout(TIMEOUT * 1000) } : {})).trim();
    return a === "" ? def : a;
  } catch (e) {
    if (e?.name !== "AbortError") throw e;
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
  return spawnSync(cmd, args, { encoding: "utf8", windowsHide: true, ...opts });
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
  if (process.env[envVar] && fs.existsSync(process.env[envVar])) return process.env[envVar];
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
  warn("This folder is not a git repository (e.g. it was downloaded as a ZIP): without one the bridge cannot measure");
  info("which files Gemini changed in its workspace.");
  if (await confirm("Create one here with `git init`?", true)) {
    const r = run("git", ["init", "-q", "-b", "main"], { cwd: ROOT });
    if (r.status === 0) good("git repository created (no commits needed: the bridge only compares `git status`).");
    else warn(`git init failed: ${(r.stderr || r.stdout).trim().split(/\r?\n/)[0]}`);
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
  const signedIn = () => run(agy, ["login", "--status"], { timeout: 60000 }).status === 0;
  if (signedIn()) good("agy is signed in (`agy login --status`).");
  else if (rl && (await confirm("agy is not signed in. Sign in now with your Google account (opens your browser)?", true))) {
    run(agy, ["login"], { stdio: "inherit" });
    if (signedIn()) good("agy is signed in.");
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
else if (WIN && /\.(cmd|bat)$/i.test(claude))
  // An npm-installed claude is a .cmd shim, and cmd.exe would mangle the JSON argument: leave it to the user.
  info("claude is an npm shim here: add the servers by hand with `claude mcp add-json` (see config/claude-desktop.snippet.json).");
else if (await confirm("Also register \"board\" and \"gemini\" in the Claude Code CLI (user scope)?", false)) {
  for (const name of ["board", "gemini"]) {
    const r = run(claude, ["mcp", "add-json", "--scope", "user", name, JSON.stringify({ type: "stdio", ...servers[name] })]);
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
