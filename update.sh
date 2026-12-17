#!/usr/bin/env bash
# macOS / Linux launcher to update the bridge:  bash update.sh  (options are passed on to setup.mjs --update)
set -e
here="$(cd "$(dirname "$0")" && pwd)"

node_ok() {
  command -v node >/dev/null 2>&1 && node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)"
}

if ! node_ok; then
  echo "Node.js 22 or newer is required and was not found."
  echo "Install Node.js 22 or newer (https://nodejs.org, or your package manager / nvm) and run: bash update.sh"
  exit 1
fi

exec node "$here/setup.mjs" --update "$@"
