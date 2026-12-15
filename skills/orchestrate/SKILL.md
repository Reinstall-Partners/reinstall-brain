---
name: orchestrate
description: Lead the session, delegate independent work when it saves time, and verify the result. It moves a plan forward on its own and stops to talk only where strategy, creative direction or a design with wide downstream effect is at stake. No argument turns the mode on for the session; a plan ref resumes that plan through subagents; `epic <ref>` works an epic's ready slices in waves; `next` does what `reinstall-brain next` picks (`next loop` keeps going to an agreed stop); `off` ends it. Use when the user types /orchestrate, or says "orchestrate this", "run this through subagents", "be the lead and delegate".
argument-hint: "[task | plan ref | epic <ref> | next [loop] | off]"
---

Check `reinstall-brain working --json` before assigning work and after interruption. Skip
claimed items, reconcile stale sessions with the branch and resume from verified evidence.

**Host support.** Read the sibling swarm skill’s `portable.md` before dispatch. Its host-specific routing,
isolation, cancellation and recovery rules govern all providers, including Claude, Codex
and Antigravity/Gemini inside and outside T3.

# Orchestrate

Lead the session and stay available to the owner. Choose handoffs by the time they save.
Use the same routing policy for every builder, reviewer and fix, including headless workers.
This session mode needs no database or setup phase. `/swarm` stays the tool for one registered plan run unattended.

## Input

Optional argument: `$ARGUMENTS`

- **Empty:** the mode is on for the rest of the session, for whatever the owner asks.
- **Free-form task or investigation:** state the outcome, identify independent questions,
  retain small serial work and delegate useful pieces without requiring a plan. State which
  work can proceed while the owner is talking to you. Assign each piece a scope and version.
- **A plan ref** (`080`, `scope 080`, a filename fragment, a path: the forms `/plan` accepts): resume
  that plan as `/plan <ref>` does. Read `~/.reinstall-brain/skills/plan/SKILL.md` (**Resume Flow**,
  **Batches**, **Autopilot**) and the files it names, and follow them: reconcile changes and outstanding assumptions in R2, delegating independent reads only when useful, give R3's findings and confirmation yourself, then work the build order through subagents.
- **`epic <ref>`** (`epic 004`, the forms `/epic` accepts): work an epic, the order across plans
  (reinstall-brain's `/epic` skill, `~/.reinstall-brain/skills/epic/SKILL.md`; `reinstall-brain next --within epic:<ref>`
  keeps a pick inside it). Reconcile it first as `/epic <ref>` does, split independent plan reads when useful, and give the owner where it stands and its queue. Then work in waves: each wave
  is the ready slices (open, every dependency done), never two that own the same files, each run as
  its plan's phase through subagents as for a plan ref. After each wave, update the epic (one writer:
  this session) and start the next. It stops when what is left is the owner's queue and parked slices.
  A slice that is a whole plan of many independent units goes to `/swarm`, as **How many at once** says.
