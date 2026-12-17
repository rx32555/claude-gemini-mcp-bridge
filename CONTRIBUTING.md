# Contributing to claude-gemini-mcp-bridge

Thanks for considering a contribution! This project is intentionally small, self-contained, and cross-platform. Here is how to get set up, run the offline test suite, and propose changes.

## Development setup

Requirements:

- **Node.js 20+** (tested on Node 20, 22 and 24 in CI)
- **git**

Clone the repository and install dependencies with the lockfile:

```bash
npm ci
```

No Google account, Claude account, or API keys are needed to develop or run tests.

## Running tests (offline, no quota)

Run the full test suite:

```bash
npm test
```

`npm test` runs three suites sequentially in temporary directories under `os.tmpdir()`, with no network access and without touching your real configuration or spending Gemini/Claude quota:

- **`tools/selftest.mjs`** — checks JavaScript syntax (`node --check`) for `setup.mjs` and every script under `tools/`, starts the `gemini`, `claude`, and `board` MCP servers, verifies tool registration and input validation, and checks that `tools/board.mjs` loads cleanly.
- **`tools/cycle-test.mjs`** (`npm run test:cycle`) — end-to-end integration tests using the offline `tools/fake-agy.mjs` test double: reasoning effort levels (`effort:` header vs tool argument and invalid-level rejection), files-changed tracking and `do_not_touch:` alerts, multi-round reviews and `board/rounds/` archiving, sibling `project:` execution and per-project locking, `isolation: worktree` and `tools/worktree.mjs` (`diff`, `merge`, `discard`), integrity fingerprint alerts, `tools/wait.mjs`, `gemini_wait`, `tools/new-task.mjs`, `tools/board.mjs --check`, live narration (`text_delta`), and quota check (`agy usage`) handling.
- **`tools/setup-test.mjs`** (`npm run test:setup`) — isolated tests for `setup.mjs`: fresh setup, preserving existing config and unknown environment variables under `--yes`, deduplicating existing Claude Desktop / Claude Code entries across aliases and links by file identity, handling foreign servers, and `setup.mjs --update` against local bare git remotes.

See [`docs/NOTES.md`](docs/NOTES.md#tests-without-quota) for details on what `tools/fake-agy.mjs` simulates and what it does not.

## Project rules

- **English and no personal data**: code, comments, documentation, commit messages, issues, and pull requests must be in English and free of personal paths, usernames, email addresses, tokens, or real task logs.
- **Minimal dependencies**: do not add new runtime or dev dependencies without opening an issue to discuss it first. Helper scripts and tests should stick to Node.js built-ins whenever practical.
- **No shell when spawning processes**: always launch child processes with `spawn` / `spawnSync` and an explicit argument array (no `shell: true`, no command string interpolation).
- **Tests never invoke real `agy` or `claude`**: tests must reset `BRIDGE_DEPTH=0` (so they pass even when run inside a bridge-launched agent), point `AGY_PATH` and `CLAUDE_PATH` to `tools/fake-agy.mjs` or a nonexistent path, and avoid network calls.
- **Only documented `agy` flags**: keep the bridge strictly on the unmodified `agy` binary in headless mode (`agy -p`) using documented flags. Do not add new `agy` flags or modes (such as `--agent`, `acp`, or `--input-format`) and never read, copy, or reuse `agy`'s OAuth tokens — automated enforcement can suspend accounts. See [Using `agy` correctly (Google's terms)](README.md#using-agy-correctly-googles-terms) in the README for the full rationale.
- **Cross-platform (Windows, macOS, Linux)**: use `node:path` for paths, avoid platform-specific shell tools, handle CRLF/LF cleanly, and keep the GitHub Actions matrix (Ubuntu, macOS, Windows on Node 20, 22 and 24) green.

## Proposing changes

1. **Open an issue first** for larger features, architectural changes, or anything that affects how `agy` or `claude` is invoked. For small bug fixes or doc improvements, a direct pull request is fine.
2. **Make focused commits** on a branch from `main`.
3. **Add or update tests** covering your change and verify `npm test` passes locally.
4. **Update documentation** (`README.md`, `docs/NOTES.md`, etc.) if user-visible behavior or configuration changed.
5. **Add an entry to `CHANGELOG.md`** under `## [Unreleased]` describing the change.
6. **Open a pull request** and complete the PR checklist.

## Creating a release

Releases follow [Semantic Versioning](https://semver.org/) and [Keep a Changelog](https://keepachangelog.com/en/1.1.0/):

1. Update `"version"` in `package.json` (and sync `package-lock.json` if needed).
2. In `CHANGELOG.md`, move the items under `## [Unreleased]` into a new `## [X.Y.Z] - YYYY-MM-DD` section, leave an empty `## [Unreleased]` heading at the top, and update the comparison links at the bottom.
3. Run `npm test` to confirm everything passes.
4. Commit the release preparation, create the git tag `vX.Y.Z`, and push the commit and tag.
