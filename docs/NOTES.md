# Technical notes and known quirks

Things learned while building and using the bridge. Versions matter: these were observed with **agy 1.5.30** on
**Windows 10**.

## How the bridge calls `agy`

- Delegated tasks: `agy -p "<prompt>" --output-format stream-json --print-timeout <N>m --mode <AGY_MODE>`, plus
  `--dangerously-skip-permissions` if `AGY_SKIP_PERMISSIONS=1`, `--sandbox` if `AGY_SANDBOX=1` and `--model <AGY_MODEL>`
  if set (with its trailing level swapped when the task sets `effort:`). No shell is involved (`spawn` with an argument
  list).
- Questions (`gemini_ask`): `--mode plan` and `--output-format json`, 5-minute limit.
- `stream-json` events are turned into the live file (`work/board/logs/T-NNNN.live.txt`) as they arrive; the full output
  is saved as JSON in `work/board/logs/`.
- **Live narration (`text_delta`)**: in `-p --output-format stream-json`, `agy` does **not** emit internal reasoning text
  (only thinking duration and `thinking_tokens` in `usage`), but it **does** emit whatever assistant text Gemini writes,
  split across `step_update` events (`step_type: "agent_response"`, `state: "ACTIVE"`, `text_delta: "…"`), closed by a
  `DONE` event with the same `step_index`. The bridge accumulates `text_delta` per `step_index` and, on `DONE`, writes a
  `HH:MM:SS  💬 <text>` line (whitespace collapsed, truncated to at most 300 characters with `…`) right before the
  `· thought N s` line. Steps without text stay unchanged. When `AGY_NARRATE` is on (`1`, default; `0` disables it), the
  task prompt asks Gemini to write one or two short sentences before each group of actions; the live formatter still
  displays any `text_delta` Gemini writes even when `AGY_NARRATE=0`.
- **What narration costs** (agy 1.5.31, `gemini-4-neon` at `medium`, the same small coding task with tests run twice):
  with narration 5 progress notes and 33,043 tokens in total (4,007 visible output, 3,669 thinking); without it 1 note
  (the final reply) and 33,681 tokens (3,596 visible output, 4,443 thinking). Narration adds about 400 visible output
  tokens, less than the run-to-run variation of thinking, so the difference is within noise (about 1%). A smaller task
  measured earlier showed about 6% (2,578 vs 2,000 output tokens).
- The bridge never reads or touches agy's credentials: agy signs in on its own.

## Reasoning effort (agy 1.5.31)

- `agy models` lists each model once per level (`gemini-4-neon-low|medium|high|xhigh`, Carbon without `xhigh`,
  Hydrogen with it). The level in the name **is** the effort: an unknown name fails at once with
  `invalid model selection (--model "…" --effort "")` and the list of models, `status: ERROR`, no tokens used, and no
  silent fallback to another model.
- agy also has `--effort none|low|medium|high|xhigh|max`. The bridge does not use it: the model name already carries
  the level, and the bridge sticks to the flags it already used (`--model`).
- Measured on one small reasoning question (`--mode plan`, all four answered correctly): thinking tokens 535 / 1,155 /
  2,475 / 23,478 and 8 / 12 / 22 / 191 s for low / medium / high / xhigh. The final `result` event (`json` and
  `stream-json`) carries `usage` (input, output, thinking, cache read); the bridge stores it in the task's state.
