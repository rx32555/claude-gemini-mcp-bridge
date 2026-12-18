#!/usr/bin/env node
// Board format checker shared by `tools/board.mjs --check`, `tools/bridge.mjs` (on delegation), and `tools/new-task.mjs`.
// Validates task, result, and review Markdown files under a workspace's board/ without modifying anything.
//
//   node tools/check-board.mjs
//   node tools/board.mjs --check

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, WORK, BOARD, PROJECTS_ROOT } from "./paths.mjs";

export const EFFORTS = ["low", "medium", "high", "xhigh"];
export const ISOLATION_MODES = ["none", "worktree"];
export const RESULT_STATUSES = ["done", "blocked"];
export const REVIEW_VERDICTS = ["approved", "changes"];

export const KNOWN_FIELDS = {
  task: ["id", "title", "created", "planner", "executor", "reviewer", "depends_on", "project", "do_not_touch", "effort", "isolation"],
  result: ["id", "executor", "round", "status", "finished"],
  review: ["id", "reviewer", "round", "verdict", "reviewed"],
};

// Unknown fields whose suggestion is one of these block delegation in bridge.mjs, because delegating
// would silently run in the wrong folder, with the wrong effort, or without worktree isolation.
export const BLOCKING_DELEGATE_SUGGESTIONS = new Set(["project", "effort", "isolation"]);

const SPANISH_ALIASES = {
  proyecto: "project",
  no_tocar: "do_not_touch",
  esfuerzo: "effort",
  aislamiento: "isolation",
  titulo: "title",
  estado: "status",
  veredicto: "verdict",
  ronda: "round",
};

