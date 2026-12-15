---
name: epic
description: Gather a pile of inter-related work spread over many plans into one central layer, an epic (a meta plan), then order it, slice it and work it. The plans stay the source of truth for how; the epic owns the order across them, in tracks of slices that can run side by side, with the owner's queue, what is parked and a short decision log. `/epic new <topic or plan refs>` sweeps the plans and proposes the shape; `/epic <ref>` shows where it stands and reconciles it with the plans and the brain; `reorder`, `slice`, `add <plan ref>`, `drop <slice>` and `close` change it; `/epic` alone lists epics. Its order feeds `reinstall-brain next`, `/plan` and `/orchestrate`. Use when the user types /epic, or says "too many plans", "put all this in one place", "order this pile of work".
argument-hint: "[new <topic or plan refs> | <ref> | <ref> reorder | <ref> slice | <ref> add <plan ref> | <ref> drop <slice> | <ref> close]"
---

## Epics
!`reinstall-brain list --type epic --limit 10 2>/dev/null || echo "No epics yet"`

# Epic

An **epic** is one file that puts many plans in one order. When work has piled up across plans (a
migration, a held feature, a cost plan, a security plan, loose tasks, a dated deadline) each plan
still says *how*; the epic says *what comes first, what runs side by side, and what waits on whom*.
It never copies a plan's steps: it names them.

Not to be confused with `/plan NNN epic`, which publishes one PR-mode plan's epic issue on a team's
tracker. This skill works inside the repo and its brain.

**Where it comes from.** This skill and the `epic` record type ship in the package that gives
`reinstall-brain`, beside `/brain`, `/next`, `/plan` (writes and resumes plans), `/orchestrate` (a lead
session handing work to subagents) and `/swarm` (a plan run by parallel agents), and
`reinstall-brain next --within epic:<ref>` follows an epic. `/orchestrate` and `/swarm` need Claude
Code's subagents: **in another agent,** the sweep in **New** is done by reading the plans yourself, or
with whatever subagents your agent has, and a wave of slices is worked one slice at a time in this
session.

## Input

`$ARGUMENTS`. An **epic ref** takes the forms a plan ref takes: `003`, `scope 003`, a slug fragment,
or the path. Resolve it under `brain/epics/` (and its subfolders) by the `NNN_` prefix; more than one
match: list them and ask.

| Argument | Flow |
|---|---|
| empty | **List**: each epic, its state, and its slice counts by state, one line each, as file links |
| `new <topic or plan refs>` | **New**: sweep, propose, write once the owner agrees the shape |
| `<ref>` | **Show and reconcile** |
| `<ref> reorder` · `slice` · `add <plan ref>` · `drop <slice>` · `close` | **Change** |

## What an epic is

**One file that is also its brain record.** `brain/epics/NNN_YYYY-MM-DD_<slug>.md`, numbered per
folder exactly as plans are numbered (highest `NNN_` in the folder plus one, zero-padded; a
subfolder is a scope, `epic_id` is `NNN` or `<scope>-NNN`). The file carries the front matter of a
record of the built-in brain type `epic`, so `reinstall-brain list --type epic` finds it, `set`
changes its status, and a hub sees it. Epics live only under `brain/epics/`: that is the folder the
type indexes, at any depth, under any file name.

**It holds** (the template is `<this skill's folder>/template.md`):
- the goal and done-when, one line each, and **Where it stands** (rewritten at every reconcile);
- **members**: plans and loose tasks, one line of state each;
- **slices**: the ordered units of work. Each names what it covers (a plan and phase, part of a
  phase, or items), its size, what it depends on, the files or modules it owns when that matters for
  running slices side by side, its state (the cell starts with `done`, `running`, `open`, `blocked`, `waiting:<who>`, `parked` or
  `dropped`, then the detail) and the brain task that carries its place in the order;
- **tracks**: lines of slices that can run side by side, ordered inside;
- **the owner's queue**: decisions and approvals only they can give, batched;
- **parked**: slices waiting on a conversation or an outside party, with who;
- **a decision log**: dated, the owner's words quoted.

