#!/usr/bin/env node
// Inspect, list, squash-merge, or discard isolated git worktrees of delegated tasks.
// Reads task state and folder paths via tools/paths.mjs (no tokens, no shell, no commits in the project repo).
//
//   node tools/worktree.mjs list [--stale] [--json]
//   node tools/worktree.mjs T-NNNN diff
//   node tools/worktree.mjs T-NNNN merge
//   node tools/worktree.mjs T-NNNN discard [--yes]

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WORK, BOARD, LOGS, PROJECTS_ROOT, PROJECTS_CONFIG, WORKTREES_DIR } from "./paths.mjs";
import { header, readState, stateFile } from "./outcome.mjs";
import { taskStatus } from "./board.mjs";

const WIN = process.platform === "win32";
const ID_RE = /^T-\d{4}$/;
const ACTIONS = new Set(["diff", "merge", "discard"]);

function usage() {
  console.error("Usage: node tools/worktree.mjs list [--stale] [--json]");
  console.error("       node tools/worktree.mjs T-NNNN <diff|merge|discard> [--yes]");
  process.exit(2);
}

function fail(msg, code = 1) {
  console.error(msg);
  process.exit(code);
}

function gitRun(dir, args, env = process.env) {
  return spawnSync("git", args, { cwd: dir, env, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
}

function git(dir, args, env = process.env) {
  const r = gitRun(dir, args, env);
  return r.status === 0 ? r.stdout : null;
}

// `-c user.name=… -c user.email=…` for whatever identity git lacks in `dir` (none on a fresh machine or a CI runner);
// empty when the user has their own, which is then used as is.
function fallbackIdentity(dir) {
  const args = [];
  if (!git(dir, ["config", "--get", "user.name"])?.trim()) args.push("-c", "user.name=Gemini Bridge");
  if (!git(dir, ["config", "--get", "user.email"])?.trim()) args.push("-c", "user.email=gemini-bridge@local");
  return args;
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

function normCase(p) {
  return WIN ? p.toLowerCase() : p;
}

function samePath(a, b) {
  return normCase(realPath(a)) === normCase(realPath(b));
}

function isInside(child, parent) {
  const rc = normCase(realPath(child));
  const rp = normCase(realPath(parent));
  const sep = rp.endsWith(path.sep) ? "" : path.sep;
  return rc.startsWith(rp + sep);
}

function isInsideOrSame(child, parent) {
  return samePath(child, parent) || isInside(child, parent);
}

function resolveProjectDir(name) {
  const n = (name ?? "").trim();
  if (!n || /[\\/:]/.test(n) || n.includes("..") || n === ".") {
    fail(`Invalid project name in state: "${name}".`);
  }
  let entries;
  try {
    entries = fs.readdirSync(PROJECTS_ROOT, { withFileTypes: true });
  } catch (e) {
    fail(`Could not read PROJECTS_ROOT (${PROJECTS_ROOT}): ${e.message}`);
  }
  const entry = entries.find((d) => d.name.toLowerCase() === n.toLowerCase());
  if (!entry || !entry.isDirectory()) {
    fail(`Project folder "${n}" was not found in ${PROJECTS_ROOT}.`);
  }
  const dir = path.join(PROJECTS_ROOT, entry.name);
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  if (top === null || !samePath(top.trim(), dir)) {
    fail(`Project folder ${dir} is not a git repository.`);
  }
  return { dir, name: entry.name };
}

function expandHome(p) {
  return p.replace(/^~(?=$|[\\/])/, os.homedir());
}

function readProjectsConfig() {
  if (!fs.existsSync(PROJECTS_CONFIG)) return {};
  try {
    const conf = JSON.parse(fs.readFileSync(PROJECTS_CONFIG, "utf8").replace(/^\uFEFF/, ""));
    return conf && typeof conf.projects === "object" && conf.projects !== null ? conf.projects : {};
  } catch {
    return {};
  }
}

function configuredProjectWorktreesDir(projectName, projectDir) {
  if (!projectName) return null;
  const projects = readProjectsConfig();
  const key = Object.keys(projects).find((k) => k.toLowerCase() === projectName.toLowerCase());
  if (!key) return null;
  const raw = projects[key]?.worktrees_dir;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const expanded = expandHome(raw.trim());
  let resolved;
  if (path.isAbsolute(expanded)) {
    resolved = path.resolve(expanded);
  } else if (projectDir) {
    resolved = path.resolve(projectDir, expanded);
  } else {
    return null;
  }
  if (projectDir && samePath(resolved, projectDir)) return null;
  return resolved;
}

function collectConfiguredWorktreesDirs(repos) {
  const byProject = new Map();
  const extraRoots = [];
  const seenRoots = new Set([normCase(realPath(WORKTREES_DIR))]);
  const projects = readProjectsConfig();
  let rootEntries = null;
  const findProjectDir = (name) => {
    const repo = repos.find((r) => r.name.toLowerCase() === name.toLowerCase());
    if (repo) return repo.dir;
    if (rootEntries === null) {
      try {
        rootEntries = fs.readdirSync(PROJECTS_ROOT, { withFileTypes: true });
      } catch {
        rootEntries = [];
      }
    }
    const match = rootEntries.find((d) => d.isDirectory() && d.name.toLowerCase() === name.toLowerCase());
    return match ? path.join(PROJECTS_ROOT, match.name) : null;
  };

  for (const [projName, cfg] of Object.entries(projects)) {
    const raw = cfg?.worktrees_dir;
    if (typeof raw !== "string" || !raw.trim()) continue;
    const projectDir = findProjectDir(projName);
    const expanded = expandHome(raw.trim());
    let resolved;
    if (path.isAbsolute(expanded)) {
      resolved = path.resolve(expanded);
    } else if (projectDir) {
      resolved = path.resolve(projectDir, expanded);
    } else {
      continue;
    }
    if (projectDir && samePath(resolved, projectDir)) continue;
    byProject.set(projName.toLowerCase(), resolved);
    const key = normCase(realPath(resolved));
    if (!seenRoots.has(key)) {
      seenRoots.add(key);
      extraRoots.push({ dir: resolved, projectName: projName, projectDir });
    }
  }
  return { byProject, extraRoots };
}

function configuredWorktreeLinks(projectName) {
  if (!projectName) return [];
  const projects = readProjectsConfig();
  const key = Object.keys(projects).find((k) => k.toLowerCase() === projectName.toLowerCase());
  if (!key) return [];
  const list = projects[key]?.worktree_links;
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const entry of list) {
    if (typeof entry === "string" && entry.trim()) {
      out.push(entry);
    } else if (entry && typeof entry === "object" && !Array.isArray(entry) && typeof entry.path === "string" && entry.path.trim()) {
      out.push(entry.path);
    }
  }
  return out;
}

function hasWildcard(s) {
  return /[*?]/.test(s);
}

function segmentGlobToRegex(seg) {
  const escaped = seg.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`, WIN ? "i" : "");
}

function expandWildcardEntries(rootDir, rawPattern) {
  const cleaned = rawPattern.trim().replace(/[\\/]+$/, "");
  if (!cleaned || path.isAbsolute(cleaned) || (WIN && /^[a-zA-Z]:/.test(cleaned))) return [];
  const rawSegs = cleaned.split(/[\\/]+/);
  if (rawSegs.includes("..")) return [];
  const segs = rawSegs.filter((s) => s && s !== ".");
  if (!segs.length || segs.some((s) => s.includes("**"))) return [];
  if (segs[0].toLowerCase() === ".git") return [];

  const results = [];
  const walk = (curDir, idx, relParts) => {
    const seg = segs[idx];
    const isLast = idx === segs.length - 1;
    if (!hasWildcard(seg)) {
      if (idx === 0 && seg.toLowerCase() === ".git") return;
      const nextPath = path.join(curDir, seg);
      let st;
      try {
        st = isLast ? fs.lstatSync(nextPath) : fs.statSync(nextPath);
      } catch {
        return;
      }
      const nextParts = [...relParts, seg];
      if (isLast) results.push(nextParts.join("/"));
      else if (st.isDirectory()) walk(nextPath, idx + 1, nextParts);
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
      .filter((name) => !(idx === 0 && name.toLowerCase() === ".git") && re.test(name))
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
        if (st.isDirectory()) walk(nextPath, idx + 1, nextParts);
      }
    }
  };
  walk(rootDir, 0, []);
  return results;
}

// Finds symlinks/junctions inside the worktree created for worktree_links (from projects.json, plus any
// git-ignored symlink/junction pointing outside the worktree).
function findWorktreeLinks(projectDir, worktreeDir, projectName) {
  const found = new Map();
  const recordIfSymlink = (relRaw, requireTargetOutsideWorktree = false) => {
    const cleaned = relRaw.trim().replace(/[\\/]+$/, "");
    if (!cleaned || path.isAbsolute(cleaned) || (WIN && /^[a-zA-Z]:/.test(cleaned))) return;
    if (cleaned.split(/[\\/]+/).includes("..")) return;
    const dest = path.resolve(worktreeDir, cleaned);
    const rel = path.relative(worktreeDir, dest);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return;
    const relPosix = rel.split(path.sep).join("/");
    if (relPosix === ".git" || relPosix.startsWith(".git/")) return;
    let st;
    try {
      st = fs.lstatSync(dest);
    } catch {
      return;
    }
    if (!st.isSymbolicLink()) return;
    if (requireTargetOutsideWorktree) {
      let targetReal;
      try {
        targetReal = fs.realpathSync.native(dest);
      } catch {
        try {
          targetReal = path.resolve(path.dirname(dest), fs.readlinkSync(dest));
        } catch {
          return;
        }
      }
      if (isInsideOrSame(targetReal, worktreeDir)) return;
    }
    found.set(normCase(dest), { rel: relPosix, abs: dest });
  };

  for (const raw of configuredWorktreeLinks(projectName)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("!")) continue;
    if (hasWildcard(trimmed)) {
      for (const matchedRel of expandWildcardEntries(worktreeDir, trimmed)) {
        recordIfSymlink(matchedRel, false);
      }
    } else {
      recordIfSymlink(trimmed, false);
    }
  }

  // Fallback scan of git-ignored entries so links are still unlinked even if projects.json changed after delegation
  // (covers both links into the original project and links to external `from` targets outside the worktree).
  const ignoredOut = git(worktreeDir, ["status", "--porcelain=v1", "-z", "--ignored=matching"]);
  if (ignoredOut) {
    for (const entry of ignoredOut.split("\0")) {
      if (!entry.startsWith("!! ")) continue;
      recordIfSymlink(entry.slice(3), true);
    }
  }

  return [...found.values()].sort((a, b) => a.rel.localeCompare(b.rel));
}

// Removes only the symlink/junction entries themselves — never recurses into their targets.
function unlinkWorktreeLinks(projectDir, worktreeDir, projectName) {
  const links = findWorktreeLinks(projectDir, worktreeDir, projectName);
  const unlinked = [];
  for (const link of links) {
    let st;
    try {
      st = fs.lstatSync(link.abs);
    } catch {
      continue;
    }
    if (!st.isSymbolicLink()) continue;
    try {
      fs.unlinkSync(link.abs);
    } catch (e) {
      fail(`Could not unlink worktree_links entry "${link.rel}" at ${link.abs}: ${e.message}\nRefusing to run git worktree remove while the link is still present.`);
    }
    let stillExists = false;
    try {
      fs.lstatSync(link.abs);
      stillExists = true;
    } catch {}
    if (stillExists) {
      fail(`Link "${link.rel}" still exists at ${link.abs} after unlink; refusing to run git worktree remove.`);
    }
    unlinked.push(link.rel);
  }
  return unlinked;
}

function verifyLinkedWorktree(projectDir, worktreeDir, branch, requireBranchMatch = true) {
  if (!fs.existsSync(worktreeDir)) {
    fail(`Worktree folder does not exist: ${worktreeDir}`);
  }
  const dotGit = path.join(worktreeDir, ".git");
  let dotGitStat;
  try {
    dotGitStat = fs.lstatSync(dotGit);
  } catch {
    fail(`Folder ${worktreeDir} is not a git worktree (missing .git file).`);
  }
  if (!dotGitStat.isFile()) {
    fail(`Refusing to operate on ${worktreeDir}: .git is not a linked worktree file.`);
  }
  const projCommon = git(projectDir, ["rev-parse", "--git-common-dir"]);
  const wtCommon = git(worktreeDir, ["rev-parse", "--git-common-dir"]);
  if (!projCommon || !wtCommon) {
    fail(`Could not verify git common directory for worktree ${worktreeDir}.`);
  }
  if (!samePath(path.resolve(projectDir, projCommon.trim()), path.resolve(worktreeDir, wtCommon.trim()))) {
    fail(`Worktree ${worktreeDir} does not belong to project ${projectDir}.`);
  }
  if (requireBranchMatch) {
    const wtBranch = git(worktreeDir, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim();
    if (wtBranch !== branch) {
      fail(`Worktree ${worktreeDir} is on branch "${wtBranch ?? "none"}", expected "${branch}".`);
    }
  }
}

// Runs fn(env) against a temporary GIT_INDEX_FILE seeded from HEAD + `git add -A` so untracked files
// are included without touching the worktree's real index or working tree.
function withWorktreeIndex(worktreeDir, fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-wt-idx-"));
  const indexFile = path.join(tmpDir, "index");
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  try {
    const rt = gitRun(worktreeDir, ["read-tree", "HEAD"], env);
    if (rt.status !== 0) {
      fail(`git read-tree failed in ${worktreeDir}: ${(rt.stderr || rt.stdout || "").trim()}`);
    }
    const add = gitRun(worktreeDir, ["add", "-A"], env);
    if (add.status !== 0) {
      fail(`git add -A (temporary index) failed in ${worktreeDir}: ${(add.stderr || add.stdout || "").trim()}`);
    }
    return fn(env);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

function parsePorcelainZ(out) {
  const paths = new Set();
  if (!out) return [];
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    const xy = e.slice(0, 2);
    const p = e.slice(3).replace(/\\/g, "/");
    if (p) paths.add(p);
    if (xy[0] === "R" || xy[0] === "C") {
      const orig = parts[++i];
      if (orig) paths.add(orig.replace(/\\/g, "/"));
    }
  }
  return [...paths].sort();
}

function suggestedCommitMessage(taskId) {
  const taskFile = path.join(BOARD, "tasks", `${taskId}.md`);
  try {
    const title = (header(taskFile).title ?? "").replace(/[\r\n]+/g, " ").replace(/"/g, "'").trim();
    if (title) return `${taskId}: ${title}`;
  } catch {}
  return `${taskId}: integrate changes from Gemini`;
}

// Whether git still lists worktreeDir among projectDir's worktrees. Unknown (git failed) counts as registered.
function worktreeRegistered(projectDir, worktreeDir) {
  const out = git(projectDir, ["worktree", "list", "--porcelain"]);
  if (out == null) return true;
  return parseWorktreeListPorcelain(out).some((w) => samePath(w.dir, worktreeDir));
}

// `git worktree remove` -> { ok, leftover, error }. git unregisters a worktree (deletes its admin entry) even when it
// cannot delete the folder itself, e.g. on Windows while another process has it as its current directory; a retry
// then fails with "is not a working tree" and the branch would be left behind. So when the removal fails but git no
// longer lists the worktree, treat it as removed and only report the folder that is left (deleted here if empty).
function removeWorktree(projectDir, worktreeDir, force) {
  const res = gitRun(projectDir, ["worktree", "remove", ...(force ? ["--force"] : []), worktreeDir]);
  if (res.status === 0) return { ok: true, leftover: null, error: null };
  const error = (res.stderr || res.stdout || "").trim();
  if (worktreeRegistered(projectDir, worktreeDir)) return { ok: false, leftover: null, error };
  if (fs.existsSync(worktreeDir)) {
    try {
      if (fs.readdirSync(worktreeDir).length === 0) fs.rmdirSync(worktreeDir);
    } catch {}
  }
  return { ok: true, leftover: fs.existsSync(worktreeDir) ? worktreeDir : null, error };
}

function leftoverNote(rm) {
  return (
    `Note: git unregistered the worktree but could not delete its folder ${rm.leftover} ` +
    `(${rm.error || "in use by another process?"}). Delete it once nothing is using it (a terminal, server or editor open in it).`
  );
}

function parseWorktreeListPorcelain(out) {
  const items = [];
  if (!out) return items;
  let cur = null;
  for (const rawLine of out.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (cur) items.push(cur);
      cur = null;
      continue;
    }
    if (line.startsWith("worktree ")) {
      if (cur) items.push(cur);
      cur = { dir: path.resolve(line.slice("worktree ".length).trim()), head: null, branch: null };
    } else if (cur && line.startsWith("HEAD ")) {
      cur.head = line.slice("HEAD ".length).trim();
    } else if (cur && line.startsWith("branch ")) {
      const ref = line.slice("branch ".length).trim();
      cur.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    }
  }
  if (cur) items.push(cur);
  return items;
}

function readAllStates() {
  const states = new Map();
  if (!fs.existsSync(LOGS)) return states;
  let files;
  try {
    files = fs.readdirSync(LOGS);
  } catch {
    return states;
  }
  for (const f of files) {
    if (!f.endsWith(".state.json")) continue;
    const taskId = f.slice(0, -".state.json".length);
    const st = readState(taskId, LOGS);
    if (st) states.set(taskId, st);
  }
  return states;
}

function discoverProjectRepos(extraProjectNames = []) {
  const byReal = new Map();
  const tryAddDir = (name, dir) => {
    if (!dir || !fs.existsSync(path.join(dir, ".git"))) return;
    const top = git(dir, ["rev-parse", "--show-toplevel"]);
    if (top === null || !samePath(top.trim(), dir)) return;
    const key = normCase(realPath(dir));
    if (!byReal.has(key)) byReal.set(key, { name, dir });
  };

  if (fs.existsSync(PROJECTS_ROOT)) {
    try {
      for (const entry of fs.readdirSync(PROJECTS_ROOT, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        tryAddDir(entry.name, path.join(PROJECTS_ROOT, entry.name));
      }
    } catch {}
  }

  for (const rawName of extraProjectNames) {
    const n = (rawName ?? "").trim();
    if (!n || /[\\/:]/.test(n) || n.includes("..") || n === ".") continue;
    try {
      const entries = fs.readdirSync(PROJECTS_ROOT, { withFileTypes: true });
      const match = entries.find((d) => d.isDirectory() && d.name.toLowerCase() === n.toLowerCase());
      if (match) tryAddDir(match.name, path.join(PROJECTS_ROOT, match.name));
    } catch {}
  }

  return [...byReal.values()];
}

function boardStatusFor(taskId) {
  if (!taskId || !ID_RE.test(taskId)) return "(none)";
  const taskFile = path.join(BOARD, "tasks", `${taskId}.md`);
  const resultFile = path.join(BOARD, "results", `${taskId}.md`);
  const reviewFile = path.join(BOARD, "reviews", `${taskId}.md`);
  if (!fs.existsSync(taskFile) && !fs.existsSync(resultFile) && !fs.existsSync(reviewFile)) {
    return "(none)";
  }
  return taskStatus(resultFile, reviewFile);
}

function formatAge(timestampMs, nowMs = Date.now()) {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "—";
  const diffMs = Math.max(0, nowMs - timestampMs);
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return "<1m";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

function formatTable(rows, cols) {
  const width = Object.fromEntries(cols.map((c) => [c, Math.max(c.length, ...rows.map((r) => String(r[c] ?? "").length))]));
  const line = (r) => cols.map((c, i) => (i < cols.length - 1 ? String(r[c] ?? "").padEnd(width[c]) : String(r[c] ?? ""))).join(" | ");
  return [line(Object.fromEntries(cols.map((c) => [c, c]))), cols.map((c) => "-".repeat(width[c])).join("-+-"), ...rows.map(line)].join("\n");
}

function collectWorktreeInventory() {
  const states = readAllStates();
  const extraNames = [...Object.keys(readProjectsConfig())];
  for (const st of states.values()) {
    if (st?.project) extraNames.push(st.project);
  }
  const repos = discoverProjectRepos(extraNames);
  const { byProject: wtDirByProject, extraRoots } = collectConfiguredWorktreesDirs(repos);

  const entries = [];
  const byProjBranch = new Map();
  const byDir = new Map();

  const register = (item) => {
    entries.push(item);
    if (item.project && item.branch) {
      byProjBranch.set(`${item.project.toLowerCase()}::${item.branch}`, item);
    }
    if (item.dir) {
      byDir.set(normCase(realPath(item.dir)), item);
    }
  };

  // 1. Scan bridge/* branches and linked worktrees in every discovered project repo.
  for (const repo of repos) {
    const repoWtRoot = wtDirByProject.get(repo.name.toLowerCase()) || WORKTREES_DIR;
    const wtList = parseWorktreeListPorcelain(git(repo.dir, ["worktree", "list", "--porcelain"]));
    const wtByBranch = new Map();
    for (const wt of wtList) {
      if (samePath(wt.dir, repo.dir)) continue;
      if (wt.branch) wtByBranch.set(wt.branch, wt);
    }

    const refsOut = git(repo.dir, ["for-each-ref", "--format=%(refname:short)\t%(objectname)\t%(committerdate:unix)", "refs/heads/bridge/"]);
    if (refsOut) {
      for (const rawLine of refsOut.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const [branch, sha, unixRaw] = line.split("\t");
        if (!branch) continue;
        const m = branch.match(/^bridge\/(T-\d{4})$/);
        const taskId = m ? m[1] : null;
        const st = taskId ? states.get(taskId) ?? null : null;
        const stMatches = st && (st.project ?? "").toLowerCase() === repo.name.toLowerCase() && st.worktree?.branch === branch;
        const wt = wtByBranch.get(branch);
        const dir =
          wt?.dir ||
          (stMatches && st.worktree?.dir ? path.resolve(st.worktree.dir) : null) ||
          (taskId ? path.join(repoWtRoot, `${repo.name}-${taskId}`) : null);
        const unixSec = Number(unixRaw);
        register({
          taskId,
          project: repo.name,
          projectDir: repo.dir,
          branch,
          branchExists: true,
          branchSha: sha || null,
          branchDateMs: Number.isFinite(unixSec) && unixSec > 0 ? unixSec * 1000 : NaN,
          dir,
          state: stMatches ? st : null,
        });
      }
    }

    // Any linked worktree under WORKTREES_DIR (or a project's configured worktrees_dir) on another branch or detached HEAD.
    for (const wt of wtList) {
      if (samePath(wt.dir, repo.dir)) continue;
      const inDefault = isInside(wt.dir, WORKTREES_DIR);
      const inProjectRoot =
        !inDefault && (isInside(wt.dir, repoWtRoot) || extraRoots.some((r) => isInside(wt.dir, r.dir)));
      if (!inDefault && !inProjectRoot) continue;
      if (byDir.has(normCase(realPath(wt.dir)))) continue;
      const baseName = path.basename(wt.dir);
      const m = baseName.match(/^.+-(T-\d{4})$/);
      const taskId = m ? m[1] : null;
      // In a per-project worktrees_dir (e.g. .claude/worktrees, shared with other tools), ignore non-bridge worktrees.
      if (inProjectRoot && !taskId && !(wt.branch && wt.branch.startsWith("bridge/"))) continue;
      const st = taskId ? states.get(taskId) ?? null : null;
      const stMatches = st && (st.project ?? "").toLowerCase() === repo.name.toLowerCase();
      register({
        taskId,
        project: repo.name,
        projectDir: repo.dir,
        branch: wt.branch || "(detached)",
        branchExists: Boolean(wt.branch),
        branchSha: wt.head || null,
        branchDateMs: NaN,
        dir: wt.dir,
        state: stMatches ? st : null,
      });
    }
  }

  // 2. Include recorded worktree states whose folder still exists even if the branch was already deleted.
  for (const [taskId, st] of states) {
    if (!st?.worktree?.branch && !st?.worktree?.dir) continue;
    const project = st.project || null;
    const branch = st.worktree.branch || `bridge/${taskId}`;
    const projWtRoot = project ? wtDirByProject.get(project.toLowerCase()) || WORKTREES_DIR : WORKTREES_DIR;
    const dir = st.worktree.dir
      ? path.resolve(st.worktree.dir)
      : project
        ? path.join(projWtRoot, `${project}-${taskId}`)
        : null;
    const existing =
      (project && branch && byProjBranch.get(`${project.toLowerCase()}::${branch}`)) ||
      (dir && byDir.get(normCase(realPath(dir))));
    if (existing) {
      if (!existing.state) existing.state = st;
      continue;
    }
    if (!dir || !fs.existsSync(dir)) continue;
    const repo = project ? repos.find((r) => r.name.toLowerCase() === project.toLowerCase()) : null;
    register({
      taskId,
      project: repo?.name || project || "—",
      projectDir: repo?.dir || null,
      branch,
      branchExists: false,
      branchSha: null,
      branchDateMs: NaN,
      dir,
      state: st,
    });
  }

  // 3. Include remaining folders inside WORKTREES_DIR and every per-project worktrees_dir from projects.json
  //    (e.g. orphaned folders without branch or state). For shared per-project folders, ignore non-bridge entries.
  const scanRoots = [
    { dir: WORKTREES_DIR, isDefault: true, projectName: null, projectDir: null },
    ...extraRoots.map((r) => ({ ...r, isDefault: false })),
  ];
  for (const scanRoot of scanRoots) {
    if (!fs.existsSync(scanRoot.dir)) continue;
    let dirEntries = [];
    try {
      dirEntries = fs.readdirSync(scanRoot.dir, { withFileTypes: true });
    } catch {}
    for (const d of dirEntries) {
      if (!d.isDirectory()) continue;
      const subDir = path.join(scanRoot.dir, d.name);
      if (byDir.has(normCase(realPath(subDir)))) continue;
      let taskId = null;
      let project = scanRoot.projectName;
      let projectDir = scanRoot.projectDir;
      let branch = null;
      let branchExists = false;
      const nameMatch = d.name.match(/^(.+)-(T-\d{4})$/);
      if (nameMatch) {
        project = nameMatch[1];
        taskId = nameMatch[2];
      }
      if (fs.existsSync(path.join(subDir, ".git"))) {
        const wtBranch = git(subDir, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim();
        if (wtBranch && wtBranch !== "HEAD") {
          branch = wtBranch;
          const bm = wtBranch.match(/^bridge\/(T-\d{4})$/);
          if (bm) taskId = bm[1];
        }
        const wtCommon = git(subDir, ["rev-parse", "--git-common-dir"])?.trim();
        if (wtCommon) {
          const commonAbs = path.resolve(subDir, wtCommon);
          if (path.basename(commonAbs).toLowerCase() === ".git") {
            projectDir = path.dirname(commonAbs);
            project = path.basename(projectDir);
          }
        }
        if (projectDir && branch) {
          branchExists = gitRun(projectDir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).status === 0;
        }
      }
      if (!scanRoot.isDefault && !nameMatch && !(branch && branch.startsWith("bridge/"))) continue;
      const st = taskId ? states.get(taskId) ?? null : null;
      register({
        taskId,
        project: project || "—",
        projectDir,
        branch: branch || (taskId ? `bridge/${taskId}` : null),
        branchExists,
        branchSha: null,
        branchDateMs: NaN,
        dir: subDir,
        state: st,
      });
    }
  }

  return entries;
}

function findUnignoredWorktreesDirs() {
  const projects = readProjectsConfig();
  const names = Object.keys(projects);
  if (!names.length) return [];
  const repos = discoverProjectRepos(names);
  const warnings = [];
  for (const [projName, cfg] of Object.entries(projects)) {
    const raw = cfg?.worktrees_dir;
    if (typeof raw !== "string" || !raw.trim()) continue;
    const repo = repos.find((r) => r.name.toLowerCase() === projName.toLowerCase());
    if (!repo) continue;
    const trimmed = raw.trim();
    const expanded = expandHome(trimmed);
    const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(repo.dir, expanded);
    if (!isInside(resolved, repo.dir)) continue;
    const relBase = path.relative(realPath(repo.dir), realPath(resolved)).split(path.sep).join("/");
    if (!relBase || relBase === ".git" || relBase.startsWith(".git/")) continue;
    // Same git check-ignore check used by bridge.mjs on delegation.
    const relWt = `${relBase}/${repo.name}-T-0000`;
    const dirIgnored = gitRun(repo.dir, ["check-ignore", "-q", "--", `${relWt}/`]).status === 0;
    const fileIgnored = gitRun(repo.dir, ["check-ignore", "-q", "--", `${relWt}/.git`]).status === 0;
    if (!dirIgnored || !fileIgnored) {
      warnings.push({ project: repo.name, worktreesDir: trimmed, relBase, resolved });
    }
  }
  return warnings.sort((a, b) => a.project.localeCompare(b.project));
}

function formatUnignoredWarnings(unignoredDirs) {
  if (!unignoredDirs.length) return "";
  const lines = ["Warning: worktrees_dir in config/projects.json is inside the project and not ignored by git:"];
  for (const w of unignoredDirs) {
    lines.push(
      `  - ${w.project}: "${w.worktreesDir}" ("${w.relBase}/") — add "${w.relBase}/" to ${w.project}/.gitignore (or move worktrees_dir outside the project)`
    );
  }
  return lines.join("\n");
}

function listWorktrees({ staleOnly = false, json = false } = {}) {
  const entries = collectWorktreeInventory();
  const unignoredDirs = findUnignoredWorktreesDirs();

  const nowMs = Date.now();
  const allRows = entries.map((e) => {
    const dirExists = Boolean(e.dir && fs.existsSync(e.dir));
    const folder = dirExists ? "exists" : "missing";
    const branchText = e.branch ? (e.branchExists ? e.branch : `${e.branch} (missing)`) : "—";

    let base = "—";
    if (e.state?.worktree?.base) {
      base = String(e.state.worktree.base).slice(0, 7);
    } else if (e.projectDir && e.branchExists && e.branch) {
      const mb = git(e.projectDir, ["merge-base", e.branch, "HEAD"])?.trim();
      if (mb) base = mb.slice(0, 7);
    } else if (dirExists && fs.existsSync(path.join(e.dir, ".git"))) {
      const sh = git(e.dir, ["rev-parse", "--short", "HEAD"])?.trim();
      if (sh) base = sh;
    }

    let uncommitted = "—";
    let uncommittedBool = null;
    if (dirExists && fs.existsSync(path.join(e.dir, ".git"))) {
      const stOut = git(e.dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
      if (stOut !== null) {
        uncommittedBool = parsePorcelainZ(stOut).length > 0;
        uncommitted = uncommittedBool ? "yes" : "no";
      }
    }

    const board = boardStatusFor(e.taskId);

    let ts = Date.parse(e.state?.ended || e.state?.started || "");
    if (!Number.isFinite(ts) && dirExists) {
      try {
        ts = fs.statSync(e.dir).mtimeMs;
      } catch {}
    }
    if (!Number.isFinite(ts) && Number.isFinite(e.branchDateMs)) {
      ts = e.branchDateMs;
    }
    const age = formatAge(ts, nowMs);

    const isRunning = e.state?.status === "running";
    let stale = false;
    let staleReason = null;
    let note = "";
    if (isRunning) {
      note = "running";
    } else if (board === "closed") {
      stale = true;
      staleReason = "closed";
      note = "stale (closed)";
    } else if (!dirExists && e.branchExists) {
      stale = true;
      staleReason = board === "(none)" ? "no task" : "missing folder";
      note = `stale (${staleReason})`;
    } else if (board === "(none)") {
      stale = true;
      staleReason = "no task";
      note = "stale (no task)";
    } else if (!e.state) {
      stale = true;
      staleReason = "no state";
      note = "stale (no state)";
    }

    let suggestedCommand = null;
    if (stale && e.taskId && ID_RE.test(e.taskId)) {
      let hasChangesToMerge = false;
      if (board === "closed" && dirExists && e.state?.worktree?.base) {
        if (uncommittedBool === true) {
          hasChangesToMerge = true;
        } else if (e.projectDir && e.branchExists && e.branch) {
          const ahead = Number((git(e.projectDir, ["rev-list", "--count", `${e.state.worktree.base}..${e.branch}`]) ?? "0").trim());
          if (ahead > 0) hasChangesToMerge = true;
        }
      }
      suggestedCommand = hasChangesToMerge
        ? `node tools/worktree.mjs ${e.taskId} merge`
        : `node tools/worktree.mjs ${e.taskId} discard --yes`;
    }

    const num = e.taskId ? parseInt(e.taskId.slice(2), 10) : 999999;
    return {
      _num: num,
      _stale: stale,
      _staleReason: staleReason,
      _running: isRunning,
      _taskId: e.taskId,
      _project: e.project && e.project !== "—" ? e.project : null,
      _branch: e.branch || null,
      _branchExists: Boolean(e.branchExists),
      _dir: e.dir || null,
      _base: base !== "—" ? base : null,
      _uncommitted: uncommittedBool,
      _suggestedCommand: suggestedCommand,
      task: e.taskId || "—",
      project: e.project || "—",
      branch: branchText,
      folder,
      base,
      uncommitted,
      board,
      age,
      note,
    };
  });

  allRows.sort((a, b) => a._num - b._num || a.project.localeCompare(b.project) || a.branch.localeCompare(b.branch));
  const rows = staleOnly ? allRows.filter((r) => r._stale) : allRows;

  if (json) {
    const out = rows.map((r) => ({
      task: r._taskId,
      project: r._project,
      branch: r._branch,
      branch_exists: r._branchExists,
      dir: r._dir,
      folder: r.folder,
      base: r._base,
      uncommitted: r._uncommitted,
      board: r.board,
      running: r._running,
      age: r.age,
      stale: r._stale,
      stale_reason: r._staleReason,
      note: r.note,
      suggested_command: r._suggestedCommand,
    }));
    console.log(JSON.stringify(out, null, 2));
    if (unignoredDirs.length) console.error(formatUnignoredWarnings(unignoredDirs));
    return;
  }

  if (!rows.length) {
    console.log(staleOnly ? "No stale worktrees or orphan bridge/* branches found." : "No worktrees or bridge/* branches found.");
    if (unignoredDirs.length) console.log(`\n${formatUnignoredWarnings(unignoredDirs)}`);
    return;
  }

  const cols = ["task", "project", "branch", "folder", "base", "uncommitted", "board", "age", "note"];
  console.log(formatTable(rows, cols));

  const staleRows = rows.filter((r) => r._stale);
  if (staleRows.length) {
    console.log(staleOnly ? "\nSuggested command(s):" : "\nStale worktree(s) found. Suggested command(s):");
    const seenCmds = new Set();
    for (const r of staleRows) {
      if (r._suggestedCommand) {
        const cmd = `  ${r._suggestedCommand}`;
        if (!seenCmds.has(cmd)) {
          seenCmds.add(cmd);
          console.log(cmd);
        }
      } else if (r._dir) {
        console.log(`  (orphan folder without task id: ${r._dir})`);
      }
    }
  }

  if (unignoredDirs.length) {
    console.log(`\n${formatUnignoredWarnings(unignoredDirs)}`);
  }
}

// ---------------------------------------------------------------- CLI parsing
const rawArgs = process.argv.slice(2);
const positionals = [];
let yesFlag = false;
let staleFlag = false;
let jsonFlag = false;
for (const a of rawArgs) {
  if (a === "--yes") yesFlag = true;
  else if (a === "--stale") staleFlag = true;
  else if (a === "--json") jsonFlag = true;
  else if (a.startsWith("-")) usage();
  else positionals.push(a);
}
if (positionals.length === 1 && positionals[0] === "list" && !yesFlag) {
  listWorktrees({ staleOnly: staleFlag, json: jsonFlag });
  process.exit(0);
}
if (staleFlag || jsonFlag) usage();
if (positionals.length !== 2) usage();
const [taskId, action] = positionals;
if (!ID_RE.test(taskId) || !ACTIONS.has(action)) usage();
if (yesFlag && action !== "discard") usage();

const state = readState(taskId, LOGS);
let proj;
let branch;
let base;
let worktreeDir;

if (state) {
  if (!state.worktree?.branch || !state.worktree?.base) {
    fail(`${taskId}: this task did not run in an isolated git worktree.`);
  }
  if (!state.project) {
    fail(`${taskId}: task state has no project name.`);
  }
  if ((action === "merge" || action === "discard") && state.status === "running") {
    fail(`${taskId}: Gemini is still marked as running. Wait until it finishes before running "${action}".`);
  }
  proj = resolveProjectDir(state.project);
  branch = state.worktree.branch;
  base = state.worktree.base;
  const projWtRoot = configuredProjectWorktreesDir(proj.name, proj.dir);
  worktreeDir = path.resolve(state.worktree.dir || path.join(projWtRoot || WORKTREES_DIR, `${proj.name}-${taskId}`));
} else if (action === "discard") {
  // Allow discarding an orphaned worktree or bridge/T-NNNN branch even if its state file was removed.
  const matches = collectWorktreeInventory().filter((e) => e.taskId === taskId && e.projectDir);
  if (matches.length === 0) {
    fail(`${taskId}: no run recorded (${path.relative(WORK, stateFile(taskId, LOGS))}). Was it delegated?`);
  }
  if (matches.length > 1) {
    fail(`${taskId}: multiple projects have a worktree or branch for ${taskId} (${matches.map((m) => m.project).join(", ")}); clean up manually.`);
  }
  const m = matches[0];
  proj = { dir: m.projectDir, name: m.project };
  branch = m.branch || `bridge/${taskId}`;
  base = null;
  const projWtRoot = configuredProjectWorktreesDir(proj.name, proj.dir);
  worktreeDir = path.resolve(m.dir || path.join(projWtRoot || WORKTREES_DIR, `${proj.name}-${taskId}`));
} else {
  fail(`${taskId}: no run recorded (${path.relative(WORK, stateFile(taskId, LOGS))}). Was it delegated?`);
}

if (samePath(worktreeDir, proj.dir)) {
  fail(`Refusing to operate: worktree path resolves to the original project folder (${proj.dir}).`);
}
const allowedRoots = [WORKTREES_DIR];
const projWtRoot = configuredProjectWorktreesDir(proj.name, proj.dir);
if (projWtRoot && !samePath(projWtRoot, WORKTREES_DIR)) {
  allowedRoots.push(projWtRoot);
}
if (!allowedRoots.some((root) => isInside(worktreeDir, root))) {
  fail(
    `Refusing to operate on ${worktreeDir}: it is outside allowed worktrees folders (${allowedRoots.join(", ")}). ` +
      `Set BRIDGE_WORKTREES_DIR or "worktrees_dir" for ${proj.name} in config/projects.json if this task used a different worktrees folder.`
  );
}

// ---------------------------------------------------------------- diff
if (action === "diff") {
  verifyLinkedWorktree(proj.dir, worktreeDir, branch, true);
  if (git(worktreeDir, ["rev-parse", "--verify", `${base}^{commit}`]) === null) {
    fail(`${taskId}: base commit ${base} was not found in the repository.`);
  }
  const { stat, patch } = withWorktreeIndex(worktreeDir, (env) => {
    const statRes = gitRun(worktreeDir, ["diff", "--cached", "--stat", base], env);
    if (statRes.status !== 0) {
      fail(`git diff --stat failed: ${(statRes.stderr || statRes.stdout || "").trim()}`);
    }
    const patchRes = gitRun(worktreeDir, ["diff", "--cached", base], env);
    if (patchRes.status !== 0) {
      fail(`git diff failed: ${(patchRes.stderr || patchRes.stdout || "").trim()}`);
    }
    return { stat: statRes.stdout, patch: patchRes.stdout };
  });

  console.log(`${taskId} · project ${proj.name} · branch ${branch} · base ${base.slice(0, 7)}`);
  console.log(`worktree: ${worktreeDir}`);
  if (!stat.trim() && !patch.trim()) {
    console.log(`\nNo changes in worktree relative to base ${base.slice(0, 7)}.`);
  } else {
    console.log("");
    if (stat.trim()) console.log(stat.trimEnd());
    if (patch.trim()) {
      console.log("");
      console.log(patch.trimEnd());
    }
  }
  process.exit(0);
}

// ---------------------------------------------------------------- merge
if (action === "merge") {
  verifyLinkedWorktree(proj.dir, worktreeDir, branch, true);
  if (git(proj.dir, ["rev-parse", "--verify", `${base}^{commit}`]) === null) {
    fail(`${taskId}: base commit ${base} was not found in ${proj.dir}.`);
  }

  // Pre-check 1: project HEAD must contain the worktree's base commit (before touching anything).
  const headSha = git(proj.dir, ["rev-parse", "--verify", "HEAD^{commit}"])?.trim();
  if (!headSha) {
    fail(`Cannot merge ${taskId}: ${proj.dir} has no valid HEAD commit.`);
  }
  const anc = gitRun(proj.dir, ["merge-base", "--is-ancestor", base, "HEAD"]);
  if (anc.status !== 0) {
    fail(
      `Cannot merge ${taskId}: project HEAD (${headSha.slice(0, 7)}) does not contain the worktree base commit (${base.slice(0, 7)}).\n` +
        "Nothing was modified in the project or worktree.\n" +
        `Suggestion: switch ${proj.dir} to a branch that contains ${base.slice(0, 7)}, or inspect with "node tools/worktree.mjs ${taskId} diff" and cherry-pick/rebase ${branch} manually.`
    );
  }

  // Pre-check 2: refuse if the project already has unresolved merge conflicts or an active merge.
  const existingConflicts = (git(proj.dir, ["diff", "--name-only", "--diff-filter=U"]) ?? "").trim();
  const mergeHeadExists = gitRun(proj.dir, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]).status === 0;
  if (existingConflicts || mergeHeadExists) {
    fail(
      `Cannot merge ${taskId}: ${proj.dir} already has an in-progress merge or unresolved conflicts.\n` +
        "Nothing was modified in the project or worktree.\n" +
        `Finish or abort the current merge in ${proj.dir} first.`
    );
  }

  // Pre-check 3: find all files touched by the worktree relative to base (without modifying the worktree).
  const touchedFiles = withWorktreeIndex(worktreeDir, (env) => {
    const namesRes = gitRun(worktreeDir, ["diff", "--cached", "--no-renames", "--name-only", "-z", base], env);
    if (namesRes.status !== 0) {
      fail(`Could not list worktree changes: ${(namesRes.stderr || namesRes.stdout || "").trim()}`);
    }
    return namesRes.stdout.split("\0").filter(Boolean).map((p) => p.replace(/\\/g, "/"));
  });
  if (!touchedFiles.length) {
    fail(
      `${taskId}: no changes in worktree relative to base ${base.slice(0, 7)}; nothing to merge.\n` +
        `To remove the empty worktree and branch, run: node tools/worktree.mjs ${taskId} discard --yes`
    );
  }

  // Pre-check 4: reject if the project has uncommitted changes in any file touched by the branch.
  const projectDirtyOut = git(proj.dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (projectDirtyOut === null) {
    fail(`Could not check git status in ${proj.dir}.`);
  }
  const dirtySet = new Set(parsePorcelainZ(projectDirtyOut).map(normCase));
  const overlap = touchedFiles.filter((f) => dirtySet.has(normCase(f)));
  if (overlap.length) {
    fail(
      `Cannot merge ${taskId}: ${proj.name} (${proj.dir}) has uncommitted changes in file(s) touched by ${branch}:\n` +
        `  ${overlap.join(", ")}\n` +
        "Nothing was modified in the project or worktree.\n" +
        `Suggestion: commit, stash, or revert those file(s) in ${proj.dir}, then run "node tools/worktree.mjs ${taskId} merge" again.`
    );
  }

  // Step 1: stage all worktree changes and commit on bridge/T-NNNN.
  const addRes = gitRun(worktreeDir, ["add", "-A"]);
  if (addRes.status !== 0) {
    fail(`git add -A failed in ${worktreeDir}: ${(addRes.stderr || addRes.stdout || "").trim()}`);
  }
  const hasStaged = gitRun(worktreeDir, ["diff", "--cached", "--quiet"]).status === 1;
  if (hasStaged) {
    const commitArgs = ["-c", "commit.gpgsign=false", ...fallbackIdentity(worktreeDir)];
    commitArgs.push("commit", "-m", `${taskId}: changes by Gemini, to review`);
    const commitRes = gitRun(worktreeDir, commitArgs);
    if (commitRes.status !== 0) {
      fail(`git commit in worktree failed: ${(commitRes.stderr || commitRes.stdout || "").trim()}`);
    }
  } else {
    const ahead = Number((git(proj.dir, ["rev-list", "--count", `${base}..${branch}`]) ?? "0").trim());
    if (ahead === 0) {
      fail(`${taskId}: no commits or changes to merge on ${branch}.`);
    }
  }

  // Step 3: squash-merge bridge/T-NNNN into the project working tree (staged, not committed).
  // git merge needs an identity too (it fails with "Committer identity unknown" on a machine or CI runner with none).
  // What was already staged before the merge (e.g. by another session sharing this folder) must not end up in the
  // task's commit: the suggested command names only the task's files.
  const stagedBefore = new Set((git(proj.dir, ["diff", "--cached", "--name-only", "-z"]) ?? "").split("\0").filter(Boolean));
  const mergeRes = gitRun(proj.dir, [...fallbackIdentity(proj.dir), "merge", "--squash", branch]);
  if (mergeRes.status !== 0) {
    const conflicts = (git(proj.dir, ["diff", "--name-only", "--diff-filter=U"]) ?? "")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    if (conflicts.length) {
      fail(
        `Merge conflict while squashing ${branch} into ${proj.name} (${proj.dir}).\n` +
          `Conflicted file(s):\n  ${conflicts.join("\n  ")}\n` +
          `Worktree (${worktreeDir}) and branch (${branch}) were NOT removed.\n` +
          `Resolve the conflicts in ${proj.dir}, stage them with "git add", commit, and then clean up with:\n` +
          `  node tools/worktree.mjs ${taskId} discard --yes\n` +
          `Or undo the merge attempt in ${proj.dir} with: git -C "${proj.dir}" reset --merge`
      );
    }
    fail(
      `git merge --squash ${branch} failed in ${proj.dir}:\n` +
        `${(mergeRes.stderr || mergeRes.stdout || "").trim()}\n` +
        `Worktree (${worktreeDir}) and branch (${branch}) were NOT removed.`
    );
  }

  // Step 4: unlink worktree_links safely first, remove worktree, and delete branch.
  const unlinked = unlinkWorktreeLinks(proj.dir, worktreeDir, proj.name);
  let rm = removeWorktree(proj.dir, worktreeDir, false);
  if (!rm.ok) {
    const remainingLinks = findWorktreeLinks(proj.dir, worktreeDir, proj.name);
    if (remainingLinks.length) {
      fail(
        `Changes were staged in ${proj.dir}, but worktree_links still remain (${remainingLinks.map((l) => l.rel).join(", ")}); ` +
          "refusing to force-remove the worktree."
      );
    }
    rm = removeWorktree(proj.dir, worktreeDir, true);
  }
  if (!rm.ok) {
    fail(
      `Changes were staged in ${proj.dir}, but could not remove worktree ${worktreeDir}: ${rm.error}\n` +
        `Branch ${branch} was kept. Clean up manually or re-run: node tools/worktree.mjs ${taskId} discard --yes`
    );
  }

  const brRes = gitRun(proj.dir, ["branch", "-D", branch]);
  if (brRes.status !== 0) {
    fail(
      `Changes were staged in ${proj.dir} and worktree ${worktreeDir} was removed, ` +
        `but could not delete branch ${branch}: ${(brRes.stderr || brRes.stdout || "").trim()}`
    );
  }

  const stagedStat = (git(proj.dir, ["diff", "--cached", "--stat"]) ?? "").trimEnd();
  const stagedAfter = (git(proj.dir, ["diff", "--cached", "--name-only", "-z"]) ?? "").split("\0").filter(Boolean);
  const taskFiles = stagedAfter.filter((f) => !stagedBefore.has(f));
  const otherStaged = stagedAfter.filter((f) => stagedBefore.has(f));
  const commitMsg = suggestedCommitMessage(taskId);
  const quoteArg = (s) => `"${s.replace(/"/g, '\\"')}"`;
  console.log(`Merged ${taskId} (squash) into ${proj.name} (${proj.dir}).`);
  if (unlinked.length) {
    console.log(`Unlinked worktree_links safely (originals untouched): ${unlinked.join(", ")}.`);
  }
  console.log(`Removed worktree ${worktreeDir} and deleted branch ${branch}.`);
  if (rm.leftover) console.log(leftoverNote(rm));
  console.log("\nStaged changes:");
  console.log(stagedStat || "(none)");
  console.log(
    "\n⚠ Commit these changes now. They are staged in the project's index: if anyone else commits in this folder first " +
      "(another session or tool sharing it), a plain `git commit` there would take them along."
  );
  if (otherStaged.length) {
    console.log(
      `⚠ ${otherStaged.length} file(s) were already staged before the merge and are NOT part of ${taskId}: ` +
        `${otherStaged.slice(0, 10).join(", ")}${otherStaged.length > 10 ? ", …" : ""}. The command below leaves them out.`
    );
  }
  console.log("\nSuggested commit command (only this task's files, whatever else is staged):");
  if (taskFiles.length) {
    console.log(`  git -C "${proj.dir}" commit -m "${commitMsg}" -- ${taskFiles.map(quoteArg).join(" ")}`);
  } else {
    console.log(`  git -C "${proj.dir}" commit -m "${commitMsg}"`);
  }
  process.exit(0);
}

