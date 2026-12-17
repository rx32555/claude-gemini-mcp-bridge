#!/usr/bin/env node
// Self-test of the bridge: syntax of every script, the three MCP servers start and list their tools, input validation
// answers, and the board prints. It never runs agy or claude, so it costs no tokens or quota.
//
//   node tools/selftest.mjs      (also: npm test)

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let failures = 0;
const good = (t) => console.log(`    \x1b[32m✓\x1b[0m ${t}`);
const bad = (t) => {
  failures++;
  console.log(`    \x1b[31m✗\x1b[0m ${t}`);
};

// 1. Syntax
const scripts = [path.join(ROOT, "setup.mjs"), ...fs.readdirSync(path.join(ROOT, "tools")).filter((f) => f.endsWith(".mjs")).map((f) => path.join(ROOT, "tools", f))];
for (const s of scripts) {
  const r = spawnSync(process.execPath, ["--check", s], { encoding: "utf8" });
  if (r.status === 0) good(`syntax ${path.relative(ROOT, s)}`);
  else bad(`syntax ${path.relative(ROOT, s)}: ${r.stderr.trim().split(/\r?\n/)[0]}`);
}

// 2. Dependencies
if (!fs.existsSync(path.join(ROOT, "node_modules", "@modelcontextprotocol", "sdk"))) {
  bad("node_modules is missing: run `npm ci` (or node setup.mjs).");
  process.exit(1);
}

// 3. MCP servers
// Reset BRIDGE_DEPTH=0 so selftest passes even when run by an agent launched by the bridge,
// and point AGY_PATH/CLAUDE_PATH at nonexistent paths so the real CLIs can never be invoked.
const { connect } = await import(pathToFileURL(path.join(ROOT, "tools", "mcp-client.mjs")).href);
const serverEnv = {
  BRIDGE_DEPTH: "0",
  BRIDGE_UPDATE_CHECK: "0",
  AGY_PATH: path.join(ROOT, "tools", "__nonexistent-agy__"),
  CLAUDE_PATH: path.join(ROOT, "tools", "__nonexistent-claude__"),
};
const expected = {
  gemini: ["gemini_delegate_task", "gemini_status", "gemini_wait", "gemini_ask"],
  claude: ["claude_ask", "claude_review_task"],
  board: ["read_text_file", "write_file", "list_directory"],
};
for (const [name, tools] of Object.entries(expected)) {
  let client;
  try {
    // Always test this folder's bridge.mjs and filesystem server, while keeping config/mcp-servers.json env underneath serverEnv.
    client = await connect(name, { quiet: true, local: true, extraEnv: serverEnv });
    const listed = (await client.listTools()).tools.map((t) => t.name);
    const missing = tools.filter((t) => !listed.includes(t));
    if (missing.length) bad(`server ${name}: missing tools ${missing.join(", ")}`);
    else good(`server ${name}: ${listed.length} tools (${tools.join(", ")}…)`);
    if (name === "gemini") {
      // Validation only: an invalid id is rejected before agy is ever launched.
      const r = await client.callTool({ name: "gemini_delegate_task", arguments: { task_id: "X-1" } });
      if (r.isError && /Invalid task_id/.test(r.content[0].text)) good("gemini_delegate_task rejects an invalid task id");
      else bad(`gemini_delegate_task did not reject an invalid id: ${r.content[0]?.text}`);
      const e = await client.callTool({ name: "gemini_ask", arguments: { question: "-", effort: "turbo" } });
      if (e.isError && /Invalid effort/.test(e.content[0].text)) good("gemini_ask rejects an invalid effort level");
      else bad(`gemini_ask did not reject an invalid effort: ${e.content[0]?.text}`);
      const s = await client.callTool({ name: "gemini_status", arguments: {} });
      good(`gemini_status answers (${s.content[0].text.split(/\r?\n/)[0].slice(0, 60)})`);
      const w = await client.callTool({ name: "gemini_wait", arguments: { task_id: "X-1" } });
      if (w.isError && /Invalid task_id/.test(w.content[0].text)) good("gemini_wait rejects an invalid task id");
      else bad(`gemini_wait did not reject an invalid id: ${w.content[0]?.text}`);
    }
  } catch (e) {
    bad(`server ${name} did not start: ${e.message}`);
  } finally {
    await client?.close().catch(() => {});
  }
}

// 4. Board
const { tasks, table } = await import(pathToFileURL(path.join(ROOT, "tools", "board.mjs")).href);
try {
  const rows = tasks();
  good(`board: ${rows.length} task(s)`);
  if (rows.length) console.log(table(rows).replace(/^/gm, "      "));
} catch (e) {
  bad(`board: ${e.message}`);
}

console.log(failures ? `\n    ${failures} check(s) failed.` : "\n    All checks passed.");
process.exit(failures ? 1 : 0);
