// Local HTTP + SSE live-view server for delegated Gemini tasks.
// Binds strictly to 127.0.0.1, serves only GET /, GET /T-NNNN, and GET /T-NNNN/events,
// renders self-contained HTML with a strict per-response nonce CSP and escaped log text.

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { COLORS, classifyLine, splitLiveLine } from "./live-format.mjs";
import { header, liveFile, readState, stateFile } from "./outcome.mjs";

const TASK_ID_RE = /^T-\d{4}$/;
const POLL_MS = 200;
const KEEPALIVE_MS = 15_000;

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function parseLivePort(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return { port: 0 };
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return { error: `invalid BRIDGE_LIVE_PORT "${raw}" (expected an integer 0–65535)` };
  const n = Number(s);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    return { error: `invalid BRIDGE_LIVE_PORT "${raw}" (expected an integer 0–65535)` };
  }
  return { port: n };
}

function readTaskTitle(taskId, boardDir) {
  try {
    const f = path.join(boardDir, "tasks", `${taskId}.md`);
    if (!fs.existsSync(f)) return "";
    return header(f).title || "";
  } catch {
    return "";
  }
}

function readLiveLines(file) {
  try {
    const raw = fs.readFileSync(file, "utf8");
    if (!raw) return [];
    const norm = raw.replace(/\r\n/g, "\n");
    const trimmed = norm.endsWith("\n") ? norm.slice(0, -1) : norm;
    return trimmed ? trimmed.split("\n") : [];
  } catch {
    return [];
  }
}

function formatUsageSummary(state) {
  if (!state) return "";
  const parts = [];
  if (state.model) parts.push(`model: ${state.model}`);
  const u = state.usage;
  if (u) {
    const n = (x) => Number(x ?? 0).toLocaleString("en-US");
    parts.push(
      `tokens: input ${n(u.input_tokens)}, output ${n(u.output_tokens)} (thinking ${n(u.thinking_tokens)}), cache read ${n(u.cache_read_tokens)}`
    );
  }
  return parts.join(" · ");
}

function renderHtmlLine(line, index) {
  const kind = classifyLine(line, index);
  if (kind === "header") {
    return `<div class="line kind-header">${escapeHtml(line)}</div>`;
  }
  const { time, body } = splitLiveLine(line);
  if (time) {
    return `<div class="line line-cols kind-${kind}"><span class="time">${escapeHtml(time)}</span><span class="body">${escapeHtml(body)}</span></div>`;
  }
  return `<div class="line kind-${kind}"><span class="body">${escapeHtml(line)}</span></div>`;
}

function normalizeStatus(status) {
  if (status === "running" || status === "finished" || status === "failed" || status === "timed_out") return status;
  return "running";
}

function listLiveTasks(logsDir, boardDir) {
  if (!fs.existsSync(logsDir)) return [];
  const items = [];
  for (const name of fs.readdirSync(logsDir)) {
    const m = /^(T-\d{4})\.live\.txt$/.exec(name);
    if (!m) continue;
    const id = m[1];
    const full = path.join(logsDir, name);
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(full).mtimeMs;
    } catch {
      continue;
    }
    const state = readState(id, logsDir);
    const title = readTaskTitle(id, boardDir);
    items.push({
      id,
      title,
      mtimeMs,
      status: state?.status ?? "unknown",
      project: state?.project || "work/",
      round: state?.round ?? null,
      model: state?.model ?? null,
    });
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs || b.id.localeCompare(a.id));
  return items;
}

