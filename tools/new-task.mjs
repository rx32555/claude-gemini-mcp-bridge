#!/usr/bin/env node
// Creates board/tasks/T-NNNN.md from the workspace's board/templates/task.md using the next free task number
// across the entire workspace (including archived folders, excluding projects/, node_modules and .git).
//
//   node tools/new-task.mjs "<title>" [--project X] [--effort low|medium|high|xhigh]
//     [--isolation worktree|none] [--do-not-touch a,b] [--depends T-0001,T-0002]

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, WORK, BOARD, PROJECTS_ROOT } from "./paths.mjs";
import { EFFORTS, ISOLATION_MODES, resolveProject, scanTaskNumbers } from "./check-board.mjs";

const USAGE =
  'Usage: node tools/new-task.mjs "<title>" [--project X] [--effort low|medium|high|xhigh] ' +
  "[--isolation worktree|none] [--do-not-touch a,b] [--depends T-0001,T-0002]";

export const MAX_TASK_NUMBER = 9999;

export function formatTaskId(num) {
  if (!Number.isInteger(num) || num < 1 || num > MAX_TASK_NUMBER) {
    throw new RangeError(`Task number must be between 1 and ${MAX_TASK_NUMBER} (got ${num}).`);
  }
  return `T-${String(num).padStart(4, "0")}`;
}

export function localIsoTimestamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function nextTaskNumber(workDir = WORK) {
  const hits = scanTaskNumbers(workDir);
  let max = 0;
  for (const h of hits) {
    if (h.num > max) max = h.num;
  }
  return max + 1;
}

export function renderTaskFromTemplate(templateText, values) {
  const eol = templateText.includes("\r\n") ? "\r\n" : "\n";
  const clean = templateText.replace(/^\uFEFF/, "");
  const m = clean.match(/^---\r?\n([\s\S]*?)\r?\n---([\s\S]*)$/);
  if (!m) {
    throw new Error("Task template is missing YAML frontmatter (--- ... ---).");
  }
  const frontmatterLines = m[1].split(/\r?\n/);
  const body = m[2];
  const placed = new Set();

  const updatedLines = frontmatterLines.map((line) => {
    const c = line.match(/^([\p{L}_][\p{L}\p{N}_-]*)\s*:(.*)$/u);
    if (!c) return line;
    const key = c[1];
    if (!values.has(key)) return line;
    placed.add(key);
    return `${key}: ${values.get(key)}`;
  });

  for (const [key, val] of values) {
    if (!placed.has(key)) {
      updatedLines.push(`${key}: ${val}`);
    }
  }

  const id = values.get("id");
  const updatedBody = id ? body.replace(/\bT-0000\b/g, id) : body;
  return `---${eol}${updatedLines.join(eol)}${eol}---${updatedBody}`;
}

