# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.7.0] - 2026-12-18

### Added
- `tools/screenshot.mjs`: zero-dependency headless screenshot helper (`node tools/screenshot.mjs <url|file.html> [--out <png>] [--width 1280] [--height 800] [--wait <ms>]`) using installed Chrome, Edge, or Chromium (or `BRIDGE_BROWSER`) with an isolated temporary `--user-data-dir` profile, PNG signature/dimension validation, a clear error when `--out` names an existing folder, and exported pure helpers for testing.
- Brief delegation prompt note in `tools/bridge.mjs` pointing Gemini to the absolute path of `tools/screenshot.mjs` for visual web page checks (both `work/` and sibling `project:` tasks; only when Gemini may run commands, `AGY_SKIP_PERMISSIONS=1`), plus documentation in `CLAUDE.md`, `AGENTS.md`, `README.md`, and `docs/NOTES.md`.

### Changed
- `tools/board.mjs --check` (`tools/check-board.mjs`) no longer emits the `missing-suggestions` warning for `status: done` results whose task already has a review with `verdict: approved`, while continuing to warn on unapproved `done` results.
- Gemini's quota now reads `5 h 91% left, week 38% left` everywhere (delegation reply, `quota at start`, the closing `Usage:` line), and the closing protocol asks Claude to label every percentage "used" or "left": Claude's usage tool reports what is used and `agy usage` what is left, and a closing line mixing both without labels was misread.

## [1.6.0] - 2026-12-18

