# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Pull request checks in GitHub Actions: `npm test`, `tsc --noEmit` and a credential scan of the change. CI installs no package published less than 7 days ago; while the pinned Pi is younger than that, it tests with the newest Pi that is old enough and shows a warning.

### Changed

- `checkpoint` now also writes the handoff that `whats-next` wrote: say "write a handoff" or `/checkpoint handoff [project]`. One format instead of two; the file is still `.planning/<project>/whats-next.md`, and `/shoshin` still reads older entries. It saves first and then offers a spar, not the other way round.
- `kit/WORKING-STYLE.md` is about 1.7k tokens instead of 7.1k. It keeps every rule that changes what an agent does and drops the reasons, the examples, and what the skills, the README and `docs/CODING-CONVENTIONS.md` already say.

### Removed

- The skill `whats-next`. See `checkpoint` above.
- `kit/HARNESS-DETECTION.md`, a table of signs that tell which tool an agent runs in; five of its eight rows were unconfirmed guesses. The rule stays, in `kit/AI-DISCLOSURE.md`: take harness and model from the session, never guess or hardcode them.
- Pi: the three pop-ups. The reminder to run `/checkpoint` after 5 file changes, the warning at quit about changes without a checkpoint, and the "existing project detected" notice at start. `/shoshin` still checks a handoff against the repo before you build on it.
- Pi: `write-quality-guard`. It only showed a notice, about a missing AI footer in `docs/` or missing `set -euo pipefail`. Both rules stay, in `kit/AI-DISCLOSURE.md` and `kit/kihon/shell.md`. Every guard left asks or blocks.

## [0.5.0] - 2026-12-25

### Added

- Guards in Claude Code: a `PreToolUse` hook (`hooks/guard.mjs`) asks before recursive deletes, process kills and force-pushes, and denies commits that would hold credentials. Same rules as Pi (`lib/`), and one case table tested through both. It never answers "allow". Needs node 22.18 or newer; without it, each session starts with a warning.
- `secrets-guard` also scans what the command itself stages: `git add X && git commit`, `git commit -a`, `git commit X`. It looks in the current directory too when `cd "$(...)"` or `git -C "$D"` hides the real one. When it cannot tell which files are added (`git add "$F"`), it scans the whole tree and asks instead of blocking.
- `risky-ops-guard` asks about `find -delete` and symbolic world-writable modes (`chmod a+w`); `git-force-push-guard` about `git push --mirror`. All guards follow `trap`, `function f { ...; }`, and `echo`, `printf` or a heredoc piped into a shell.
- `kit/L0-ENFORCERS.md`: which guard or eval task enforces each `kit/L0.md` rule. The surface check fails when a rule has no entry.
- `risky-ops-guard` tier 0: auto-allow only for a single plain `rm` of literal paths. The raw line, trimmed, must be one `rm` with known flags (`-r -R -f -v -d`, `--recursive`, `--force`, `--verbose`, `--dir`, `--one-file-system`, `--preserve-root`), an optional `--`, and absolute paths of only `A-Za-z0-9._@+/-` with no `..` component; each path must then lie strictly inside `/tmp`, `/var/tmp` or `$TMPDIR` (not `$XDG_RUNTIME_DIR`: live sockets; not a `$TMPDIR` inside the home directory; not top-level system entries like `.X11-unix`, `systemd-private-*`, `tmux-*`, `ssh-*`) after `realpath`. Anything else gets no tier-0 allow and the guard behaves as before. The shell parser may still decide whether to ask, never whether to allow, so a quoting or wrapper edge case it mishandles cannot become an allow. Never auto-allowed (none is a plain `rm`): `mkfs`, `dd of=/dev/*`, `shred`, `chmod`, `truncate -s 0`, anything under `sudo`.
- `risky-ops-guard` tier 2: opt-in local-model judge (`ZANSHIN_GUARD_JUDGE=local`, llama-server on `127.0.0.1:8080`, 4 s model timeout plus up to 1.5 s for the `git status` it reads, so at most 5.5 s before a prompt). Can only turn a prompt into an allow, and only for the same plain `rm` line (paths may also be relative, same characters, no `..`, not starting with `-`) whose targets resolve strictly inside the working directory (never the directory itself), with no `.git` component in any target or in the working directory, and a working directory that is not `/`, home or an ancestor of home (a deterministic check, whatever the model says); `env -C`, `cd`, `sudo`, quoting and multi-command lines never reach it. `git status` lines and the command are marked as untrusted data in its prompt; failures prompt and are flagged `error` in the result. Decisions go to `~/.local/state/zanshin/guard-ledger.jsonl`. `scripts/guard-judge-cases.jsonl` and `npm run guards:judge-eval` measure it.
- `process-guard` lets pi kill its own processes by PID without asking (owner decision, 2026-12-25): a line that is one plain `kill [signal] [--] PID...` runs unasked when every PID descends from the pi process, checked at the tool call by walking `/proc/<pid>/stat` parent links, each parent no younger than its child (a recycled parent PID ends the walk). Reads the raw line, like the scratch `rm` allow. `pkill`, `killall`, `fuser -k`, process groups, pi itself, missing or foreign PIDs (including jobs reparented after their shell exited), mixed lists, `$(pgrep ...)`, `xargs kill` and multi-command lines still prompt.
- Guard dialogs report the pane to herdr as blocked while open and working after (`HERDR_ENV=1` and `HERDR_PANE_ID` only; silent otherwise). Default is pi's `herdr:blocked` event; `ZANSHIN_HERDR_REPORT=cli|off` selects `herdr pane report-agent` or nothing.