function renderIndexPage(tasks, nonce) {
  const rows = tasks.length
    ? tasks
        .map((t) => {
          const st = escapeHtml(t.status);
          const round = Number(t.round) > 0 ? Math.floor(Number(t.round)) : 1;
          const roundBadge = round > 1 ? `    <span class="round-badge">r${escapeHtml(round)}</span>` : null;
          const statusClass =
            t.status === "running"
              ? "status-running"
              : t.status === "finished"
                ? "status-finished"
                : t.status === "failed" || t.status === "timed_out"
                  ? "status-failed"
                  : "status-unknown";
          const meta = [
            t.project,
            t.round ? `round ${t.round}` : null,
            t.model || null,
            t.mtimeMs ? new Date(t.mtimeMs).toLocaleString("en-US", { hour12: false }) : null,
          ]
            .filter(Boolean)
            .join(" · ");
          return [
            `<a class="task-row" href="/${escapeHtml(t.id)}">`,
            `  <div class="task-top">`,
            `    <span class="task-id">${escapeHtml(t.id)}</span>`,
            roundBadge,
            `    <span class="badge ${statusClass}">${st}</span>`,
            `    <span class="task-title">${escapeHtml(t.title || t.id)}</span>`,
            `  </div>`,
            `  <div class="task-meta">${escapeHtml(meta)}</div>`,
            `</a>`,
          ]
            .filter((line) => line !== null)
            .join("\n");
        })
        .join("\n")
    : `<div class="empty">No live task logs yet.</div>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Gemini live view · tasks</title>
  <style nonce="${nonce}">
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; background: ${COLORS.bg}; color: ${COLORS.tool}; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace; font-size: 13px; line-height: 1.5; }
    .bar { display: flex; align-items: center; gap: 10px; padding: 10px 16px; background: ${COLORS.titleBar}; border-bottom: 1px solid ${COLORS.border}; }
    .dots { display: flex; gap: 7px; flex-shrink: 0; }
    .dot { width: 11px; height: 11px; border-radius: 50%; }
    .dot-r { background: ${COLORS.dotRed}; }
    .dot-y { background: ${COLORS.dotYellow}; }
    .dot-g { background: ${COLORS.dotGreen}; }
    .bar-title { color: ${COLORS.titleText}; font-size: 12px; font-weight: 500; }
    main { max-width: 960px; margin: 0 auto; padding: 16px; display: flex; flex-direction: column; gap: 8px; }
    .task-row { display: block; padding: 12px 14px; border: 1px solid ${COLORS.border}; border-radius: 8px; background: ${COLORS.titleBar}; text-decoration: none; color: inherit; }
    .task-row:hover { border-color: ${COLORS.header}; }
    .task-top { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
    .task-id { color: ${COLORS.header}; font-weight: 600; flex-shrink: 0; }
    .round-badge { display: inline-block; padding: 1px 6px; border-radius: 999px; font-size: 11px; font-weight: 600; color: ${COLORS.header}; border: 1px solid ${COLORS.border}; background: ${COLORS.bg}; flex-shrink: 0; }
    .task-title { color: ${COLORS.tool}; overflow-wrap: anywhere; }
    .task-meta { margin-top: 4px; color: ${COLORS.thought}; font-size: 12px; overflow-wrap: anywhere; }
    .badge { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; border: 1px solid ${COLORS.border}; }
    .status-running { color: ${COLORS.narration}; border-color: ${COLORS.narration}; }
    .status-finished { color: ${COLORS.end}; border-color: ${COLORS.end}; }
    .status-failed { color: ${COLORS.error}; border-color: ${COLORS.error}; }
    .status-unknown { color: ${COLORS.thought}; }
    .empty { color: ${COLORS.thought}; padding: 24px 8px; }
  </style>
</head>
<body>
  <header class="bar">
    <div class="dots" aria-hidden="true"><span class="dot dot-r"></span><span class="dot dot-y"></span><span class="dot dot-g"></span></div>
    <div class="bar-title">Claude ⇄ Gemini · Live task views</div>
  </header>
  <main>
${rows}
  </main>
</body>
</html>
`;
}

