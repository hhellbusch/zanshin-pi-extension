---
name: checkpoint
description: >-
  Use when the user says /checkpoint, "checkpoint", "save where we are", "save state", "I have to stop", "before I lose this", "write a handoff", "whats-next", "so a fresh session can pick this up", ends a session that continues cold, or before a risky step.
argument-hint: "[handoff] [project]"
---

# Checkpoint — save state, or hand off

<objective>
Append one dated entry to the project's `whats-next.md`, so that a session with no memory of this one can continue. Two depths, one file, one format:

| Depth | When | What to write |
|---|---|---|
| **Quick save** (default) | Mid-session: before a risky step (`git mv`, a large refactor, anything that can fail half-way), after a finished unit of work, after 3–5 commits, before a context-heavy task | The entry in step 4 |
| **Handoff** | `/checkpoint handoff`, "write a handoff", "whats-next", or the session ends and the next one starts cold | The entry, plus the sections in step 5 |

Not clear which one? Quick save if this session goes on, handoff if it ends.

Continuation over completeness. A reader should be oriented within 60 seconds. Link durable detail (commits, files, ADRs, PRs) instead of pasting it; write more only when the user asks or when safety needs it. What an entry must preserve: `kit/WORKING-STYLE.md` → Progressive bookkeeping → Continuation contract. A quick save borrows a line from step 5 when it matters, such as a boundary or a blocker.

This skill **saves**. Comparing an old entry with the repo before you build on it is `/shoshin` (step “Resume revalidation”).
</objective>

<process>

### Step 1: Look

- `git status --short`, `git log --oneline -5`, `git branch --show-current`, `git rev-parse --short HEAD`
- The latest entry in the existing `whats-next.md`, if there is one
- Harness and model, as your session states them. Never guess: leave out what you cannot tell

From that and the conversation: what is in flight, what was just completed, what comes next, and which decision would be argued again by someone who does not know it was settled.

### Step 2: Choose the project

Write to `.planning/<project>/whats-next.md`; create the directory if needed. Same rule as `/shoshin`:

- A named project wins, even when another `BRIEF.md` is newer.
- One brief: use it.
- Several briefs and no name: ask, and do not write. Never pick the newest brief.

**Append.** Never overwrite or shorten existing entries. Readers use the latest one.

### Step 3: Is there anything to save?

What was decided or found out only in this conversation counts, even when no file changed.

- **Nothing in flight, nothing just completed, nothing that exists only here:** say "No active work — clean state" and **do not write**, unless the user asked to stamp the file.
- **The same for a handoff:** say that everything is already in the repo and that no handoff is needed. If the project's `whats-next.md` is stale, ask whether to delete it, and say that its older entries go too.

### Step 4: Write the entry

The title says `Handoff` instead of `Checkpoint` for a handoff.

```markdown
# Checkpoint — [YYYY-MM-DD HH:MM]

**Session:** [harness / model; omit if you cannot tell]

**In progress:** [One sentence: what is mid-flight — or "Nothing in flight"]

**Just completed:** [1–3 bullets]

**Next step:** [One sentence, with exact paths or URLs when known; say that it has not started]

**Key decision:** [What would be re-litigated without knowing it was settled — or "None"]

**Git state:** `[branch @ short-hash] · recorded [YYYY-MM-DDTHH:MM:SSZ]` — [last commit subject]

**Uncommitted work:** [None / what is staged or modified]

**Open threads:** (only if more than one)
- `[bottom]` Parent topic — status
  - `[open]` Subtopic — what's waiting
```

Branch, hash and UTC time are always required: a later session compares them before it changes anything. Look at the topic stack and the conversation for open threads.

No time for the full entry? Append one line: `> [UTC time] · [branch @ hash] — [what is happening / what is next]`. A fallback, not the default.

### Step 5: Handoff only — what a cold reader lacks

First ask yourself: what exists only in this conversation? What would a fresh session have to ask for again? Then add to the same entry, leaving out what is empty. A handoff ends this session, not the work: do not call the task finished.

```markdown
**Original task:** [the request and its exact scope, one short paragraph]

**Outcome now:** [each deliverable: committed, draft, deployed]

**Boundaries:** [what is authorized and what is not, safety limits, constraints]

**Other decisions:** [the rest that bind, each with its reason]

**Checked:** [what was verified and how — and what those checks do not prove]

**Evidence:** [paths with revisions, commits, dated observations: links, not pasted text]

**Open question or blocker:** [the pending decision, and who makes it]

**Do not retry:** [approaches that failed and would otherwise be tried again; not what git or the docs already show]

**Assumptions to question:** [framing chosen this session, things taken as given, scope that shifted]

**Outside the repo:** [cluster, environment or deploy state, with the time]

**Owner:** [who holds the thread; by default the user]
```

### Step 6: Confirm

```
Saved to .planning/<project>/whats-next.md
In progress: [brief]
Next step: [brief]
Git state: [branch @ short-hash] · recorded [YYYY-MM-DDTHH:MM:SSZ]
```

Do **not** commit the file. The user commits it with their next commit, or leaves it uncommitted.

### Step 7: Offer a spar, when it would pay

Save first, then ask. Offer once, when **two or more** of these hold:

- an essay, proposal, brief or plan was drafted or largely rewritten
- a choice with real trade-offs was made
- the work is about to be shared, published or submitted
- nobody pushed back or looked at an alternative
- the work rests on a claim that was not verified
- the task grew beyond the request
- the conclusion would have surprised you at the start

> "Spar conditions: [which]. Want me to run `/spar` on [the document, claim or decision] before you close?"

Never start it yourself. Purely mechanical session: skip this step.

</process>
