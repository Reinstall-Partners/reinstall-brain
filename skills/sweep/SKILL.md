---
name: sweep
description: "Start or wrap up a session. Save useful context in Brain, bring tasks, plans, epics and project docs current, run plan handoff when work continues, and identify the next step. Use for /sweep, set the table, catch me up, where does this stand, save this session, wrap up, prepare the next session, catch the plan up, tidy up after a run, or a stale meter."
---

# Sweep

`/sweep [start|end] [plan:REF|epic:REF]`

Leave the next person able to work from the repo alone. One request covers the whole pass.

- **Start** when arriving fresh. Recover the current goal, constraints, last verified state and first runnable step. Check for drift since the last handoff.
- **End** when wrapping up. Capture what this session learned and prepare the next start.
- With no mode, infer intent from the request and work in this conversation. With no work yet, default to start. When changing sessions or topics, save the outgoing work first, then orient to the incoming work. Honor a request for a read-only briefing.

## Establish scope and evidence

1. Use the named plan or epic, otherwise the current project and work in this conversation. In a hub read `brain/HUB.md` and follow the work to its owning repo. For a multi-repo session check each affected repo separately. Keep unrelated work out of the sweep.
2. Read `brain/README.md` and load `reinstall-brain context` if missing. Check `reinstall-brain settings --json` for `rules.sweep`. Read relevant decisions, open tasks, linked docs, plan, latest handoff and pending checks. Use `reinstall-brain search` and `show` to find existing records before writing.
3. Check `git status --short`, staged and unstaged diffs, relevant untracked files and commits since the handoff or session began. Verify claims against code, checks and current work in progress. Distinguish local changes, committed work and shipped work. Never attribute another session's edits to this one or assume access to previous chats.
4. Follow [reconcile.md](reconcile.md) for the evidence report and safe changes. Constrain writes to the requested scope even if the report covers the repo. At start repair proven drift, preserve active work and read existing handoffs. Keep unresolved discrepancies visible.

## Save what will change future work

On close or when recovering missed context, apply clear changes directly. Use the Brain CLI and the project's record conventions, including author and log attribution. Reuse existing records. Skip unchanged facts, transient debugging, secrets and transcript dumps.

- Check `reinstall-brain list --type task --status active --json`. Close proven completions with `reinstall-brain done <id> --log "<agent> (for <owner>): <evidence>"`. Record partial progress, remaining checks, real blockers and agreed follow-ups. Leave speculative work out of the queue.
- Capture settled decisions with rationale, trade-offs and scope. Supersede replaced decisions and link the successor. Keep unanswered questions distinct from decisions.
- Update affected specs, design rules and linked docs where future contributors will look. Check record links both ways. Save a reusable lesson as an insight tagged `lesson` with the rule, why and how to apply it. Follow local memory and index conventions for durable preferences.
- **Run the existing /plan handoff flow** for each plan being passed on with unfinished work or new continuation context. Read the installed plan skill's SKILL.md, handoff.md and flows.md and execute the full flow on the specific plan. Let it own plan updates and the resume point. Skip a handoff already current with the same evidence. Reading a handoff at start alone never triggers a new one.
- Without a plan, put the resume point on the relevant task or a linked note if needed. Include the exact next action, key files, checks run and still needed, and pitfalls. Never create a plan just for handoff.

## Leave a short briefing

Verify changed records and links, review the diff and check the resulting state. Report what changed with file links, what remains uncertain or blocked, and the first concrete next step. At start lead with where to resume and why. At end highlight what the next session can rely on. If already current, say so without writing a new summary record. Stop before beginning new work unless requested.