function renderTaskPage({ taskId, title, state, lines, nonce }) {
  const status = normalizeStatus(state?.status);
  const round = Number(state?.round) > 0 ? Number(state.round) : 1;
  const roundLabel = round > 1 ? `r${round}` : "";
  const taskLabel = roundLabel ? `${taskId} ${roundLabel}` : taskId;
  const fullTitle = title ? `${taskLabel} · ${title}` : taskLabel;
  const usageText = status !== "running" ? formatUsageSummary(state) : (state?.model ? `model: ${state.model}` : "");
  const renderedLines = lines.map((line, i) => renderHtmlLine(line, i)).join("\n");

  const statusBadgeClass =
    status === "running"
      ? "badge-running"
      : status === "finished"
        ? "badge-finished"
        : "badge-failed";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(fullTitle)}</title>
  <style nonce="${nonce}">
    * { box-sizing: border-box; }
    html, body { height: 100%; margin: 0; padding: 0; background: ${COLORS.bg}; color: ${COLORS.tool}; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace; }
    body { display: flex; flex-direction: column; overflow: hidden; }
    .titlebar { display: flex; align-items: center; gap: 10px; min-height: 38px; padding: 8px 14px; background: ${COLORS.titleBar}; border-bottom: 1px solid ${COLORS.border}; flex-shrink: 0; }
    .dots { display: flex; gap: 7px; flex-shrink: 0; }
    .dot { width: 11px; height: 11px; border-radius: 50%; }
    .dot-r { background: ${COLORS.dotRed}; }
    .dot-y { background: ${COLORS.dotYellow}; }
    .dot-g { background: ${COLORS.dotGreen}; }
    .title-text { flex: 1; min-width: 0; color: ${COLORS.titleText}; font-size: 12px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .title-text strong { color: ${COLORS.tool}; font-weight: 600; }
    .round-badge { display: none; margin-left: 6px; padding: 0 6px; border-radius: 999px; font-size: 11px; font-weight: 600; color: ${COLORS.header}; border: 1px solid ${COLORS.border}; background: ${COLORS.bg}; }
    .round-badge.visible { display: inline-block; }
    .badge { display: inline-flex; align-items: center; gap: 6px; padding: 2px 9px; border-radius: 999px; font-size: 11px; font-weight: 600; flex-shrink: 0; border: 1px solid ${COLORS.border}; }
    .badge-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
    .badge-running { color: ${COLORS.narration}; border-color: ${COLORS.narration}; }
    .badge-running .badge-dot { animation: pulse 1.4s ease-in-out infinite; }
    .badge-finished { color: ${COLORS.end}; border-color: ${COLORS.end}; }
    .badge-failed { color: ${COLORS.error}; border-color: ${COLORS.error}; }
    .badge-disconnected { color: ${COLORS.error}; border-color: ${COLORS.error}; }
    @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
    .bar-btn { background: ${COLORS.bg}; color: ${COLORS.titleText}; border: 1px solid ${COLORS.border}; border-radius: 6px; padding: 2px 8px; font: inherit; font-size: 11px; cursor: pointer; flex-shrink: 0; }
    .bar-btn:hover { border-color: ${COLORS.header}; color: ${COLORS.tool}; }
    #reconnect-btn { display: none; color: ${COLORS.narration}; border-color: ${COLORS.narration}; }
    #reconnect-btn.visible { display: inline-flex; align-items: center; }
    .back-link { color: ${COLORS.titleText}; text-decoration: none; font-size: 12px; flex-shrink: 0; padding: 2px 6px; border-radius: 4px; }
    .back-link:hover { color: ${COLORS.header}; }
    #log { flex: 1; overflow-y: auto; overflow-x: hidden; padding: 14px 18px 20px; font-size: 13px; line-height: 21px; }
    .line { white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; min-height: 21px; }
    .line-cols { display: grid; grid-template-columns: max-content minmax(0, 1fr); align-items: start; }
    .line-cols .time { white-space: pre; }
    .line-cols .body { min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; }
    .time { color: ${COLORS.time}; }
    .kind-header { color: ${COLORS.header}; font-weight: 600; margin-bottom: 4px; }
    .kind-narration .body { color: ${COLORS.narration}; font-weight: 600; }
    .kind-thought .body { color: ${COLORS.thought}; }
    .kind-tool .body { color: ${COLORS.tool}; }
    .kind-done .body { color: ${COLORS.done}; }
    .kind-error .body { color: ${COLORS.error}; font-weight: 600; }
    .kind-end .body { color: ${COLORS.end}; font-weight: 600; }
    .footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 8px 14px; background: ${COLORS.titleBar}; border-top: 1px solid ${COLORS.border}; font-size: 12px; color: ${COLORS.titleText}; flex-shrink: 0; }
    #usage { overflow-wrap: anywhere; }
    #jump-btn { display: none; background: ${COLORS.bg}; color: ${COLORS.header}; border: 1px solid ${COLORS.border}; border-radius: 6px; padding: 3px 10px; font: inherit; font-size: 11px; cursor: pointer; }
    #jump-btn.visible { display: inline-block; }
    #jump-btn:hover { border-color: ${COLORS.header}; }
  </style>