// ---------------------------------------------------------------- discard
if (action === "discard") {
  let dirExists = fs.existsSync(worktreeDir);
  // An empty folder git no longer lists is what an interrupted removal leaves behind: drop it and clean up the branch.
  if (dirExists && !worktreeRegistered(proj.dir, worktreeDir) && fs.readdirSync(worktreeDir).length === 0) {
    if (yesFlag) {
      try {
        fs.rmdirSync(worktreeDir);
      } catch {}
    }
    console.log(`Note: ${worktreeDir} is an empty folder git no longer lists as a worktree${yesFlag ? " (removed)" : ""}.`);
    dirExists = false;
  }
  const branchExists = gitRun(proj.dir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).status === 0;
  if (!dirExists && !branchExists) {
    fail(`Nothing to discard for ${taskId}: worktree (${worktreeDir}) and branch (${branch}) do not exist.`);
  }
  if (dirExists) {
    verifyLinkedWorktree(proj.dir, worktreeDir, branch, false);
  }

  const links = dirExists ? findWorktreeLinks(proj.dir, worktreeDir, proj.name) : [];
  const dirtyCount = dirExists ? parsePorcelainZ(git(worktreeDir, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).length : 0;

  if (!yesFlag) {
    console.log(`Dry run — nothing was removed for ${taskId} (${proj.name}).`);
    if (links.length) {
      console.log(`  Would unlink worktree_links (originals untouched): ${links.map((l) => l.rel).join(", ")}`);
    }
    if (dirExists) {
      console.log(`  Would remove worktree: ${worktreeDir}${dirtyCount ? ` (${dirtyCount} uncommitted change(s))` : ""}`);
    }
    if (branchExists) {
      console.log(`  Would delete branch: ${branch}`);
    }
    console.log("\nRe-run with --yes to confirm:");
    console.log(`  node tools/worktree.mjs ${taskId} discard --yes`);
    process.exit(0);
  }

  let unlinked = [];
  let rm = null;
  if (dirExists) {
    unlinked = unlinkWorktreeLinks(proj.dir, worktreeDir, proj.name);
    const remainingLinks = findWorktreeLinks(proj.dir, worktreeDir, proj.name);
    if (remainingLinks.length) {
      fail(`Refusing to remove worktree: worktree_links still present (${remainingLinks.map((l) => l.rel).join(", ")}).`);
    }
    rm = removeWorktree(proj.dir, worktreeDir, true);
    if (!rm.ok) {
      fail(`Could not remove worktree ${worktreeDir}: ${rm.error}`);
    }
  } else {
    gitRun(proj.dir, ["worktree", "prune"]);
  }

  if (branchExists) {
    const brRes = gitRun(proj.dir, ["branch", "-D", branch]);
    if (brRes.status !== 0) {
      fail(`Could not delete branch ${branch}: ${(brRes.stderr || brRes.stdout || "").trim()}`);
    }
  }

  console.log(`Discarded ${taskId} (${proj.name}).`);
  if (unlinked.length) {
    console.log(`Unlinked worktree_links safely (originals untouched): ${unlinked.join(", ")}.`);
  }
  if (dirExists) console.log(`Removed worktree: ${worktreeDir}`);
  if (rm?.leftover) console.log(leftoverNote(rm));
  if (branchExists) console.log(`Deleted branch: ${branch}`);
  process.exit(0);
}
