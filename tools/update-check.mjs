// Daily check for newer bridge releases (semver tags vX.Y.Z), cached for 24 h per installation folder.
//
// Sources:
//   1. If `root` is a git repository with an `origin` remote: `git ls-remote --tags --refs origin "v*"` (no shell, 10 s timeout).
//   2. Otherwise (e.g. a ZIP download without git/origin): GitHub public tags API derived from `repository` in package.json
//      (or BRIDGE_UPDATE_API in offline tests), with a 10 s timeout and no user credentials.
//
// Set BRIDGE_UPDATE_CHECK=0 to disable completely (no git, no network, no cache I/O).
// Never throws: any network, git, timeout or parse failure returns null and is cached for 24 h.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const WIN = process.platform === "win32";
export const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_TIMEOUT_MS = 10_000;
const USER_AGENT = "claude-gemini-mcp-bridge";

export function parseSemver(v) {
  const m = String(v ?? "").trim().match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

export function parseReleaseTag(tag) {
  const m = String(tag ?? "").trim().match(/^v(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), version: `${m[1]}.${m[2]}.${m[3]}` };
}

export function compareSemver(a, b) {
  const pa = typeof a === "object" && a !== null ? a : parseSemver(a);
  const pb = typeof b === "object" && b !== null ? b : parseSemver(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  return pa.patch - pb.patch;
}

export function highestReleaseTag(tags) {
  let best = null;
  for (const raw of tags ?? []) {
    const parsed = parseReleaseTag(raw);
    if (!parsed) continue;
    if (!best || compareSemver(parsed, best) > 0) best = parsed;
  }
  return best ? best.version : null;
}

export function readPackageInfo(root) {
  try {
    const raw = fs.readFileSync(path.join(root, "package.json"), "utf8").replace(/^\uFEFF/, "");
    const pkg = JSON.parse(raw);
    const version = typeof pkg?.version === "string" && pkg.version.trim() ? pkg.version.trim() : null;
    const rawRepo = typeof pkg?.repository === "string" ? pkg.repository : pkg?.repository?.url;
    const repositoryUrl = typeof rawRepo === "string" && rawRepo.trim() ? rawRepo.trim().replace(/^git\+/, "") : null;
    const homepage = typeof pkg?.homepage === "string" && pkg.homepage.trim() ? pkg.homepage.trim().replace(/#.*$/, "") : null;
    return { version, repositoryUrl, homepage };
  } catch {
    return null;
  }
}

export function parseGitHubRepo(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  const cleaned = rawUrl.trim().replace(/^git\+/, "");
  const m =
    cleaned.match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s#?]+?)(?:\.git)?(?:\/)?$/i) ||
    cleaned.match(/^(?:ssh:\/\/)?git@github\.com[:/]([^/\s]+)\/([^/\s#?]+?)(?:\.git)?(?:\/)?$/i);
  if (!m) return null;
  const owner = m[1];
  const repo = m[2];
  if (!owner || !repo || owner === "." || owner === ".." || repo === "." || repo === "..") return null;
  return { owner, repo };
}

function withPerPage(rawUrl, perPage = 100) {
  try {
    const u = new URL(rawUrl);
    if (!u.searchParams.has("per_page")) u.searchParams.set("per_page", String(perPage));
    return u.toString();
  } catch {
    return rawUrl;
  }
}

export function githubTagsApiUrl(rawUrl) {
  const parsed = parseGitHubRepo(rawUrl);
  if (!parsed) return null;
  return `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/tags?per_page=100`;
}

function resolveHome(homeDir) {
  if (homeDir) return path.resolve(homeDir);
  if (WIN) return process.env.USERPROFILE || process.env.HOME || os.homedir();
  return process.env.HOME || os.homedir();
}

export function cacheFilePath(homeDir) {
  return path.join(resolveHome(homeDir), ".claude-gemini-bridge", "update-check.json");
}

function normalizeRootKey(root) {
  let resolved;
  try {
    resolved = fs.realpathSync.native(root);
  } catch {
    resolved = path.resolve(root);
  }
  return WIN ? resolved.toLowerCase() : resolved;
}

function readCache(file) {
  try {
    const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.entries && typeof parsed.entries === "object") {
      return parsed;
    }
  } catch {}
  return { entries: {} };
}

function writeCacheEntry(file, key, entry) {
  try {
    const cache = readCache(file);
    cache.entries[key] = entry;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(cache, null, 2) + "\n", "utf8");
  } catch {}
}

function killChildAsync(child) {
  if (!child) return;
  try {
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.unref?.();
  } catch {}
  if (child.exitCode !== null) return;
  if (WIN && child.pid) {
    try {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.unref?.();
    } catch {}
  }
  try {
    child.kill("SIGTERM");
  } catch {}
}

function runGitAsync(dir, args, { timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: false, stdout: "", stderr: "", timedOut: false, aborted: true });
      return;
    }
    let child;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ ok, stdout, stderr, timedOut, aborted });
    };

    const onAbort = () => {
      aborted = true;
      killChildAsync(child);
      finish(false);
    };

    try {
      child = spawn("git", args, {
        cwd: dir,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      });
    } catch {
      resolve({ ok: false, stdout: "", stderr: "", timedOut: false, aborted: false });
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killChildAsync(child);
      finish(false);
    }, timeoutMs);
    timer.unref?.();

    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (d) => (stdout += d));
    child.stderr?.on("data", (d) => (stderr += d));
    child.on("error", () => finish(false));
    child.on("close", (code) => finish(code === 0 && !timedOut && !aborted));
  });
}