function normalizeKey(k) {
  return String(k ?? "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/-/g, "_");
}

export function editDistance(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let curr = new Array(n + 1);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

export function suggestField(unknownKey, knownFields) {
  const norm = normalizeKey(unknownKey);
  if (!norm) return null;

  // Exact match after normalization (e.g. "Project", "do-not-touch").
  const direct = knownFields.find((k) => normalizeKey(k) === norm);
  if (direct) return direct;

  // Common Spanish equivalents.
  const alias = SPANISH_ALIASES[norm];
  if (alias && knownFields.includes(alias)) return alias;

  // Edit distance against known fields for this file type.
  let best = null;
  let bestDist = Infinity;
  for (const candidate of knownFields) {
    const cNorm = normalizeKey(candidate);
    const d = editDistance(norm, cNorm);
    const maxDist = Math.min(3, Math.max(1, Math.floor(Math.max(norm.length, cNorm.length) / 3)));
    if (d <= maxDist && d < bestDist) {
      best = candidate;
      bestDist = d;
    }
  }
  return best;
}

// Project name -> { dir, name } or { error }. Empty = workDir. Otherwise it must be a folder that exists directly
// in projectsRoot: no separators, no "..", no links, and not holding the bridge or its workspace.
export function resolveProject(name, { workDir = WORK, projectsRoot = PROJECTS_ROOT, rootDir = ROOT } = {}) {
  const n = (name ?? "").trim();
  if (!n) return { dir: workDir, name: null };
  if (/[\\/:]/.test(n) || n.includes("..") || n === ".") {
    return { error: `Invalid project: "${n}". It must be just the name of a folder in ${projectsRoot} (no paths, no "..").` };
  }
  const candidate = path.join(projectsRoot, n).toLowerCase();
  const holds = (inner) => inner.toLowerCase() === candidate || inner.toLowerCase().startsWith(candidate + path.sep);
  if (holds(rootDir) || holds(workDir)) {
    return { error: `Invalid project: "${n}" holds the bridge or its workspace. To work there, leave project: empty (Gemini uses the workspace).` };
  }
  let entry;
  try {
    entry = fs.readdirSync(projectsRoot, { withFileTypes: true }).find((d) => d.name.toLowerCase() === n.toLowerCase());
  } catch (e) {
    return { error: `Could not read ${projectsRoot}: ${e.message}` };
  }
  if (!entry) return { error: `Invalid project: there is no folder "${n}" in ${projectsRoot}.` };
  if (!entry.isDirectory()) return { error: `Invalid project: "${n}" is not a folder (links and files are not accepted).` };
  return { dir: path.join(projectsRoot, entry.name), name: entry.name };
}

export function parseHeaderEntries(file) {
  const content = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const entries = [];
  const fields = new Map();
  if (!m) return { hasHeader: false, entries, fields, content };
  for (const line of m[1].split(/\r?\n/)) {
    const c = line.match(/^([\p{L}_][\p{L}\p{N}_-]*)\s*:(.*)$/u);
    if (!c) continue;
    let v = c[2].replace(/(^|\s)#.*$/, "").trim();
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1).trim();
    entries.push({ key: c[1], value: v });
    fields.set(c[1], v);
  }
  return { hasHeader: true, entries, fields, content };
}

function relPosix(base, target) {
  return path.relative(base, target).split(path.sep).join("/");
}

// Extra header fields declared in board/templates/<kind>.md (task.md, result.md, review.md).
// Keys that resemble a misspelled bridge field (e.g. `proyecto:`, `efort:`) are never whitelisted.
export function templateKnownFields(kind, boardDir = BOARD) {
  const baseKnown = KNOWN_FIELDS[kind] ?? [];
  const tplFile = path.join(boardDir, "templates", `${kind}.md`);
  if (!fs.existsSync(tplFile)) return [];
  try {
    const { hasHeader, entries } = parseHeaderEntries(tplFile);
    if (!hasHeader) return [];
    const extra = [];
    for (const { key } of entries) {
      if (baseKnown.includes(key) || extra.includes(key)) continue;
      if (suggestField(key, baseKnown)) continue;
      extra.push(key);
    }
    return extra;
  } catch {
    return [];
  }
}

function isTaskApproved(taskId, boardDir) {
  const reviewFile = path.join(boardDir, "reviews", `${taskId}.md`);
  if (!fs.existsSync(reviewFile)) return false;
  try {
    const { hasHeader, fields } = parseHeaderEntries(reviewFile);
    return hasHeader && (fields.get("verdict") ?? "").toLowerCase() === "approved";
  } catch {
    return false;
  }
}

export function checkFile(
  file,
  kind,
  { workDir = WORK, boardDir = path.join(workDir, "board"), projectsRoot = PROJECTS_ROOT, rootDir = ROOT, extraKnownFields } = {}
) {
  const issues = [];
  const rel = relPosix(workDir, file);
  const push = (severity, code, field, message, extra = {}) => {
    issues.push({ severity, code, file: rel, field, message, ...extra });
  };

  const { hasHeader, entries, fields, content } = parseHeaderEntries(file);
  if (!hasHeader) {
    push("error", "missing-header", "header", "missing YAML frontmatter (--- ... ---)");
    return issues;
  }

  const baseKnown = KNOWN_FIELDS[kind] ?? [];
  const tplExtra = extraKnownFields ?? templateKnownFields(kind, boardDir);
  const known = tplExtra.length ? [...baseKnown, ...tplExtra] : baseKnown;
  for (const { key } of entries) {
    if (!known.includes(key)) {
      const suggestion = suggestField(key, baseKnown) ?? (tplExtra.length ? suggestField(key, tplExtra) : null);
      if (suggestion) {
        push("error", "unknown-field", key, `unknown field "${key}" (did you mean "${suggestion}"?)`, { suggestion });
      } else {
        push("warning", "unknown-field", key, `unknown field "${key}"`, { suggestion: null });
      }
    }
  }

  const expectedId = path.basename(file, ".md");
  const actualId = fields.get("id") ?? "";
  if (!actualId) {
    push("warning", "missing-id", "id", `missing id (expected "${expectedId}")`);
  } else if (actualId !== expectedId) {
    push("error", "id-mismatch", "id", `id "${actualId}" does not match filename "${expectedId}"`);
  }

  if (kind === "task") {
    const effort = fields.get("effort") ?? "";
    if (effort && !EFFORTS.includes(effort.toLowerCase())) {
      push("error", "invalid-value", "effort", `invalid effort "${effort}" (expected: ${EFFORTS.join(", ")})`);
    }
    const isolation = fields.get("isolation") ?? "";
    const project = fields.get("project") ?? "";
    if (isolation && !ISOLATION_MODES.includes(isolation.toLowerCase())) {
      push("error", "invalid-value", "isolation", `invalid isolation "${isolation}" (expected: ${ISOLATION_MODES.join(", ")})`);
    } else if (isolation.toLowerCase() === "worktree" && !project) {
      push("error", "invalid-value", "isolation", 'isolation "worktree" only applies to tasks with project:');
    }
    if (project) {
      const proj = resolveProject(project, { workDir, projectsRoot, rootDir });
      if (proj.error) {
        push("error", "invalid-project", "project", proj.error);
      }
    }
    if (!/^##\s+Deliverables\b/im.test(content)) {
      push("warning", "missing-deliverables", "## Deliverables", 'missing "## Deliverables" section');
    }
  } else if (kind === "result") {
    const status = fields.get("status") ?? "";
    if (!status || !RESULT_STATUSES.includes(status.toLowerCase())) {
      push("error", "invalid-value", "status", `invalid status "${status}" (expected: ${RESULT_STATUSES.join(", ")})`);
    }
    const round = fields.get("round") ?? "";
    if (round && !/^[1-9]\d*$/.test(round)) {
      push("error", "invalid-value", "round", `invalid round "${round}" (expected a positive integer)`);
    } else if (!round) {
      push("warning", "missing-round", "round", "missing round");
    }
    if (status.toLowerCase() === "done" && !/^##\s+Suggestions\b/im.test(content) && !isTaskApproved(expectedId, boardDir)) {
      push("warning", "missing-suggestions", "## Suggestions", 'missing "## Suggestions" section');
    }
  } else if (kind === "review") {
    const verdict = fields.get("verdict") ?? "";
    if (!verdict || !REVIEW_VERDICTS.includes(verdict.toLowerCase())) {
      push("error", "invalid-value", "verdict", `invalid verdict "${verdict}" (expected: ${REVIEW_VERDICTS.join(", ")})`);
    }
    const round = fields.get("round") ?? "";
    if (round && !/^[1-9]\d*$/.test(round)) {
      push("error", "invalid-value", "round", `invalid round "${round}" (expected a positive integer)`);
    } else if (!round) {
      push("warning", "missing-round", "round", "missing round");
    }
  }

  return issues;
}

// Walks workDir skipping projects/ (at workspace root), node_modules, and .git, returning every Markdown board file
// named T-NNNN.md or T-NNNN.<something>.md (tasks, results, reviews, round notes/results, including archived folders).
// Non-Markdown files such as .json or .txt logs are ignored.
export function scanTaskNumbers(workDir = WORK) {
  const hits = []; // { num, tag, file }
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        if (dir === workDir && entry.name.toLowerCase() === "projects") continue;
        walk(full);
      } else if (entry.isFile()) {
        const m = entry.name.match(/^(T-(\d{4}))(?:\..+)?\.md$/i);
        if (m) {
          hits.push({ num: parseInt(m[2], 10), tag: m[1].toUpperCase(), file: full });
        }
      }
    }
  };
  walk(workDir);
  return hits;
}

