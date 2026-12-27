#!/bin/sh
# Double-click in Finder: sets up the app-store review account in Houzs Connect (docs/ARCHITECTURE.md 6d).
cd "$(dirname "$0")/.." || exit 1
PATH="$PATH:$HOME/.local/node/bin:/opt/homebrew/bin:/usr/local/bin"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed on this computer. Tell Claude. Nothing was changed."
elif [ -d node_modules/tsx ] && [ -d node_modules/wrangler ] || { echo "First run: installing what it needs (a few minutes)..." && npx --yes pnpm@11 install --frozen-lockfile; }; then
  node node_modules/tsx/dist/cli.mjs scripts/store-review-demo-data.ts --prompt
else
  echo "The install failed (see above). Tell Claude. Nothing was changed."
fi
printf '\nPress Enter to close. '
read -r _