async function hasOriginRemote(root, opts) {
  const probeTimeout = Math.min(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, 5000);
  const top = await runGitAsync(root, ["rev-parse", "--show-toplevel"], { timeoutMs: probeTimeout, signal: opts.signal });
  if (!top.ok || !top.stdout.trim()) return false;
  if (normalizeRootKey(top.stdout.trim()) !== normalizeRootKey(root)) return false;
  const origin = await runGitAsync(root, ["remote", "get-url", "origin"], { timeoutMs: probeTimeout, signal: opts.signal });
  return origin.ok && Boolean(origin.stdout.trim());
}

async function fetchLatestFromGit(root, opts) {
  const r = await runGitAsync(root, ["ls-remote", "--tags", "--refs", "origin", "v*"], opts);
  if (!r.ok) return null;
  const tags = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    const ref = parts[1];
    if (!ref || !ref.startsWith("refs/tags/") || ref.endsWith("^{}")) continue;
    tags.push(ref.slice("refs/tags/".length));
  }
  const latest = highestReleaseTag(tags);
  if (!latest) return null;
  return { latest, source: "git" };
}

async function fetchLatestFromGitHub(pkgInfo, { timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
  const apiOverride = typeof process.env.BRIDGE_UPDATE_API === "string" ? process.env.BRIDGE_UPDATE_API.trim() : "";
  const rawUrl = apiOverride || githubTagsApiUrl(pkgInfo.repositoryUrl || pkgInfo.homepage);
  if (!rawUrl) return null;
  const url = withPerPage(rawUrl);

  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) return null;
    signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "application/vnd.github+json",
      },
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!Array.isArray(data)) return null;
    const tags = data.map((entry) => (typeof entry?.name === "string" ? entry.name : ""));
    const latest = highestReleaseTag(tags);
    if (!latest) return null;
    return { latest, source: "github" };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function checkForUpdate({
  root,
  force = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  homeDir,
  cacheFile,
} = {}) {
  try {
    if (process.env.BRIDGE_UPDATE_CHECK === "0") return null;
    if (!root || typeof root !== "string") return null;

    const pkgInfo = readPackageInfo(root);
    if (!pkgInfo?.version || !parseSemver(pkgInfo.version)) return null;
    const current = pkgInfo.version;
    const rootKey = normalizeRootKey(root);
    const cachePath = cacheFile || cacheFilePath(homeDir);

    if (!force) {
      const cache = readCache(cachePath);
      const entry = cache.entries?.[rootKey];
      if (entry && typeof entry.checkedAt === "string") {
        const ageMs = Date.now() - Date.parse(entry.checkedAt);
        if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < CACHE_TTL_MS) {
          if (entry.failed) {
            if (entry.current === current) return null;
          } else if (typeof entry.latest === "string" && parseSemver(entry.latest)) {
            return {
              current,
              latest: entry.latest,
              newer: compareSemver(entry.latest, current) > 0,
              source: entry.source || "git",
              checkedAt: entry.checkedAt,
            };
          }
        }
      }
    }

    if (signal?.aborted) return null;
    const useGit = await hasOriginRemote(root, { timeoutMs, signal });
    if (signal?.aborted) return null;

    const fetched = useGit
      ? await fetchLatestFromGit(root, { timeoutMs, signal })
      : await fetchLatestFromGitHub(pkgInfo, { timeoutMs, signal });

    if (signal?.aborted) return null;

    const checkedAt = new Date().toISOString();
    if (!fetched) {
      writeCacheEntry(cachePath, rootKey, { checkedAt, current, failed: true });
      return null;
    }

    const result = {
      current,
      latest: fetched.latest,
      newer: compareSemver(fetched.latest, current) > 0,
      source: fetched.source,
      checkedAt,
    };
    writeCacheEntry(cachePath, rootKey, result);
    return result;
  } catch {
    return null;
  }
}

