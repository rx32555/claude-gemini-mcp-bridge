#!/usr/bin/env node
// Waits until Gemini finishes a delegated task and then shows how it ended. Meant for Claude to run in the background
// right after gemini_delegate_task: it returns only when there is something to review, without polling through the model.
// It only reads local files (work/board/logs/T-NNNN.state.json): it never calls Gemini or Claude.
//
//   node wait.mjs T-0001          -> waits up to the task's agy time limit + 3 min
//   node wait.mjs T-0001 45       -> waits at most 45 min
//
// Exit code: 0 if it finished well (result from this round, integrity ok, no do_not_touch path touched);
// 1 if it finished with something to look at; 2 if there is no record or the wait ran out.

import { WORK as ROOT, BOARD, LOGS } from "./paths.mjs";
import { formatOutcome, formatStaleRunning, readState } from "./outcome.mjs";

const [id, maxArg] = process.argv.slice(2);
if (!/^T-\d{4}$/.test(id ?? "")) {
  console.error("Usage: node wait.mjs T-NNNN [minutes]");
  process.exit(2);
}

const DEFAULT_MINUTES = Number(process.env.AGY_MINUTES ?? 20);
const since = Date.now();
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

let d = readState(id, LOGS);
// Right after delegating, the state file may take a moment to appear.
while (!d && Date.now() - since < 60000) {
  await sleep(5000);
  d = readState(id, LOGS);
}
if (!d) {
  const missing = formatOutcome(id, null, { workDir: ROOT, boardDir: BOARD, logsDir: LOGS });
  console.log(missing.text);
  process.exit(missing.exitCode);
}

// The bridge stores the task's time limit in the state (the project's, from config/projects.json "minutes").
const limit = Number(d.minutes ?? DEFAULT_MINUTES);
const maxMin = Number(maxArg ?? limit + 3);
while (true) {
  d = readState(id, LOGS) ?? d;
  if (d.status !== "running") break;
  const minutes = (Date.now() - Date.parse(d.started)) / 60000;
  if (minutes > limit + 2) {
    const stale = formatStaleRunning(id, d, { defaultMinutes: DEFAULT_MINUTES });
    console.log(stale.text);
    process.exit(stale.exitCode);
  }
  if ((Date.now() - since) / 60000 > maxMin) {
    console.log(`${id}: still running; stopped waiting after ${maxMin} min. Run wait.mjs ${id} again.`);
    process.exit(2);
  }
  await sleep(10000);
}

const outcome = formatOutcome(id, d, { workDir: ROOT, boardDir: BOARD, logsDir: LOGS });
console.log(outcome.text);
process.exit(outcome.exitCode);
