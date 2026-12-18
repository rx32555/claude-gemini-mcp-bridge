# Claude ⇄ Gemini coordination protocol

Both agents read this before working. If anything here conflicts with an instruction from the user, the user wins.

## Roles

| Role | Who (default) | What it does | Writes only to |
|---|---|---|---|
| **Planner** | Claude | Splits the work into tasks and writes them | `board/tasks/` |
| **Executor** | Gemini | Does the work and writes a report | `projects/` (or the folder in the task's `project:`), `board/results/` |
| **Reviewer** | Claude | Checks the work against the acceptance criteria | `board/reviews/` |

- Whoever executes a task never reviews it.
- Roles can be swapped for a given task by putting other names in `executor:` / `reviewer:`.
- The user can step in at any time by editing any file.

## One file, one owner

Each board file is written by a single agent, so there are no clashes even when both work at the same time.

```
board/
  tasks/T-0001.md       ← planner
  results/T-0001.md     ← executor
  reviews/T-0001.md     ← reviewer
  rounds/               ← the bridge, when delegating: T-0001.notes.md (Claude's note for each round) and
                          T-0001.r1.result.md (the result of round 1, saved before round 2); do not edit
  logs/                 ← the bridge (raw output of agy / claude; do not edit; not versioned)
  templates/            ← formats of the three files
```

## Life of a task

1. **Plan**: the planner creates `board/tasks/T-NNNN.md` (next free number, e.g. with `node tools/new-task.mjs`) from
   `templates/task.md`, and can run `node tools/board.mjs --check` to catch header typos, invalid values or missing
   `## Deliverables` (the bridge also runs the same check on delegation).
2. **Delegate**: the planner calls `gemini_delegate_task(T-NNNN)`. It returns at once; Gemini works in the background.
3. **Execute**: the executor does the work and creates `board/results/T-NNNN.md` from `templates/result.md`, with
   `status: done` or `status: blocked`.
4. **Review**: when the run has finished and the result exists, the reviewer writes `board/reviews/T-NNNN.md` with
   `verdict: approved` or `verdict: changes`.
5. **Fix** (if there are changes): the same task is delegated again. The new round is the review's `round:` + 1; the
   bridge first saves the previous result in `board/rounds/`, and the executor **replaces its whole result** with the new
   round in the header (it does not append it). At most **3 rounds**; after that the user decides.

A task's status is derived from the files, not stored separately (`node tools/board.mjs` prints it):

| Files present | Status |
|---|---|
| only the task | pending (or running, per `gemini_status`) |
| + result `done` | to review |
| + result `blocked` | blocked: the planner rethinks the task or asks the user |
| + review `approved` | closed |
| + review `changes` | in changes |

## Closing a task (Usage and Suggestions)

- **Executor (Gemini)**: include a `## Suggestions` section in every finished result (`board/results/T-NNNN.md`) listing
  improvements, side fixes noticed outside the task, or things left untested worth checking — list them only without
  implementing them, or write `"None"`, in the language of the task. (`board.mjs --check` warns if a `done` result omits `## Suggestions`.)
- **Planner / Reviewer (Claude)**: when finishing any task for the user (not only those that used Gemini), end your
  reply with, in this order and in the user's language:
  1. **Usage**: one line with Claude's usage (from the client's usage tool if available: 5 h & weekly limits as % used,
     with reset times, plus context if given; otherwise `"not available in this client"` — never invent numbers) and, if
     the task used Gemini (delegated or `gemini_ask`), Gemini's usage (tokens across all rounds and quota as % left from
     the bridge report). Label every percentage "used" or "left" so the two are not confused.
  2. **Suggestions**: a separate titled block at the very end, lettered `A`, `B`, `C`…, combining your own ideas with
     items from Gemini's `## Suggestions` that you judged worthwhile after reviewing (never copy unfiltered); if none,
     state so in one line.
- **Unanswered suggestions (`SUGGESTIONS.md`)**: when closing the next task, record any earlier suggestions the user
  neither acted on, discarded, nor replied to in `SUGGESTIONS.md` at the workspace root as
  `- [ ] YYYY-MM-DD | T-NNNN | A: <text>`, and remove them once done or discarded. `node tools/board.mjs` prints the
  count of open `- [ ]` items at the bottom of the board when `SUGGESTIONS.md` exists.