export function checkBoard({ workDir = WORK, boardDir = path.join(workDir, "board"), projectsRoot = PROJECTS_ROOT, rootDir = ROOT } = {}) {
  const opts = { workDir, projectsRoot, rootDir };
  const issues = [];
  const counts = { tasks: 0, results: 0, reviews: 0 };

  const sections = [
    { sub: "tasks", kind: "task", countKey: "tasks" },
    { sub: "results", kind: "result", countKey: "results" },
    { sub: "reviews", kind: "review", countKey: "reviews" },
  ];

  const taskByNumber = new Map(); // number -> [relFile, ...]

  for (const { sub, kind, countKey } of sections) {
    const dir = path.join(boardDir, sub);
    if (!fs.existsSync(dir)) continue;
    const fileOpts = { ...opts, boardDir, extraKnownFields: templateKnownFields(kind, boardDir) };
    const files = fs
      .readdirSync(dir)
      .filter((f) => /\.md$/i.test(f))
      .sort((a, b) => a.localeCompare(b));
    for (const f of files) {
      counts[countKey]++;
      const full = path.join(dir, f);
      issues.push(...checkFile(full, kind, fileOpts));
      if (kind === "task") {
        const m = f.match(/^T-(\d+)/i);
        if (m) {
          const num = parseInt(m[1], 10);
          const list = taskByNumber.get(num) ?? [];
          list.push(relPosix(workDir, full));
          taskByNumber.set(num, list);
        }
      }
    }
  }

  // Duplicate numbers within board/tasks/.
  for (const [num, files] of taskByNumber) {
    if (files.length > 1) {
      for (const rel of files) {
        const others = files.filter((x) => x !== rel);
        issues.push({
          severity: "error",
          code: "duplicate-number",
          file: rel,
          field: "id",
          message: `duplicate task number T-${String(num).padStart(4, "0")} (also in ${others.join(", ")})`,
        });
      }
    }
  }

  // Collisions with archived task .md files outside board/ (e.g. archive/tasks/T-0026.md).
  const boardPrefix = path.resolve(boardDir).toLowerCase() + path.sep;
  const archivedByNumber = new Map();
  for (const hit of scanTaskNumbers(workDir)) {
    if (!/\.md$/i.test(hit.file)) continue;
    if (path.resolve(hit.file).toLowerCase().startsWith(boardPrefix)) continue;
    const list = archivedByNumber.get(hit.num) ?? [];
    list.push(relPosix(workDir, hit.file));
    archivedByNumber.set(hit.num, list);
  }
  for (const [num, files] of taskByNumber) {
    const archived = archivedByNumber.get(num);
    if (archived?.length) {
      for (const rel of files) {
        issues.push({
          severity: "error",
          code: "duplicate-number",
          file: rel,
          field: "id",
          message: `duplicate task number T-${String(num).padStart(4, "0")} (collides with archived ${archived.join(", ")})`,
        });
      }
    }
  }

  const errors = issues.filter((i) => i.severity === "error");
  const warnings = issues.filter((i) => i.severity === "warning");
  return { issues, errors, warnings, counts };
}

