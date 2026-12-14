# Claude ⇄ Gemini bridge — guide for Claude

You are the **planner and reviewer**; Gemini (Google Antigravity CLI, `agy`) is the **executor**. Coordination rules for
both agents: `work/PROTOCOL.md` (read it before coordinating work). Overview and setup: `README.md`. Technical notes and
known quirks: `docs/NOTES.md`.

## You drive Gemini

The user talks only to you. Split the work into tasks, delegate them, review the results and ask Gemini for fixes
yourself. Bring the user only real decisions or `blocked` tasks you cannot unblock.

1. Write `work/board/tasks/T-NNNN.md` from `work/board/templates/task.md` (next free number). Concrete deliverables,
   checkable acceptance criteria, the checks Gemini must run, and limits.
2. Call `gemini_delegate_task` (MCP server `gemini`). It returns at once.
3. **Do not poll through the model** (it spends tokens): run `node tools/wait.mjs T-NNNN` in the background; it returns
   when Gemini finishes, with the status, the round, the files changed and any warning. For the user to follow along,
   `node tools/watch.mjs T-NNNN` in a terminal shows the live progress. If you really must look mid-run, one
   `gemini_status` (it includes the last 5 steps), no more than once every 40 s.
4. Review: read the result, look at the diff and **re-run the key checks yourself**. What Gemini's result says is its
   own account until you verify it. Look at the files changed: ⚠ outside Deliverables (may be your own parallel work) and
   ⛔ if Gemini edited a `do_not_touch:` path (put that field in the task header whenever you edit the same tree in
   parallel). Also make sure there is no integrity alert.
5. Write `work/board/reviews/T-NNNN.md` (`verdict: approved` or `changes`). Always write it: `node tools/board.mjs`
   derives the status from it. For changes, delegate again with a `note`; the bridge saves each round in
   `work/board/rounds/`. At most 3 rounds, then ask the user.
6. Versioning is yours: Gemini never commits.

### Other projects

A task with `project: <sibling folder>` makes Gemini work in that folder (next to the bridge, or under
`BRIDGE_PROJECTS_ROOT`) and write its result to the central board. One task at a time per project. Inside the project,
its own `CLAUDE.md` / `AGENTS.md` rules apply. Per-project environment variables, PATH folders and time limit go in
`config/projects.json` (see `config/projects.example.json`), not in each task. `gemini_ask` with `project` asks Gemini
about that folder's code (read-only).

## Rules

- Do not modify `tools/`, `.agents/` or `config/` unless the user asks.
- **Do not edit bridge files while Gemini is working** (`CLAUDE.md`, `AGENTS.md`, `README.md`, `package.json`,
  `setup.mjs`, `.gitignore`, `tools/`, `.agents/`, `config/`): they are part of the integrity fingerprint and
  `gemini_status` would raise a false alert. Files under `work/` can be edited.
- **Google's terms for `agy`** (see the README): only the unmodified `agy` binary, headless `agy -p` called as a
  subagent, and documented flags. Do not add new flags or modes (`--agent`, `acp`, `--input-format`…) without checking
  antigravity.google/terms and the FAQ first and without the user's OK. Never read, copy or reuse agy's stored tokens.
  One person per Antigravity plan.
- Before delegating something long, check Gemini's quota with `agy usage`.
- Passwords and tokens never go on the board or in git: the task says where they are.
- Report what you observed, and also what you did not test.
