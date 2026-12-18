---
id: T-0001
title: Hello bridge - write a small file to check the setup
created: 2026-01-01T00:00:00
planner: claude
executor: gemini
reviewer: claude
depends_on: []
project:
do_not_touch:
effort: low
---

## Goal
Check that the bridge works end to end: Gemini reads this task, writes one file and reports back.

## Context
This is the sample task created by `setup.mjs`. It needs no commands and no network.

## Deliverables
- `projects/hello/hello.txt`: a single line with the text `Hello from Gemini`.

## Acceptance criteria
- [ ] `projects/hello/hello.txt` exists with exactly that line, written with your file-writing tool (not a command).
- [ ] The result follows `board/templates/result.md`.

## Checks to run
None.

## Limits
- Write only `projects/hello/hello.txt` and `board/results/T-0001.md`. Do not run terminal commands.