export function createTask(
  { title, project = "", effort = "", isolation = "", doNotTouch = "", depends = "", startNumber = null, now = new Date() },
  { workDir = WORK, boardDir = path.join(workDir, "board"), projectsRoot = PROJECTS_ROOT, rootDir = ROOT } = {}
) {
  const cleanTitle = String(title ?? "").trim();
  if (!cleanTitle) return { error: "Task title cannot be empty." };

  let projectName = "";
  if (String(project ?? "").trim()) {
    const proj = resolveProject(project, { workDir, projectsRoot, rootDir });
    if (proj.error) return { error: proj.error };
    projectName = proj.name;
  }

  const cleanEffort = String(effort ?? "").trim().toLowerCase();
  if (cleanEffort && !EFFORTS.includes(cleanEffort)) {
    return { error: `Invalid --effort "${effort}". Use one of: ${EFFORTS.join(", ")}.` };
  }

  const cleanIsolation = String(isolation ?? "").trim().toLowerCase();
  if (cleanIsolation && !ISOLATION_MODES.includes(cleanIsolation)) {
    return { error: `Invalid --isolation "${isolation}". Use one of: ${ISOLATION_MODES.join(", ")}.` };
  }
  if (cleanIsolation === "worktree" && !projectName) {
    return { error: 'Invalid --isolation "worktree": worktree isolation only applies to tasks with --project.' };
  }

  const cleanDnt = String(doNotTouch ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .join(", ");

  const depItems = String(depends ?? "")
    .replace(/^\[|\]$/g, "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

  const templateCandidates = [
    path.join(boardDir, "templates", "task.md"),
    path.join(rootDir, "work", "board", "templates", "task.md"),
  ];
  const templatePath = templateCandidates.find((p) => fs.existsSync(p));
  if (!templatePath) {
    return { error: `Task template not found (checked ${templateCandidates.join(", ")}).` };
  }
  const templateText = fs.readFileSync(templatePath, "utf8");

  const created = localIsoTimestamp(now);
  let num = Number.isInteger(startNumber) && startNumber > 0 ? startNumber : nextTaskNumber(workDir);
  if (num > MAX_TASK_NUMBER) {
    return { error: `Task number ${num} exceeds the 4-digit limit (T-${MAX_TASK_NUMBER}); no task file created.` };
  }

  const tasksDir = path.join(boardDir, "tasks");
  fs.mkdirSync(tasksDir, { recursive: true });

  for (let attempt = 0; attempt < 200; attempt++) {
    if (num > MAX_TASK_NUMBER) {
      return { error: `Task number ${num} exceeds the 4-digit limit (T-${MAX_TASK_NUMBER}); no task file created.` };
    }
    const id = formatTaskId(num);
    const values = new Map([
      ["id", id],
      ["title", cleanTitle],
      ["created", created],
    ]);
    if (depItems.length) values.set("depends_on", `[${depItems.join(", ")}]`);
    if (projectName) values.set("project", projectName);
    if (cleanDnt) values.set("do_not_touch", cleanDnt);
    if (cleanEffort) values.set("effort", cleanEffort);
    if (cleanIsolation) values.set("isolation", cleanIsolation);

    const content = renderTaskFromTemplate(templateText, values);
    const filePath = path.join(tasksDir, `${id}.md`);
    try {
      fs.writeFileSync(filePath, content, { encoding: "utf8", flag: "wx" });
      return { id, num, filePath };
    } catch (e) {
      if (e?.code === "EEXIST") {
        num++;
        continue;
      }
      return { error: `Could not write ${filePath}: ${e.message}` };
    }
  }
  return { error: "Could not allocate a free task file after 200 attempts." };
}

function parseArgs(argv) {
  const opts = { title: null, project: "", effort: "", isolation: "", doNotTouch: "", depends: "", help: false };
  const mapFlag = {
    "--project": "project",
    "--effort": "effort",
    "--isolation": "isolation",
    "--do-not-touch": "doNotTouch",
    "--depends": "depends",
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      return opts;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const flag = eq >= 0 ? arg.slice(0, eq) : arg;
      const key = mapFlag[flag];
      if (!key) return { error: `Unknown option: ${flag}` };
      if (eq >= 0) {
        opts[key] = arg.slice(eq + 1);
      } else {
        if (i + 1 >= argv.length) return { error: `Option ${flag} requires a value.` };
        opts[key] = argv[++i];
      }
    } else {
      positional.push(arg);
    }
  }
  if (positional.length === 0) return { error: "Missing task title." };
  if (positional.length > 1) return { error: `Unexpected extra argument "${positional[1]}" (quote the title if it contains spaces).` };
  opts.title = positional[0];
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (parsed.error) {
    console.error(`Error: ${parsed.error}\n${USAGE}`);
    process.exit(2);
  }
  const res = createTask(parsed, { workDir: WORK, boardDir: BOARD, projectsRoot: PROJECTS_ROOT, rootDir: ROOT });
  if (res.error) {
    console.error(`Error: ${res.error}`);
    process.exit(1);
  }
  console.log(`Created ${res.id}: ${res.filePath}`);
}
