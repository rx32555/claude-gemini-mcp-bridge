#!/usr/bin/env node
// Offline test double for the Claude Code CLI (`claude`).
// Used by tools/setup-test.mjs to test Claude Code CLI registration and updates without calling the real CLI
// or touching the user's real ~/.claude.json.
//
// Supported invocations:
//   node fake-claude.mjs --version
//   node fake-claude.mjs mcp add-json [--scope <scope>] <name> <json>
//   node fake-claude.mjs mcp remove [--scope <scope>] <name>
//   node fake-claude.mjs mcp get <name>
//
// Environment variables:
//   FAKE_CLAUDE_CONFIG       Required for `mcp` subcommands: path to the temporary JSON file holding { mcpServers }.
//   FAKE_CLAUDE_LOG          Optional path to an NDJSON file where each invocation appends { ts, args, cwd }.
//   FAKE_CLAUDE_FAIL_REMOVE  Optional server name (or "*") that forces `mcp remove` to fail with code 1.
//   FAKE_CLAUDE_FAIL_ADD     Optional server name (or "*") that forces `mcp add-json` to fail with code 1.

import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);

function appendLog() {
  const logFile = process.env.FAKE_CLAUDE_LOG;
  if (!logFile) return;
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.appendFileSync(
    logFile,
    JSON.stringify({ ts: new Date().toISOString(), args: argv, cwd: process.cwd() }) + "\n",
    "utf8"
  );
}

function requireConfigFile() {
  const file = process.env.FAKE_CLAUDE_CONFIG;
  if (!file) {
    console.error("fake-claude: FAKE_CLAUDE_CONFIG must be set so tests never touch a real ~/.claude.json");
    process.exit(2);
  }
  return file;
}

function readConfig(file) {
  if (!fs.existsSync(file)) return { mcpServers: {} };
  const parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  if (!parsed || typeof parsed !== "object") return { mcpServers: {} };
  if (!parsed.mcpServers || typeof parsed.mcpServers !== "object") parsed.mcpServers = {};
  return parsed;
}

function writeConfig(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function parseScopeAndPositionals(args) {
  let scope = "local";
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--scope" || a === "-s") {
      scope = args[++i] ?? scope;
    } else if (a.startsWith("--scope=")) {
      scope = a.slice("--scope=".length);
    } else {
      pos.push(a);
    }
  }
  return { scope, pos };
}

function shouldFail(envVal, name) {
  if (!envVal) return false;
  return envVal === "*" || envVal.split(",").map((s) => s.trim()).includes(name);
}

appendLog();

if (argv[0] === "--version" || argv[0] === "-v" || argv[0] === "-V") {
  console.log("2.1.183 (fake-claude offline test stub)");
  process.exit(0);
}

if (argv[0] === "mcp") {
  const sub = argv[1];
  const { scope, pos } = parseScopeAndPositionals(argv.slice(2));
  const cfgFile = requireConfigFile();

  if (sub === "add-json") {
    const [name, rawJson] = pos;
    if (!name || rawJson === undefined) {
      console.error("Usage: fake-claude mcp add-json [--scope user] <name> <json>");
      process.exit(1);
    }
    let def;
    try {
      def = JSON.parse(rawJson);
    } catch (e) {
      console.error(`Invalid JSON for MCP server ${name}: ${e.message}`);
      process.exit(1);
    }
    const conf = readConfig(cfgFile);
    if (Object.prototype.hasOwnProperty.call(conf.mcpServers, name)) {
      // Matches Claude Code 2.1.183: `claude mcp add-json` refuses to overwrite an existing server name.
      console.error(`MCP server ${name} already exists in ${scope} config`);
      process.exit(1);
    }
    if (shouldFail(process.env.FAKE_CLAUDE_FAIL_ADD, name)) {
      console.error(`Simulated add-json failure for ${name}`);
      process.exit(1);
    }
    conf.mcpServers[name] = def;
    writeConfig(cfgFile, conf);
    console.log(`Added stdio MCP server ${name} to ${scope} config`);
    process.exit(0);
  }

  if (sub === "remove") {
    const [name] = pos;
    if (!name) {
      console.error("Usage: fake-claude mcp remove [--scope user] <name>");
      process.exit(1);
    }
    if (shouldFail(process.env.FAKE_CLAUDE_FAIL_REMOVE, name)) {
      console.error(`Simulated remove failure for ${name}`);
      process.exit(1);
    }
    const conf = readConfig(cfgFile);
    if (!Object.prototype.hasOwnProperty.call(conf.mcpServers, name)) {
      console.error(`No MCP server found with name: ${name}`);
      process.exit(1);
    }
    delete conf.mcpServers[name];
    writeConfig(cfgFile, conf);
    console.log(`Removed MCP server ${name} from ${scope} config`);
    process.exit(0);
  }

  if (sub === "get") {
    const [name] = pos;
    if (!name) {
      console.error("Usage: fake-claude mcp get <name>");
      process.exit(1);
    }
    const conf = readConfig(cfgFile);
    if (!Object.prototype.hasOwnProperty.call(conf.mcpServers, name)) {
      console.error(`No MCP server found with name: ${name}`);
      process.exit(1);
    }
    const srv = conf.mcpServers[name];
    console.log(`${name}:`);
    console.log(`  Scope: User config`);
    if (srv.type) console.log(`  Type: ${srv.type}`);
    if (srv.command) console.log(`  Command: ${srv.command}`);
    if (Array.isArray(srv.args)) console.log(`  Args: ${srv.args.join(" ")}`);
    if (srv.env && Object.keys(srv.env).length) {
      console.log("  Environment:");
      for (const [k, v] of Object.entries(srv.env)) console.log(`    ${k}=${v}`);
    }
    process.exit(0);
  }
}

console.error(`fake-claude: unsupported invocation: ${argv.join(" ")}`);
process.exit(2);