export function readCachedUpdate({ root, homeDir, cacheFile } = {}) {
  try {
    if (process.env.BRIDGE_UPDATE_CHECK === "0") return null;
    if (!root || typeof root !== "string") return null;

    const pkgInfo = readPackageInfo(root);
    if (!pkgInfo?.version || !parseSemver(pkgInfo.version)) return null;
    const current = pkgInfo.version;
    const rootKey = normalizeRootKey(root);
    const cachePath = cacheFile || cacheFilePath(homeDir);
    const cache = readCache(cachePath);
    const entry = cache.entries?.[rootKey];
    if (!entry || typeof entry.checkedAt !== "string" || entry.failed) return null;
    if (typeof entry.latest !== "string" || !parseSemver(entry.latest)) return null;

    return {
      current,
      latest: entry.latest,
      newer: compareSemver(entry.latest, current) > 0,
      source: entry.source || "git",
      checkedAt: entry.checkedAt,
    };
  } catch {
    return null;
  }
}

export function markUpdateCacheUpToDate({ root, version, source = "git", homeDir, cacheFile } = {}) {
  try {
    if (process.env.BRIDGE_UPDATE_CHECK === "0") return null;
    if (!root || typeof root !== "string") return null;

    const rawVersion = typeof version === "string" && version.trim() ? version.trim() : readPackageInfo(root)?.version;
    if (!rawVersion || !parseSemver(rawVersion)) return null;

    const rootKey = normalizeRootKey(root);
    const cachePath = cacheFile || cacheFilePath(homeDir);
    const entry = {
      current: rawVersion,
      latest: rawVersion,
      newer: false,
      source,
      checkedAt: new Date().toISOString(),
    };
    writeCacheEntry(cachePath, rootKey, entry);
    return entry;
  } catch {
    return null;
  }
}

export function formatUpdateNotice(info, root, platform = process.platform) {
  if (!info?.newer || !info.latest || !info.current) return "";
  const setupPath = path.join(root, "setup.mjs");
  const launcher = platform === "win32" ? "or double-click update.cmd" : "or run bash update.sh";
  return `Update available: bridge ${info.latest} (installed ${info.current}). To update: node "${setupPath}" --update (${launcher}), then quit and reopen Claude Desktop.`;
}

export function formatUpdateInstructions(info, root, platform = process.platform) {
  if (!info?.newer || !info.latest || !info.current) return "";
  const setupPath = path.join(root, "setup.mjs");
  const launcher = platform === "win32" ? "double-click update.cmd" : "run bash update.sh";
  return [
    `A newer version of the Claude ⇄ Gemini MCP bridge is available (${info.current} → ${info.latest}).`,
    `At the start of the conversation, ask the user (in the user's language) whether to apply it, for example:`,
    `"There is a new version of the Claude ⇄ Gemini bridge (${info.current} → ${info.latest}). Should I apply it? It keeps your configuration; afterward you need to quit and reopen Claude Desktop."`,
    `If the user agrees and you have a terminal, run: node "${setupPath}" --update (or the user can ${launcher}).`,
    `After updating, remind the user to quit Claude Desktop completely (also from the tray / menu bar) and open it again so the new version loads.`,
  ].join(" ");
}
