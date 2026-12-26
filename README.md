# Zanshin

Portable working-discipline skills for Claude Code and Codex (Cursor and Copilot also work). One `skills/` tree is the behavior. `kit/` is shared reference material, linked from skills, not copied. Guards that ask before risky shell commands run in Claude Code and in [Pi](https://github.com/earendil-works/pi). Pi is an optional adapter that adds slash commands, session hooks, and more guards. Changes are recorded in [CHANGELOG.md](CHANGELOG.md).

---

## Install

### Claude Code

```bash
/plugin install zanshin --marketplace hhellbusch/zanshin-pi-extension
```

On Claude Code older than 2.1.275, add the marketplace first: `/plugin marketplace add hhellbusch/zanshin-pi-extension`, then `/plugin install zanshin@zanshin-kit`. Or try a local checkout for one session: `claude --plugin-dir /path/to/zanshin-pi-extension`.

The plugin ships the skills and a `SessionStart` hook that loads [`kit/L0.md`](kit/L0.md), about 160 words of default practice (verify before saying done, check the premise, push back on unsafe asks, careful deletes, real handoffs). Nothing else needs to go in `CLAUDE.md`. If you pasted zanshin text into `CLAUDE.md` before, remove it, or you will load it twice.

It also ships a `PreToolUse` hook that asks before recursive deletes, process kills and force-pushes, and blocks commits with credentials in them. It needs node 22.18 or newer on `PATH`; without it the skills still work and each session starts with a warning. See [Guards in Claude Code](#guards-in-claude-code).

### Codex

This repo is a skills-only Codex plugin. `skills/` is the only skill tree. Pi hooks are not in the Codex manifest.

Repo-root marketplace path `./` needs Codex 0.142 or newer ([openai/codex#17066](https://github.com/openai/codex/issues/17066), fixed in [PR 28771](https://github.com/openai/codex/pull/28771)).

```bash
codex plugin marketplace add https://github.com/hhellbusch/zanshin-pi-extension.git
codex plugin list
codex plugin add zanshin@zanshin-kit
```

Local checkout:

```bash
codex plugin marketplace add /path/to/zanshin-pi-extension
codex plugin add zanshin@zanshin-kit
```

The Codex plugin does not load the ambient defaults. Paste [`kit/L0.md`](kit/L0.md) into `~/.codex/AGENTS.md` (every repo) or the consuming repo's `AGENTS.md`.

### Cursor

`.cursor-plugin/plugin.json` points at the same `./skills/`. Do not copy the skill tree.

Place this repo at `~/.cursor/plugins/local/zanshin` (or load it from Customize) and reload the window. Skills are discovered from `skills/*/SKILL.md`.

### Skill contract

- Invoked behavior lives in `skills/<name>/SKILL.md` (frontmatter `name` matches the directory).
- Shared rationale lives in `kit/` and is linked. Do not paste a second copy of a procedure into a skill.
- Lab journal: `skills/lab-journal/SKILL.md` is the trigger. The procedure is only `kit/LAB-JOURNAL.md`.
- A skill does not need a Pi slash command. `whats-next` and `lab-journal` are skills-only.

### Pi adapter

```bash
pi install git:https://github.com/hhellbusch/zanshin-pi-extension.git
pi install git:https://github.com/hhellbusch/zanshin-pi-extension.git#<40-char-sha>
```

Pin a commit when you can. The sections **Pi adapter — commands**, **Auto-behaviors**, and **Guard extensions** apply only after a Pi install. Claude Code has its own [guard section](#guards-in-claude-code).

---

## What's in the package

```
skills/                          ← canonical behavior (Codex, Cursor, Claude, Copilot, Pi)
kit/                             ← shared references (working style, lab journal, kihon, style)
CHANGELOG.md                     ← version history (Keep a Changelog)
.claude-plugin/plugin.json       ← Claude Code manifest (skills/ and hooks/ auto-discovered)
.claude-plugin/marketplace.json  ← Claude Code marketplace catalog (this repo is the plugin root)
hooks/                           ← Claude Code hooks: load kit/L0.md, run the guards
lib/                             ← guard rules, shared by the Claude Code hook and the Pi extensions
.codex-plugin/plugin.json        ← Codex manifest; skills path ./skills/
.cursor-plugin/plugin.json       ← Cursor manifest; same skills path
.agents/plugins/marketplace.json ← Codex marketplace catalog (this repo is the plugin root)
extensions/                      ← Pi adapter only
```

---

## Pi adapter — commands

Registered by `extensions/zanshin.ts`. Not required for Codex or Cursor.

| Command | What it does |
|---------|-------------|
| `/spar [target]` | Steel-man adversarial review — 3–7 arguments against the current approach or named target, each with type, strength, and why it matters |
| `/shoshin [target]` | Surface assumptions collaboratively — read `skills/shoshin/SKILL.md`, ask sharp questions before building |
| `/kaeshi [goal]` | Inversion — what guarantees failure? Read `skills/kaeshi/SKILL.md` |
| `/yomi [action]` | Second-order — and then what? Read `skills/yomi/SKILL.md` |
| `/craft [target]` | Apply engineering principles to code or design — read `skills/craft/SKILL.md` |
| `/domain-language [term]` | Audit an established term across surfaces — evidence only; read `skills/domain-language/SKILL.md` |
| `/kihon <domain>` | Basics / fixed forms — read `skills/kihon/SKILL.md` + `kit/kihon/` |
| `/unslop [target]` | Cut AI tells from a draft — read `skills/unslop/SKILL.md` |
| `/checkpoint [project]` | Append a handoff to `.planning/<project>/whats-next.md` (named project, else the only BRIEF; ask when several exist) — in flight, just completed, next step, key decision, `branch @ hash · recorded <ISO time>` |
| `/push <topic>` | Push a topic onto the session stack |
| `/pop` | Resolve current topic, return to parent |
| `/stack` | Show the current stack |

---

## Auto-behaviors

Registered by `extensions/zanshin.ts`. Fire without any command.

| Behavior | When | What happens |
|----------|------|-------------|
| **Session notify** | Session starts with an existing project (`BRIEF.md` or `.planning/<project>/whats-next.md`) | Notification: "existing project detected — run /shoshin" |
| **Bookkeeping counter** | After every 5 successful `write` or `edit` tool calls | Notification: "N changes since last checkpoint — run /checkpoint" |
| **Shutdown warning** | Session closes with uncommitted changes and no `.planning/<project>/whats-next.md` | Warning: work is in flight with no handoff |
| **Stack persistence** | Always | Stack state survives context resets and session restarts via `pi.appendEntry()` |

---

## Guards in Claude Code

The plugin runs four of the guards below before every `Bash` call (and every shell command the Monitor tool starts), in subagents too. The rules are the same code that Pi runs, in `lib/`. One table of commands, `scripts/guard-cases.mjs`, is tested through both, so the two cannot drift apart.

| Guard | Claude Code does | On |
|---|---|---|
| `risky-ops-guard` | asks | recursive `rm`, `find -delete`, `chmod -R` or world-writable, `shred`, `dd` to a device, `mkfs`, `truncate -s 0` |
| `process-guard` | asks | `pkill`, `killall`, `fuser -k`, `kill` (not `kill $!`, `kill %1`, `kill -0`) |
| `git-force-push-guard` | asks | `--force`, `-f`, `--force-with-lease`, `+refspec`, `--mirror` (not with `--dry-run`) |
| `secrets-guard` | denies | `git commit` when what it would commit holds credentials; the message names the file and the fix. Asks when it cannot tell which files the command adds (`git add "$F"`) |

Everyday commands that will ask: `rm -rf node_modules`, `rm -rf build && npm run build`, `find . -name '*.pyc' -delete`, `trap 'rm -rf "$tmp"' EXIT`, `kill 12345`, `git push --force-with-lease` after a rebase. A lone `rm -rf /tmp/some/path`, with or without `2>/dev/null`, does not.

**The hook never answers "allow".** It asks, denies, or stays silent, and silence leaves your own [permission rules](https://code.claude.com/docs/en/permissions) in charge. It cannot approve anything you have not approved. An allow rule such as `Bash` does not switch it off either.

**When nobody can answer:**

| Where | What an "ask" does |
|---|---|
| Interactive session, auto mode included | shows the permission prompt |
| Subagent, foreground or background | the prompt appears in your main session and names the subagent |
| `claude -p`, `dontAsk` mode | the call is refused and Claude reads the reason, which tells it to report the step and not work around it. This is also true with `--dangerously-skip-permissions`. A run with a `--permission-prompt-tool` or an SDK callback asks that instead |

So an unattended job that must delete a build directory needs a plain `rm -rf /tmp/...` path, or a run without this plugin. `claude --bare` runs no hooks at all.

**When the hook itself fails,** work goes on and you are told:

| Failure | Result |
|---|---|
| node missing, or older than 22.18 | A warning to you and to Claude at session start. After that the commands are not checked |
| The guard crashes | It asks about any command that mentions a guarded operation. For the rest, a message says the command was not checked |
| Unreadable hook input | No decision, and a message |
| `git` cannot show what a commit holds, or takes longer than 6 s | It asks |
| The hook takes longer than 10 s | Claude Code goes on without it and says that the hook did not answer in time |

It does not block on failure (`onFailure: "block"`), because a broken guard would then stop every command.

**What it does not catch.** It is a seat belt against mistakes, not a sandbox. It reads the command line and nothing else. Use [sandboxing](https://code.claude.com/docs/en/sandboxing) for enforcement. These run without a question:

- **Commands it cannot see:** script files, `make` targets, `npm run` scripts, shell and git aliases, `python -c` and other interpreters, `curl ... | sh`, `ssh host '...'`, `docker exec`, `kubectl exec`, and wrappers it does not know, such as `watch` or `parallel`.
- **Names built at run time:** `$CMD -rf x`, or `eval` of a variable.
- **Other ways to lose work:** `rm file`, `mv` or `>` over a file, `git reset --hard`, `git clean -fd`, `git checkout .`, `git push --delete`.
- **Credentials:** a file that the same command writes before it commits it, a new repository made by the same command, a commit made by a script or through `--git-dir`, formats that are not in the pattern list, a secret in the commit message, a new file whose name is not valid UTF-8, and paths relative to a directory only the shell can work out (`cd "$(...)" && git add x && git commit`).
- **Anything, when node itself aborts,** for example out of memory. Claude Code then goes on without the hook.

**Differences from Pi:** no local-model judge, no notice for each scratch delete it lets through, and no `pi-uninstall-guard` or link checks. The secrets message leaves out the matching line, so the credential is not copied into the transcript.

**Cost:** about 0.1 s for each Bash call, half of it node starting. There is no build step: node loads the TypeScript in `lib/` directly ([type stripping](https://nodejs.org/api/typescript.html), on by default since 22.18).

The hook contract is Claude Code's [PreToolUse decision control](https://code.claude.com/docs/en/hooks#pretooluse-decision-control).

---

## Guard extensions

These are the Pi versions. Nine guard extensions run automatically — no command needed. They intercept tool calls at the right moment and either notify, confirm, or hard-block. The table below shows the full picture; details follow.

### At-a-glance

| Extension | Fires on | Mode | What it catches |
|-----------|----------|------|----------------|
| `write-quality-guard` | `write` tool call | Notify | Missing AI footer in `docs/*.md`; missing `set -euo pipefail` in `.sh` files |
| `dirty-repo-guard` | Session switch / fork / clone | Confirm | Uncommitted changes before context reset |
| `risky-ops-guard` | `bash` tool call | Confirm (scratch `rm -rf` allowed) | `rm -rf`, `find -delete`, `chmod -R`, `shred`, `dd of=/dev/`, `mkfs`, `truncate -s 0` |
| `process-guard` | `bash` tool call | Confirm (`kill` of pi's own descendants allowed) | `pkill`, `killall`, `fuser -k`, `kill` with any signal (not `kill $!`, `kill %1`, `kill -0`, or a plain `kill PID...` whose every PID descends from pi) |
| `git-force-push-guard` | `bash` tool call | Confirm | `git push --force` / `-f` / `--force-with-lease` / `+refspec` / `--mirror`; main, master, develop, release labelled protected |
| `pi-uninstall-guard` | `bash` tool call | **Hard block** | `pi remove` / `pi uninstall` anywhere in the command |
| `secrets-guard` | `bash` tool call — `git commit` | **Hard block** | Passwords, API keys, private keys, PATs, AWS key IDs, `sk-` API keys (OpenAI, Anthropic, LiteLLM), Slack tokens in what the commit would hold |
| `url-commit-guard` | `bash` tool call — `git commit` | Confirm | Broken external URLs (`https://`) in new markdown lines |
| `relative-link-guard` | `bash` tool call — `git commit` | Confirm | Broken relative links in new markdown lines |

**Modes:**
- **Notify** — shows a warning; write proceeds regardless
- **Confirm** — shows a dialog; user or model chooses to proceed or cancel
- **Hard block** — cancels the action immediately; no confirm option

---

### `write-quality-guard`

Fires immediately when a file is written — before it hits disk. Catches quality gaps at creation time rather than accumulating them for batch review at commit.

**AI disclosure footer** — every new file under `docs/` (excluding `README.md`) should include the standard footer linking to `AI-DISCLOSURE.md`. If the written content doesn't contain a reference to `AI-DISCLOSURE.md`, the guard notifies with the standard footer text to add.

**Shell strict mode** — every `.sh` or `.bash` file should include `set -euo pipefail`. If the written content doesn't contain a `set -e` variant, the guard notifies with the fix.

Both checks are notifications only — the write proceeds. The model can fix the issue in the next turn.

---

### `dirty-repo-guard`

Fires before any session context switch: `/new`, `/resume`, `/fork`, `/clone`. Uncommitted changes are invisible to a fresh session — this guard ensures work is committed before the context resets.

If there are uncommitted changes, the guard prompts:
- **Yes, proceed anyway** — allows the switch
- **No, commit first** — cancels; model commits, then switches
- **No, stash first** — runs `git stash push -m dirty-repo-guard` and proceeds

Escape cancels. In non-interactive mode, cancels by default.

---

### `risky-ops-guard`

Fires on `bash` commands that run destructive filesystem operations. Prompts for explicit confirmation before proceeding. Commands are parsed, so `git rm -r --cached`, `grep "rm -rf"`, and heredoc text do not trigger it; `sudo`, `xargs`, `find -exec`, `trap`, function bodies, `bash -c` and `echo ... | sh` are followed. When a quote or parenthesis never closes, the guard reads the line word by word and asks if any part looks risky. Covered patterns:

- `rm -rf` / `rm -r` / `rm --recursive`
- `find ... -delete`
- `chmod -R` (recursive permission change)
- `chmod` with world-writable permissions (`777`, `a+w`, `o=rw`; plain `+w` follows the umask and passes)
- `shred` (secure erase)
- `dd of=/dev/...` (writing to a block device)
- `mkfs` (filesystem formatting)
- `truncate -s 0` (zero out a file)

Single-file `rm <file>` is intentionally not covered — low blast radius.

A flagged command goes through tiers, first match wins:

Auto-allow only for a single plain `rm` of literal paths. Both allows read the raw command line, not the shell parser, so a quoting or wrapper edge case the parser gets wrong cannot turn a prompt into an allow. The parser still decides whether to ask, never whether to allow.

0. **Scratch allow, no prompt.** The whole line (trimmed) must be one `rm` with known flags (`-r -R -f -v -d`, `--recursive`, `--force`, `--verbose`, `--dir`, `--one-file-system`, `--preserve-root`), an optional `--`, and absolute paths of only `A-Za-z0-9._@+/-` with no `..`. One `2>/dev/null` at the end is ignored. Every path must then lie strictly inside `/tmp`, `/var/tmp` or `$TMPDIR` after `realpath` (not `$XDG_RUNTIME_DIR`: live sockets; not a `$TMPDIR` inside the home directory; not a scratch root itself; not top-level system entries like `.X11-unix`, `systemd-private-*`, `tmux-*`, `ssh-*`; symlinks out of scratch still prompt). Anything else prompts: `&&`, `;`, `|`, newlines, quotes (`rm -rf "/tmp/x"`), `$`, backticks, backslashes, globs, `~`, spaces in paths, relative paths, `sudo`, `env`, `bash -c`, `xargs`. A one-line notice shows each auto-allow.
1. **Never auto-allowed:** `mkfs`, `dd of=/dev/*`, `shred`, `chmod`, `truncate -s 0`, anything under `sudo`/`doas`/`su`. None is a plain `rm`, so no tier allows them and the judge never sees them.
2. **Local-model judge, off by default.** With `ZANSHIN_GUARD_JUDGE=local`, a local llama-server (`127.0.0.1:8080`, model `qwen4-35b-a3b`) rules on the rest with a 4 s timeout (plus up to 1.5 s reading `git status`). It is only asked about the same plain `rm` line, where paths may also be relative (same characters, no `..`, not starting with `-`). Every target must resolve strictly inside the working directory (not the directory itself), no path component of a target or of the working directory may be `.git`, and the working directory must not be `/`, home or an ancestor of home. `env -C`, `cd`, `sudo`, quoting and multi-command lines never reach it. The judge can only turn a prompt into an allow; a deterministic check enforces that scope whatever the model says. Any error, timeout or unparsable reply prompts. Decisions are appended to `~/.local/state/zanshin/guard-ledger.jsonl`. Tune it with `~/bin/llm-batch node --experimental-strip-types scripts/guard-judge-eval.ts` (cases in `scripts/guard-judge-cases.jsonl`). `ZANSHIN_GUARD_JUDGE_URL`/`_MODEL` override the endpoint.
3. **Prompt.** Every guard dialog reports the pane to [herdr](https://herdr.dev) as blocked while it is open and as working again after (only with `HERDR_ENV=1` and `HERDR_PANE_ID`). By default this goes over pi's `herdr:blocked` event, which herdr's own pi integration listens on; `ZANSHIN_HERDR_REPORT=cli` runs `herdr pane report-agent` instead, `off` disables it.

---

### `process-guard`

Fires on `bash` commands that terminate processes. Prompts for confirmation before proceeding. Covered: `pkill`, `killall`, `fuser -k`, and `kill` with any signal, including `lsof ... | xargs kill` pipelines. Not prompted: `kill $!` and job specs such as `kill %1` (processes the agent's shell started), `kill -0` (liveness probe), and commit messages or grep patterns that only mention these commands.

**Own PIDs run unasked.** A line that is one plain `kill [signal] [--] PID...` runs without a prompt when every PID is a descendant of the pi process, checked at the moment of the tool call by walking each PID's parent chain in `/proc/<pid>/stat` up to pi. Like the scratch `rm` allow, this reads the raw line (trimmed of surrounding spaces, tabs and newlines), not the shell parser: only `kill`, an optional signal (`-9`, `-KILL`, `-SIGTERM`, `-s TERM`, `-n 9`), an optional `--`, and positive decimal PIDs. A one-line notice shows each such allow. Still prompted: `pkill`, `killall`, `fuser -k`; process groups (`kill 0`, `kill -- -1`, `kill -- -PGID`); pi itself; a PID that does not exist or is not a descendant; a list with any such PID; `kill $(pgrep ...)`, `xargs kill`, `kill $PID`, quotes, `sudo`, `/bin/kill`, and any line with a second command (`kill 123 && echo done`). Pi runs each bash call in a fresh shell, so a job started with `&` in an earlier call is reparented to init or a subreaper when that shell exits and is no longer a descendant: killing it prompts. Without `/proc` (not Linux) every kill prompts.

PID reuse: a PID that exited and went to another process before the call is judged as that process. During the walk each parent must have started no later than its child, so a recycled parent PID cannot link a foreign process to pi. The gap left between the check and the kill is the time pi takes to start the shell (longer only if a later extension's `tool_call` handler holds the call open); Linux would have to hand out every PID up to `pid_max` (4194304 by default on 64-bit) and wrap around in that gap for a foreign process to take the target's PID.

---

### `git-force-push-guard`

Fires on `bash` commands that force-push: `--force`, `-f` (also in clusters such as `-uf`), `--force-with-lease`, a `+refspec`, or `--mirror`. A `--dry-run` passes. Force-pushes rewrite history that other sessions and harvest cycles depend on — they break the repo as the truth anchor.

If the push targets a protected branch (main, master, develop, release), the guard shows the command and prompts for confirmation. Force-pushes to unprotected branches are also flagged but with lower severity.

---

### `secrets-guard`

Fires on every `git commit`. Scans what the commit would hold for credential patterns: the staged diff, the files `git commit -a` or `git commit <path>` takes from the working tree, and the files an earlier `git add` in the same command names (new files included). Hard blocks — no confirm dialog — if any are found. If git cannot show the content, it asks. Credentials in git history are permanent problems.

Patterns checked (all on new `+` diff lines only):

| Pattern | Label |
|---------|-------|
| `password: <value>` / `password=<value>` | password |
| `api_key: <value>` | API key |
| `secret_key: <value>` / `secret_access: <value>` | secret key |
| `access_token: <value>` | access token |
| `-----BEGIN RSA/EC/OPENSSH PRIVATE KEY-----` | private key (PEM) |
| `ghp_[36 chars]` | GitHub personal access token |
| `sk-...`, `sk-proj-...`, `sk-ant-...` (20+ chars) | API key (OpenAI, Anthropic, LiteLLM) |
| `xoxb-...-...` | Slack bot token |
| `AKIA[20 chars]` | AWS access key ID |

False positives (example values, placeholder strings) can be cleared with an obviously fake value (`your-password-here`). Comments do not clear a hit.

The guard runs before the command does, so a file that the same command first writes and then commits is not scanned. Commit in a separate step when it matters. A path only the shell can expand (`git add "$F"`) makes it scan the whole working tree. A hit there asks instead of blocking, because the file may not be part of the commit. The same goes for brace expansion, a loop variable and `xargs git add`.

With an encrypting filter such as git-crypt, `git commit -am` and `git add X && git commit` are blocked over text that would be committed encrypted. Run `git add` as its own command, then commit: the scan then sees the encrypted content.

The scan does not run anything the repository configures: no filters, external diffs, textconv, fsmonitor or hooks, and no fetching of missing objects.

---

### `url-commit-guard`

Fires on every `git commit`. Extracts external URLs (`https://`) from new lines in staged `.md` files and fetches each via `curl` to verify it resolves. Runs through the system proxy automatically.

Results:

| Status | Meaning | Behavior |
|--------|---------|----------|
| ✅ HTTP 200–399 | Verified | Silent pass |
| ❌ HTTP 404 / 410 | Broken link | Confirm dialog; hard block in non-interactive mode |
| ⚠️ HTTP 000 / curl error | Unverifiable (proxy block, no egress, timeout) | Warning only — limited egress is expected in container environments |
| ⚠️ HTTP 403 / 5xx | Ambiguous | Warning only |

Motivation: LLMs generate plausible-looking URLs that don't exist. Fluent prose is not evidence the link is real.

---

### `relative-link-guard`

Fires on every `git commit`. Extracts relative markdown links from new lines in staged `.md` files, resolves each against the file's directory and the repo root, and checks whether the target exists on disk.

Resolves:
- `[text](path/to/file.md)` — implicit relative
- `[text](./path/to/file.md)` — explicit relative
- `[text](../path/to/file.md)` — parent traversal
- `[text](file.md#section)` — fragment stripped, file checked

Does not check:
- `[text](https://example.com)` — external (handled by `url-commit-guard`)
- `[text](#section)` — fragment-only, no file target
- `[text](mailto:...)` — email

Results are shown as `[file] → raw-link` with the resolved path for easy diagnosis. Broken links trigger a confirm dialog (not a hard block — the target may be created in a subsequent step). Non-interactive mode hard-blocks.

---

## The pre-commit pipeline

When the model runs `git commit`, five guards fire in extension load order:

```
git commit
  │
  ├── secrets-guard                   → hard block if credentials found
  ├── url-commit-guard                → confirm if external URLs are broken (404)
  ├── relative-link-guard             → confirm if relative paths don't resolve
  └── [commit proceeds if all pass]
```

This pipeline runs automatically on every commit without any command. The model handles remediation when blocked — it reads the block reason, takes the required action (run `/review`, fix a link, remove a credential), and retries.

---

## Kit

Portable markdown files that ship under `kit/`. Any AI tool can read these directly — no Pi required.

| File | Purpose |
|------|---------|
| [`WORKING-STYLE.md`](kit/WORKING-STYLE.md) | Full reference: rationale, examples, edge cases, extension behavior |
| [`STYLE.md`](kit/STYLE.md) | Writing defaults: voice, structure, docs, cross-linking |
| [`STYLE.template.md`](kit/STYLE.template.md) | Blank template with `[DEFINE]` placeholders for project-owned style guides |
| [`AI-DISCLOSURE.md`](kit/AI-DISCLOSURE.md) | Review status conventions: how to interpret AI-assisted content, validation types, standard footer text |
| [`ENGINEERING-PRINCIPLES.md`](kit/ENGINEERING-PRINCIPLES.md) | Craft lenses (DRY, KISS, SRP, YAGNI, CoC, orchestration vs program) |
| [`LAB-JOURNAL.md`](kit/LAB-JOURNAL.md) | Lab journal form — not a checkpoint, ADR, or troubleshooting guide |
| [`DESIGN-PHILOSOPHY.md`](kit/DESIGN-PHILOSOPHY.md) | Stance map — CoC, omakase, Unix/CI2/Laravel borrowings |
| [`AGILE-ARTIFACT-DISCIPLINE.md`](kit/AGILE-ARTIFACT-DISCIPLINE.md) | JBGE, TAGRI, travel light |
| [`MARTIAL-VOCABULARY.md`](kit/MARTIAL-VOCABULARY.md) | Dojo vocabulary map (active + seeds); spar ≈ kumite gloss only — no rename |
| [`kihon/`](kit/kihon/) | Basics — pitfall/signal domains (`/kihon`; see `kit/kihon/README.md`) |
| [`evals/`](kit/evals/) | Surface checks vs LLM evals; manual use-test cards |

**How behavior loads:** Plugin / skills install for invoked depth. Ambient posture in the consumer's `AGENTS.md` (or Pi L0). No separate paste-prompt file — that model is retired in favor of plugins + skills.

---

## Skills

11 skills under `skills/` following the [AgentSkills standard](https://agentskills.io/specification). Discovered by Codex, Cursor, Claude Code, Copilot CLI, and Pi.

| Skill | Job |
|-------|-----|
| `shoshin` | Reset framing — surface load-bearing assumptions before building |
| `kaeshi` | Inversion (返し) — what guarantees failure? |
| `yomi` | Second-order (読み) — and then what? |
| `spar` | Steel-man adversarial review |
| `craft` | Engineering principles on code or design (KISS, SRP, DRY, YAGNI, CoC, orchestration vs program, JBGE) |
| `domain-language` | Term audit — cite surfaces; do not redefine |
| `kihon` | Basics / fixed forms — shell, secrets, git, k8s, testing, lint, thin verticals |
| `unslop` | Cut AI tells from a draft |
| `checkpoint` | Mid-session crash-recovery snapshot |
| `whats-next` | Full session handoff for a fresh context |
| `lab-journal` | Trigger only — procedure is `kit/LAB-JOURNAL.md` |

### Companion skills (not bundled)

Design interrogation (`/grill-me`, `/grill-with-docs`) lives upstream in [Matt Pocock's skills](https://github.com/mattpocock/skills) — install that pack separately rather than forking into this kit:

```bash
# Claude Code (full plugin, auto-updates)
claude plugins install mattpocock-skills

# Or pick skills across agents (e.g. grill-me + grilling only)
npx skills@latest add mattpocock/skills
```

### Removed from this kit

Older TÂCHES-imported packs (`research-*`, twelve `consider-*` stubs, `ask-me-questions`, `debug` stub, `improve-skill`) and a vendored `grill-me` were removed — discovery noise, Claude-only tool coupling, or upstream ownership. Git history retains them if needed. Later spar complements: `kaeshi` (inversion) and `yomi` (second-order) — not a TÂCHES re-import.

---

## Using in other tools

### Copilot CLI

```bash
# Add skills (one-time per machine or project)
/skills add <path-to-zanshin-pi-extension>/skills/
```

Paste [`kit/L0.md`](kit/L0.md) into `~/.copilot/copilot-instructions.md` or the project's `AGENTS.md`. The guards run only in Pi and Claude Code.

### Cursor / Claude Code

Both installs are at the top of this file. Claude Code has [its own guards](#guards-in-claude-code); Cursor has none.

---

## Using as a git submodule

```bash
git submodule add https://github.com/hhellbusch/zanshin-pi-extension.git submodules/zanshin-pi-extension
git submodule update --init --recursive
```

After cloning the parent repo:

```bash
git submodule update --init --recursive
```

---

## License

MIT

### ASCII-safe source files

All  files in  and  are ASCII-only. The edit tool matches bytes exactly — multi-byte UTF-8 in comments causes match failures. See .
