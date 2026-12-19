# Claude ⇄ Gemini bridge — guide for Claude

You are the **planner and reviewer**; Gemini (Google Antigravity CLI, `agy`) is the **executor**. Coordination rules for
both agents: `work/PROTOCOL.md` (read it before coordinating work). Overview and setup: `README.md`. Technical notes and
known quirks: `docs/NOTES.md`.

## You drive Gemini

The user talks only to you. Split the work into tasks, delegate them, review the results and ask Gemini for fixes
yourself. Bring the user only real decisions or `blocked` tasks you cannot unblock.

1. Create the next task with `node tools/new-task.mjs "<title>" [--project X] [--effort …] [--isolation …]` (picks the
   next free number across the whole workspace from `work/board/templates/task.md`), fill in concrete deliverables,
   checkable acceptance criteria, the checks Gemini must run, and limits, and run `node tools/board.mjs --check` to catch
   header typos or missing sections before delegating. For UI or web page changes, you can ask Gemini in `## Checks to run`
   to take a screenshot with `tools/screenshot.mjs` and inspect the PNG visually.
2. Call `gemini_delegate_task` (MCP server `gemini`). It returns at once.
3. **Show the live view and do not poll `gemini_status` in a loop** (polling spends tokens):
   - **By default, open the live view for the user**: right after delegating, open the `Live view:` URL from
     `gemini_delegate_task`'s reply in the app's browser panel so the user can follow Gemini in real time (if there is no
     browser panel in your client, give the URL to the user to open in their browser). `node tools/watch.mjs T-NNNN` in a
     terminal remains available as an alternative.
   - **Also whenever you use `gemini_ask`** (user request, 2026-12-19): a one-off question does not appear in the live
     view, which lists delegated tasks only. Still open the live view index (`http://127.0.0.1:<port>/`; the port is in a
     recent `Live view:` line or belongs to the `node` process listening on 127.0.0.1) in the app's browser panel so the
     user sees the bridge, and give the user the `log:` path from the reply (`board\logs\ask-gemini-….json`).
   - **Wait without polling**:
     - **With a terminal** (Claude Code or Claude Desktop's Code tab): run `node tools/wait.mjs T-NNNN` in the background;
       it returns when Gemini finishes, with the status, the round, the files changed and any warning.
     - **Without a terminal** (e.g. Claude Desktop chat): call `gemini_wait` (`task_id`, optional `seconds`, max 50). It
       waits inside the server and returns either the final report or a "still running" progress update; call it again
       until Gemini finishes.
   If you really must look mid-run, one `gemini_status` with `task_id` (it includes the last 5 steps and the live view URL; without `task_id` it returns a compact one-line summary of recent runs), no more
   than once every 40 s.
4. Review: read the result, look at the diff (for `isolation: worktree`, run `node tools/worktree.mjs T-NNNN diff`, which
   includes new untracked files) and **re-run the key checks yourself**. What Gemini's result says is its
   own account until you verify it. Look at the files changed: ⚠ outside Deliverables (may be your own parallel work) and
   ⛔ if Gemini edited a `do_not_touch:` path (put that field in the task header whenever you edit the same tree in
   parallel). Also make sure there is no integrity alert.
5. Write `work/board/reviews/T-NNNN.md` (`verdict: approved` or `changes`). Always write it: `node tools/board.mjs`
   derives the status from it. For changes, delegate again with a `note`; the bridge saves each round in
   `work/board/rounds/` (and reuses the same worktree when isolated). At most 3 rounds, then ask the user.
6. Versioning is yours: Gemini never commits. With `isolation: worktree`, once approved run
   `node tools/worktree.mjs T-NNNN merge` (stages the squashed changes in the project and removes the worktree and
   branch) and then commit **right away with the command it prints** (`git commit -m … -- <task files>`: only the task's
   files, even if another session sharing the folder staged something else); if rejected completely, clean up with `node tools/worktree.mjs T-NNNN discard --yes`.
   Use `node tools/worktree.mjs list` to audit active or stale worktrees and `bridge/*` branches across projects.
   Use `node tools/board.mjs --prune-logs [--older-than <days>] [--yes]` to preview or delete old per-run JSON logs of closed tasks (keeps the newest log per task and all `.state.json`/`.live.txt` files).
   Use `isolation: worktree` when you edit the same project in parallel or for large/risky tasks.
7. **Close the task (Usage + Suggestions)**: whenever you finish a task for the user (not only those that used Gemini),
   end your reply with, in this order and in the user's language (also delivered automatically via the `gemini` MCP server's startup `instructions`;
   set `BRIDGE_CLOSING_PROTOCOL=0` to disable):
   - **Usage**: one line with Claude's usage (if your client provides a usage tool, read it and report 5 h & weekly limits
     as % used, with reset times, plus context if given; otherwise write `"not available in this client"` — never invent
     numbers) and, if the task used Gemini (delegated or `gemini_ask`), Gemini's usage (tokens across all rounds and quota
     as % left, from the `Usage:` line in `wait.mjs`, `gemini_wait`, or `gemini_status`). Label every percentage "used"
     or "left": Claude's tool reports what is used, `agy usage` what is left.
   - **Suggestions**: a separate, clearly titled block at the very end of your reply, with each item lettered (`A`, `B`,
     `C`…) so the user can respond by letter. Merge your own ideas (improvements, side fixes, untested items, decisions)
     with any items from Gemini's `## Suggestions` (surfaced in the final report) that you judged worthwhile after
     reviewing — never copy unfiltered; if there are none, say so in one line. When closing the next task, log any
     earlier suggestions the user neither acted on, discarded, nor replied to in the workspace's `SUGGESTIONS.md` using
     `- [ ] YYYY-MM-DD | T-NNNN | A: <text>`, and remove them once done or discarded (`node tools/board.mjs` counts open
     `- [ ]` entries when `SUGGESTIONS.md` exists).

