#!/bin/bash
# Sends Claude back to work if TypeScript is broken when it tries to finish.
# Skips the check when nothing relevant changed since the last pass.
root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
gitdir=$(git rev-parse --absolute-git-dir 2>/dev/null) || exit 0
tsc="${CLAUDE_PROJECT_DIR:-$root}/node_modules/.bin/tsc"
stamp="$gitdir/typecheck-ok"

cd "$root" || exit 0
if [ ! -x "$tsc" ]; then
  echo "Type check skipped: run npm install first." >&2
  exit 0
fi
if [ -f "$stamp" ] && [ -z "$(find src server tsconfig.json package.json vite.config.ts -newer "$stamp" 2>/dev/null | head -1)" ]; then
  exit 0
fi

started=$(mktemp)
if output=$("$tsc" -b --noEmit 2>&1); then
  touch -r "$started" "$stamp"
  exit 0
fi
echo "Type check failed. Fix these errors before finishing:" >&2
echo "$output" | head -40 >&2
exit 2
