#!/usr/bin/env bash
# macOS / Linux launcher for the setup wizard:  bash setup.sh   (options are passed on to setup.mjs)
# If Node.js 22+ is missing it offers to install it with Homebrew (macOS) or tells you how; then it runs setup.mjs, which
# installs or checks everything else (git, the Antigravity CLI, npm packages).
set -e
here="$(cd "$(dirname "$0")" && pwd)"

node_ok() {
  command -v node >/dev/null 2>&1 && node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)"
}

if ! node_ok; then
  echo "Node.js 22 or newer is required and was not found."
  if [ "$(uname)" = "Darwin" ] && command -v brew >/dev/null 2>&1; then
    # 10 s without an answer = yes (the default), so it can also run unattended.
    answer=""
    read -r -t 10 -p "Install Node.js with Homebrew now? (Y/n, 10 s: yes) " answer || echo
    if [ -z "$answer" ] || [ "${answer#[Yy]}" != "$answer" ]; then
      brew install node
    fi
  fi
  if ! node_ok; then
    echo "Install Node.js 22 or newer (https://nodejs.org, or your package manager / nvm) and run: bash setup.sh"
    exit 1
  fi
fi

exec node "$here/setup.mjs" "$@"