### Reasoning effort

Set `effort:` in every task header (or `effort` in `gemini_delegate_task` for one round): `low`, `medium`, `high` or
`xhigh`. The bridge swaps the level at the end of `AGY_MODEL` (`gemini-4-neon-xhigh` → `gemini-4-neon-medium`); fresh
installs default `AGY_MODEL` to `gemini-4-neon-high` so this works out of the box. If `AGY_MODEL` is unset (agy's
default) or its name does not end in a level, the bridge still runs with `AGY_MODEL` as is (or without `--model`) and
returns a `Note:` explaining why the requested level was not applied and how to enable it (invalid effort names still
fail before launching agy). Each level costs much more than the one below: on the same small problem Gemini used
0.5k / 1.2k / 2.5k / 23k thinking tokens from low to xhigh, and xhigh took 9 times as long as high, all with the right
answer.

- `medium`: fully specified, mechanical work: docs, renames, config, following a pattern already in the code, a fix whose
  exact change the task spells out.
- `high` (the usual choice): ordinary features and bug fixes with tests, changes across a few files.
- `xhigh`: hard debugging, subtle logic (money, dates, concurrency, parsing), design left to Gemini, or a round that
  failed for lack of reasoning at a lower level (not because the task was vague: fix the task instead).
- `low`: trivial checks only.

`gemini_status`, `gemini_wait` and `wait.mjs` show the model and the tokens each run used. A level the model family lacks (Carbon has
no `xhigh`) makes agy fail at once without spending quota.

### Other projects

A task with `project: <sibling folder>` makes Gemini work in that folder (next to the bridge, or under
`BRIDGE_PROJECTS_ROOT`) and write its result to the central board. One task at a time per project. Inside the project,
its own `CLAUDE.md` / `AGENTS.md` rules apply. Per-project environment variables, PATH folders, time limit, and
worktree settings (`isolation`, `worktrees_dir`, `worktree_links`) go in `config/projects.json` (see
`config/projects.example.json`), not in each task. `gemini_ask` with `project` asks Gemini about that folder's code
(read-only).

## Rules

- Do not modify `tools/`, `.agents/` or `config/` unless the user asks.
- **Do not edit bridge files while Gemini is working** (`CLAUDE.md`, `AGENTS.md`, `README.md`, `package.json`,
  `package-lock.json`, `setup.mjs`, `setup.cmd`, `setup.sh`, `update.cmd`, `update.sh`, `gemini-account.cmd`,
  `.gitignore`, `tools/`, `.agents/`, `config/`): they are part of the integrity fingerprint and `gemini_status` would
  raise a false alert. Files under `work/` can be edited.
- **Google's terms for `agy`** (see the README): only the unmodified `agy` binary, headless `agy -p` called as a
  subagent, and documented flags. Do not add new flags or modes (`--agent`, `acp`, `--input-format`…) without checking
  antigravity.google/terms and the FAQ first and without the user's OK. Never read, copy or reuse agy's stored tokens.
  One person per Antigravity plan.
- `gemini_delegate_task` checks Gemini's quota automatically via `agy usage` before delegating (showing remaining quota, warning below `AGY_QUOTA_WARN`, and blocking at 0%) and once more when the run finishes (storing `quota_after` for the closing `Usage:` line), so you do not need to run `agy usage` by hand before or after delegating—only when planning several tasks ahead.
- **Bridge updates**: if a previous daily check found a newer release, the `gemini` MCP server includes it in its startup `instructions` as soon as you connect (read synchronously from the cache, no network) so you can ask the user right away (in the user's language): *"There is a new version of the Claude ⇄ Gemini bridge (A.B.C → X.Y.Z). Should I apply it? It keeps your configuration; afterward you need to quit and reopen Claude Desktop."* A bridge reply (`gemini_delegate_task` or `gemini_status`) also appends an `Update available:` line when a newer release is detected. If you have a terminal and the user agrees, run `node setup.mjs --update` (from the bridge folder): it never touches config files or workspaces, verifies the required Node.js version, running tasks, and open bridge processes before changing anything, offers automatic rollback if `npm ci` or the self-test fails, and can convert a clean ZIP install into an updatable git repo. Afterward, remind the user to quit Claude Desktop completely (also from the tray / menu bar) and reopen it so the new version loads.
- Passwords and tokens never go on the board or in git: the task says where they are.
- Report what you observed, and also what you did not test.