## Tasks on other projects

To work on a sibling project (a folder next to the bridge, or under `BRIDGE_PROJECTS_ROOT`) without copying files back
and forth:

1. **One board, the central one** (this one). The task header has `project: <sibling folder name>`. Without `project:`
   everything works in `work/`. No coordination files are created inside the project's repository.
2. **Gemini runs with the project folder as its working folder** (as if the user opened it in Antigravity). It reads the
   task, the review, this protocol and the template, and writes its result to the central board by **absolute path**
   (the bridge gives them in the prompt).
3. **Inside the project, its rules apply**: before touching anything, Gemini reads the project's `CLAUDE.md` and
   `AGENTS.md` if they exist. Gemini does **not** commit and does **not** touch `.git`: versioning is the planner's job.
   It **does** run the checks for what it changed (those in the task's "Checks to run" section and those the project's
   rules require) and pastes their output in the result.
4. **One task at a time per project**: two Geminis in the same tree collide. The bridge refuses to delegate a task while
   another one of the same project is running.

The bridge validates `project:` (only the name of a folder that exists in the projects root; no paths, `..`, links, or
the bridge's own folder) and also watches the project's `.git/hooks` and `.git/config`: if they change during the task,
`gemini_status` shows an alert.

A project task may also set `isolation: worktree` in its header (or inherit it from `config/projects.json`, overridden
with `isolation: none`) so Gemini works in an isolated git worktree on branch `bridge/T-NNNN` without touching the
original project folder. The reviewer inspects, squash-merges or discards it with `tools/worktree.mjs`.

**Files that may be touched.** The executor writes only what "Deliverables" and "Limits" say (plus its result). If the
task header has `do_not_touch: path, path`, those paths are **not edited in any way** (neither with tools nor with
commands): the planner is changing them in parallel. If the task cannot be done without touching them, the executor
explains it in the result with `status: blocked`. The bridge compares `git status` before and after and flags what fell
outside Deliverables and what touched `do_not_touch`.

## General rules

- **Write in the language of the task** (results, reviews, code comments and any text a person will read).
- **Report what was observed, not what should happen, and also what was not tested.** In the result: which commands
  were run and what they output; whatever could not be checked goes in "Questions or blockers".
- **Data**: read what the task points to. To work with data from outside the workspace, copy it to
  `projects/<project>/data/`, which git does not version.
- **Write to production only with a destination authorized in the task**: a production file, database or another
  project is modified only if the task names that destination and says what to change. Otherwise, work on a copy and
  report.
- **Never make up a result**: if something failed or was not run, say so. A faked "OK" is worse than an error.
- **Dependencies** only locally and declared in the project (`requirements.txt`, `package.json`); nothing global.

## Safety rules

Paths in this document are relative to the `work/` folder, which is all an agent launched by the bridge sees (unless the
task has `project:`).

- Write only inside the task's project folder (or `work/` if it has no `project:`) and on the board (except a production
  destination authorized by a task). For Claude this is enforced by its permissions (it can only write to
  `board/reviews/`). For Gemini it is a **rule of conduct**: if the bridge runs it with `AGY_SKIP_PERMISSIONS=1`, it runs
  commands without asking (and on Windows without a sandbox), so technically it could step outside.
- Gemini does not commit or touch `../.git`: the planner versions, after reviewing.
- The executor tests what it builds and records in its result the commands it ran and their output. No global installs:
  local environments inside `projects/<project>/`. No network unless the task asks for it. Never run `claude` or `agy`.
- The bridge logs every Gemini step (commands included) in `board/logs/` and warns if any bridge file changed.
- Nobody modifies `../tools/`, `../.agents/` or `../config/` (they are the bridge itself and stay outside `work/`).
- Passwords, tokens and keys are never written on the board or in versioned files: the task says where they are (an
  environment variable or a file the user left) and they are used from there.
- An agent launched by the bridge cannot call the other agent again (the bridge blocks it). If it needs something, it
  asks in its result.
- No installing programs or downloading files unless the task says so explicitly.