</head>
<body>
  <header class="titlebar">
    <div class="dots" aria-hidden="true"><span class="dot dot-r"></span><span class="dot dot-y"></span><span class="dot dot-g"></span></div>
    <div id="title-text" class="title-text" title="${escapeHtml(fullTitle)}"><strong>${escapeHtml(taskId)}</strong><span id="round-badge" class="round-badge${round > 1 ? " visible" : ""}">${escapeHtml(roundLabel)}</span>${title ? ` · ${escapeHtml(title)}` : ""}</div>
    <span id="status-badge" class="badge ${statusBadgeClass}"><span class="badge-dot" aria-hidden="true"></span><span id="status-text">${escapeHtml(status)}</span></span>
    <button id="reconnect-btn" class="bar-btn" type="button">Reconnect</button>
    <button id="copy-btn" class="bar-btn" type="button">Copy log</button>
    <a class="back-link" href="/">All</a>
  </header>
  <main id="log" data-task="${escapeHtml(taskId)}" data-title="${escapeHtml(title)}" data-round="${round}" data-status="${escapeHtml(status)}" data-rendered="${lines.length}">
${renderedLines}
  </main>
  <footer class="footer">
    <span id="usage">${escapeHtml(usageText || (status === "running" ? "Waiting for output…" : ""))}</span>
    <button id="jump-btn" type="button">↓ Follow output</button>
  </footer>
  <script nonce="${nonce}">
    (function () {
      var logEl = document.getElementById("log");
      var titleTextEl = document.getElementById("title-text");
      var roundBadgeEl = document.getElementById("round-badge");
      var badgeEl = document.getElementById("status-badge");
      var statusTextEl = document.getElementById("status-text");
      var usageEl = document.getElementById("usage");
      var jumpBtn = document.getElementById("jump-btn");
      var copyBtn = document.getElementById("copy-btn");
      var reconnectBtn = document.getElementById("reconnect-btn");
      var taskId = logEl.dataset.task;
      var taskTitle = logEl.dataset.title || "";
      var rendered = Number(logEl.dataset.rendered || "0");
      var lastStatus = logEl.dataset.status || "running";
      var isDisconnected = false;
      var autoScroll = true;
      var copyTimer = null;

      function isNearBottom() {
        return logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight <= 24;
      }

      function scrollToBottom() {
        logEl.scrollTop = logEl.scrollHeight;
      }

      function updateJumpButton() {
        if (autoScroll) jumpBtn.classList.remove("visible");
        else jumpBtn.classList.add("visible");
      }

      logEl.addEventListener("scroll", function () {
        autoScroll = isNearBottom();
        updateJumpButton();
      });

      jumpBtn.addEventListener("click", function () {
        autoScroll = true;
        scrollToBottom();
        updateJumpButton();
      });

      function setRound(round) {
        var n = Number(round);
        var label = n > 1 ? "r" + n : "";
        if (roundBadgeEl) {
          roundBadgeEl.textContent = label;
          if (label) roundBadgeEl.classList.add("visible");
          else roundBadgeEl.classList.remove("visible");
        }
        logEl.dataset.round = String(n > 0 ? n : 1);
        var base = label ? taskId + " " + label : taskId;
        var full = taskTitle ? base + " · " + taskTitle : base;
        document.title = full;
        if (titleTextEl) titleTextEl.title = full;
      }

      function setStatus(status) {
        lastStatus = status;
        if (isDisconnected) return;
        statusTextEl.textContent = status;
        badgeEl.className = "badge " + (status === "running" ? "badge-running" : status === "finished" ? "badge-finished" : "badge-failed");
      }

      function getPlainLogText() {
        var rows = logEl.querySelectorAll(".line");
        var out = [];
        for (var i = 0; i < rows.length; i++) out.push(rows[i].textContent || "");
        return out.join("\\n");
      }

      function showCopyLabel(label) {
        copyBtn.textContent = label;
        if (copyTimer) clearTimeout(copyTimer);
        copyTimer = setTimeout(function () {
          copyBtn.textContent = "Copy log";
          copyTimer = null;
        }, 2000);
      }

      function selectLogText() {
        try {
          var range = document.createRange();
          range.selectNodeContents(logEl);
          var sel = window.getSelection();
          if (sel) {
            sel.removeAllRanges();
            sel.addRange(range);
          }
        } catch {}
      }

      copyBtn.addEventListener("click", function () {
        var text = getPlainLogText();
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          navigator.clipboard.writeText(text).then(
            function () {
              showCopyLabel("Copied");
            },
            function () {
              selectLogText();
              showCopyLabel("Selected");
            }
          );
        } else {
          selectLogText();
          showCopyLabel("Selected");
        }
      });

      reconnectBtn.addEventListener("click", function () {
        window.location.reload();
      });

      function formatUsage(data) {
        var parts = [];
        if (data.model) parts.push("model: " + data.model);
        if (data.usage) {
          var n = function (v) { return Number(v || 0).toLocaleString("en-US"); };
          parts.push(
            "tokens: input " + n(data.usage.input_tokens) +
            ", output " + n(data.usage.output_tokens) +
            " (thinking " + n(data.usage.thinking_tokens) + "), cache read " +
            n(data.usage.cache_read_tokens)
          );
        }
        return parts.join(" · ");
      }

      function appendLine(ev) {
        if (typeof ev.index === "number" && ev.index < rendered) return;
        var row = document.createElement("div");
        var kind = ev.kind || "tool";
        row.className = "line kind-" + kind;
        if (kind === "header") {
          row.textContent = ev.line || "";
        } else if (ev.time) {
          row.className = "line line-cols kind-" + kind;
          var tSpan = document.createElement("span");
          tSpan.className = "time";
          tSpan.textContent = ev.time;
          var bSpan = document.createElement("span");
          bSpan.className = "body";
          bSpan.textContent = ev.body || "";
          row.appendChild(tSpan);
          row.appendChild(bSpan);
        } else {
          var onlyBody = document.createElement("span");
          onlyBody.className = "body";
          onlyBody.textContent = ev.line || "";
          row.appendChild(onlyBody);
        }
        logEl.appendChild(row);
        rendered = typeof ev.index === "number" ? ev.index + 1 : rendered + 1;
        if (autoScroll) scrollToBottom();
      }

      scrollToBottom();

      if (typeof EventSource === "function") {
        var es = new EventSource("/" + taskId + "/events");
        es.addEventListener("open", function () {
          if (isDisconnected) {
            isDisconnected = false;
            reconnectBtn.classList.remove("visible");
            setStatus(lastStatus);
          }
        });
        es.addEventListener("error", function () {
          if (!isDisconnected) {
            isDisconnected = true;
            statusTextEl.textContent = "disconnected";
            badgeEl.className = "badge badge-disconnected";
            reconnectBtn.classList.add("visible");
          }
        });
        es.addEventListener("reset", function (e) {
          logEl.textContent = "";
          rendered = 0;
          autoScroll = true;
          updateJumpButton();
          setStatus("running");
          var model = "";
          try {
            var data = JSON.parse(e.data);
            if (data && data.model) model = data.model;
            if (data && data.round != null) setRound(data.round);
          } catch {}
          usageEl.textContent = model ? "model: " + model : "Waiting for output…";
        });
        es.addEventListener("line", function (e) {
          try {
            appendLine(JSON.parse(e.data));
          } catch {}
        });
        es.addEventListener("end", function (e) {
          try {
            var data = JSON.parse(e.data);
            setStatus(data.status || "finished");
            if (data && data.round != null) setRound(data.round);
            var summary = formatUsage(data);
            if (summary) usageEl.textContent = summary;
          } catch {
            setStatus("finished");
          }
        });
      }
    })();
  </script>
