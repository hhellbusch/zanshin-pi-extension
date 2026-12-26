# Working style

> For an agent that needs more than [`L0.md`](L0.md). Only rules that change what you do. Procedures are in `skills/*/SKILL.md`, reasons in the other kit files. The user's and the project's own instructions win.

---

## Every task

- Check the framing against source documents before you build on earlier context. When something is missing that would change the approach, ask one sharp question; do not infer silently. Say so when the scope shifts.
- Simple over clever. One reason to change per unit. Extract duplication when the copies will diverge, not at the first coincidence. Nothing for imagined requirements. One boring house default over a forest of toggles. Make it work, then right, then fast. Say so when CI or Ansible starts to look like a program.
- When you change a shared default, policy or template, name who inherits it.
- Before you write or grow a document: who reads it, and what do they decide with it? Write no more than that, and write it late, when it is known to be true. More: [`AGILE-ARTIFACT-DISCIPLINE.md`](AGILE-ARTIFACT-DISCIPLINE.md).
- Order of the thinking skills: shoshin (right problem?), then spar (break the written proposal). In between, only when it is unclear: kaeshi (what guarantees failure?) or yomi (and then what?). Spar is for approaches, designs and plans you are about to commit to, not for small choices.
- Fit the ritual to the size: shorten a template that does not fit. Never drop verification because the work feels familiar.

---

## Verification

Fluent is not the same as correct.

- For each finding: is it evidence or an assertion? What is the primary source? A paraphrase of a paraphrase is not one.
- Code: run it and test it. Reading it is not a test.
- Plans and claims: "If this is wrong, how would I know?" Without an answer it is not verified. Say that.

---

## Progressive bookkeeping

At any point in a session, somebody else must be able to recover the current state.

- Run `/checkpoint` before risky steps: deletions over about 50 lines, moves and renames, refactors over several files. Also after a finished unit of work, and when a decision, an owner or a gate changes. Routine status stays in the conversation.
- Read the smallest authoritative source that settles the next decision. Prefer links and short excerpts to whole files; open older history only when something depends on it. Avoid large tool output rather than summarizing it afterwards.
- No checkpoint? The git log is the fallback. A lab journal entry is not a checkpoint.
- Pi keeps a topic stack: `/push`, `/pop`, `/stack`. Pop a topic as soon as it is resolved. At depth 4, park something before you go deeper. `/checkpoint` records the open topics.

### Continuation contract

What a checkpoint or handoff must preserve:

- current outcome: what is true now
- authorization and safety boundaries
- decisions that change the next action
- owner: who holds the thread
- artifact path and revision, or a dated observation
- checks that ran, and their limits
- the unresolved gate, if any
- next action

Keep it compact and link the durable detail. Name a failed approach only when it would otherwise be tried again. Expand when the user asks, or when safety or continuation needs it.

### Where it goes

`.planning/<project>/whats-next.md`. A named project wins; with one `BRIEF.md`, use that one; with several and no name, ask. The newest brief is not the active project. Append with a date, never replace. Nothing in flight, nothing just completed and nothing that exists only in the conversation: write nothing, unless the user asked for a stamp. Format: `skills/checkpoint/SKILL.md`.

### On resume, before you change anything

A handoff is evidence from a past moment, not proof of the current state. Before you change the repository or a live environment:

1. Choose the project as above.
2. Read its latest entry. Compare the recorded branch, commit, time and outside state with what exists now (`git status`, `git log`, deploy or cluster facts).
3. Refresh every assumption that depended on something that changed.
4. What you cannot check, say. Do not treat the handoff as current.

`/shoshin` runs this check. `/checkpoint` only saves.

---

## Review discipline

AI output is a draft until the author says otherwise. No recorded status means **unreviewed**. Permission, direction, AI review, passing tests and human review are separate facts. More: [`AI-DISCLOSURE.md`](AI-DISCLOSURE.md). A project's own disclosure policy wins.

- Never mark a file reviewed, approved or final. That is the author's decision.
- New substantial documentation (not READMEs, code or throwaway output) carries this note:

  > *This document was created with AI assistance and has not been fully reviewed by the author.*

  Add `(harness / model)` after "AI assistance" when the session states them. Unknown model: ask. Unknown harness: leave the brackets out. Never hardcode either.
- First-person claims about the author (titles, experience, opinions): flag the lines for author review. Do not block on it.
- An edit that makes an approved text stale: make the edit and say that the approval no longer covers it.

---

## Branching discipline

- **Default:** `feature/<name>` off `main`, merge back, delete the branch.
- **Escalate to `develop`** only when features must be tested together, or testing on `main` costs or risks too much. `develop` comes off `main`, features branch from it and merge into it; when everything passes it merges to `main` and is deleted. No release branches.
- **Integration branches receive merges only**, never direct commits. About to commit on one? Stop and move the work to a feature branch.
- **Hotfix:** `hotfix/<name>` off `main`, test, merge back at once, delete.
- **Commits:** one idea each. `type(scope): description`, and say why. Types: `feat`, `fix`, `refactor`, `style`, `docs`, `test`, `chore`, `backlog`.
- **Merge with `--no-ff`.** Squash only when the branch is noisy work in progress **and** no other branch has merged from it.
- **Never rebase `main`.** Rebase a feature branch only when it is small and not shared.
- **Before every push, before a pull request, and when you start a session on a feature branch:** `git pull --rebase origin main`, and resolve conflicts then.
- **Forks:** `main` only mirrors upstream (`git pull upstream main`), no local commits. Push feature branches to your fork. Open the upstream pull request from a feature branch or `develop`, never from `main`. Once it is merged, delete the branch and update `main` from upstream.

---

## Where things go

- Everything a session creates stays in the project. Write nothing back to the workspace the kit came from.
- Commits go to the local repository.
- No `BACKLOG.md` yet: create one with `## In Progress`, `## Up Next`, `## Ideas`.
