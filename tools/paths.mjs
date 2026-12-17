// Where the bridge's folders are. Shared by bridge.mjs and the helper scripts.
//
// The workspace (PROTOCOL.md, board/, projects/) defaults to work/ inside this repository, but it can live anywhere with
// BRIDGE_WORK_DIR: that keeps your own tasks, protocol and history in your own folder (and your own git repo) while the
// tool itself stays an unmodified copy of this repository that you can update.
//
//   BRIDGE_WORK_DIR         workspace folder (default: <repo>/work)
//   BRIDGE_PROJECTS_CONFIG  per-project environment file (default: <repo>/config/projects.json)
//   BRIDGE_PROTECT          extra files/folders to include in the integrity fingerprint, separated by the OS path
//                           delimiter (";" on Windows, ":" elsewhere), e.g. your workspace repo's .git/hooks
//
// The MCP server gets them as environment variables (config/mcp-servers.json, written by setup.mjs). Scripts run by
// hand from a terminal (wait, watch, board) read the same values from config/mcp-servers.json.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function fromConfig(name) {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(ROOT, "config", "mcp-servers.json"), "utf8").replace(/^﻿/, ""));
    return c.mcpServers?.gemini?.env?.[name] || null;
  } catch {
    return null;
  }
}

const setting = (name) => (process.env[name] !== undefined ? process.env[name] : fromConfig(name));

export const WORK = path.resolve(setting("BRIDGE_WORK_DIR") || path.join(ROOT, "work"));
export const BOARD = path.join(WORK, "board");
export const LOGS = path.join(BOARD, "logs");
export const ROUNDS = path.join(BOARD, "rounds");
export const PROJECTS_CONFIG = path.resolve(setting("BRIDGE_PROJECTS_CONFIG") || path.join(ROOT, "config", "projects.json"));
export const PROTECT = (setting("BRIDGE_PROTECT") || "")
  .split(path.delimiter)
  .map((p) => p.trim())
  .filter(Boolean)
  .map((p) => path.resolve(p));
