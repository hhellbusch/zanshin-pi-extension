#!/usr/bin/env bash
# Scan every commit of a pull request or push for credentials, with gitleaks.
# A credential that a later commit removes still fails: it is in the history.
# Fixtures are allowed by value in .gitleaks.toml; gitleaks:allow comments are
# ignored, so that every exception is in that file.
#
# From GitHub Actions: GITHUB_EVENT_NAME, and BEFORE (the old tip) for a push.
# GITLEAKS is the gitleaks program.
set -euo pipefail

if [[ "${GITHUB_EVENT_NAME:-}" == pull_request ]]; then
  # HEAD is GitHub's test merge: first parent the base branch, second the pull request.
  git rev-parse --verify --quiet 'HEAD^2' >/dev/null || { echo "HEAD is not a merge commit" >&2; exit 1; }
  range='HEAD^1..HEAD'
elif [[ "${BEFORE:-}" =~ ^[0-9a-f]{40}$ ]] && git merge-base --is-ancestor "$BEFORE" HEAD 2>/dev/null; then
  range="$BEFORE..HEAD"
else
  range=HEAD # new branch or rewritten history: scan all of it
fi

count=$(git rev-list --count "$range")
echo "Scanning $count commit(s): $range"
[[ "$count" -gt 0 ]] || { echo "nothing to scan, which should not happen" >&2; exit 1; }

# --remerge-diff also shows what a merge commit adds on its own.
log=$(mktemp)
status=0
"${GITLEAKS:-gitleaks}" git --no-banner --no-color --redact --verbose --ignore-gitleaks-allow \
  --log-opts="--remerge-diff $range" . 2>&1 | tee "$log" || status=$?

# gitleaks exits 0 when git fails part way, so an error line fails the scan too.
if grep -qE ' (ERR|FTL) ' "$log"; then
  echo "gitleaks reported an error: the scan is incomplete" >&2
  exit 1
fi
exit "$status"
