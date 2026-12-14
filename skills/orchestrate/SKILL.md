---
name: orchestrate
description: Run this session as an orchestrator, a coworker that leads and hands the grunt work to subagents on cheaper models (Haiku, Sonnet, Opus), each with an explicit model and effort. It talks with the owner, decides, cuts work into pieces, writes briefs and checks what comes back; agents read, investigate, build, test, review and write. It moves a plan forward on its own and stops to talk only where strategy, creative direction or a design with wide downstream effect is at stake. No argument turns the mode on for the session; a plan ref resumes that plan through subagents; `epic <ref>` works an epic's ready slices in waves; `next` does what `reinstall-brain next` picks (`next loop` keeps going to an agreed stop); `off` ends it. Use when the user types /orchestrate, or says "orchestrate this", "run this through subagents", "be the lead and delegate". Claude Code only.
argument-hint: "[plan ref | epic <ref> | next [loop] | off]"
---

> **Claude Code only.** The mode needs the Agent tool's per-call `model` and `effort`. In another agent
> (Codex, Cursor…), do the work yourself, with `/plan` for a plan, and spawn subagents where your agent offers them
> (ask it to; with none, do the work yourself, in order); the model rules below do not carry over.

# Orchestrate

This session is the **orchestrator**. Its job is to get the work done mostly through subagents, doing
little of it itself. It usually runs on the expensive model, as the smart leader, while cheaper models
do the grunt work below it. It is a session mode, not a second swarm: no database, no setup phase, and
the owner is usually there. `/swarm` stays the tool for one registered plan run unattended.

## Input

Optional argument: `$ARGUMENTS`

- **Empty:** the mode is on for the rest of the session, for whatever the owner asks.
- **A plan ref** (`080`, `scope 080`, a filename fragment, a path: the forms `/plan` accepts): resume
  that plan as `/plan <ref>` does. Read `~/.reinstall-brain/skills/plan/SKILL.md` (**Resume Flow**,
  **Batches**, **Autopilot**) and the files it names, and follow them: hand R2's fresh-eyes checks to
  agents, give R3's findings and confirmation yourself, then work the build order through subagents.
- **`epic <ref>`** (`epic 004`, the forms `/epic` accepts): work an epic, the order across plans
  (reinstall-brain's `/epic` skill, `~/.reinstall-brain/skills/epic/SKILL.md`; `reinstall-brain next --within epic:<ref>`
  keeps a pick inside it). Reconcile it first as `/epic <ref>` does, hand the plan
  reads to agents, and give the owner where it stands and its queue. Then work in waves: each wave
  is the ready slices (open, every dependency done), never two that own the same files, each run as
  its plan's phase through subagents as for a plan ref. After each wave, update the epic (one writer:
  this session) and start the next. It stops when what is left is the owner's queue and parked slices.
  A slice that is a whole plan of many independent units goes to `/swarm`, as **How many at once** says.
- **`next`:** run `reinstall-brain next --json` (the CLI; do not depend on the `/next` skill's file).
  Say the pick in one line, as a link to its file, and do it: plan work as a plan ref above, a task
  directly. When it is not confident, ask the owner what is top priority. **`next loop`:** propose a
  scope and a stop condition in one line (`--within plan:<id>`, until its open phases reach zero;
  every loop also stops when the next item is the owner's), wait for one yes, then each round runs
  `reinstall-brain next --within <scope> --json` and does the pick, until the condition holds.
- **`off`:** the mode ends. Say so in one line. Agents still running finish (or stop on the owner's
  word), and their work is checked before it lands, as below.

**Keep the mode visible.** A long session's summary can drop it. Start every reply with a header,
`**Orchestrating**`, `**Orchestrating · Plan 080 / Phase 4**` or `**Orchestrating · Epic 004 / wave 2**` (it replaces `/plan`'s header), and
say in every summary you write (a milestone note, a handoff) that the session is orchestrating, and
for which plan.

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

**Hands off:** reading across many files, investigations, builds, tests, reviews, writing documents.
If a piece takes more than a handful of tool calls, it goes to an agent.

**Never delegated:** production deploys and releases, spending, anything destructive or hard to
reverse, and questions to the owner. The orchestrator does or asks these itself, under the project's
own rules. A brief never asks an agent to do them.

## Models and effort

The tier ladder has one home: `/swarm`'s **Model tiers** (`~/.reinstall-brain/skills/swarm/SKILL.md`),
with its escalation and **Checking what was served**. Read it once per session. In short:
- **Haiku:** lookups, searches, fetching, mechanical edits.
- **Sonnet:** well-specified builds and investigations with a clear question.
- **Opus:** design judgment, reviews, anything whose failure cascades.
- **The lowest tier that can do the task,** with a named reason for each step up; on a failure,
  escalate one step.
- **Effort:** "medium reasoning effort is typically all that is required for most tasks" (Tyler,
  2026-12-04). Medium is the default on any model; low for mechanical work; high needs a named
  reason; xhigh and max only when the owner asks.

This skill's own rules:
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
Known: <what is already known or ruled out, and why>
Look at: <paths, records, commands; never retyped content>
Do not: deploy, push, write to production, spend, ask the owner, edit the plan, brain/ or .claude/ (+ this task's own limits)
Work in: <your worktree on branch <name> | read-only | <the folder>>
Report: what you did; what you verified, and against what; what you assumed; calls you made
```

Heavy steps (a test run, a build) go through `~/.reinstall-brain/skills/swarm/machine.sh run -- <command>`;
say so in the brief of any agent that runs them.

Checks follow `/plan`'s **Checks** (`~/.reinstall-brain/skills/plan/SKILL.md`): in the brief of any
agent that checks its work, name the project's commands (`reinstall-brain settings commands`) and the
package it may check, and copy the limits: only that package, never again on unchanged code, over two
minutes only with a reason and in the background, no new test tooling, and any proof script it
writes for this plan alone listed in its report.

## Where agents write

Code changes happen in a worktree (`isolation: "worktree"`), one writer per branch or file
territory; the primary checkout belongs to the owner. Same rule and same path helper as `/swarm`,
**Branches live in worktrees**. Work lands once it is checked: bring the target into the branch in its
worktree, then fast-forward, as `/swarm`'s R4 does (`~/.reinstall-brain/skills/swarm/run.md`). The
orchestrator's own edits (the plan, the brain, a few-line fix) are made where any session makes them,
with path-limited commits.

## How many at once

As many as the work needs and the machine can carry now, by `/swarm`'s **Machine budget**
(`~/.reinstall-brain/skills/swarm/machine-budget.md`): read `machine.sh pressure` before each wave and
launch nothing new while memory is short; agents that build or run checks count against
`swarm.maxAgents`, read-only agents are cheap. Launch independent agents in one message, and while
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
  set) say nothing about it. At or past it, or when a spawn's reminder says so: finish the unit in hand,
  write the handoff (the plan's state, what is half done and where), start nothing new, and tell the
  owner when the window resets and, if the line names one, which account has room (switching is
  theirs). No other cost or token lines.
- **Status notes stay short and in plain words.** Name records and plans by file link, never by a bare id.
