#!/bin/sh
# Starts guard.mjs (see there). Claude Code does not need node, so node may be
# missing. That is reported once, at session start (--check); after that each
# call exits 0 with no decision, because a warning on every command would only
# teach people to ignore it.
if command -v node >/dev/null 2>&1; then
	exec node "${0%/*}/guard.mjs" "$@"
fi
if [ "${1:-}" = "--check" ]; then
	printf '%s\n' '{"systemMessage":"zanshin guards are OFF for this session: node was not found on PATH. Install node 22.18 or newer. Until then no zanshin check runs before rm -r, kills, force-pushes or commits.","hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"The zanshin command guards are not running in this session. Ask the user before a recursive delete, killing processes or a force-push, and check staged files for credentials before committing."}}'
fi
exit 0