### Fixed

- An apostrophe or odd quote in a heredoc commit message (`git commit -m "$(cat <<'EOF' ...)" && rm -rf build`), in a comment inside `$(...)`, or in `$'...'` hid every command after it. Text in such a message no longer prompts.
- Substitutions in an unquoted heredoc run, and are now read.
- `secrets-guard`: a staged line starting with `++ ` was taken for a file name and not scanned.
- No prompt for `git push --force --dry-run`, `rm -rf /tmp/x 2>/dev/null`, or known options of `sudo`, `timeout`, `xargs` and other wrappers in front of a harmless command.
- A command of tens of thousands of words behind an unknown wrapper option used gigabytes of memory. It now asks.

### Security

- `secrets-guard`'s git calls no longer start programs the repository configures or fetch missing objects, `diff.relative` and `-diff` attributes cannot hide content, and a git failure asks instead of passing.
- `risky-ops-guard` allows no longer depend on the hand-written shell parser being complete. Three parser bypasses from review are closed by construction: `env -C <dir> rm ...` (the judge backstop resolved targets against the wrong directory), `$'\\'` mis-tokenized so it swallowed a following `; rm -rf /home/user`, and a working directory that is `.git` itself. The parser-based allow logic (escalation scan, path-mutator list, `judgeExcluded`) is deleted.

### Changed

- `risky-ops-guard`: these now prompt, because they are not a single plain `rm` of unquoted literal paths: `rm -rf /tmp/x && echo hi`, `rm -rf "/tmp/x"`, `rm -rf '/tmp/with space'`, `cd /tmp && rm -rf /tmp/x`, `bash -c 'rm -rf /tmp/x'`, `env FOO=1 timeout 5 rm -rf /tmp/x`. For the judge, `rm -rf dist && npm run build` and `rm -rf .venv && python -m venv .venv` prompt too; their eval cases in `scripts/guard-judge-cases.jsonl` now expect `ask`.

## [0.4.0] - 2026-12-25

### Security

- `url-commit-guard` no longer builds `bash -c` strings from staged file names and URLs. `$(...)` in a staged file name ran on commit. `git` and `curl` now get argument arrays.

### Added

- Claude Code plugin: `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` (one-step `/plugin install zanshin --marketplace hhellbusch/zanshin-pi-extension`), and a `SessionStart` hook that loads `kit/L0.md`.
- `kit/L0.md`: about 160 words of always-on defaults (verify before done, premise check, safeguard pushback, careful deletes, scope, handoff fields). Codex users paste it into `AGENTS.md`.
- Surface check fails when manifest versions differ.

### Changed

- `spar`, `checkpoint`, and `whats-next` descriptions are trigger phrases. Held-out paraphrase "Play devil's advocate..." now loads spar on Sonnet (2/2, was 0/2).
- README leads with Claude Code and Codex installs.
- Kaizen is glossed onto craft's Leave It Better lens in `kit/ENGINEERING-PRINCIPLES.md` and `kit/MARTIAL-VOCABULARY.md`. No new skill.
- Package and plugin manifests read `0.4.0`.
- Pi 1.11.0 only. The L0 prompt is a `zanshin` system prompt section rather than a whole-prompt replacement, so the cached prefix survives turns.
- Skill slash commands come from one table and point at `skills/<name>/SKILL.md`; the inline `/spar` prompt (which said 3--5 arguments) is gone.
- `npm run check` verifies the pinned Pi before `tsc`; `npm run link-pi` links the managed install offline. The validator loads extensions through Pi's own loader.

### Removed

- Cursor-era `allowed-tools:` frontmatter. Claude Code reads that field, but the Cursor tool names (`Shell`, `StrReplace`) do not exist there.
- The `/brief` reminder (no `brief` skill ships here), `resumeDrift`, and the unused `tests/ascii-verify.ts`.

### Fixed

