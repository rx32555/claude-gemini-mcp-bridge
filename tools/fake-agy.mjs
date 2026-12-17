#!/usr/bin/env node
// Offline test double for the Google Antigravity CLI (`agy`).
// Used by tools/cycle-test.mjs to test the full bridge cycle without an account, quota, or network access.
//
// Supported invocations:
//   node fake-agy.mjs -p "<prompt>" [--output-format text|json|stream-json] [--print-timeout <N>m]
//                     [--mode <mode>] [--model <model>] [--dangerously-skip-permissions] [--sandbox]
//   node fake-agy.mjs models
//   node fake-agy.mjs usage
//   node fake-agy.mjs login --status
//
// Environment variables:
//   FAKE_AGY_SCENARIO      Optional path to a JSON file describing what this run should do:
//                          { writes, commands, messages, events, delayMs, afterStepsDelayMs, status, response, error,
//                            usage, exitCode, denied_actions, stderr, logEnv }
//   FAKE_AGY_LOG           Optional path to an NDJSON file where each invocation appends { ts, args, cwd, env }.
//   FAKE_AGY_USAGE         Optional path to a file returned by `usage` (plain text, or JSON { stdout, stderr, exitCode }).
//   FAKE_AGY_LOGIN_STATUS  Optional override for `login --status`: "signed-out"/"0" exits 1; any other string prints it and exits 0.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const VALID_MODELS = [
  "gemini-4-neon-low",
  "gemini-4-neon-medium",
  "gemini-4-neon-high",
  "gemini-4-neon-xhigh",
  "gemini-4-carbon-low",
  "gemini-4-carbon-medium",
  "gemini-4-carbon-high",
  "claude-sonnet-4-6",
  "claude-sonnet-4-6-medium",
  "claude-sonnet-4-6-high",
];

const DEFAULT_USAGE = {
  input_tokens: 1000,
  output_tokens: 200,
  thinking_tokens: 80,
  cache_read_tokens: 400,
  total_tokens: 1200,
};

const argv = process.argv.slice(2);
const cwd = process.cwd();

function loadScenario() {
  const file = process.env.FAKE_AGY_SCENARIO;
  if (!file) return {};
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (e) {
    console.error(`fake-agy: failed to read FAKE_AGY_SCENARIO (${file}): ${e.message}`);
    process.exit(1);
  }
}

function appendLog(scenario) {
  const logFile = process.env.FAKE_AGY_LOG;
  if (!logFile) return;
  const env = { BRIDGE_DEPTH: process.env.BRIDGE_DEPTH ?? null };
  for (const k of Array.isArray(scenario.logEnv) ? scenario.logEnv : []) {
    env[k] = process.env[k] ?? null;
  }
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.appendFileSync(logFile, JSON.stringify({ ts: new Date().toISOString(), args: argv, cwd, env }) + "\n", "utf8");
}

function parseFlags(args) {
  const opts = {
    prompt: null,
    outputFormat: "text",
    printTimeout: null,
    mode: null,
    model: null,
    skipPermissions: false,
    sandbox: false,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-p" || a === "--prompt") opts.prompt = args[++i] ?? "";
    else if (a === "--output-format") opts.outputFormat = args[++i] ?? "text";
    else if (a === "--print-timeout") opts.printTimeout = args[++i] ?? null;
    else if (a === "--mode") opts.mode = args[++i] ?? null;
    else if (a === "--model") opts.model = args[++i] ?? "";
    else if (a === "--dangerously-skip-permissions") opts.skipPermissions = true;
    else if (a === "--sandbox") opts.sandbox = true;
  }
  return opts;
}

