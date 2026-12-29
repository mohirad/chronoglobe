#!/usr/bin/env bash
# Commit any local changes and push them to GitHub (origin).
#   ./scripts/backup.sh               # message: "Backup <timestamp>"
#   ./scripts/backup.sh "my message"
# Safe to run any time; does nothing if there is nothing new.
set -euo pipefail
cd "$(dirname "$0")/.."

branch="$(git rev-parse --abbrev-ref HEAD)"
git add -A
if ! git diff --cached --quiet; then
  git commit -q -m "${1:-Backup $(date '+%Y-%m-%d %H:%M')}"
  echo "committed changes"
fi
git push -q origin "$branch"
echo "backed up $branch to $(git remote get-url origin)"
