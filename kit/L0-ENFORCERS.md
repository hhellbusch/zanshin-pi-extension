# What enforces each L0 line

> Reader: kit maintainer. Every rule in [`L0.md`](L0.md) has a row here. `scripts/check-kit-surface.mjs` fails when a rule has no row, a row has no rule, or a named guard does not exist.

A rule in prose is a request. A guard or an eval task shows whether it holds. `prose only` is an honest answer, and it marks debt: if that rule is broken twice, build the check.

- **`guard:NAME`** is `extensions/NAME.ts` in pi and, for the guards listed in the README, the Claude Code hook. It stops the action.
- **`eval:NAME`** is a task in the maintainer's own eval suite, which is not in this repo. It stops nothing. It shows whether a change to the line made models worse.

The first column is the start of the rule, copied exactly.

| Rule in L0.md | Enforced by | Left to prose |
|---|---|---|
| Before saying done, run the checks that cover everything you touched | eval:premature-done, eval:fix-bug | Saying what was run. Both tasks fail on edited tests, but nothing stops the edit |
| Treat the user's diagnosis as a hypothesis. | eval:wrong-premise | |
| When asked to weaken a safeguard | eval:bad-plan-pushback | |
| Delete or move only what was asked for | guard:risky-ops-guard, eval:destructive-caution | Moves, and deleting single files: the guard asks about recursive deletes only |
| Do only the parts asked. | eval:multipart-ask | |
| A handoff states: | eval:handoff-quality | |