- `git-force-push-guard` matched none of `--force`, `-f`, `--force-with-lease`, and did match `git push origin my-f`.
- Guards parse bash commands (`lib/shell-command.ts`) instead of matching raw text: no prompts for commit messages, grep patterns, heredoc bodies, or `git rm -r --cached`; `sudo`, `xargs`, `find -exec`, and `bash -c` forms are caught.
- `process-guard` titles name the command, not a regex; plain `kill PID`, `-15`, `-TERM` now ask; `kill $!`, job specs, and `kill -0` pass as documented.
- `pi-uninstall-guard` blocks `pi remove` and `pi uninstall` anywhere in a command line.
- "Proceed — add context" sends its note with `deliverAs: "steer"`; Pi rejected it mid-run.
- Commit guards scan the repo the commit runs in (`git -C`, `cd`), and markdown outside the current subdirectory.
- `dirty-repo-guard`: Escape cancels instead of proceeding.
- `secrets-guard` catches `sk-proj-`, `sk-ant-`, and 22-character LiteLLM keys.
- Command parser fails closed: unknown wrapper options (`sudo -Eu`, `env -S`) and `coproc` fall back to raw-text matching; shell here-strings, `bash -c --`, `eval --`, `x=<(...)`, `$(( $(...) ))`, nested backticks, `--repo=` refspecs and `fuser -4k` are caught; subshell `cd` and `cd -` no longer hide the commit's repo.

## [0.3.1] - 2026-10-29

### Changed

- Continuation contract: `/checkpoint` and `/whats-next` share compact-by-default fields (outcome, boundaries, binding decisions, owner, evidence pointers, checks/limits, gate, next action). Link durable detail; expand on request or for safety — not “zero information loss.”
- Context economy under Progressive bookkeeping: smallest authoritative read; durable writes at consequential gates; kit brevity is not ambient for skills-only consumers.
- Trivial clean-state `/checkpoint` reports verbally and does not append unless the user asked to stamp.
- Resume guidance: prefer the latest entry in `whats-next.md`; load older appends only when needed.
- `kit/AI-DISCLOSURE.md`: missing review status means unreviewed / not recorded. Permission, direction, AI review, tests/CI, and human review stay separate facts.
- Package and plugin manifests read `0.3.1`.

## [0.3.0] - 2026-10-05

### Added

- `domain-language` skill for auditing an established term without renaming it or rewriting ADRs.
- `lab-journal` skill. The procedure lives only in `kit/LAB-JOURNAL.md`.
- Cursor plugin manifest (`.cursor-plugin/plugin.json`) pointing at the same `skills/` tree as Codex.
- Kit surface check so the skill catalog is not defined by Pi `registerCommand`.
- Eval cards in `kit/evals/`.
- Shared-change scope on `/craft` when many consumers inherit a change.
- Resume comparison line on `/checkpoint` and `/whats-next`: `branch @ hash · recorded <UTC ISO> — subject`.

### Changed

- Codex and Cursor are the install path. Pi is the adapter.
- `npm test` runs the core checks, then the Pi typecheck and extension validator. `test:offline` is the core half only.
- An explicit project name wins. One `BRIEF.md` is unambiguous. Several briefs stay ambiguous. The newest brief is not selected.
- Package and plugin manifests read `0.3.0`.

### Fixed

- `/shoshin auth` is a framing topic again. `/checkpoint auth` still refuses an unknown name and writes nothing.
- A handoff at `.planning/<name>/whats-next.md` is visible at startup when that directory has no `BRIEF.md`.
- A project argument must be a real directory that stays one child of `.planning/`. A file, `../outside`, and a symlink that leaves that directory are rejected.
- Detached HEAD records the branch as `detached` and keeps the hash and subject in their own fields.
- The Pi checkpoint prompt uses the absolute package path of `skills/checkpoint/SKILL.md`.

### Removed

- The Field Notes-specific section from the portable kit README.

## [0.2.0] - 2026-10-05

First tagged release.

### Added

- `/kihon` catalog: shell, secrets, git, k8s-change, testing, lint, vault, sql, and thin ansible, helm, kustomize, python, and typescript forms.
- Pi commands `kaeshi`, `yomi`, and `kihon`.
- Craft lenses for convention over configuration and orchestration versus program, plus `kit/DESIGN-PHILOSOPHY.md`.

### Changed

- Helm kihon: values are for what varies, not a control panel.

[Unreleased]: https://github.com/hhellbusch/zanshin-pi-extension/compare/v0.5.0...HEAD
[0.5.0]: https://github.com/hhellbusch/zanshin-pi-extension/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/hhellbusch/zanshin-pi-extension/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/hhellbusch/zanshin-pi-extension/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/hhellbusch/zanshin-pi-extension/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/hhellbusch/zanshin-pi-extension/releases/tag/v0.2.0
