---
id: T-0000
title: Short phrase saying what has to be done
created: 2026-01-01T00:00:00
planner: claude
executor: gemini
reviewer: claude
depends_on: []
project:               # sibling folder name (e.g. my-app); empty = work/
do_not_touch:          # comma-separated paths Gemini must not edit: the ones Claude is changing in parallel
effort:                # Gemini's reasoning: low, medium, high or xhigh; empty = the configured model (AGY_MODEL)
isolation:             # worktree (isolated git worktree, projects only) or none; empty = the project's setting in config/projects.json
---

## Goal
What we want to achieve and why, in two or three sentences.

## Context
What the executor needs to know: relevant files, decisions already made, constraints.

## Deliverables
- `projects/<folder>/<file>`: what it must contain (with `project:`, paths inside that folder)

## Acceptance criteria
- [ ] Checkable criterion 1
- [ ] Checkable criterion 2

## Checks to run
The tests and checks the executor runs when done, with their output pasted in the result (with `project:`, the ones its
rules require for what is changed). If none apply, write "None".

## Limits
- Write only to the Deliverables paths and to `board/results/T-0000.md`.
