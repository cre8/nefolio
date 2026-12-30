#!/bin/sh
# Makes a new git worktree ready to use: the settings of the API and the dependencies. Does nothing in the main checkout.
set -e
cd "$(git rev-parse --show-toplevel)"
[ -f .git ] || exit 0 # In a worktree `.git` is a file

main=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")
if [ ! -f apps/api/.env ] && [ -f "$main/apps/api/.env" ]; then
  cp "$main/apps/api/.env" apps/api/.env
fi
# pnpm links the packages from its store, so this is fast and takes little space
[ -d node_modules ] || CI=true pnpm install --frozen-lockfile --prefer-offline >&2