A member plan names its epic in its header, under the title: `**Epic:** [Epic 004](../epics/004_….md) · slices S2, S5`.

## New

1. **Gather.** Resolve the plan refs, or search for the topic (`brain/plans/`, `reinstall-brain search`,
   active tasks and decisions). Collect the decisions of the last few days that touch the members:
   every sweep agent is told them, because plans lag the latest word.
2. **Sweep.** One read-only agent per plan group (a few related plans each), launched together, on
   the model and effort `/orchestrate`'s **Models and effort** says (a sweep is Sonnet, medium). Brief
   them as `/orchestrate`'s **Briefs** does. Each reports, per plan: what is done (checked against
   code and brain, not the plan's ticks), what is left by phase or item and its size, what it depends
   on in other plans, the files or modules each remaining piece writes, what only the owner can
   decide, what waits on someone outside, and claims in the plan that are stale. A session that
   cannot spawn agents reads the plans itself.
3. **Check.** The order will rest on a few claims: a dependency, a "done", two pieces that touch the
   same files, a date. Verify each one yourself (open the file, run the query) before using it.
4. **Propose,** in the chat, not yet in a file: the goal, the members, the tracks with their slices
   in order, the owner's queue and the parked items. Cutting is a call: a slice is a day or less of
   work where possible, and two slices that write the same files never sit in parallel tracks. A
   choice of strategy (dropping a plan, changing what comes first across the business) is a
   discussion with the owner, not a call (`/orchestrate`, **A coworker**).
5. **Write,** once the owner agrees the shape:
   - `reinstall-brain new epic "Epic NNN: <title>" --tag epic --tag epic-NNN --author "<agent> (for <owner>)" --set meta.epic_id=NNN --body-file <body> --json`,
     then move the file it prints to `brain/epics/NNN_YYYY-MM-DD_<slug>.md` (the id in its front
     matter is what identifies it; the name is free). `epic` is a built-in type: nothing to register
     (an older brain.yaml that lists it under `types:` with `path: epics` is harmless);
   - add the `**Epic:**` line to each member plan's header;
   - give every slice its task (**The order**, below) and pin the open ones;
   - log the shape as a brain `decision` (`meta.epic_id`, `docs=epics/<file>`), then commit the epic,
     the plan headers, `brain/priorities.md` and the new records, path-limited.

## Show and reconcile

Start with `reinstall-brain epic sync REF --json` for explicit Task cells. Inspect task links and
drift, reconcile shared phase work from its own plan, and leave rankings to the owner.

Never trust the epic's own states. Every `/epic <ref>`:
1. Reads each member plan (phase status, Handoff, Review, Open questions) and its brain tasks, and
   sets each slice's state from them: a phase marked done makes its slice done; a running worktree or
   swarm makes it running.