</body>
</html>
`;
}

function sendText(res, code, text, extraHeaders = {}) {
  res.writeHead(code, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(text);
}

function sendHtml(res, html, csp) {
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": csp,
  });
  res.end(html);
}

function writeSse(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function readFirstLine(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(512);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n <= 0) return "";
    const text = buf.subarray(0, n).toString("utf8").replace(/\r\n/g, "\n");
    const nl = text.indexOf("\n");
    return nl >= 0 ? text.slice(0, nl) : text;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function handleEvents(req, res, taskId, { logsDir, activeStreams }) {
  const file = liveFile(taskId, logsDir);
  const stFile = stateFile(taskId, logsDir);
  if (!fs.existsSync(file) && !fs.existsSync(stFile)) {
    sendText(res, 404, "Not Found\n");
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Content-Type-Options": "nosniff",
  });
  res.flushHeaders?.();

  let offset = 0;
  let lineIndex = 0;
  let closed = false;
  let initialized = false;
  let currentStarted = null;
  let endedStarted = null;
  let currentFirstLine = null;
  let lastLiveSize = 0;
  let lastLiveMtimeMs = 0;
  let awaitingRewrite = false;
  let prevRoundSnapshot = null;
  let watcher = null;
  let pollTimer = null;
  let pingTimer = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    activeStreams.delete(cleanup);
    if (watcher) {
      try {
        watcher.close();
      } catch {}
      watcher = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (!res.writableEnded && !res.destroyed) {
      try {
        res.end();
      } catch {}
    }
  };
  activeStreams.add(cleanup);

  function emitReset(state) {
    if (offset > 0 || currentFirstLine !== null) {
      prevRoundSnapshot = {
        size: lastLiveSize,
        mtimeMs: lastLiveMtimeMs,
        firstLine: currentFirstLine,
      };
    }
    offset = 0;
    lineIndex = 0;
    currentFirstLine = null;
    endedStarted = null;
    writeSse(res, "reset", {
      task_id: taskId,
      round: state?.round ?? null,
      model: state?.model ?? null,
    });
  }

  function pumpLines(flushPartial = false, state = null) {
    if (closed || !fs.existsSync(file)) return;
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      return;
    }
    const size = st.size;
    let rewritten = size < offset;
    if (!rewritten && offset > 0 && st.mtimeMs !== lastLiveMtimeMs && currentFirstLine !== null) {
      const curFirst = readFirstLine(file);
      if (curFirst !== null && curFirst !== currentFirstLine) rewritten = true;
    }
    if (rewritten) {
      offset = 0;
      lineIndex = 0;
      currentFirstLine = null;
      writeSse(res, "reset", {
        task_id: taskId,
        round: state?.round ?? null,
        model: state?.model ?? null,
      });
    }
    if (size <= offset) {
      lastLiveSize = size;
      lastLiveMtimeMs = st.mtimeMs;
      return;
    }

    let buf;
    let fd;
    try {
      buf = Buffer.alloc(size - offset);
      fd = fs.openSync(file, "r");
      fs.readSync(fd, buf, 0, buf.length, offset);
    } catch {
      return;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    }

    const cut = buf.lastIndexOf(0x0a);
    let sliceLen = 0;
    if (cut >= 0) {
      sliceLen = cut + 1;
    } else if (flushPartial && buf.length > 0) {
      sliceLen = buf.length;
    }
    if (sliceLen <= 0) return;

    const text = buf.subarray(0, sliceLen).toString("utf8");
    const norm = text.replace(/\r\n/g, "\n");
    const lines = norm.endsWith("\n") ? norm.slice(0, -1).split("\n") : norm.split("\n");
    for (const line of lines) {
      if (lineIndex === 0) currentFirstLine = line;
      const kind = classifyLine(line, lineIndex);
      const { time, body } = splitLiveLine(line);
      writeSse(res, "line", { index: lineIndex, line, kind, time, body });
      lineIndex++;
    }
    offset += sliceLen;
    lastLiveSize = size;
    lastLiveMtimeMs = st.mtimeMs;
  }

  function tick() {
    if (closed) return;
    const state = readState(taskId, logsDir);

    if (!initialized) {
      initialized = true;
      currentStarted = state?.started ?? null;
    } else if (state) {
      const startedChanged = Boolean(state.started && currentStarted && state.started !== currentStarted);
      const restartedFromEnded = endedStarted !== null && state.status === "running";
      if (startedChanged || restartedFromEnded) {
        currentStarted = state.started ?? currentStarted;
        emitReset(state);
        awaitingRewrite = true;
      } else if (!currentStarted && state.started) {
        currentStarted = state.started;
      }
    }

    if (awaitingRewrite) {
      if (fs.existsSync(file)) {
        let st;
        try {
          st = fs.statSync(file);
        } catch {
          st = null;
        }
        if (st) {
          const curFirst = readFirstLine(file);
          const stillOld =
            prevRoundSnapshot !== null &&
            prevRoundSnapshot.firstLine !== null &&
            curFirst === prevRoundSnapshot.firstLine &&
            st.size === prevRoundSnapshot.size &&
            st.mtimeMs === prevRoundSnapshot.mtimeMs;
          if (!stillOld) {
            awaitingRewrite = false;
            prevRoundSnapshot = null;
          }
        }
      }
    }

    if (!awaitingRewrite) {
      pumpLines(false, state);
    }

    if (state && state.status !== "running") {
      const endKey = state.started ?? "__ended__";
      if (endedStarted !== endKey) {
        if (!awaitingRewrite) pumpLines(true, state);
        endedStarted = endKey;
        writeSse(res, "end", {
          task_id: taskId,
          status: state.status,
          model: state.model ?? null,
          usage: state.usage ?? null,
          ended: state.ended ?? null,
          round: state.round ?? null,
        });
      }
    }
  }

  req.on("close", cleanup);
  res.on("close", cleanup);

  tick();
  if (closed) return;

  try {
    watcher = fs.watch(logsDir, (_ev, fname) => {
      if (!fname || fname === `${taskId}.live.txt` || fname === `${taskId}.state.json`) tick();
    });
    watcher.on("error", () => {});
  } catch {
    watcher = null;
  }

  pollTimer = setInterval(tick, POLL_MS);
  pollTimer.unref();

  pingTimer = setInterval(() => {
    if (!closed && !res.writableEnded && !res.destroyed) res.write(": ping\n\n");
  }, KEEPALIVE_MS);
  pingTimer.unref();
}

export function startLiveServer({ logsDir, boardDir, port = 0 }) {
  return new Promise((resolve, reject) => {
    const activeStreams = new Set();

    const server = http.createServer((req, res) => {
      if (req.method !== "GET") {
        sendText(res, 405, "Method Not Allowed\n", { Allow: "GET" });
        return;
      }

      let pathname;
      try {
        pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      } catch {
        sendText(res, 404, "Not Found\n");
        return;
      }

      if (pathname === "/") {
        const nonce = randomBytes(16).toString("base64");
        const tasks = listLiveTasks(logsDir, boardDir);
        const csp = `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'`;
        sendHtml(res, renderIndexPage(tasks, nonce), csp);
        return;
      }

      const pageMatch = /^\/(T-\d{4})$/.exec(pathname);
      if (pageMatch) {
        const taskId = pageMatch[1];
        if (!TASK_ID_RE.test(taskId)) {
          sendText(res, 404, "Not Found\n");
          return;
        }
        const file = liveFile(taskId, logsDir);
        const stFile = stateFile(taskId, logsDir);
        if (!fs.existsSync(file) && !fs.existsSync(stFile)) {
          sendText(res, 404, "Not Found\n");
          return;
        }
        const nonce = randomBytes(16).toString("base64");
        const title = readTaskTitle(taskId, boardDir);
        const state = readState(taskId, logsDir);
        const lines = readLiveLines(file);
        const csp = `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'`;
        sendHtml(res, renderTaskPage({ taskId, title, state, lines, nonce }), csp);
        return;
      }

      const eventsMatch = /^\/(T-\d{4})\/events$/.exec(pathname);
      if (eventsMatch) {
        const taskId = eventsMatch[1];
        if (!TASK_ID_RE.test(taskId)) {
          sendText(res, 404, "Not Found\n");
          return;
        }
        handleEvents(req, res, taskId, { logsDir, activeStreams });
        return;
      }

      sendText(res, 404, "Not Found\n");
    });

    const onListenError = (err) => {
      reject(err);
    };

    server.once("error", onListenError);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", onListenError);
      server.unref();
      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : port;
      const host = typeof addr === "object" && addr ? addr.address : "127.0.0.1";
      const baseUrl = `http://${host}:${actualPort}`;
      resolve({
        server,
        host,
        port: actualPort,
        baseUrl,
        urlFor: (taskId) => `${baseUrl}/${taskId}`,
        close: () =>
          new Promise((done) => {
            for (const stop of [...activeStreams]) stop();
            server.close(() => done());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}