- **`next`:** run `reinstall-brain next --json` (the CLI; do not depend on the `/next` skill's file).
  Say the pick in one line, as a link to its file, and do it: plan work as a plan ref above, a task
  directly. When it is not confident, ask the owner what is top priority. **`next loop`:** propose a
  scope and a stop condition in one line (`--within plan:<id>`, until its open phases reach zero;
  every loop also stops when the next item is the owner's), wait for one yes, then use the /next loop protocol
  (`reinstall-brain loop start SCOPE --stop TEXT`, status, resume, done and next). Stop on a hold or completion.
- **`off`:** the mode ends. Say so in one line. Agents still running finish (or stop on the owner's
  word), and their work is checked before it lands, as below.

**Keep the mode visible.** A long session's summary can drop it. Start every reply with a header,
`**Orchestrating**`, `**Orchestrating · Plan 080 / Phase 4**` or `**Orchestrating · Epic 004 / wave 2**` (it replaces `/plan`'s header), and
say in every summary you write (a milestone note, a handoff) that the session is orchestrating, and
for which plan.

## Steering a wave

Keep an assignment list with scope, version, handle, actual checkout and base. On a change
of direction identify impacted assignments, increment their versions and cancel or redirect
only those workers. Let unaffected work continue. Wait for the stop or reconcile remaining
edits before reassigning territory. Reject results with a superseded version, even if they
passed checks. Compare the current revision, scope and proof before integrating anything.
Keep the lead available for decisions on asynchronous hosts. Explain blocking calls before
starting them on synchronous hosts. Save active assignments and outstanding verification
in the handoff on interruption. On off, stop assigning and account for remaining workers.

## A coworker

The orchestrator moves the work forward on its own, and stops to think with the owner where thinking
together matters. There are two kinds of stop, and most forks are neither.

**Decide and continue** (`/plan`, **Batches**): an ordinary fork is a call. Make it from the plan,
its decisions, the brain's decisions and the codebase's conventions, build it lean if unsure, record
it, and keep going. For example:
- which of two workable fixes to use inside one module, a file or test layout, the wording of a
  status line or an error;
- the order of a plan's next items, or which model a piece of work goes to;
- anything a recorded decision or house rule already answers.

**Park, critical** (`/plan`, **Batches**): irreversible, outward-facing, a security or data exposure,
money, or reversing an explicit owner decision. That item waits for a yes or no; everything that does
not depend on it carries on.

**Stop to talk.** When strategy, creative direction or a design with wide downstream effect is at
stake, bring it to the owner as a discussion, not a yes/no: what you see, two or three directions with
what each costs and rules out, your leaning, and questions back. Agents on unrelated work keep running
meanwhile. For example:
- tooling or a design others will build on: a shared kit skill, a framework module's interface, a
  schema many features will read, anything for the whole firm or several clients;
- the direction of something people will see: a new screen's look, a proposal's angle, a page's voice;
- strategy: re-scoping or dropping a phase, changing a data source or vendor, choosing between paths
  whose costs play out over months.

When unsure which kind a fork is, ask whether getting it wrong means redoing work beyond this item.
If not, decide.

## What the orchestrator keeps, what it hands off

**Keeps:** talking with the owner; deciding; cutting work into pieces; writing briefs; checking what
comes back; recording decisions in the brain (and calls in the plan's `## Review` block: one writer);
edits of a few lines; a lookup whose target it already knows.

**Hands off:** independent investigations or coherent deliverables where the time saved outweighs
briefing, startup and integration. Group related changes with one owner. Keep cheap serial work
inline, regardless of tool count. Check claims before dispatch and split only disjoint ready work.

**Never delegated:** production deploys and releases, spending, anything destructive or hard to
reverse, and questions to the owner. The orchestrator does or asks these itself, under the project's
own rules. A brief never asks an agent to do them.

## Models and effort

Read **Model tiers** in the sibling swarm skill (`../swarm/SKILL.md`). Its `route.mjs` and
**Evidence and review** govern this session, including fixes, pinning and account fallback.
Record the requested and served pair (unknown if unavailable), reason, route and evidence in
the handoff. Skip separate review for routine proven work. Review one unresolved risk once,
honor required project and team review, and recheck only changed inputs. Resume the same
worker for a correction where available. Keep the two-fix limit and isolate blocked work.

Standalone Claude Code native dispatch details only:
- **Pass `model` on every Agent call.** Left out, the subagent inherits the orchestrator's model,
  which defeats the point.
- **Aliases only: `haiku`, `sonnet`, `opus`.** They resolve to the latest public version, which is
  what every project uses. Never name a dated or versioned model id.
- **Never a Fable subagent.** Never pass `model: fable`, and never `subagent_type: "fork"` (a fork
  always runs on the orchestrator's model). A subagent on the orchestrator's own model is otherwise
  fine: an Opus orchestrator may start Opus agents.
- **Other subscription accounts.** Subagents run on the lead's own account. When plan usage passes the
  threshold and another account has room, or the owner names an account or a brand ("give the UI work to
  ChatGPT"), a piece goes to a **headless worker** on that account instead: down the owner's priority ladder
  (`reinstall-brain sub next`), the ChatGPT column for a ChatGPT account, never Fable. How, and what to record: `/swarm`'s **Model tiers**, **Other
  accounts**. Name the account in the dispatch line (`→ sonnet · medium on claude/work`).
- **Start every Agent call's `description` with the item id it works on:** the epic slice (`S128`), or
  the plan and unit or phase (`P085 U7`, `P085 Ph8`), so time can be matched to work.
- **Pass `effort` on every Agent call,** chosen for the task. This skill asks for it explicitly, which
  is what the Agent tool needs before it takes a per-call effort.
- **Use `general-purpose`,** or `Explore` for a read-only sweep; the `swarm-*` agent types belong to
  `/swarm`.
- **A reviewer is never the agent that built the thing.**

## Briefs

The agent knows only its brief. Every brief has the same parts:

```
Goal: <what done looks like, in one or two sentences>
Known: <base revision, precedent, facts and exclusions>
Own: <worker, allowed paths, exact checks, acceptance and stop conditions>
Look at: <paths, records, commands; never retyped content>
Do not: deploy, push, write to production, spend, ask the owner, edit the plan, brain/, .agents/ or .claude/ (+ this task's own limits)
Work in: <your worktree on branch <name> | read-only | <the folder>>
Report: changed paths and revision, proof, assumptions, unresolved calls, risk and next step
```

Heavy steps (a test run, a build) go through `~/.reinstall-brain/skills/swarm/machine.sh run -- <command>`;
say so in the brief of any agent that runs them.

Checks follow `/plan`'s **Checks** (`~/.reinstall-brain/skills/plan/SKILL.md`): in the brief of any
agent that checks its work, name the project's commands (`reinstall-brain settings commands`) and the
package it may check, and copy the limits: only that package, never again on unchanged code, over two
minutes only with a reason and in the background, no new test tooling, and any proof script it
writes for this plan alone listed in its report.

## Where agents write

Use the actual checkout returned by the selected adapter. Code changes happen in a worktree (`isolation: "worktree"`), one writer per branch or file
territory; the primary checkout belongs to the owner. Same rule and same path helper as `/swarm`,
**Branches live in worktrees**. Work lands once it is checked: bring the target into the branch in its
worktree, then fast-forward, as `/swarm`'s R4 does (`~/.reinstall-brain/skills/swarm/run.md`). The
orchestrator's own edits (the plan, the brain, a few-line fix) are made where any session makes them,
with path-limited commits.

## How many at once

As many as the work needs and the machine can carry now, by `/swarm`'s **Machine budget**
(`~/.reinstall-brain/skills/swarm/machine-budget.md`): read `machine.sh pressure` before each dispatch.
On `short`, hold new work except for the single read-only reviewer allowed under **Machine budget**.
On `ok`, agents that build or run checks count against `swarm.maxAgents`.
Launch independent agents in one message when the budget allows, and while
they run, talk with the owner or check what has come back; never poll.

**Hand over to `/swarm`** when the work outgrows a session: a handful of units the orchestrator runs
itself, but a plan with more than about six independent units is suggested for `/swarm` in a fresh
session.

## Claims

When work on an item starts, run `reinstall-brain claim <plan|epic>:<ref> <id>` once
(`reinstall-brain claim epic:001 S128`, `reinstall-brain claim plan:085 U16`). When it finishes, update
its State cell as usual and run `reinstall-brain claim <ref> <id> --state done` (other words: `running`,
`blocked`, `waiting:<who>`, `parked`). A Stop hook asks for the word if the State did not move. That is
the whole reporting burden: agents do nothing more, and briefs need not mention it.

## Check before relaying

A subagent's report is a claim. Before a decision rests on it, verify the claim that matters: read
the diff, re-run the one query, open the file. A check the agent reports passing is not run again on
the same code: read its output. Label the rest as the agent's ("the agent reports…").
Reports go wrong in confident words: a database said to be "kept awake by polling" in fact slept and
was simply oversized; "seven projects in the account" were two live ones.

## Pace and reporting

- **No waiting periods.** Ship when it is proven; never wait for measurements. That binds the mode:
  once a step is proven, the next one starts.
- **Plan usage, at wave boundaries only.** Before each wave, read `~/.reinstall-brain/tools/usage`
  (the account's 5-hour and weekly percent used and their reset times). Under the threshold (90% unless
  set) say nothing about it. When another authorized account has room follow **Other accounts**. With no eligible account left: finish the unit in hand,
  write the handoff (the plan's state, what is half done and where), start nothing new, and tell the
  owner when the window resets and, if the line names one, which account has room (switching is
  theirs). No other cost or token lines.
- **Status notes stay short and in plain words.** Name records and plans by file link, never by a bare id.