- **Why an empty or level-less `AGY_MODEL` is a `Note:`, not an error**: `gemini_delegate_task`'s description instructs
  Claude to set `effort:` on every task, so failing on a valid `effort` when `AGY_MODEL` is unset (agy's default) or
  points to a level-less model name would break delegation out of the box or on custom families. Instead, `setup.mjs`
  proposes `gemini-4-neon-high` (`DEFAULT_AGY_MODEL`) on fresh installs so per-task effort works immediately, and
  `modelFor()` in `tools/bridge.mjs` falls back to running with `AGY_MODEL` as is (omitting `--model` when empty),
  records the actual model (or `null`) in the run state so `gemini_status` and `wait.mjs` never misreport the level, and
  returns a `Note:` explaining why the requested level was not applied and how to enable it. Unknown `effort` values
  (e.g. `turbo`) are still rejected before launching `agy`.

## Quota check (`agy usage`, agy 1.5.31)

- `agy usage` (standalone subcommand, no arguments; takes ~1–2 s over the network) prints tab-separated lines:
  ```text
  Gemini Models	Weekly Limit Remaining	88%	2026-12-24T01:06:16Z
  Gemini Models	Five Hour Limit Remaining	51%	2026-12-17T06:06:16Z
  Claude and GPT models	Weekly Limit Remaining	100%
  Claude and GPT models	Five Hour Limit Remaining	100%
  ```
- The fourth column (ISO-8601 UTC reset time) is optional and may be omitted when a window is at 100%. The bridge
  matches `gemini-*` (or an empty `AGY_MODEL`) to `Gemini Models` and `claude-*` / `gpt-*` to `Claude and GPT models`,
  and tolerates unrecognized lines (falling back to `Quota: unknown (…)` and still delegating if `agy usage` fails or
  its format changes).
- Before launching `agy -p` in `gemini_delegate_task`, the bridge runs `agy usage` with a 20 s timeout (disabled with
  `AGY_QUOTA_CHECK=0`), stores `quota_before` in the task's state, refuses to launch when the minimum of the group's
  windows is `0%`, and adds a `Note:` warning below `AGY_QUOTA_WARN` (default `15`, with an extra suggestion to lower
  effort on `xhigh`). When the run finishes, if `AGY_QUOTA_CHECK` is on, the bridge runs `agy usage` once more (same
  20 s timeout; failures or parse errors are silently ignored) and stores `quota_after` in the state before writing
  `■ END` and saving the finished state.
- If a run fails with a quota error (`RESOURCE_EXHAUSTED`, `quota reached`, etc., e.g.
  `RESOURCE_EXHAUSTED (code 429): Individual quota reached. … Resets in 109h37m3s.`), `tools/outcome.mjs` detects it
  and surfaces a `⛔ quota exhausted · resets in … (<local time>)` line in `gemini_status` (with `task_id`),
  `gemini_wait`, and `tools/wait.mjs`, with verdict `needs attention (quota exhausted)`. In the compact one-line summary
  (`gemini_status` without `task_id`), finished/failed runs append `· ⚠ integrity` when integrity is not `ok` and
  `· ⛔ quota` when quota was exhausted.

## agy 1.5.30 quirks

- `permissions.allow/deny` rules for `write_file` are **not applied in headless mode**.
- `--disable-slash-commands` **overrides `--mode`**. The bridge does not use it; instead no prompt starts with `/`.
- Without `--mode`, `-p` runs in `auto` and **denies every write**.
- agy can always write to `%TEMP%`.
- In `--mode plan` (questions) agy denies commands **and reading outside the working folder**, and a single denied
  attempt leaves the reply **empty with `status: SUCCESS`**. What was denied comes in `denied_actions`; the detail only
  with `stream-json`. The bridge detects the empty reply and says so.
- Without `--dangerously-skip-permissions` there is nobody to approve a command in headless mode, so expect commands
  that need approval to be denied: Gemini can still edit files (`accept-edits`), but may not be able to run tests. (Not
  measured systematically; the author's setup runs with it on.) Turn it on only if you accept the risk (see the README).
- The sandbox (`--sandbox`) is not available on Windows 10.

## Claude side

- `claude -p` launched by a tool inherits `~/.claude/settings.json`. If that file allows Write/Edit/Bash everywhere, those
  rules win over the tool's `--allowedTools`. The bridge passes `--setting-sources project` so that the reverse reviewer
  can only write to `board/reviews/`.
- Claude Desktop starts the MCP servers when it opens and keeps them while it runs: **after changing
  `tools/bridge.mjs`, quit Claude Desktop completely (also from the tray) and open it again**. Changes to
  `config/projects.json` are read on each delegation and need no restart.
- **`claude mcp add-json` does not overwrite an existing server** (observed with Claude Code 2.1.183): calling
  `claude mcp add-json --scope user <name> <json>` when `<name>` already exists responds
  `MCP server <name> already exists in user config` and exits with code `1`. When `setup.mjs` updates or replaces an
  existing server in the Claude Code CLI, it runs `claude mcp remove --scope user <key>` first and only then calls
  `add-json`; if `remove` fails it stops without modifying the entry, and if `add-json` fails after removal it warns
  clearly that `<key>` is now removed and points to `config/claude-desktop.snippet.json` to re-add it by hand.

## Windows shells

- **PowerShell 5.1 strips the quotes** of a JSON passed as an argument to an external program: run
  `tools/mcp-client.mjs` tests from Git Bash or cmd.
- **Git Bash turns any argument starting with `/` into a path** (`/settings` became `C:/Program Files/Git/settings`):
  set `MSYS_NO_PATHCONV=1`. A JSON with `\\` may also arrive broken; write the backslash as `\u005c`.
- **Python writes cp1252 when its output goes to a pipe**: use `sys.stdout.reconfigure(encoding="utf-8")`
  (`python -I` ignores `PYTHONIOENCODING`).
- **PowerShell reads an external program's output as the OEM code page**: set `[Console]::OutputEncoding` to UTF-8 or
  read from a file.
- Terminal tabs of some apps do not accept non-ASCII characters in a command: if the bridge lives under a path with
  accents, use a short path (`subst`, a junction) for `watch.mjs`.

- **`chcp` swallows redirected input**: in a batch file run with `< answers.txt`, a `chcp` (also inside `for /f`) leaves
  the next `set /p` empty, and so does `set /p` while code page 65001 is active. `gemini-account.cmd` gives `chcp`
  `<nul` and switches to UTF-8 only while it loads its messages. agy, run from a batch file, also reads that input:
  give it `<nul` when it needs none.

## Sync folders (Dropbox, OneDrive…)

- `rename()` often fails when overwriting a destination in bursts, and "online-only" files lie to `is_file()` and
  `realpath()`. Keep `node_modules` out of sync (`setup.mjs` offers to mark it ignored in Dropbox).

## Files changed: how they are measured

- Before launching agy the bridge takes `git status --porcelain -z --untracked-files=all` of the task folder plus a
  SHA-256 per listed file; it compares again at the end. So a file that was already modified and that Gemini changed again
  also counts. In project folders ignored files are not seen (they would include `node_modules`, `.venv`…). In `work/`
  they are (`--ignored=traditional`), because `.gitignore` keeps your own tasks and workspace out of the repository;
  only `work/board/logs/` is skipped, since the bridge writes there during the task.
- git does not know who changed a file. The bridge attributes edits to Gemini from agy's own steps (its file-writing
  tools and the commands it ran). A `do_not_touch` path changed with no trace of Gemini is reported separately (it is
  usually the planner's parallel work).

## Setup wizard: identifying existing bridge servers

- On Windows, a `subst` drive or directory junction exposes the same file under a different path, and
  `fs.realpathSync.native` does not always resolve `subst` drives back to the underlying path. To recognize that an
  existing entry in Claude Desktop (or Claude Code CLI) is already this bridge — even under another name (e.g.
  `myboard`) or another drive/link path — `setup.mjs` compares the **file identity** of `args[0]` against this copy's
  `tools/bridge.mjs` (for `gemini`, requiring `args[1]` to be `"gemini"` or omitted) or
  `node_modules/@modelcontextprotocol/server-filesystem/dist/index.js` (for `board`) using
  `fs.statSync(..., { bigint: true })` and checking that `dev` and `ino` match. If either file does not exist on disk,
  it falls back to normalized path comparison (case-insensitive on Windows).
- Equivalent entries are left untouched; differing entries for the same bridge offer an in-place update under their
  existing name instead of adding `gemini-bridge` or `board-bridge`. The `-bridge` suffix is only used when the default
  name is already taken by a different server that is not this bridge.

## Isolated tasks (git worktree)

- **Links vs copies (`worktree_links`)**: git worktrees only check out tracked files from `HEAD`; uncommitted edits and
  git-ignored dependencies (`node_modules`, `.venv`, local configs) are absent. Entries listed in `worktree_links` (in
  `config/projects.json`) can be a relative path string from the original project or an object
  `{ "path": "<rel in worktree>", "from": "<relative to original project, absolute, or leading ~>" }` (letting worktrees
  link sibling/external or home-relative runtimes without `..` in `path`). Plain string entries also support single-segment
  `*` and `?` wildcards (no `**`) expanded against the original project in deterministic deduplicated order, plus leading
  `!` exclusions (`"!db/*.bak"`, `"!db/_cache"`) that filter out matches from earlier entries. Wildcard matches that
  already exist in the newly created worktree (tracked by git) and `.git` are skipped silently without warning; an
  unmatched wildcard emits an informational note rather than failing, and wildcards in `{ path, from }` objects are
  skipped with a warning. Entries are only applied when git ignores `path` in the worktree (`git check-ignore`): folders
  are linked into the worktree (shared with the source — writes inside them affect the original target), and files are
  copied (isolated per worktree). Explicit tracked, unignored, missing, or malformed entries are skipped with a warning.
  In `gemini_delegate_task`'s reply, `Worktree links` and `Worktree copies` include the total count in parentheses and
  summarize lists longer than 10 entries with `… and N more`; if there are more than 10 worktree warnings, only the
  first 10 are printed followed by `Note: … and N more warnings (M total).` (10 or fewer stay unchanged).
- **`.gitignore` trailing slash on macOS/Linux vs Windows**: on Windows, `fs.symlinkSync(src, dest, "junction")` creates
  an NTFS directory junction without needing administrator privileges or Developer Mode, and git treats a junction as a
  directory (so both `node_modules` and `node_modules/` in `.gitignore` match it). On macOS and Linux, a directory
  symlink is a symlink entry, not a directory, so a trailing `/` in `.gitignore` (e.g. `node_modules/`) does **not**
  ignore the symlink (`git check-ignore` fails and `git status` would show it as untracked). Write ignored folder names
  without a trailing slash (`node_modules`, `.venv`) so `worktree_links` works across platforms.
- **Unlinking before `git worktree remove`**: before removing a worktree (`merge` or `discard --yes`), `tools/worktree.mjs`
  explicitly removes every symlink/junction from `worktree_links` (strings, wildcard patterns expanded against the
  worktree, and `{ path, from }` objects, plus any git-ignored symlink pointing outside the worktree) via `fs.lstatSync`
  + `fs.unlinkSync`. On Windows (Node 22+) and POSIX, `fs.unlinkSync` deletes only the junction/symlink itself without
  recursing into the target, guaranteeing the original folder's contents stay intact.
- **A worktree folder that cannot be deleted**: `git worktree remove` deletes the folder's contents and then its admin
  entry in `.git/worktrees/` **even when deleting the folder itself fails** (on Windows, a folder another process has as
  its current directory gives "Permission denied"). git exits non-zero, but the worktree is already unregistered, so a
  retry fails with "is not a working tree". `worktree.mjs` therefore checks `git worktree list` after a failed removal:
  if the worktree is gone from the list, it counts as removed, deletes the branch, removes the folder if empty and
  otherwise prints a `Note:` naming it. A later `discard --yes` treats an empty, unlisted folder the same way. Reproduced
  with git 2.55 on Windows 10 (a `node` process with `cwd` inside the worktree); `tools/cycle-test.mjs` check 26 covers
  it (read-only parent folder on macOS/Linux).
- **Listing and auditing worktrees (`worktree.mjs list`)**: `node tools/worktree.mjs list [--stale] [--json]` is read-only
  and scans `BRIDGE_WORKTREES_DIR`, every per-project `worktrees_dir` from `config/projects.json`, recorded task states,
  and `bridge/*` branches across git repos in `BRIDGE_PROJECTS_ROOT`. A non-running worktree is flagged `stale` when its
  review is `approved` (`closed`), when it has no task or state on the board, or when its folder is missing while branch
  `bridge/T-NNNN` remains; the suggested command is `merge` for an approved worktree that still has unmerged changes and
  `discard --yes` otherwise. `--stale` shows only stale entries, `--json` emits the list as JSON (combinable with
  `--stale`), and at the foot `list` warns about any project in `config/projects.json` whose in-project `worktrees_dir`
  is not ignored by git (using the same `git check-ignore` check as delegation; written to stderr in `--json` mode so
  stdout remains pure JSON). In per-project `worktrees_dir` folders (which may be shared with other tools, e.g.
  `.claude/worktrees`), subfolders that do not match the bridge naming (`<project>-T-NNNN`) or a `bridge/*` branch are
  ignored so unrelated worktrees are not flagged.
- **Read-only `diff` with untracked files**: `tools/worktree.mjs T-NNNN diff` runs `git read-tree HEAD` and `git add -A`
  against a temporary `GIT_INDEX_FILE` in `os.tmpdir()` and then `git diff --cached` against the base commit. That shows
  modified, deleted, and brand-new untracked files without modifying the worktree's real index or working tree.
- **Squash merge and branch cleanup**: `worktree.mjs merge` commits the worktree changes on `bridge/T-NNNN` (supplying
  fallback `-c user.name`/`user.email` only if git has no identity configured, and `-c commit.gpgsign=false` so the
  throwaway commit never blocks on GPG), runs `git merge --squash` in the project so Claude makes the final commit, and
  deletes `bridge/T-NNNN` with `git branch -D` (a squash merge is not an ancestry merge, so `-d` would refuse).
- **Default location, shared config, and per-project `worktrees_dir`**: `WORKTREES_DIR` lives in `tools/paths.mjs`
  (reading `BRIDGE_WORKTREES_DIR` from the environment or `config/mcp-servers.json`, defaulting to
  `~/.claude-gemini-bridge/worktrees`) so both `bridge.mjs` and `worktree.mjs` agree on it and temporary worktrees stay
  outside sync folders (Dropbox/OneDrive) and `PROJECTS_ROOT`. However, some projects discover sibling projects or shared
  data folders by walking up parent directories from their own working directory; from a worktree outside the workspace
  tree those sibling lookups fail and `worktree_links` cannot fix them because links live inside the worktree. Setting
  `"worktrees_dir"` on a project in `config/projects.json` (relative to the project folder, e.g. `".claude/worktrees"`,
  or absolute) places that project's worktrees at `<worktrees_dir>/<project>-<T-NNNN>` inside the tree while keeping
  other projects on `BRIDGE_WORKTREES_DIR`. When `worktrees_dir` resolves inside the project folder, `bridge.mjs` refuses
  to launch `agy` unless git ignores the target worktree path in the original repository (`git check-ignore`, and rejects
  the project root itself or `.git/`), so the original repo's `git status` remains clean during and after the task.
  `tools/worktree.mjs` (`diff`, `merge`, `discard`) reads the saved `state.worktree.dir` and accepts paths under either
  `WORKTREES_DIR` or the project's configured `worktrees_dir`.
- **Integrity fingerprint (`fingerprint()` in `tools/bridge.mjs`)**: hashes (SHA-256) before and after each delegated
  task the bridge's folders and root files (`tools/`, `.agents/`, `config/`, `CLAUDE.md`, `AGENTS.md`, `README.md`,
  `package.json`, `package-lock.json`, `setup.mjs`, `setup.cmd`, `setup.sh`, `update.cmd`, `update.sh`,
  `gemini-account.cmd`, `.gitignore`, `.git/hooks`, `.git/config`, whichever exist), plus the workspace's `PROTOCOL.md`
  and `board/templates/`, external `BRIDGE_PROJECTS_CONFIG`, any `BRIDGE_PROTECT` entries, and the target project's
  `.git/hooks` and `.git/config`. On linked worktrees, `.git` is a file pointing to the repo's common git dir, so
  `tools/bridge.mjs` hashes both that `.git` file and `hooks/` + `config` under `--git-common-dir`.

## Live view server (`127.0.0.1`)

- **Lazy startup and multi-instance isolation**: in `gemini` mode, the bridge starts a lightweight `node:http` server (`tools/live-server.mjs`) lazily on the first `gemini_delegate_task` call (not when the MCP server boots) and keeps it running for the lifetime of that bridge process (calling `server.unref()` and closing active streams on shutdown). Because Claude Desktop starts one bridge process per instance, the port defaults to `0` (an OS-assigned free ephemeral port) so parallel instances never collide. Set `BRIDGE_LIVE_PORT` to pin a port, or `BRIDGE_LIVE_VIEW=0` to turn the server off completely. If binding fails (for example, a pinned port is already in use), delegation still proceeds and includes a `Note:` explaining why the live view could not start.
- **Routes and streaming**:
  - `GET /` lists all tasks that have a `T-NNNN.live.txt` file in `work/board/logs/`, most recent first, with links, current status, and the same `r2`, `r3`, … round badge next to the task ID whenever the round is greater than 1.
  - `GET /T-NNNN` serves a self-contained dark-themed HTML page (zero external resources, strict per-response nonce `Content-Security-Policy` with `default-src 'none'`, all log text HTML-escaped) styled after `docs/assets/watch.svg`, with the round badge (`r2`, `r3`, …) next to the task ID in `.titlebar` and `<title>` whenever the round is greater than 1 (updated live on SSE `reset`/`end`), hanging-indent line wrapping (timestamped lines rendered in a two-column CSS grid so wrapped text aligns under the text column while the header spans full width), auto-scroll that pauses when the user scrolls up and resumes at the bottom, a live `running` / `finished` / `disconnected` badge, a `Copy log` button (copies plain log lines without colors via `navigator.clipboard.writeText`, shows `Copied` briefly, and falls back to selecting the log text if the clipboard API is unavailable), a `Reconnect` button when the stream drops, and the final model and token counts.
  - `GET /T-NNNN/events` streams Server-Sent Events (`text/event-stream`): first every existing line from `T-NNNN.live.txt`, then new lines as they arrive (watched via `fs.watch` plus a 200 ms polling fallback for platforms and sync folders where file events coalesce), and an `end` event with model and usage once `T-NNNN.state.json` leaves `running` (the bridge appends `■ END` to the live file before saving the finished state so readers never miss the closing line).
  - **Multi-round continuity and reconnection**: the SSE stream stays open after `end` with a 15 s keepalive comment instead of closing, and the page always opens `EventSource` even when loading an already-finished task. If a new round starts (`T-NNNN.state.json` returns to `running` with a new `started` timestamp, or `T-NNNN.live.txt` is rewritten), the server emits a `reset` event (clearing the log and footer token counts and returning the badge to `running`) and streams the new round from line 0 without reloading. If the server restarts or the connection drops, the badge switches to `disconnected` and shows a `Reconnect` button that reloads the page while `EventSource` continues retrying automatically.
  - Only `GET` is accepted (`405 Method Not Allowed` otherwise); task IDs are validated strictly against `^T-\d{4}$`; arbitrary files are never served (`404` for everything else).
- **Why `127.0.0.1` only**: live task logs contain local file paths, shell commands, and progress snippets from the user's projects. Binding strictly to `127.0.0.1` (never `0.0.0.0` or `::`) guarantees the page is reachable only from the same machine and never exposed on the local network.
- **Shared formatting**: `tools/live-format.mjs` holds the line classification (header, `💬`, `· thought`, `> tool`, `done`, `ERROR`, `■ END`) and color palette shared by the browser page, `tools/watch.mjs` (ANSI terminal colors respecting `NO_COLOR` and disabled when stdout is not a TTY), and `docs/assets/render-watch-svg.mjs`.

## Pruning old logs (`tools/board.mjs --prune-logs`)

- **What it prunes**: `node tools/board.mjs --prune-logs [--older-than <days>] [--yes]` targets only per-run JSON logs written by `tools/bridge.mjs` (`T-NNNN-gemini-*.json` and `T-NNNN-claude-review-*.json`) directly inside `board/logs/` that belong to **closed** tasks (`board/reviews/T-NNNN.md` with `verdict: approved`, matching `board.mjs`'s `closed` status), are not currently `running`, and are older than `--older-than <days>` (default `30`; `0` matches any age). Without `--yes` it only prints what would be deleted and how much space it would free; pass `--yes` to actually remove them.
- **What it always preserves and why**:
  - **The most recent per-run log of every task** (even with `--older-than 0`): keeps the final round's full output and `stderr` available for auditing and for `tools/outcome.mjs`'s legacy log fallback.
  - **`T-NNNN.state.json`**: small summary files read by `gemini_status`, `gemini_wait`, `tools/wait.mjs`, `tools/worktree.mjs`, `tools/live-server.mjs`, `tools/bridge.mjs` (project lock and worktree reuse), and `setup.mjs --update`.
  - **`T-NNNN.live.txt`**: single-file progress log overwritten per round (small) and scanned by `tools/live-server.mjs` (`GET /`) and `tools/watch.mjs`.
  - **Open, unreviewed, `changes`, or `running` tasks**, standalone `ask-gemini-*.json` / `ask-claude-*.json` logs (not tied to a closed task), symlinks, subdirectories, and anything outside `board/logs/`: never touched.

## Update check (`tools/update-check.mjs`)

- **Non-blocking background check**: when `tools/bridge.mjs gemini` starts, it launches `checkForUpdate({ root: ROOT })`
  in the background without awaiting it, so server startup and MCP tool calls are never delayed (even if the remote is
  slow or unreachable). When the MCP transport closes, an `AbortController` cancels any in-flight check so the process
  exits cleanly.
- **Two sources**:
  1. **Git clone with `origin` remote** (preferred, no hardcoded URL): if `root` is the top level of a git repository
     with an `origin` remote, it runs `git ls-remote --tags --refs origin "v*"` asynchronously with no shell,
     `GIT_TERMINAL_PROMPT=0`, and a 10 s timeout.
  2. **Non-git / ZIP install (no `origin` remote)**: derives `https://api.github.com/repos/<owner>/<repo>/tags?per_page=100`
     from `repository` in `package.json` and queries it with `fetch` (10 s timeout, generic `User-Agent:
     claude-gemini-mcp-bridge`, no credentials or user data). For offline tests, `BRIDGE_UPDATE_API` overrides the tags
     endpoint URL (`per_page=100` is also appended if not already present in its query string).
- **Strict semver comparison**: only stable `vX.Y.Z` tags are considered (pre-releases and non-semver tags are ignored);
  `newer` is true when the highest tag is greater than `version` in `package.json`.
- **24 h cache and silent failures**: results—including failures (offline, timeout, missing git, unexpected response)—are
  cached per installation folder in `~/.claude-gemini-bridge/update-check.json` for 24 hours so each install queries the
  network at most once a day and never retries on every startup. `checkForUpdate` never throws (`null` on error). Normal
  runs of `setup.mjs` pass `force: true` to bypass the cache and report newer releases at the end. Set
  `BRIDGE_UPDATE_CHECK=0` to disable all update checks (no git, no network, no cache I/O).

- **Startup MCP `instructions`**: before connecting, `tools/bridge.mjs gemini` builds its `McpServer` `instructions`
  from two independent parts: (1) the closing protocol (`Usage` + `Suggestions`, included by default unless
  `BRIDGE_CLOSING_PROTOCOL=0`), and (2) the cached update notice from `readCachedUpdate({ root: ROOT })` (synchronous,
  zero network, respects `BRIDGE_UPDATE_CHECK=0`) when a newer release is cached. If both are active they are joined
  with a blank line; if neither applies, `instructions` is omitted.

## Closing protocol (MCP instructions and existing workspaces)

- **Why the rule lives in MCP `instructions`**: a Claude session working inside a sibling project folder does **not**
  read the bridge's `CLAUDE.md` (and Claude Desktop in chat mode does not read repository files automatically either).
  Every MCP client, however, receives the `gemini` server's `instructions` on connect, so putting the concise closing
  protocol there guarantees Claude always knows to close with `Usage` and lettered `Suggestions` (and carry unanswered
  items into `SUGGESTIONS.md`). Set `BRIDGE_CLOSING_PROTOCOL=0` to turn it off without affecting update notices.
- **Why Gemini's `## Suggestions` rule is also in the delegation prompt**: `setup.mjs --update` intentionally never
  overwrites existing workspaces (or external `BRIDGE_WORK_DIR` folders), so existing `board/templates/result.md` files
  do not automatically receive the new `## Suggestions` section. Including the instruction directly in `bridge.mjs`'s
  delegation prompt (both workspace and sibling-project prompts) ensures Gemini includes `## Suggestions` on every
  workspace, new or existing.
- **Multi-round token totals, post-run quota, and suggestions preview (`tools/outcome.mjs`)**: each completed round
  appends `{ round, model, usage }` to `rounds_usage` in `T-NNNN.state.json` (preserving earlier rounds when delegating
  round 2+, including falling back to a legacy round-1 state's `usage`). `tools/wait.mjs`, `gemini_wait`, and
  `gemini_status` (with `task_id`, when finished) format a `Usage:` line showing this round's tokens, the summed task
  total across all recorded rounds when there are multiple rounds, and `quota_after` (falling back to `quota_before`),
  followed by a preview of the result's `## Suggestions` section (capped at 15 lines with `… see result` when longer) so
  Claude can review Gemini's suggestions without opening the result file first.
- **`board.mjs` integration**: `tools/board.mjs --check` (`tools/check-board.mjs`) emits a non-blocking warning when a
  `status: done` result lacks `## Suggestions` (skipped once the task already has a review with `verdict: approved`, so
  older closed tasks do not produce noise), and `tools/board.mjs` prints `Open suggestions (SUGGESTIONS.md): N` at
  the bottom whenever `<workDir>/SUGGESTIONS.md` exists, counting unchecked `- [ ]` / `* [ ]` lines outside fenced code
  blocks.
- **Safe `--update`, rollback, and ZIP conversion (`setup.mjs`)**:
  - Before changing any files, `runUpdate` checks: (1) `engines.node` in `@{u}:package.json` against `process.versions.node`
    (supporting standard semver range comparators and `||`), (2) active `running` task states in the configured workspace's
    `board/logs/*.state.json` within `limit + 2` min (matching `bridge.mjs`'s `projectBusy`, bypassed with `--force`), and
    (3) when `package-lock.json` is in `git diff --name-only HEAD @{u}`, running `node` processes executing this folder's
    `tools/bridge.mjs` (queried via PowerShell `Get-CimInstance Win32_Process` with UTF-8 output encoding on Windows, or
    `ps -ww -eo pid=,args=` elsewhere; injectable in offline tests via `BRIDGE_TEST_PROCESSES`; warns and continues if the
    OS query fails).
  - If `npm ci` or `tools/selftest.mjs` fails after `git merge --ff-only`, `setup.mjs` offers (default yes) to roll back
    with `git reset --hard <previous SHA>` and re-run `npm ci` if `package-lock.json` changed, printing the exact manual
    recovery command if declined or if rollback fails.
  - After a successful update (fast-forward and self-test ok) or when already up to date, `setup.mjs --update` calls
    `markUpdateCacheUpToDate` (`tools/update-check.mjs`) to rewrite this folder's entry in
    `~/.claude-gemini-bridge/update-check.json` with `current = latest = <installed version>` and `newer: false` without
    network access; on failure or rollback the cache is left untouched. `setup.mjs` exports `findRunningBridgeProcesses`
    so `tools/setup-test.mjs` also tests real OS process detection (spawning a temporary dummy `tools/bridge.mjs` under
    `os.tmpdir()` and killing it in `finally`) alongside the simulated `BRIDGE_TEST_PROCESSES` checks.
  - When a folder has no `.git`, both `setup.mjs --update` and normal `setup.mjs` offer to convert the ZIP download into
    an updatable git copy (`git init -b main`, `origin` from `package.json` `repository`, `git fetch --tags origin`,
    `git reset --mixed refs/tags/v<version>`, verify `git status --porcelain=v1 --untracked-files=no` is clean, then set
    upstream `origin/main`). If the tag is missing, fetch fails, or tracked files differ, only the newly created `.git`
    folder is removed and manual ZIP instructions are printed.

## Headless screenshots (`tools/screenshot.mjs`)

- **Browser discovery**: `node tools/screenshot.mjs <url|file.html> [--out <png>] [--width 1280] [--height 800] [--wait <ms>]`
  checks `BRIDGE_BROWSER` first (an explicit path to a Chrome, Edge, or Chromium executable; fails with a clear message if
  set to a nonexistent path). Otherwise it searches standard locations for Chrome, Edge, and Chromium:
  - **Windows**: `Program Files`, `Program Files (x86)`, and `%LOCALAPPDATA%`.
  - **macOS**: `/Applications/...app/Contents/MacOS/...` (and `~/Applications/...`).
  - **Linux**: `PATH` lookup for `google-chrome`, `google-chrome-stable`, `chromium`, `chromium-browser`, and `microsoft-edge`.
- **Isolated temporary profile and flags**: each capture launches the browser with `--headless=new`, `--disable-gpu`,
  `--hide-scrollbars`, `--no-first-run`, `--no-default-browser-check`, `--force-device-scale-factor=1`, a fresh
  `--user-data-dir` under `os.tmpdir()` that is deleted when the browser exits (never touching the user's browser profile),
  `--window-size=W,H`, `--screenshot=<png>`, and `--virtual-time-budget=<ms>` when `--wait` is passed for JS-rendered
  pages. A timeout (default 60 s) terminates the process tree if the page hangs, and the script verifies that the output
  file exists and begins with a valid PNG signature and `IHDR` dimensions before printing `<path> (<width>x<height>)`.
- **Privacy and scope**: `tools/screenshot.mjs` does **not** see or capture the user's screen, desktop, or open browser
  windows, and does not control or interact with the user's browser. It only renders the requested `http(s)://` URL or
  local HTML file inside a fresh headless process and writes a PNG.

## Tests without quota

- `npm test` runs `tools/selftest.mjs`, `tools/cycle-test.mjs` and `tools/setup-test.mjs` (`npm run test:cycle` and
  `npm run test:setup` run the latter two individually) in temporary folders under `os.tmpdir()`, with no account,
  quota, or network access. They reset `BRIDGE_DEPTH=0` so they also pass when run by an agent launched by the bridge,
  and override `AGY_PATH` / `CLAUDE_PATH` (and `APPDATA` / `LOCALAPPDATA` / `HOME` / `USERPROFILE` in `setup-test.mjs`)
  so the real CLIs and real user configs are never touched.
- When `AGY_PATH` or `CLAUDE_PATH` ends in `.mjs` or `.js`, both `tools/bridge.mjs` and `setup.mjs` spawn it with
  `process.execPath` instead of directly, so the test doubles run without a shell on Windows, macOS, and Linux.
- **What `tools/fake-agy.mjs` imitates:** headless `agy -p` flags (`--output-format text|json|stream-json`,
  `--print-timeout`, `--mode`, `--model`, `--dangerously-skip-permissions`, `--sandbox`), `stream-json` events (`init`,
  `step_update` for `write_file`, `run_command`, and `agent_response` with chunked `text_delta` via scenario `messages`,
  plus `result` with `usage`), fixed model-list validation with `agy`'s error shape (`status: "ERROR"`, exit code `1`),
  fixed `models` / `usage` / `login --status` subcommands (configurable via `FAKE_AGY_USAGE` and `FAKE_AGY_LOGIN_STATUS`),
  scenario-driven file writes (including optional `ifAncestorHas` to gate a write on finding a sibling folder walking up
  from `cwd`), pre-step (`delayMs`) and post-step (`afterStepsDelayMs`) delays, errors, and invocation
  logging (`FAKE_AGY_LOG`).
- **What `tools/fake-claude.mjs` imitates:** `claude --version`, `claude mcp add-json --scope user <name> <json>`
  (refusing existing names with `MCP server <name> already exists in user config` and exit code `1`),
  `claude mcp remove --scope user <name>`, and `claude mcp get <name>`, persisting servers in a temporary JSON file
  (`FAKE_CLAUDE_CONFIG`, required so a real `~/.claude.json` is never touched) with optional failure injection
  (`FAKE_CLAUDE_FAIL_REMOVE`, `FAKE_CLAUDE_FAIL_ADD`) and invocation logging (`FAKE_CLAUDE_LOG`). `tools/setup-test.mjs`
  also creates a temporary `npm` shim (`npm.cmd` on Windows, executable `npm` on POSIX) prepended to `PATH` to test
  `setup.mjs --update`'s `npm ci` handling (EBUSY, generic error, success) without running real `npm`.
- **What it does not imitate:** real LLM reasoning, real `agy` runtime/OS quirks (`--mode plan` outside-folder denial,
  `--disable-slash-commands`, Windows permission prompts, `--sandbox`), actual shell command execution (commands are only
  reported as `run_command` events), OAuth login/tokens, or live network/quota behavior.
