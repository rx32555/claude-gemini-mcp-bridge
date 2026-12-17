#!/usr/bin/env node
// Minimal MCP client to test the bridge's servers without opening Claude or Antigravity.
//
//   node mcp-client.mjs <server>                          -> lists the server's tools
//   node mcp-client.mjs <server> <tool> '<json>'          -> calls a tool
//   node mcp-client.mjs gemini gemini_delegate_task '{"task_id":"T-0001"}' --wait
//                                                          -> also keeps the bridge alive until Gemini finishes
//
// <server>: board | gemini | claude. Definitions come from config/mcp-servers.json (written by setup.mjs); without it,
// defaults are built from this folder. Tip: in PowerShell 5.1, JSON arguments lose their quotes; use Git Bash or cmd.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, WORK } from "./paths.mjs";

export function defaultServers() {
  const node = process.execPath;
  return {
    board: {
      command: node,
      args: [
        path.join(ROOT, "node_modules", "@modelcontextprotocol", "server-filesystem", "dist", "index.js"),
        path.join(WORK, "board"),
        path.join(WORK, "projects"),
      ],
    },
    gemini: { command: node, args: [path.join(ROOT, "tools", "bridge.mjs"), "gemini"], env: {} },
    claude: { command: node, args: [path.join(ROOT, "tools", "bridge.mjs"), "claude"], env: {} },
  };
}

const DEFAULT_CONFIG_FILE = path.join(ROOT, "config", "mcp-servers.json");

function servers(configFile = DEFAULT_CONFIG_FILE) {
  if (!fs.existsSync(configFile)) return defaultServers();
  return { ...defaultServers(), ...JSON.parse(fs.readFileSync(configFile, "utf8").replace(/^﻿/, "")).mcpServers };
}

function mergeEnv(...layers) {
  const out = {};
  for (const layer of layers) {
    for (const [k, v] of Object.entries(layer ?? {})) {
      if (process.platform === "win32") {
        const prev = Object.keys(out).find((x) => x.toLowerCase() === k.toLowerCase());
        if (prev && prev !== k) delete out[prev];
      }
      out[k] = v;
    }
  }
  return out;
}

export async function connect(
  name,
  { extraEnv = {}, quiet = false, local = false, useConfigEnv = true, configFile = DEFAULT_CONFIG_FILE } = {}
) {
  const defaults = defaultServers();
  const configured = local && !useConfigEnv ? null : servers(configFile);
  const def = local ? defaults[name] : configured[name];
  if (!def) throw new Error(`Unknown server "${name}". Options: ${Object.keys(local ? defaults : configured).join(", ")}`);
  const configEnv = useConfigEnv ? (configured[name]?.env ?? {}) : {};
  const client = new Client({ name: "mcp-client", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: def.command,
      args: def.args,
      env: mergeEnv(process.env, configEnv, extraEnv),
      stderr: quiet ? "ignore" : "inherit",
    })
  );
  return client;
}

async function main() {
  const args = process.argv.slice(2).filter((a) => a !== "--wait");
  const [name, tool, argsJson] = args;
  if (!name) {
    console.error("Usage: node mcp-client.mjs <board|gemini|claude> [tool] ['<json>'] [--wait]");
    process.exit(2);
  }
  const client = await connect(name);
  if (!tool) {
    const { tools } = await client.listTools();
    for (const t of tools) console.log(`${t.name}  ${JSON.stringify(Object.keys(t.inputSchema?.properties ?? {}))}`);
  } else {
    const r = await client.callTool({ name: tool, arguments: argsJson ? JSON.parse(argsJson) : {} }, undefined, { timeout: 30 * 60 * 1000 });
    console.log(r.isError ? "[ERROR]" : "[OK]");
    for (const c of r.content) console.log(c.text ?? c);
    // --wait: keeps the bridge alive (as Claude Desktop would) until Gemini finishes.
    if (process.argv.includes("--wait") && tool === "gemini_delegate_task" && !r.isError) {
      const { task_id } = JSON.parse(argsJson);
      let status;
      do {
        await new Promise((done) => setTimeout(done, 15000));
        status = (await client.callTool({ name: "gemini_status", arguments: { task_id } })).content[0].text;
        process.stderr.write(".");
      } while (/: running/.test(status));
      console.log(`\n${status}`);
    }
  }
  await client.close();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