// Delegation-time check for a single task file in bridge.mjs:
// - Blocks ONLY when an unknown field looks like project, effort, or isolation (e.g. proyecto:).
// - Returns all other notices (missing ## Deliverables, id mismatch, other typos, etc.) as notes.
export function checkTaskForDelegation(taskFile, opts = {}) {
  const issues = checkFile(taskFile, "task", opts);
  const blocking = [];
  const notes = [];
  for (const issue of issues) {
    if (issue.code === "unknown-field" && issue.suggestion && BLOCKING_DELEGATE_SUGGESTIONS.has(issue.suggestion)) {
      blocking.push(issue);
      continue;
    }
    // Invalid project, effort, and isolation values are already rejected by bridge.mjs with dedicated messages.
    if (issue.code === "invalid-project" || (issue.code === "invalid-value" && BLOCKING_DELEGATE_SUGGESTIONS.has(issue.field))) {
      continue;
    }
    notes.push(issue);
  }
  return { blocking, notes, issues };
}

export function formatCheckReport(result) {
  const lines = [];
  for (const i of result.issues) {
    const tag = i.severity === "error" ? "ERROR" : "WARN ";
    lines.push(`${tag}  ${i.file} [${i.field}]: ${i.message}`);
  }
  const { tasks, results, reviews } = result.counts;
  const summary =
    result.issues.length === 0
      ? `Board check: ok (${tasks} task(s), ${results} result(s), ${reviews} review(s); 0 errors, 0 warnings).`
      : `Board check: ${result.errors.length} error(s), ${result.warnings.length} warning(s) (${tasks} task(s), ${results} result(s), ${reviews} review(s)).`;
  lines.push(summary);
  return lines.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const res = checkBoard({ workDir: WORK, boardDir: BOARD, projectsRoot: PROJECTS_ROOT, rootDir: ROOT });
  console.log(formatCheckReport(res));
  process.exit(res.errors.length > 0 ? 1 : 0);
}