### Changed
- `tools/worktree.mjs merge` ends with a warning to commit right away (the changes sit staged in the project's index, where anyone else committing in a shared folder would take them along) and suggests `git commit -m "…" -- <task files>`, limited to the files the merge staged; files that were already staged before the merge are listed and left out.
- The closing protocol in the `gemini` MCP server's startup `instructions` also asks Claude to write `board/reviews/T-NNNN.md` for every approved task, including tasks integrated from another project's session or finished by Claude instead of Gemini, so the board does not keep showing them as `to review` or `pending`.
- The sample task `T-0001` created by the setup (`work/board/templates/example-task.md`) now has `effort: low`, so the first delegation already exercises the per-task reasoning level.
- `README.md`: new **Highlights** and **What's new** sections, and the reasoning-effort section rewritten around Claude choosing the level (with examples and measured cost per level).
- `setup.mjs` now proposes `gemini-4-neon-high` (`DEFAULT_AGY_MODEL`) on fresh installs (with an `info()` note explaining that the level suffix enables per-task reasoning effort; `"-"` still leaves `agy`'s default, and existing `AGY_MODEL` values are preserved) so Claude's per-task `effort:` selection works out of the box.
- Updated `gemini_delegate_task` and `gemini_ask` descriptions to clarify that Claude chooses reasoning effort by task difficulty and that the bridge ignores `effort` with a `Note:` when `AGY_MODEL` does not end in a level.

### Fixed
- `tools/worktree.mjs merge` / `discard --yes` no longer leave the `bridge/T-NNNN` branch behind when the worktree folder cannot be deleted (on Windows, e.g. while a terminal, server or editor has it as its current directory). git unregisters the worktree even when the folder deletion fails, so the old retry failed with "is not a working tree"; now the removal counts as done, the branch is deleted, and a `Note:` names the folder left (removed if empty). A later `discard --yes` also cleans up an empty folder git no longer lists plus its branch.
- `modelFor()` in `tools/bridge.mjs` no longer rejects valid `effort` values when `AGY_MODEL` is empty or does not end in a level suffix: both `gemini_delegate_task` and `gemini_ask` now proceed with `AGY_MODEL` as is (omitting `--model` when empty), record the actual model (not the unapplied level) in run state and reports, and include a `Note:` explaining why the level was not applied and how to enable it; invalid `effort` values (e.g. `turbo`) still fail before launching `agy`.

## [1.5.0] - 2026-12-18

### Added
- Built-in closing protocol in the `gemini` MCP server's startup `instructions` (enabled by default, disabled with `BRIDGE_CLOSING_PROTOCOL=0`, and combined with cached update notices when a newer release is available): instructs Claude to close every task with (1) a `Usage` line (Claude's usage via client tool when available or `"not available in this client"`, plus, when the task used Gemini, Gemini's tokens across rounds and remaining quota) and (2) a separate lettered `Suggestions` block merging its own ideas with vetted items from Gemini, carrying unanswered suggestions into `SUGGESTIONS.md` (`- [ ] YYYY-MM-DD | T-NNNN | A: <text>`).
- Post-run Gemini quota check (`quota_after` in `T-NNNN.state.json`, reusing `AGY_QUOTA_CHECK` and the 20 s timeout, silently omitted on failure or when disabled) and cumulative per-round token tracking (`rounds_usage` across rounds 1, 2, 3…).
- `Usage:` summary line (current round tokens, summed task total across rounds, and `quota_after` falling back to `quota_before`) and `## Suggestions` preview (up to 15 lines, with `… see result` when truncated) in `tools/wait.mjs`, `gemini_wait`, and `gemini_status` (with `task_id` on finished runs).
- `## Suggestions` requirement in `tools/bridge.mjs` delegation prompts (workspace and project tasks) and in `work/board/templates/result.md`.
- `tools/board.mjs --check` now warns (non-blocking) when a `status: done` result omits `## Suggestions`, and `tools/board.mjs` shows `Open suggestions (SUGGESTIONS.md): N` at the bottom of the board when `SUGGESTIONS.md` exists (counting unchecked `- [ ]` lines outside fenced code blocks).

## [1.4.2] - 2026-12-18

### Added
- `node tools/board.mjs --prune-logs [--older-than <days>] [--yes]`: dry-run by default (lists files and space to free; `--yes` deletes), pruning old per-run JSON logs (`T-NNNN-gemini-*.json`, `T-NNNN-claude-review-*.json`) of closed (`approved`) non-running tasks in `board/logs/` older than N days (default 30) while always preserving the most recent log per task, `.state.json`, `.live.txt`, open/running tasks, and everything outside `board/logs/`.

### Security
- `fingerprint()` in `tools/bridge.mjs` now also hashes the root launchers (`setup.cmd`, `setup.sh`, `update.cmd`, `update.sh`, `gemini-account.cmd`) and `package-lock.json` (whichever exist) before and after each delegated task so any modification raises an integrity alert.

### Changed
- `gemini_delegate_task` now summarizes `worktree.warnings` when there are more than 10 warnings, showing the first 10 followed by `Note: … and N more warnings (M total).` (10 or fewer stay unchanged).
- Live view index (`GET /` in `tools/live-server.mjs`) now shows the `r2`, `r3`, … round badge next to each task ID when the round is greater than 1.
- `gemini_status` without `task_id` now appends `· ⚠ integrity` when a finished/failed run had a non-`ok` integrity check and `· ⛔ quota` when quota was exhausted (using the same detection as the detailed view, including legacy log fallback), leaving clean and running lines unchanged.

### Fixed
- `tools/update-check.mjs` now requests `per_page=100` on the GitHub tags API URL (`githubTagsApiUrl`, and also appends `per_page=100` to `BRIDGE_UPDATE_API` when not already set) so repositories with more than 30 tags do not miss newer releases.

## [1.4.1] - 2026-12-18

### Changed
- `gemini_status` without `task_id` now returns a compact one-line summary per task (running tasks first with elapsed minutes, then newest by start time, capped at 15 most recent with `… and N older runs (pass task_id for details)`, plus the bridge version and update notice) instead of concatenating full run details and `agy` replies; passing `task_id` keeps the full detailed report unchanged.

## [1.4.0] - 2026-12-18

### Added
- Single-segment `*` / `?` wildcards (no `**`) and leading `!` exclusions (removing matches from earlier entries) for plain string entries in `worktree_links` (`config/projects.json`): expanded against the original project in stable deduplicated order, leaving tracked files/folders already checked out in the worktree and `.git` untouched without warning, emitting an informational note when a wildcard matches nothing, and skipping `{ path, from }` objects with wildcards with a warning. `tools/worktree.mjs` also expands wildcard entries when unlinking before `merge`/`discard`.
- Leading `~` home-directory expansion in `worktree_links` `{ "path", "from" }` entries (matching `worktrees_dir`).
- `tools/worktree.mjs list --stale` (shows only cleanable non-running worktrees — `approved`/`closed`, no task/state on the board, or missing folder with an orphan `bridge/T-NNNN` branch — with suggested `merge` or `discard --yes` commands), `--json` (outputs the list as JSON, combinable with `--stale`), and a footer warning for any project in `config/projects.json` whose in-project `worktrees_dir` is not ignored by git (`git check-ignore`).

### Changed
- `setup.mjs --update` now refreshes this folder's entry in `~/.claude-gemini-bridge/update-check.json` (`current` and `latest` set to the installed version, `newer: false`, no network, via `markUpdateCacheUpToDate` in `tools/update-check.mjs`) when an update completes cleanly or when the repository is already up to date, leaving the cache untouched on failure or rollback.
- Live view task pages (`tools/live-server.mjs`) now show the round badge (`r2`, `r3`, …) next to the task ID in `.titlebar` and `<title>` whenever the round is greater than 1, and update it automatically when SSE transitions to a new round.
- `gemini_delegate_task` now includes the total count in parentheses and summarizes `Worktree links` and `Worktree copies` lists longer than 10 entries with `… and N more` so large wildcard expansions do not inflate Claude's context.
- `setup.mjs` now exports `findRunningBridgeProcesses` (and `matchBridgeProcesses`) without running the CLI when imported, and `tools/setup-test.mjs` includes a real cross-platform OS process detection test (`Get-CimInstance` on Windows, `ps` on macOS/Linux) in addition to the simulated `BRIDGE_TEST_PROCESSES` cases.

## [1.3.0] - 2026-12-18

### Added
- Per-project `worktrees_dir` in `config/projects.json` (relative to the project folder, e.g. `".claude/worktrees"`, or absolute; falls back to `BRIDGE_WORKTREES_DIR`): places a project's isolated worktrees at `<worktrees_dir>/<project>-<T-NNNN>` so projects that locate sibling folders by walking up from their working directory keep working in isolation. When `worktrees_dir` resolves inside the project folder, `tools/bridge.mjs` validates that git ignores it (`git check-ignore`, rejecting unignored folders, the project root, or `.git/`) before launching `agy`; `tools/worktree.mjs` (`diff`, `merge`, `discard`, and `list`) supports both `BRIDGE_WORKTREES_DIR` and per-project `worktrees_dir` folders.
- Startup MCP update instructions: `tools/bridge.mjs gemini` reads the cached update check synchronously (`readCachedUpdate` in `tools/update-check.mjs`, no network) and passes `instructions` to `McpServer` when a newer release is cached so Claude asks the user upon connecting whether to apply it (omitted when up to date, uncached, or `BRIDGE_UPDATE_CHECK=0`).
- Pre-update safety checks in `setup.mjs --update` (all verified before changing any files): checks `engines.node` in the incoming `package.json`, blocks when workspace tasks are `running` within their time limit (`--force` bypasses), and blocks when `package-lock.json` will change while a `node` process is running `tools/bridge.mjs` from the same folder (`Get-CimInstance Win32_Process` on Windows, `ps` on macOS/Linux; warns and continues if unavailable).
- Automatic rollback in `setup.mjs --update`: if `npm ci` or `tools/selftest.mjs` fails after fast-forwarding, offers (yes by default) `git reset --hard <previous commit>` (plus `npm ci` if `package-lock.json` changed), printing the manual command if declined or unsuccessful.
- ZIP-to-git conversion in `setup.mjs` (`--update` and initial setup): for folders without `.git`, offers to initialize `main`, fetch tags from `package.json`'s `repository` URL, anchor via `git reset --mixed v<installed version>`, and track `origin/main` when tracked files match cleanly; removes only the newly created `.git` and prints manual instructions if the tag is missing or files differ.
- Daily background update check (`tools/update-check.mjs`): detects newer `vX.Y.Z` release tags via `git ls-remote --tags --refs origin "v*"` (for git clones) or the public GitHub tags API derived from `package.json` `repository` (for ZIP installs), cached for 24 hours per install in `~/.claude-gemini-bridge/update-check.json` and disabled with `BRIDGE_UPDATE_CHECK=0`.
- Non-blocking `Update available:` notice in `gemini_delegate_task`, `gemini_status`, and at the end of normal `setup.mjs` runs, plus guidance in `CLAUDE.md` so Claude informs the user and can run `node setup.mjs --update` with permission.
- `update.cmd` (Windows double-click launcher) and `update.sh` (macOS/Linux launcher) forwarding arguments to `node setup.mjs --update`.
- `repository`, `homepage`, and `bugs` metadata in `package.json`.

### Changed
- `setup.mjs` `printManualZipUpdateHint` now reads the repository URL from `package.json` instead of hardcoding it.

## [1.2.0] - 2026-12-18

### Added
- `worktree_links` entries in `config/projects.json` now accept `{ "path": "...", "from": "..." }` objects in addition to relative path strings: `path` is a relative destination inside the worktree (without `..`) and `from` is resolved relative to the original project folder or as an absolute path (allowing external/sibling runtimes). `tools/worktree.mjs` recognizes and unlinks external links safely without touching their targets.
- `node tools/worktree.mjs list`: read-only table of worktrees in `BRIDGE_WORKTREES_DIR` and `bridge/T-NNNN` branches across projects, showing folder existence, base commit, uncommitted changes, board status, and age, flagging stale worktrees (`closed` or untracked tasks) and suggesting `discard --yes`.
- `setup.mjs` now includes `BRIDGE_WORKTREES_DIR` in `PATH_ENV_KEYS`, offers it as an optional prompt showing the current or default folder, and preserves it on re-runs.
- Live view in the browser: the `gemini` server serves a styled, self-updating page of Gemini's progress on
  `127.0.0.1` only (read-only, strict CSP, all text escaped); `gemini_delegate_task`, `gemini_status` and `gemini_wait`
  give its address, and CLAUDE.md says to open it in the app's browser panel by default. `BRIDGE_LIVE_VIEW=0` turns it
  off; `BRIDGE_LIVE_PORT` fixes the port. `tools/watch.mjs` now uses the same colors in the terminal (`NO_COLOR`
  respected). Line classification and palette shared in `tools/live-format.mjs`.
- Live view UX improvements: `Copy log` button in the title bar (copies plain log lines without colors, confirms with
  `Copied`, and falls back to selecting the log when clipboard access is unavailable), `disconnected` badge with a
  `Reconnect` button when the server connection drops, and two-column hanging-indent layout for timestamped lines.
- Live terminal screenshot (`docs/assets/watch.svg`) embedded in `README.md` with its zero-dependency generator script (`docs/assets/render-watch-svg.mjs`) rendering `docs/assets/watch-sample.txt`.
- `CONTRIBUTING.md` covering local setup, offline test suites (`npm test`), project rules, contribution workflow, and release steps.
- `SECURITY.md` with private vulnerability reporting instructions, scope, and credential-handling guidance.
- GitHub issue form templates (`.github/ISSUE_TEMPLATE/bug_report.yml`, `feature_request.yml`, `config.yml`) and pull request template (`.github/pull_request_template.md`).
- Offline test double for the Claude Code CLI (`tools/fake-claude.mjs`) and expanded offline tests: `tools/setup-test.mjs` now covers Claude Code CLI updates (`remove` + `add-json`), unchanged/foreign entries, `remove`/`add-json` failure handling, `agy login --status` signed-in and non-interactive signed-out flows (via `tools/fake-agy.mjs`), and `setup.mjs --update` with a temporary fake `npm` (EBUSY, generic error, and success without `--no-install`); `tools/fake-agy.mjs` accepts `afterStepsDelayMs` and `tools/cycle-test.mjs` verifies that `gemini_wait`'s "still running" reply includes real tool progress lines and `💬` narration.

### Changed
- `tools/board.mjs --check` (`tools/check-board.mjs`) now treats custom header fields declared in the workspace's `board/templates/{task,result,review}.md` as known fields (no warnings), while still flagging misspelled fields resembling built-in bridge fields.
- Live view SSE stream now stays open after a task finishes (with keepalive heartbeats) and the page opens `EventSource`
  even for finished tasks, automatically emitting `reset` and following subsequent rounds without reloading.
- **Minimum Node.js is now 22** (was 20): the pinned `@modelcontextprotocol/server-filesystem` (the `board` server)
  no longer runs on Node 20, which also reached end of life in April 2026. `package.json`, the setup launchers and
  wizard, and the docs say so; CI tests Node 22 and 24.
- CI uses `actions/checkout@v5` and `actions/setup-node@v5` (the v4 actions run on the deprecated Node 20 runtime).
- CI runs on pushes to `main` and on pull requests, not on tags (a tag's code was already tested on `main`).

### Fixed
- `tools/worktree.mjs merge` failed with "Committer identity unknown" on machines (and CI runners) without a git identity: `git merge --squash` now gets the same fallback identity as the worktree commit.
- `setup.mjs` failed when updating or replacing an existing MCP server in the Claude Code CLI because `claude mcp add-json` rejects an already-registered server name with code `1`: it now runs `claude mcp remove --scope user <key>` before `add-json`, stops without adding if `remove` fails, and clearly warns with manual re-add instructions (`config/claude-desktop.snippet.json`) if `add-json` fails after removal. `setup.mjs`'s `run()` also launches `.mjs`/`.js` scripts with Node (matching `tools/bridge.mjs`).

## [1.1.0] - 2026-12-17

### Added
- Per-task reasoning effort (`effort:` task header or tool argument) swapping the level suffix on `AGY_MODEL`, with model and token usage reported in run states, `gemini_status`, `gemini_wait`, and `tools/wait.mjs`.
- `gemini-account.cmd`: Windows menu to sign in, sign out, switch the Google account used by `agy`, and view current account and quota (English and Spanish via locale or `BRIDGE_LANG`).
- Offline test suite (`tools/fake-agy.mjs`, `tools/cycle-test.mjs`, `tools/setup-test.mjs`) run by `npm test` without an account or quota, plus GitHub Actions CI on Ubuntu, macOS, and Windows across Node 20 and 22.
- `gemini_wait` MCP tool (and shared `tools/outcome.mjs` report formatter) to wait inside the server for clients without a terminal.
- Live narration in `watch.mjs`, `gemini_status`, and `gemini_wait` showing streamed `text_delta` progress notes (`💬`), controlled by `AGY_NARRATE` (default `1`).
- Optional git worktree isolation for project tasks (`isolation: worktree` in task header or `config/projects.json`, `BRIDGE_WORKTREES_DIR`, `worktree_links` for ignored folders/files) and `tools/worktree.mjs` (`diff`, squash-`merge`, `discard`).
- `tools/new-task.mjs` to scaffold the next free task number across the workspace, and `tools/board.mjs --check` (`tools/check-board.mjs`) to validate headers and deliverables, also run automatically on delegation.
- Pre-delegation Gemini quota check via `agy usage` (`AGY_QUOTA_CHECK`, `AGY_QUOTA_WARN`), blocking at 0% with local reset times and showing clear `⛔ quota exhausted` reports in status and wait outputs.
- Safe updater (`node setup.mjs --update`) with version and `CHANGELOG.md` preview, fast-forward-only merge, conditional `npm ci`, external workspace notice, and self-test, plus visible bridge version (`bridge 1.1.0`) in `bridge.mjs` stderr, `gemini_status`, and `setup.mjs`.

### Changed
- `setup.mjs` now detects and preserves existing `config/mcp-servers.json` settings by default, keeps unknown environment variables, previews diffs with `.bak` backups, guards workspace switches, recognizes existing bridge entries in Claude Desktop and Claude Code CLI across aliases/links by file identity instead of duplicating them, and shows the signed-in `agy` account.
- `gemini_delegate_task` tool description now includes reasoning-effort selection guidance and notes when a task omits `effort:`.
- `tools/paths.mjs` now also resolves `BRIDGE_WORKTREES_DIR` and `BRIDGE_PROJECTS_ROOT` from `config/mcp-servers.json` for terminal helper scripts, and lets empty environment variables override config file values.

### Fixed
- Resolved real paths when comparing files changed against git so Windows 8.3 short paths and symlinks match accurately.
- `tools/mcp-client.mjs` `connect({ local })` always launches the current checkout's `bridge.mjs` (and merges environment variables case-insensitively on Windows), preventing tests from hitting another installed copy of the bridge; `tools/selftest.mjs` now passes when invoked with `BRIDGE_DEPTH=1`, and `bridge.mjs` launches `.mjs`/`.js` `AGY_PATH`/`CLAUDE_PATH` scripts with Node.
- Preserved error details when `agy` returned an empty `response` string (`""`) with the error only on stderr, and added log fallback when formatting older failed states.

## [1.0.0] - 2026-12-14

### Added
- Initial release of the Claude ⇄ Gemini MCP bridge (`tools/bridge.mjs` for `gemini` and `claude` modes, plus filesystem `board` server) coordinating through a shared Markdown board (`work/PROTOCOL.md`, `work/board/`).
- Helper scripts (`tools/wait.mjs`, `tools/watch.mjs`, `tools/board.mjs`, `tools/mcp-client.mjs`, `tools/selftest.mjs`), loop guard, integrity fingerprints, files-changed tracking, and sibling project support (`project:`, `config/projects.json`).
- Unattended cross-platform setup wizard (`setup.mjs`, `setup.cmd`, `setup.sh`, `tools/install-windows.ps1`) installing missing dependencies with checksum verification, offering `git init`, and handling non-English Windows `choice /c YN` keys.

[Unreleased]: https://github.com/rx32555/claude-gemini-mcp-bridge/compare/v1.7.0...HEAD
[1.7.0]: https://github.com/rx32555/claude-gemini-mcp-bridge/compare/v1.6.0...v1.7.0
[1.6.0]: https://github.com/rx32555/claude-gemini-mcp-bridge/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/rx32555/claude-gemini-mcp-bridge/compare/v1.4.2...v1.5.0
[1.4.2]: https://github.com/rx32555/claude-gemini-mcp-bridge/compare/v1.4.1...v1.4.2
[1.4.1]: https://github.com/rx32555/claude-gemini-mcp-bridge/compare/v1.4.0...v1.4.1
[1.4.0]: https://github.com/rx32555/claude-gemini-mcp-bridge/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/rx32555/claude-gemini-mcp-bridge/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/rx32555/claude-gemini-mcp-bridge/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/rx32555/claude-gemini-mcp-bridge/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/rx32555/claude-gemini-mcp-bridge/releases/tag/v1.0.0