2. Looks for drift: a slice whose plan phase was renamed, split or rewritten; a member plan closed or
   superseded; a new plan or task since the last update that belongs (its header names the epic, or
   it shares the members' tags or files); a decision since then that changes an order or a slice.
3. Checks the pins match the epic's order (`reinstall-brain priorities --pins`).
4. Rewrites **Where it stands**, and reports in the chat: per track, what is done, running, ready and
   waiting; the owner's queue first when it holds anything; the drift found, each with the line it
   sits on (`/plan`, **Pointing at a line**). State changes it found are written straight away;
   changes of order or scope are proposed, then made as **Change**. `reinstall-brain meter epic:<ref>`
   (live in a terminal until Ctrl-C) is the quick view of progress and time left.

## Change

- **`reorder`:** move slices within or between tracks, or move a track ahead. Re-pin to match.
- **`slice`:** cut a slice in two, or merge slices. New slices get new ids; the old one is marked
  dropped with "cut into S9, S10" or "merged into S8".
- **`add <plan ref>`:** sweep that plan (step 2 of **New**, one agent), propose its slices and where
  they go, add them, write the plan's `**Epic:**` line.
- **`drop <slice>`:** state dropped, with the reason and the owner's words; unpin its task. Dropping
  a slice never changes the plan: say whether the plan should drop the work too.
- **`close`:** when every slice is done or dropped, or the owner says so. Set the record's status
  (`reinstall-brain set <id> status=done`, or `dropped`), unpin what is left, and change each member
  plan's line to `**Epic:** … (closed YYYY-MM-DD)`.

Every change updates **Where it stands**, gets a decision log line when the owner made it, and is
committed with the pins it moved.

## The order: how `next`, `/plan`, `/orchestrate` and `/swarm` follow it

**`reinstall-brain next`** (and `/next`) follows the brain's own order in `brain/priorities.md`: pinned
tasks first, in file order. The epic writes its order there, with no change to the CLI:
- Every slice points at one task: the member plan's phase task (a slice taking part of a phase uses
  that phase's task), a loose task, or, for work with no plan yet, a task made for the slice
  (`--tag epic-NNN --set meta.epic_id=NNN`, no plan link). Add the tag `epic-NNN` to the existing
  tasks too, keeping their other tags.
- Pin the open slices' tasks in the epic's order, as one block where the owner agreed (`place <first>
  --top`, then `place <next> --below <previous>`). The owner's own pins stay where they are: the epic
  only adds, moves and removes its own. A done task drops off by itself; a parked or dropped slice is
  unpinned (`reinstall-brain unrank <id>`).
- `next` picks a plan by its **next open phase**: pinning a later phase does not move a plan ahead of
  its own earlier phase. When the epic wants a later phase first, reorder the plan's phases, or accept
  that `next` names the earlier one.
- `next` still picks up the thread first (the most recent work, when it has an open next step); the
  pins decide whenever there is no thread.
- `next --within epic:<ref>` keeps to the epic: the open tasks tagged `epic-NNN`, and the plans those
  tasks belong to (a plan is in scope when any of its open tasks carries the tag; `next` names its
  next open phase). `<ref>` is the epic's number (`001`, `<scope>-001`) or its record id. This is why
  every slice's task carries the tag. `within.done` turns true when no tagged task is open.

**`/plan`:** resuming a plan whose header names an epic reads the epic and says where it puts this
plan (its slice, what that waits on, what comes after it). A new plan written while an epic is active
is offered to it.

**`/orchestrate epic <ref>`** works the epic's ready slices in waves: each wave is the open slices
whose dependencies are done, at most one per track and never two that own the same files.

**`/swarm`:** a slice that is a whole plan with many independent units is handed to `/swarm <plan>`
in a fresh session; the slice is running until the swarm's run ends.

## Rules

- **State cells lead with the word.** Wherever this skill writes or updates a slice's State, the cell
  starts with `done`, `running`, `open`, `blocked`, `waiting:<who>`, `parked` or `dropped`, and the
  detail follows after a dash or colon (`done 2026-12-09 — reviewed; widgets service a1b2c3d`). A slice
  partly done leads with `running` and says which parts are done. Every slice has a Size: S (under
  about half an hour of agent work), M (about an hour), L (a few hours or several units).
- **No slice is a waiting period.** Ship when it is proven; never wait for measurements. That binds
  every epic, as it binds every plan: a slice ends when its work is proven and shipped, and the next
  one starts. Monitoring runs itself and reports.
- **Only critical items and the owner's queue stop the work.** Everything else is decided and
  recorded (`/plan`, **Batches**). Strategy and design with wide reach go to the owner as a
  discussion (`/orchestrate`, **A coworker**). A queue item holds only the slices it names.
- **One writer.** The lead session writes the epic file; agents and other sessions report to it.
  Anyone who writes it re-reads it from disk first.
- **Name records and plans by file link** to the owner, with the line for a slice or queue
  item.
- **One repo.** An epic lives in the brain of the repo whose work it orders. A slice may point at
  work in another repo by path (the task goes in that repo's brain). An epic whose work mostly spans
  repos belongs in the hub; this skill does not cover that case yet.
- **Plans stay the source of truth for how.** When a slice needs its steps changed, change the plan.

## Project overrides

`reinstall-brain settings rules.epic` prints this project's extra instruction for `/epic`, if it has
one (`settings:` in `brain/brain.yaml`; an older project's settings file is still read, as
`docs/brain-spec.md` says).
Apply it.
