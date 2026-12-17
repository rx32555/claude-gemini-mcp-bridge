# Security Policy

## Reporting a vulnerability

**Please do not open a public GitHub issue for security vulnerabilities.**

Instead, report vulnerabilities privately through GitHub's private vulnerability reporting (**Security → Advisories → Report a vulnerability**):

- https://github.com/rx32555/claude-gemini-mcp-bridge/security/advisories/new

Include as much detail as needed to reproduce the issue (bridge version, operating system, Node.js version, steps to reproduce, and impact).

## Scope

**In scope:**

- The MCP bridge servers (`tools/bridge.mjs` and helper modules under `tools/`).
- The setup wizard and updater (`setup.mjs`, `setup.cmd`, `setup.sh`, `tools/install-windows.ps1`).
- Helper scripts included in this repository (`gemini-account.cmd`, `tools/worktree.mjs`, `tools/watch.mjs`, `tools/wait.mjs`, etc.).

**Out of scope:**

- Vulnerabilities in **Google Antigravity CLI (`agy`)** or Gemini models — report those to Google via their official security reporting channels.
- Vulnerabilities in **Claude Desktop** or **Claude Code (`claude`)** — report those to Anthropic via their official security reporting channels.
- Risks explicitly accepted by enabling `AGY_SKIP_PERMISSIONS=1` (documented in `README.md`), where Gemini executes commands without confirmation and without a sandbox on Windows 10.

## Protect your credentials

**Never paste OAuth tokens, API keys, session cookies, passwords, or private personal data** into security reports, GitHub issues, pull requests, or shared logs. Redact local usernames, email addresses, and sensitive file paths before sharing any command output.
