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
a snapshot without advancing the last visit. Capacity is an estimate from claims. Check
machine pressure and available accounts before launching a worker. The review figures group
local swarm observations by role, route, requested and served effort. Missing samples are unknown.
Use `reinstall-brain context --plan 000`, --goal ID, --topic TEXT or --full to expand startup context.