function emitLine(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function splitChunks(text) {
  const s = String(text ?? "");
  if (!s) return [];
  const size = s.length < 32 ? Math.max(1, Math.ceil(s.length / 2)) : 16;
  const out = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function emitResult(format, result) {
  if (format === "stream-json") {
    emitLine({ event: "result", result });
  } else if (format === "json") {
    emitLine(result);
  } else {
    const text = result.status === "SUCCESS" ? (result.response ?? "") : (result.error ?? result.response ?? "ERROR");
    process.stdout.write(String(text) + "\n");
  }
}

const scenario = loadScenario();
appendLog(scenario);

// Fixed subcommands
const sub = argv[0];
if (sub === "models") {
  console.log(VALID_MODELS.join("\n"));
  process.exit(0);
}
if (sub === "usage") {
  const usageFile = process.env.FAKE_AGY_USAGE;
  if (usageFile) {
    let raw;
    try {
      raw = fs.readFileSync(usageFile, "utf8").replace(/^\uFEFF/, "");
    } catch (e) {
      console.error(`fake-agy: failed to read FAKE_AGY_USAGE (${usageFile}): ${e.message}`);
      process.exit(1);
    }
    if (raw.trimStart().startsWith("{")) {
      try {
        const cfg = JSON.parse(raw);
        if (cfg.stdout) process.stdout.write(String(cfg.stdout));
        if (cfg.stderr) process.stderr.write(String(cfg.stderr));
        process.exit(Number(cfg.exitCode ?? cfg.exit_code ?? 0));
      } catch {}
    }
    process.stdout.write(raw);
    process.exit(0);
  }
  console.log("Plan: fake-agy (offline test stub)\nRemaining quota: 100%");
  process.exit(0);
}
if (sub === "login" && argv.includes("--status")) {
  const override = process.env.FAKE_AGY_LOGIN_STATUS;
  if (override === "signed-out" || override === "0" || override === "false") {
    console.error("Not signed in (offline test stub)");
    process.exit(1);
  }
  console.log(override || "Signed in: fake-user@example.test (offline test stub)");
  process.exit(0);
}
if (sub === "--version" || sub === "-V") {
  console.log("fake-agy 0.0.0-test");
  process.exit(0);
}

const opts = parseFlags(argv);
if (opts.prompt === null) {
  console.error("Usage: fake-agy -p <prompt> [--output-format text|json|stream-json] [--model <model>]");
  process.exit(2);
}

const conversationId = scenario.conversation_id ?? randomUUID();
const startedAt = Date.now();

// Model validation matches agy's failure shape (status: ERROR, code 1, no silent fallback).
if (opts.model !== null && !VALID_MODELS.includes(opts.model)) {
  const error = `invalid model selection (--model "${opts.model}" --effort ""): model ${opts.model} is not recognized; valid models: ${VALID_MODELS.join(", ")}`;
  emitResult(opts.outputFormat, {
    conversation_id: conversationId,
    status: "ERROR",
    error,
    duration_seconds: 0.01,
    num_turns: 0,
  });
  process.exit(1);
}

const model = opts.model || VALID_MODELS[0];
const permissionMode = opts.skipPermissions ? "always-proceed" : (opts.mode || "accept-edits");

if (opts.outputFormat === "stream-json") {
  emitLine({
    event: "init",
    conversation_id: conversationId,
    init: {
      model,
      cwd,
      tools: ["read_file", "write_file", "run_command"],
      permission_mode: permissionMode,
    },
  });
  emitLine({
    event: "step_update",
    step_update: {
      conversation_id: conversationId,
      step_index: 0,
      state: "DONE",
      step_type: "user_input",
    },
  });
}

const delayMs = Number(scenario.delayMs ?? scenario.delay_ms ?? 0);
if (delayMs > 0) await sleep(delayMs);

let stepIndex = 1;

const messages = Array.isArray(scenario.messages) ? scenario.messages : [];
let messageCursor = 0;

function emitAgentResponse(raw, { duration = 1.2, usageObj = null } = {}) {
  const entry = typeof raw === "string" ? { text: raw } : (raw ?? {});
  const text = entry.text ?? "";
  for (const chunk of splitChunks(text)) {
    emitLine({
      event: "step_update",
      step_update: {
        conversation_id: conversationId,
        step_index: stepIndex,
        state: "ACTIVE",
        step_type: "agent_response",
        text_delta: chunk,
      },
    });
  }
  emitLine({
    event: "step_update",
    step_update: {
      conversation_id: conversationId,
      step_index: stepIndex,
      state: "DONE",
      step_type: "agent_response",
      duration_seconds: entry.duration_seconds ?? duration,
      ...(usageObj ? { usage: usageObj } : {}),
    },
  });
  stepIndex++;
}

function emitNextMessage() {
  if (opts.outputFormat !== "stream-json" || messageCursor >= messages.length) return;
  emitAgentResponse(messages[messageCursor++]);
}

function hasAncestorEntry(startDir, targetName) {
  let cur = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(cur, targetName))) return true;
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

// Scenario writes: relative to cwd or absolute, reported as write_file steps.
// Optional `ifAncestorHas` writes the file only if that sibling/entry exists in cwd or any ancestor folder.
for (const entry of Array.isArray(scenario.writes) ? scenario.writes : []) {
  if (entry.ifAncestorHas && !hasAncestorEntry(cwd, String(entry.ifAncestorHas))) {
    continue;
  }
  const absPath = path.resolve(cwd, entry.path);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  if (entry.append) fs.appendFileSync(absPath, entry.content ?? "", "utf8");
  else fs.writeFileSync(absPath, entry.content ?? "", "utf8");

  if (entry.report !== false && opts.outputFormat === "stream-json") {
    emitNextMessage();
    const toolName = entry.tool || "write_file";
    emitLine({
      event: "step_update",
      step_update: {
        conversation_id: conversationId,
        step_index: stepIndex,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: toolName,
        tool_info: { name: toolName, parameters: { Path: absPath } },
      },
    });
    emitLine({
      event: "step_update",
      step_update: {
        conversation_id: conversationId,
        step_index: stepIndex,
        state: "DONE",
        step_type: "tool",
        tool_name: toolName,
        duration_seconds: entry.duration_seconds ?? 0.05,
        tool_info: { name: toolName, parameters: { Path: absPath } },
      },
    });
    stepIndex++;
  }
}

// Scenario commands: reported as run_command steps without spawning external processes.
for (const raw of Array.isArray(scenario.commands) ? scenario.commands : []) {
  const entry = typeof raw === "string" ? { command: raw } : raw;
  if (entry.report !== false && opts.outputFormat === "stream-json") {
    emitNextMessage();
    const cmd = entry.command ?? "";
    emitLine({
      event: "step_update",
      step_update: {
        conversation_id: conversationId,
        step_index: stepIndex,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: { name: "run_command", parameters: { CommandLine: cmd } },
      },
    });
    const hasErr = Boolean(entry.error);
    const toolInfo = { name: "run_command", parameters: { CommandLine: cmd } };
    if (entry.output !== undefined) toolInfo.output = entry.output;
    if (hasErr) toolInfo.error = { type: "TOOL_ERROR", message: entry.error };
    emitLine({
      event: "step_update",
      step_update: {
        conversation_id: conversationId,
        step_index: stepIndex,
        state: hasErr ? "ERROR" : "DONE",
        step_type: "tool",
        tool_name: "run_command",
        duration_seconds: entry.duration_seconds ?? 0.05,
        tool_info: toolInfo,
      },
    });
    stepIndex++;
  }
}

// Optional extra raw events in stream-json mode.
if (opts.outputFormat === "stream-json") {
  for (const ev of Array.isArray(scenario.events) ? scenario.events : []) emitLine(ev);
}

const afterStepsDelayMs = Number(scenario.afterStepsDelayMs ?? scenario.after_steps_delay_ms ?? 0);
if (afterStepsDelayMs > 0) await sleep(afterStepsDelayMs);

const status = scenario.status ?? "SUCCESS";
const durationSeconds = Math.max(0.01, (Date.now() - startedAt) / 1000);
const usage = scenario.usage !== undefined ? scenario.usage : (status === "SUCCESS" ? DEFAULT_USAGE : null);

if (opts.outputFormat === "stream-json") {
  while (messageCursor < messages.length - 1) {
    emitAgentResponse(messages[messageCursor++]);
  }
  if (messageCursor < messages.length) {
    emitAgentResponse(messages[messageCursor++], { duration: durationSeconds, usageObj: usage });
  } else {
    emitLine({
      event: "step_update",
      step_update: {
        conversation_id: conversationId,
        step_index: stepIndex,
        state: "DONE",
        step_type: "agent_response",
        duration_seconds: durationSeconds,
        ...(usage ? { usage } : {}),
      },
    });
  }
}

if (scenario.stderr) process.stderr.write(String(scenario.stderr));

const result = {
  conversation_id: conversationId,
  status,
  duration_seconds: durationSeconds,
  num_turns: 1,
};
if (status === "SUCCESS") result.response = scenario.response ?? "OK";
else {
  if (scenario.error !== undefined) result.error = scenario.error;
  if (scenario.response !== undefined) result.response = scenario.response;
  else if (scenario.error === undefined) result.error = "fake-agy scenario error";
}
if (usage) result.usage = usage;
if (scenario.denied_actions) result.denied_actions = scenario.denied_actions;

emitResult(opts.outputFormat, result);

const exitCode = scenario.exitCode ?? scenario.exit_code ?? (status === "SUCCESS" ? 0 : 1);
process.exit(Number(exitCode));
