# Working across sessions

Claude Code reads CLAUDE.md and .claude/skills. Codex reads AGENTS.md and .agents/skills.
Use the same commands in either. Set REINSTALL_BRAIN_SESSION to a unique value in shells
without a host session ID. Use the current agent name for authors and logs.

## Plan and hand off

After the owner approves the shape, create a skeleton, then flesh out its items and evidence.

```sh
reinstall-brain plan new Import --phase Read --phase Map --agent codex
reinstall-brain working
reinstall-brain claim plan:000 1
reinstall-brain plan tick 000 1 1
reinstall-brain plan handoff 000 1 --note "Read tested on branch import. Review empty rows next."
reinstall-brain claim --clear plan:000 1
```

In the successor session, run `reinstall-brain plan resume 000 --json`. Compare the revision,
live claims, unresolved questions and task state to the checkout. Claim the phase, finish
its checks, then run `reinstall-brain plan finish 000 1 --proof "Empty rows covered"`
and `reinstall-brain claim plan:000 1 --state done`. Use `claim task:ID` for standalone work.
The plan and task travel in Git. Live sessions and feedback stay on the machine.

`reinstall-brain epic sync 001` reconciles explicit Task cells for completed standalone
slices and reports other links. Reconcile shared phase tasks from their own plans.
Only the owner changes the order. `reinstall-brain check test packages/import` runs the
configured command for a package. Supply --inputs only with a digest covering dependencies,
environment and all test inputs. Omit it when unsure. Use `reinstall-brain health` to group
drift for inspection. It never changes the records.

## Choosing work

Use `reinstall-brain explain` or `reinstall-hub explain` for selection reasons and exclusions.
After showing a deadline, acknowledge its key with `reinstall-brain presented KEY` or
`reinstall-hub presented KEY`. Inspection leaves daily reminders available. Log an actual
reply with `reinstall-brain response KEY accepted` or `reinstall-hub response KEY redirected`.
Other responses are rejected, already-done, wrong-continuation, blocked and unknown.
Without arguments the command reports the most recent 20 known replies.

After agreeing a scope and stop rule, use `reinstall-brain loop start plan:000 --stop "finish import"`
or `reinstall-hub loop start widgets/plan:000 --stop "finish import"`. The agent evaluates the
human stop rule before each step. The CLI tracks scope, progress and repeated failures.
Read status, reconcile with live sessions before resume, and pass the returned current token
to `loop done --item TOKEN` after updating the plan. Use fail or pause with --item and
--note for problems. Use next to continue and stop when the agreement is satisfied.
A changed, ambiguous or blocked item needs reconciliation.

## Overview

Press o in the meter navigator or run `reinstall-brain meter --overview`. Use --json for
a snapshot without advancing the last visit. Meter joins active worker reservations, phase
claims and jobs by work identity, deduplicating a worker that has both a reservation and a
claim so active capacity counts it once. Each row names the project, phase, provider/model,
elapsed time, state (`active`, `waiting`, `stale`, `unknown`) and the plan or task destination.
Check machine pressure and available accounts before launching a worker. The review figures
group local swarm observations by role, route, requested and served effort. Missing samples
are unknown.

## Scoped startup and host detection

The session-start hook traces hook-time inputs separately from later shell signals: if neither
live host tools nor host session variables are present at hook time, host stays `unknown` until
tools are rechecked at dispatch. Pass `--plan <ref>`, `--task <id>`, `--goal <id>`, `--topic <text>`
or `--full` to `reinstall-brain context` (or set `REINSTALL_BRAIN_PLAN` / `REINSTALL_BRAIN_TASK`)
to load focused scope — goal, relevant decisions, blockers, current ownership and the next
unchecked step — without relying on conversation history. Without an explicit scope, a hub
loads its normal overview.

## Prerequisite proof and blocker reconciliation

Tasks can declare explicit `meta.prerequisites` (`pr_merge` by repository, PR number, target
branch and checkout; `installed_build` verified separately from the local checkout). Squash
merges are checked by merge-commit ancestry on the target branch rather than feature-branch tips.
`reinstall-brain refresh` collapses phases sharing the same prerequisites into one grouped
blocker finding, keeps incomplete checks pending, and leaves inaccessible or conflicting evidence
unresolved. Apply manually with `reinstall-brain refresh --select blocker:<id> --yes`, or
reconcile opted-in work with `--select enrolled --yes`. Every applied change logs prior state
and proof so replay makes zero edits and rollback is auditable.

## Durable checkpoints and recovery

Use `reinstall-brain workflow` to checkpoint and recover explicitly started runs from Brain
records alone, identically from a host workflow or a standalone terminal:

```sh
reinstall-brain workflow start plan:000 1 --run run-1 --provider codex --pinned
reinstall-brain workflow checkpoint run-1 --step write-1 --effect-path out.txt --effect-hash <sha256>
reinstall-brain workflow resume run-1 --available-providers codex,claude
reinstall-brain workflow event run-1 --step pr-5 --kind pr --reconcile --yes
reinstall-brain workflow cancel run-1 --reason "owner stopped"
reinstall-brain workflow status
```

Events are deduplicated by `(run, step)`. Resuming after an interruption inspects unacknowledged
side effects on disk before retrying so a completed write is not repeated, rechecks claims and
stop rules, pauses on conflicting ownership or an unavailable pinned provider, and supports an
explicit `--provider <name>` switch from saved progress. Cancellation clears the run's claim and
stays stopped on subsequent resume or event replays.

If a host integration ever causes duplicate execution, wrong scope or an incorrect closure,
disable only that trigger (or remove only the managed host scripts), keep Brain usable directly
from the terminal, and reconcile affected records from the logged prior state and evidence.
