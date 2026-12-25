# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `risky-ops-guard` tier 0: `rm -r`/`rm -rf` on literal absolute paths strictly inside `/tmp`, `/var/tmp` or `$TMPDIR` (not `$XDG_RUNTIME_DIR`: live sockets; not a `$TMPDIR` inside the home directory; not top-level system entries like `.X11-unix`, `systemd-private-*`, `tmux-*`, `ssh-*`) (after `realpath`) no longer prompts, and shows a one-line notice. Scratch roots, `..`, variables, globs, `~`, relative paths, escaping symlinks, `sudo`/`xargs` and mixed lines still prompt. `sudo`, `doas`, `xargs` and friends are recognised with quotes and backslashes removed (`'s'udo`, `s\udo`, `x'a'rgs` prompt), and a line where an `rm -rf` hides in an unknown command's arguments prompts too. Never auto-allowed: `mkfs`, `dd of=/dev/*`, `shred`, `chmod 777`/`666`, `truncate -s 0`.
- `risky-ops-guard` tier 2: opt-in local-model judge (`ZANSHIN_GUARD_JUDGE=local`, llama-server on `127.0.0.1:8080`, 4 s model timeout plus up to 1.5 s for the `git status` it reads, so at most 5.5 s before a prompt). Can only turn a prompt into an allow, and only for `rm -r`/`rm -rf` on literal paths strictly inside the working directory (never the directory itself, `.git` or anything under it; a deterministic check, whatever the model says); `git status` lines and the command are marked as untrusted data in its prompt; failures prompt and are flagged `error` in the result. Decisions go to `~/.local/state/zanshin/guard-ledger.jsonl`. `scripts/guard-judge-cases.jsonl` and `npm run guards:judge-eval` measure it.
- Guard dialogs report the pane to herdr as blocked while open and working after (`HERDR_ENV=1` and `HERDR_PANE_ID` only; silent otherwise). Default is pi's `herdr:blocked` event; `ZANSHIN_HERDR_REPORT=cli|off` selects `herdr pane report-agent` or nothing.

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

[Unreleased]: https://github.com/hhellbusch/zanshin-pi-extension/compare/v0.3.1...HEAD
[0.3.1]: https://github.com/hhellbusch/zanshin-pi-extension/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/hhellbusch/zanshin-pi-extension/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/hhellbusch/zanshin-pi-extension/releases/tag/v0.2.0
