# Claude ⇄ Gemini MCP bridge

A small MCP bridge that lets **Claude** (Claude Desktop / Claude Code) plan and review work while **Gemini**, through the
official **Google Antigravity CLI (`agy`)**, implements it. The two agents coordinate through a shared "board" of
Markdown files: one file per task and per role, so they never write to the same file.

```
Claude ──MCP──► tools/bridge.mjs gemini ──► agy -p (headless, official binary) ──► works in a folder
   ▲                                                                                   │
   └───────────── reads the result, reviews, asks for another round ◄──────────────────┘
                         (all through work/board/: tasks, results, reviews)
```

![Live view of T-0001 showing Gemini narrating steps, calling tools with durations, and finishing with result status, integrity check, and file count](docs/assets/watch.svg)

*Live view (served in the browser on `127.0.0.1`, or in a terminal with `node tools/watch.mjs T-0001`): Gemini narrates what it is about to do (`💬`), each tool call and its duration appear as they run, and the final `■ END` line reports the result status, integrity check, and file count.*

> **Is this allowed by Google?** The bridge only runs the **official, unmodified `agy` CLI in headless mode
> (`agy -p`)**, called as a subagent from another agent, which is exactly what Google's Antigravity terms and FAQ list
> as permitted. It never reads or reuses your Antigravity credentials, never modifies or proxies the runtime, and uses
> only documented flags. That does not mean Google endorses this project, and enforcement is automated: see
> [Using `agy` correctly](#using-agy-correctly-googles-terms) for the details and the sources.

> **What does it cost? No API keys, no per-token billing.** Both agents run through the official apps signed in with
> **your own accounts**, so the work counts against your plans' usage limits: each delegated task uses your Gemini quota,
> and planning and reviewing use your Claude usage. Antigravity has a free tier (a weekly quota), and Google AI Pro or
> Ultra refresh the quota every five hours. For regular use, **a paid plan on both sides is recommended** (e.g. Claude
> Pro or higher, Google AI Pro or higher); free tiers are fine to try it but run out quickly. One person per plan.

## Highlights

You talk only to Claude. Claude turns your request into tasks, hands them to Gemini, checks the work and reports back.

- **Claude picks how hard Gemini thinks.** For every task, Claude chooses Gemini's reasoning level from what you
  asked: `medium` for mechanical work, `high` for ordinary features and fixes, `xhigh` only for hard bugs or subtle
  logic. You configure nothing; just say *"use xhigh for this one"* if you want to override it. This matters because
  higher levels cost far more quota and time ([details](#reasoning-effort-claude-chooses-it)).
- **Watch Gemini work, live.** A local page (opened in Claude Desktop's browser panel) shows each step as it
  happens, how long it took, and short plain-language notes Gemini writes before acting.
- **Visual checks for web interfaces.** Gemini can capture a headless browser screenshot of a local HTML file or URL
  (`tools/screenshot.mjs`) using an isolated temporary profile and open the PNG to verify UI changes by sight.
- **Nothing counts as done until Claude checks it.** Claude re-runs the key checks itself and sends the task back for
  another round (up to 3) when something is off.
- **Guardrails you can see.** Every file Gemini changed is listed (and flagged if it is outside the task), paths can
  be marked `do_not_touch`, the bridge's own files are fingerprinted before and after each run, and a task can run in
  its own **git worktree** so your working copy stays untouched until Claude merges it.
- **Quota-aware.** Before delegating, you see how much Gemini quota is left; the bridge warns when it is low and
  refuses at 0 %. Afterwards it reports the tokens the task used.
- **Every task ends the same way:** a one-line **Usage** report (Claude's limits, Gemini's tokens and quota) and a
  lettered **Suggestions** block (A, B, C…) with ideas from both agents, so you can simply answer *"do B"*. Unanswered
  suggestions are kept in `SUGGESTIONS.md`.
- **Keeps itself up to date.** It checks once a day for a new release and Claude asks whether to apply it; the update
  (`update.cmd` / `update.sh`) checks for running tasks first and rolls back automatically if anything fails.
- **Works where Claude works.** Claude Code (with a terminal) or plain Claude Desktop chat (`gemini_wait` waits inside
  the server). Its offline test suite (`npm test`, no account or quota needed) runs on Windows, macOS and Linux in
  GitHub Actions.

### What's new

| Version | What it added, in one line |
|---|---|
| 1.7 | Gemini can check a web page by sight: `tools/screenshot.mjs` takes a headless browser screenshot for it to open. Gemini's quota reads "% left", so the closing **Usage** line no longer mixes it up with Claude's "% used". |
| 1.6 | The reasoning level works out of the box (a fresh setup uses a model with a level; without one, the level is skipped with a note instead of failing). Claude always records its review, also for tasks finished outside the bridge. Removing a task's worktree no longer leaves its branch behind when the folder is in use, and `merge` suggests a commit limited to the task's files. |
| 1.5 | Closing protocol: **Usage** line and lettered **Suggestions** after every task; Gemini suggests too. |
| 1.4 | Wildcards in `worktree_links`, `worktree.mjs list --stale/--json`, compact `gemini_status`, integrity check also covers the launchers. |
| 1.3 | Update notice when a new release exists, safe one-click update with rollback, per-project worktree folder. |
| 1.2 | Live view in the browser panel, `Copy log`, worktree links to folders outside the project. |
| 1.1 | **Per-task reasoning level chosen by Claude**, quota check, isolated git worktrees, `gemini_wait`, offline tests and CI. |

Full details in [`CHANGELOG.md`](CHANGELOG.md).

## Quick start

1. Get this repository (clone it, or *Code → Download ZIP* and unzip it) and run the setup wizard from its folder:

   - **Windows**: double-click `setup.cmd` (or run it from a terminal).
   - **macOS / Linux**: `bash setup.sh`

   It installs whatever is missing, **asking before each install** (see [Requirements](#requirements)), signs you in to
   the Antigravity CLI (it opens your browser), asks a few options, writes the config files, offers to add the servers
   to Claude Desktop (with a backup of its config), creates a sample task and runs a self-test. **Every question takes
   its default after 10 seconds without an answer**, so you can also just let it run; the only step that needs you is
   signing in to Google in the browser.
2. Quit Claude Desktop completely (also from the tray) and open it again.
3. Ask Claude: *"Read CLAUDE.md in &lt;this folder&gt; and delegate task T-0001 to Gemini."*
   By default, the bridge serves a styled live view on `127.0.0.1` and Claude opens its URL in the app's browser panel (or shares it for your browser); you can also watch in a terminal with `node tools/watch.mjs`.

You only need **Claude Desktop** (or another MCP client) installed and signed in beforehand. To switch Google accounts
later without re-running the wizard, use `gemini-account.cmd` (Windows) or `agy logout` / `agy login`; re-running the
wizard keeps your existing configuration by default.

## How it works

1. Claude writes `work/board/tasks/T-NNNN.md`: goal, deliverables, acceptance criteria, checks to run, limits, and the
   reasoning level it chose for Gemini (`effort:`).
2. Claude calls `gemini_delegate_task`. The bridge launches `agy -p` in the background and returns at once with a local `Live view: http://127.0.0.1:<port>/T-NNNN` URL (openable in Claude Desktop's browser panel or any browser, streaming updates via SSE; `node tools/watch.mjs` is the colored terminal alternative).
3. Gemini does the work and writes `work/board/results/T-NNNN.md` (including a `## Suggestions` section for ideas, side
   fixes, or untested items, without implementing them).
4. Claude reviews (re-running the key checks itself), writes `work/board/reviews/T-NNNN.md` (approved, or changes for a
   new round, max. 3; each round's note and previous result are kept in `work/board/rounds/`), and closes the task with
   a **Usage** line (Claude's usage when available + Gemini's tokens across rounds and remaining quota) and a lettered
   **Suggestions** block (merging its own ideas with vetted ones from Gemini; unanswered items are tracked in
   `SUGGESTIONS.md` in the workspace). This closing protocol is delivered automatically via the `gemini` MCP server's
   startup `instructions` (set `BRIDGE_CLOSING_PROTOCOL=0` to disable).

The full rules both agents follow are in [`work/PROTOCOL.md`](work/PROTOCOL.md); Claude's guide is
[`CLAUDE.md`](CLAUDE.md).

### MCP servers and tools

| Server | Used by | Tool | What it does |
|---|---|---|---|
| `gemini` | Claude | `gemini_delegate_task` | Runs a task with `agy -p` in the background |
| | | `gemini_status` | Without `task_id`: one-line summary of the 15 most recent runs (running first). With `task_id`: full status (last steps, files changed, integrity check) |
| | | `gemini_wait` | Waits inside the server (up to 50 s per call) for a task to finish; for clients without a terminal |
| | | `gemini_ask` | Quick read-only question to Gemini (`agy` in `plan` mode) |
| `claude` | Antigravity | `claude_ask` | Read-only question to `claude -p` |
| | | `claude_review_task` | Claude reviews a task; it can only write to `board/reviews/` |
| `board` | both | filesystem server | Read/write limited to `work/board/` and `work/projects/` |

### Helper scripts (no tokens: they only read local files)

| Script | What it does |
|---|---|
| `tools/wait.mjs T-NNNN` | Waits until Gemini finishes and prints the outcome (status, round, `Usage:` across rounds + quota, `## Suggestions` preview, files changed, warnings). Run it in the background instead of polling. |
| `tools/watch.mjs [T-NNNN]` | Colored live view of what Gemini is doing, for a terminal (respects `NO_COLOR` and disables color when piped): shows tools, timing, and short `💬` progress notes Gemini writes before each group of actions. |
| `tools/new-task.mjs "<title>" [--project X] [--effort …] [--isolation …]` | Creates `board/tasks/T-NNNN.md` from `board/templates/task.md` with the next free number across the workspace (never overwrites). |
| `tools/board.mjs [--check \| --prune-logs]` | Table with the status of every task (plus the count of open `- [ ]` entries in `SUGGESTIONS.md` when present); `--check` validates task, result and review headers (unknown fields with suggestions, invalid values, missing `## Deliverables`, missing `## Suggestions` on unapproved `done` results, duplicate numbers; custom fields in `board/templates/*.md` count as known); `--prune-logs [--older-than <days>] [--yes]` previews (or with `--yes`, deletes) old per-run JSON logs of closed tasks in `board/logs/` (default 30 days), always keeping the newest log per task and all `.state.json`/`.live.txt` files. |
| `tools/screenshot.mjs <url\|file> [--out <png>]` | Captures a headless PNG screenshot of an `http(s)://` URL or local HTML file using installed Chrome, Edge, or Chromium (or `BRIDGE_BROWSER`) with an isolated temporary profile; lets Gemini inspect web UI changes visually. |
| `tools/worktree.mjs list [--stale] [--json]` / `T-NNNN <diff\|merge\|discard> [--yes]` | List active and stale worktrees and `bridge/*` branches (`list`, read-only; `--stale` filters cleanable ones with suggested `merge`/`discard --yes` commands; `--json` outputs a JSON list; also warns on unignored in-project `worktrees_dir`), or inspect (`diff`, including untracked files), squash-merge (`merge`, staged for Claude to commit), or discard (`discard --yes`) an isolated task's worktree. |
| `tools/mcp-client.mjs` | Minimal MCP client to call the servers by hand. |
| `tools/selftest.mjs` | Self-test: syntax, MCP servers start, input validation. Never calls agy or claude. |
| `tools/cycle-test.mjs` | Full-cycle integration test (`npm run test:cycle`) in a temp folder using `tools/fake-agy.mjs`: effort levels, files changed / `do_not_touch`, rounds, sibling projects, worktree isolation and `tools/worktree.mjs`, integrity, `wait.mjs`, `gemini_wait`, and `board.mjs`. |
| `tools/setup-test.mjs` | Isolated tests for `setup.mjs` (`npm run test:setup`) in a temp folder: fresh install, preserving custom config under `--yes`, Claude Desktop deduplication across aliases/links, foreign server handling, and `setup.mjs --update` against local bare remotes. |
| `tools/fake-agy.mjs` | Offline test double for `agy` driven by a scenario JSON file (`FAKE_AGY_SCENARIO`). Never uses the network. |
| `gemini-account.cmd` | Windows menu to sign in, sign out or switch the Google account `agy` uses (and so the bridge), and to see the current account and remaining quota. English, or Spanish on a Spanish-region Windows (`BRIDGE_LANG=en\|es` forces one). Elsewhere: `agy login`, `agy logout`, `agy login --status`, `agy usage`. |

Run `npm test` to execute `tools/selftest.mjs`, `tools/cycle-test.mjs` and `tools/setup-test.mjs` offline without an account or Gemini quota (`npm run test:cycle` and `npm run test:setup` run those suites individually).

### Reasoning effort: Claude chooses it

Gemini can think briefly or at length before acting, and thinking longer costs much more quota and time. **You do not
have to pick a level.** The rule for choosing it is part of the `gemini_delegate_task` tool itself, so Claude receives
it in any MCP client and writes an `effort:` line in every task, matched to what you asked:

| Level | Claude uses it for | For example |
|---|---|---|
| `low` | trivial checks | "Is the config file still there?" |
| `medium` | fully specified, mechanical work: docs, renames, config, following a pattern already in the code | "Rename `getUser` to `fetchUser` everywhere" |
| `high` (the usual one) | ordinary features and bug fixes with tests, changes across a few files | "Add a CSV export with its test" |
| `xhigh` | hard debugging, subtle logic (money, dates, concurrency, parsing), design left to Gemini, or a round that failed for lack of reasoning | "Some monthly totals are off by one cent" |

What each level cost on the same small problem (all four answers were right):

| | `low` | `medium` | `high` | `xhigh` |
|---|---|---|---|---|
| Thinking tokens | 0.5k | 1.2k | 2.5k | 23k |
| Time | 8 s | 12 s | 22 s | 191 s |

- **To override it**, just tell Claude (*"use xhigh for this one"*, *"keep it cheap"*). Claude can also change the
  level for a single round, e.g. raise it when a round failed because the problem was harder than it looked.
- **How it works**: `agy` offers each model once per level (`agy models`: `gemini-4-neon-low`, `-medium`, `-high`,
  `-xhigh`). The bridge swaps the level at the end of `AGY_MODEL` for that run. It is still only `--model`: no other
  flag. The setup wizard proposes a model whose name ends in its level (`gemini-4-neon-high`); if your `AGY_MODEL` is
  empty or has no level in its name, the bridge runs with it as is and tells Claude the level was not applied.
- **To see what it spent**: `gemini_status`, `gemini_wait` and `tools/wait.mjs` show the model and the tokens of each
  run; when quota is low and the task uses `xhigh`, the bridge suggests a lower level.

### Isolated tasks (git worktree)

For tasks on a sibling git project (`project: <folder>`), you can run Gemini in a separate git worktree on branch
`bridge/T-NNNN` so your own working tree stays untouched while Gemini works (useful when Claude edits the same project in
parallel, or for large or risky changes).

- **How to enable**: add `isolation: worktree` to the task header, or set `"isolation": "worktree"` for that project in
  `config/projects.json` (a task can opt out with `isolation: none`). By default, worktrees are created under
  `BRIDGE_WORKTREES_DIR` (`~/.claude-gemini-bridge/worktrees`, outside synced folders) as
  `<worktrees_dir>/<project>-<T-NNNN>`.
- **Per-project worktree folder (`worktrees_dir`)**: a project can set `"worktrees_dir"` in `config/projects.json`
  (relative to the project folder, e.g. `".claude/worktrees"`, or an absolute path) to override `BRIDGE_WORKTREES_DIR`
  for that project. This is useful when a project's code or tests locate sibling folders by walking up from the working
  folder — a worktree outside the tree cannot see those siblings. When `worktrees_dir` resolves inside the project
  folder, it must be ignored by git in the original repository (`git check-ignore`, e.g. `.claude/` in `.gitignore`),
  otherwise delegation fails before launching `agy` so the original working tree stays clean.
- **What a worktree does not carry**: uncommitted changes in the original project (the bridge warns on delegation) and
  git-ignored files or folders (`node_modules`, `.venv`, local configs). To expose git-ignored paths in the worktree,
  list them under `"worktree_links"` in `config/projects.json`:
  - A relative path string (e.g. `"node_modules"`, `"config/local.json"`) points to the same path in the original project.
    Plain string entries also support single-segment `*` and `?` wildcards (not `**`), expanded against the original
    project in stable deduplicated order (e.g. `"db/*"`), and leading `!` exclusions to remove matches from earlier
    entries (e.g. `"!db/*.bak"`, `"!db/_cache"`). Tracked files/folders already checked out by git in the worktree and
    `.git` are left untouched without a warning per file; a wildcard that matches nothing emits an informational note.
  - An object `{ "path": "php", "from": "~/shared-tools/php" }` maps a relative destination inside the worktree (`path`,
    no `..`) to a source resolved against the **original** project folder, an absolute path, or a `~` home-relative path
    (`from`, which may live outside the project). Wildcards are not supported in `{ path, from }` objects (warned and
    skipped).
  Folders are linked (NTFS junction on Windows, symlink on macOS/Linux — **shared** with the source), and files are
  copied (isolated). `path` must be git-ignored in the worktree; missing or malformed entries are skipped with a warning.
  On macOS and Linux, omit the trailing `/` in `.gitignore` (write `node_modules`, not `node_modules/`) so git ignores
  directory symlinks too.
- **Review → integrate → commit**:
  1. Inspect all changes (including new untracked files) without modifying the worktree: `node tools/worktree.mjs T-NNNN diff`.
     If you request another round (`verdict: changes`), the bridge reuses the same worktree and branch.
  2. Once approved, squash-merge into the project and remove the worktree and branch:
     `node tools/worktree.mjs T-NNNN merge`. Changes are left **staged** in the project for Claude to commit (it rejects
     if the project has uncommitted changes in touched files or if `HEAD` does not contain the base commit; on conflict it
     leaves everything intact to resolve). It ends with a warning to commit right away and a suggested
     `git commit -m "…" -- <task files>`, which commits only the task's files even if someone else sharing the folder
     had already staged something (those files are listed and left out).
  3. To throw away a task's worktree and branch completely: `node tools/worktree.mjs T-NNNN discard` (dry run), then
     `node tools/worktree.mjs T-NNNN discard --yes`. Linked folders (including external `from` targets and wildcard links)
     are unlinked safely before removal, never deleting the original folder's contents.
  4. To audit all worktrees in `BRIDGE_WORKTREES_DIR`, per-project `worktrees_dir` folders from `config/projects.json`,
     and `bridge/T-NNNN` branches across projects (read-only): `node tools/worktree.mjs list [--stale] [--json]`.
     - `--stale` shows only cleanable worktrees (not running, and either `approved`/`closed`, missing task/state on the
       board, or missing worktree folder with a leftover `bridge/T-NNNN` branch) with the suggested `merge` (when an
       approved worktree still has unmerged changes) or `discard --yes` command for each.
     - `--json` outputs the same list as JSON for scripts (combinable with `--stale`).
     - At the foot of `list`, it warns about any project in `config/projects.json` whose `worktrees_dir` resolves inside
       the project folder without being ignored by git (`git check-ignore`).

### Safety features

- **Loop guard**: an agent launched by the bridge cannot call the other agent again.
- **Working folder**: Gemini runs in `work/` or, for a task with `project: <folder>`, in that sibling folder. The
  bridge's own code and config stay outside that folder, and the integrity check below watches them.
- **Integrity check**: SHA-256 of the bridge files (and of the target repo's `.git/hooks` and `.git/config`) before and
  after each task; any change is flagged.
- **Files changed**: `git status` before and after, plus the files Gemini edited with its own tools. Anything outside the
  task's deliverables is flagged, and a task can list `do_not_touch:` paths.
- **One task at a time per project**, full logs of every run (`work/board/logs/`, not versioned).
- **Per-project environment** (`config/projects.json`, see `config/projects.example.json`): variables, PATH folders and
  time limit passed to `agy` for a given project.

## Configuration

`setup.mjs` writes everything for you. For reference, the `gemini` server accepts these environment variables (all
optional):

| Variable | Default | Meaning |
|---|---|---|
| `AGY_PATH` | auto-detected | Path to `agy` |
| `AGY_MODE` | `accept-edits` | `accept-edits`, `auto` or `plan` |
| `AGY_MINUTES` | `20` | Time limit per task |
| `AGY_MODEL` | `gemini-4-neon-high` (proposed by the setup; empty = agy's default) | Model passed with `--model`. Its name must end in a level (`-low`, `-medium`, `-high`, `-xhigh`) for Claude's per-task reasoning level to apply; otherwise the level is skipped with a note |
| `AGY_SKIP_PERMISSIONS` | off | `1` passes `--dangerously-skip-permissions` (see below) |
| `AGY_NARRATE` | `1` (on) | `1` asks Gemini to narrate in 1–2 sentences before each group of actions (shown as `💬` in the live view); `0` omits that prompt instruction to save output tokens |
| `AGY_QUOTA_CHECK` | `1` (on) | `1` runs `agy usage` before delegating (to show remaining quota, warn when low, and block at 0%) and once more when a run finishes (recording `quota_after` for the closing `Usage:` line); `0` skips both checks (saves ~1–2 s per call) |
| `AGY_QUOTA_WARN` | `15` | Low-quota warning threshold (0–100%). Delegating below this percentage adds a `Note:` warning (and suggests lowering effort on `xhigh`) |
| `AGY_SANDBOX` | off | `1` passes `--sandbox` (not available on Windows 10) |
| `BRIDGE_LIVE_VIEW` | `1` (on) | `1` starts a local `127.0.0.1` HTTP/SSE live view server on first delegation and adds `Live view: http://127.0.0.1:<port>/T-NNNN` to `gemini_delegate_task` (and while running in `gemini_status` / `gemini_wait`); `0` disables it |
| `BRIDGE_LIVE_PORT` | auto (OS-chosen free port) | Fixed port on `127.0.0.1` for the live view server; leave empty when running multiple Claude Desktop instances so each process gets its own free port |
| `BRIDGE_CLOSING_PROTOCOL` | `1` (on) | `1` includes the closing protocol (`Usage` + lettered `Suggestions` + `SUGGESTIONS.md` carry-over) in the `gemini` MCP server's startup `instructions` (combined with the update notice when a newer release is cached); `0` omits the closing protocol |
| `BRIDGE_UPDATE_CHECK` | `1` (on) | `1` checks for newer bridge releases in the background once every 24 h (cached in `~/.claude-gemini-bridge/update-check.json`), surfaces cached updates in the `gemini` MCP server's startup `instructions`, and adds an `Update available:` line to `gemini_delegate_task` and `gemini_status`; `0` disables update checks completely (no network, no startup notice) |
| `BRIDGE_PROJECTS_ROOT` | the bridge's parent folder | Where `project:` folders live |
| `BRIDGE_WORK_DIR` | `work/` in this repo | Workspace: `PROTOCOL.md`, `board/`, `projects/` (see below) |
| `BRIDGE_PROJECTS_CONFIG` | `config/projects.json` | Per-project environment file |
| `BRIDGE_WORKTREES_DIR` | `~/.claude-gemini-bridge/worktrees` | Default folder where isolated git worktrees are created (overridable per project with `worktrees_dir` in `config/projects.json`; also offered as an optional prompt by `setup.mjs`) |
| `BRIDGE_PROTECT` | — | Extra files/folders for the integrity check (separated by `;` on Windows, `:` elsewhere) |
| `BRIDGE_MAX_DEPTH` | `1` | Loop guard depth |
| `BRIDGE_BROWSER` | auto-detected | Optional explicit path to Chrome, Edge, or Chromium for `tools/screenshot.mjs` |

The `claude` server accepts `CLAUDE_PATH` and `CLAUDE_MINUTES` (default `10`).

> **Warning:** with `AGY_SKIP_PERMISSIONS=1` Gemini runs commands (tests, builds) without asking and, on Windows, without a
> sandbox. Keeping it inside its folder is then a rule in the prompt, not a hard limit. Use it only on a machine and with
> data you are willing to expose to that, and review the logs.

Technical notes and known quirks of `agy`, Claude Code and Windows shells: [`docs/NOTES.md`](docs/NOTES.md).

### Your own workspace (and keeping the tool updated)

By default your tasks live in `work/` inside this repository (git-ignored). If you want to version them, write the
protocol in your own language or add your own rules, point the bridge to a workspace folder in **your own repository**
(`setup.mjs` asks for it, or set `BRIDGE_WORK_DIR`). The setup copies `PROTOCOL.md` and the templates there only if they
are missing; from then on they are yours to edit (keep the header field names and the `## Deliverables` heading, which
the bridge reads). This repository then stays an unmodified copy of the tool: update it safely with `node setup.mjs --update`
(see [Updating](#updating)).

Keep the per-project environment next to it (`BRIDGE_PROJECTS_CONFIG`), outside the workspace, so Gemini cannot change
it, and list your own rules files and your repo's `.git/hooks` and `.git/config` in `BRIDGE_PROTECT`.

## Updating

To bring in a new release from git without losing your settings:

- **Windows**: double-click `update.cmd` (or run it from a terminal).
- **macOS / Linux**: `bash update.sh`
- **Any platform**: `node setup.mjs --update` (add `--yes` to skip confirmation).

The launchers pass any extra arguments on to `node setup.mjs --update`.

It fetches `origin`, runs safety checks before modifying anything, shows the version change and the new sections of
[`CHANGELOG.md`](CHANGELOG.md), asks for confirmation, fast-forwards cleanly, runs `npm ci` only when `package-lock.json`
changed, and finishes with `tools/selftest.mjs`.

- **What it checks before changing any files** (if any check fails, nothing is touched):
  - **Clean tracked files and fast-forward**: refuses if tracked files have uncommitted changes or local commits diverged.
  - **Required Node.js version**: reads `engines.node` from the incoming `package.json` and stops with upgrade instructions
    if your current Node.js is too old for the new release.
  - **Running tasks**: checks the workspace's `board/logs/*.state.json` for tasks still `running` within their time limit
    (so updating bridge files does not trigger an integrity alert) and lists them; pass `--force` to bypass this check.
  - **Open Claude Desktop / bridge processes**: when `package-lock.json` is about to change, checks whether a `node`
    process is running `tools/bridge.mjs` from **this folder** (using `Get-CimInstance Win32_Process` on Windows, `ps`
    elsewhere) and stops, asking you to quit Claude Desktop completely (also from the tray / menu bar) so `npm ci` does
    not fail with `EBUSY`/`EPERM`. If process inspection is unavailable, it warns and continues.
- **Automatic rollback**: if `npm ci` or `tools/selftest.mjs` fails after fast-forwarding, `--update` offers (yes by
  default) to roll back with `git reset --hard <previous commit>` (safe: tracked files were clean and ignored config /
  workspace files are untouched) and re-runs `npm ci` if `package-lock.json` had changed. If declined or if rollback
  cannot complete, it prints the exact manual command.
- **Automatic update notice (on connect + once a day)**: when the `gemini` MCP server starts, it synchronously reads the
  24 h cache (`~/.claude-gemini-bridge/update-check.json`, no network) and, if a newer release is cached, includes it in
  the MCP server's `instructions` so Claude asks you right away whether to apply it. It also refreshes the check for
  newer `vX.Y.Z` release tags in the background without slowing down startup or tools, appending an `Update available:`
  line to `gemini_delegate_task` and `gemini_status` (and `setup.mjs` checks at the end of a normal run). Set
  `BRIDGE_UPDATE_CHECK=0` to disable update checks completely.
- **What it preserves**: it never runs the install prompts and never touches `config/mcp-servers.json`,
  `config/claude-desktop.snippet.json`, `config/projects.json`, `.agents/mcp_config.json`, or your workspace (`work/` or
  `BRIDGE_WORK_DIR`). If you use a separate `BRIDGE_WORK_DIR` and `work/PROTOCOL.md` or `work/board/templates/` changed,
  it lists which files to review.
- **After updating**: quit Claude Desktop completely (also from the tray / menu bar) and open it again so it loads the
  new version.
- **Downloaded as a ZIP (no `.git`)**: both `--update` and the normal `setup.mjs` wizard offer to convert the folder into
  an updatable git copy (`git init`, `origin` from `package.json`'s `repository`, `git fetch --tags origin`,
  `git reset --mixed v<installed version>`, and — only if tracked files match that tag cleanly — `main` tracking
  `origin/main`, then continuing the normal update). If the tag does not exist or tracked files were modified, it removes
  only the `.git` folder it just created and prints manual update steps.

See [`CHANGELOG.md`](CHANGELOG.md) for the full release history.

## Requirements

- **Claude Desktop** (or another MCP client), signed in. Install it yourself from [claude.ai/download](https://claude.ai/download).
- Windows, macOS or Linux. Built and used on Windows 10; the macOS/Linux paths follow the usual locations but were not
  tested there.

The setup installs the rest when it is missing, **asking first** and always with the official installer:

| Dependency | Why | How the setup installs it |
|---|---|---|
| Node.js 22+ | Runs the bridge | `setup.cmd`: `winget install OpenJS.NodeJS.LTS`, or, without winget (e.g. Windows Sandbox), the LTS MSI straight from nodejs.org, SHA-256 verified (`tools/install-windows.ps1`); `setup.sh`: `brew install node` on macOS, otherwise it tells you how |
| npm packages | MCP SDK, filesystem server, zod (versions pinned in `package-lock.json`) | `npm ci` |
| git | Measures which files Gemini changed (optional, recommended) | Windows: `winget install Git.Git`, or, without winget, the latest Git for Windows release from GitHub, SHA-256 verified; macOS: `brew install git` or `xcode-select --install`; Linux: your package manager. If the folder is not a git repository (e.g. downloaded as a ZIP), it offers `git init` |
| Google Antigravity CLI (`agy`) | Gemini itself; sign in with **your own** account | Google's installer ([docs](https://antigravity.google/docs/cli)): `irm https://antigravity.google/cli/install.ps1 \| iex` (Windows), `curl -fsSL https://antigravity.google/cli/install.sh \| bash` (macOS/Linux), then `agy login`. Tested with 1.5.30 and 1.5.31 |
| Claude Code CLI (`claude`) | Only for the reverse direction (Antigravity → Claude); needs a paid Claude plan or a Console account | Optional, off by default. Anthropic's installer ([docs](https://code.claude.com/docs/en/setup)): `irm https://claude.ai/install.ps1 \| iex` / `curl -fsSL https://claude.ai/install.sh \| bash` |

Setup options: `--update` (fetch and fast-forward to a new release without touching config), `--force` (with `--update`, ignore running workspace tasks), `--timeout=N` (seconds to wait for each answer, default 10; `0` waits forever), `--yes` (accept every
default at once, without waiting; it does not sign you in), `--interactive` (ask even if the input is not a terminal), `--no-tools` (only detect
git, agy and claude, never install them), `--no-install` (skip npm), `--no-desktop`, `--no-claude-code`, `--no-sample`,
`--no-test`.

## Using `agy` correctly (Google's terms)

Antigravity enforces its terms automatically, and an account can lose Antigravity access with a single appeal. This is
how I read the current terms ([antigravity.google/terms](https://antigravity.google/terms), §6) and the
[FAQ](https://antigravity.google/docs/faq), reviewed in December 2026:

**Explicitly allowed:**
- the unmodified `agy` binary
- headless mode (`agy -p`), including calling it as a tool/subagent from another harness
- configuring it via MCP servers, rules, skills, hooks

**Not allowed:**
- using Antigravity credentials/OAuth tokens inside other software
- modifying the runtime or using `agy` as a raw model proxy for another agent loop
- sharing one plan across multiple people

**What this bridge does:** official binary, `agy -p`, only documented flags (no `--agent`, no ACP for now), never touches
the stored tokens, one person per plan. Gemini runs its own agent loop on whole tasks; the bridge never sends raw
completions through it.

Even "supported" options have reportedly tripped automated enforcement (one user was suspended after using
`agy acp --agent`), so I'd stick to the narrowest path the FAQ names explicitly.

In short: unmodified `agy`, headless `agy -p` called as a subagent, only documented flags, never reuse its OAuth tokens,
one person per plan. Enforcement is still automated.

*Not legal advice, just my reading. Terms change: check the links above before relying on this.*

## License and disclaimer

[MIT](LICENSE). Independent project, not affiliated with or endorsed by Google or Anthropic. "Antigravity", "Gemini" and
"Claude" are trademarks of their owners. Use at your own risk.
