# Running workers in different hosts

Use this protocol for orchestration and swarm, including reviewers, fixes, PR mode,
recovery and cleanup. Host instructions take precedence. References elsewhere to Agent,
ListAgents, TaskStop, a background timer, Claude aliases, worktree locations or transcript
paths describe standalone Claude facilities only. Skip a facility when the host lacks it.

## Choose the route

1. Reconcile `reinstall-brain working --json`, the handoff, actual branches and review holds.
   For plans, `reinstall-brain plan resume REF --json` gives dependency-ready phase numbers.
   Remove units held by others, owner decisions and collisions before forming a wave.
   Keep one lead responsible for dispatch, integration and project records.
2. Discover the live catalog. Use the host's provider inventory in T3 and local authenticated
   providers outside it. Claude, Codex and Antigravity/Gemini may each lead or work. A CLI on
   PATH alone proves neither a model nor an account is usable. Do not infer T3 from installation.
3. Before **each** eligible assignment run `rb workers reserve -` with JSON on stdin. Use
   `rb workers explain -` for a preview only. Include host (t3 or standalone), lead, role,
   work (tiny, mechanical, standard, backend, narrow-backend, design or strategy), owner session alias, brain name and ref
   (plan:NNN or epic:NNN), optional `item` (phase/slice/unit id — when set, `rb workers start`/`finish`
   automatically opens and clears the matching `rb claim` with the worker model for `rb meter`), applicable allowedProviders, requiredTools, adapters, native,
   background, isolated, risk, proof and review flags. Supply highReason for high effort.
   Choose strategy for deep research, analysis and strategic tradeoffs, backend for server,
   database and API implementation, design for frontend and UX, mechanical for explicit
   procedures, tiny for utility lookups and standard for other bounded work. Use narrow-backend only for one fixed backend change with a specified approach, a pass/fail check and no open design choices. When uncertain, use backend. Split independent
   backend and design assignments when useful. Only use Fable when the reservation selects it.
   Include all eligible providers. Never use the lead as an implicit provider or a skill's
   example model as a pin. Set pin for owner instructions and deliberate only for a real
   owner choice. For T3 pass capabilities directly, or catalog rows with provider, model,
   instanceId, effortOption, efforts and actual host restrictions. Brain checks local T3
   accounts automatically. Pass remote:true for another machine. Never infer an account
   from the lead. Use `rb workers sync --json` to inspect unclear matches and let the
   owner confirm ambiguous aliases in `rb workers sync`. Standalone catalog
   entries include authenticated provider, account alias, model and efforts. Specify
   quota group if ambiguous. See docs/delegation.md for examples.
   Use the returned adapter, exact target, model, effort, account, review and reason.
   Inline and blocked results have no reservation. Never replace a named participant.
   For edits, reserve the swarm unit first and reconcile both leases if dispatch fails.
4. Save a brief with assignment version, base revision, scope, dependencies, checks, restrictions
   and expected proof. A worker owns only that assignment. Record the returned handle, actual
   checkout, revision and served pair (unknown when unobservable). Include changed paths, proof
   and remaining decisions in the portable handoff. Use local state for private handles.

5. Keep the returned reservation id with the private attempt. On launch run
   `rb workers start ID '{"handle":"HOST_HANDLE"}'`. At active checkpoints use
   `rb workers renew ID`. After 30 minutes without a checkpoint, confirm the worker's
   actual status before renewing or closing. Never poll a host that prohibits polling.
   On a confirmed terminal result use `rb workers finish ID -` with JSON including
   state (completed, failed, cancelled or confirmed unstarted), served (observed provider,
   model, effort and account only), verified, interventions and rework where known.
   Use canonical aliases for the same model. Include failure (auth, quota, infrastructure,
   quality) when applicable. Missing proof stays unknown. A lost handle remains uncertain.
   Keep each retry separate. For quota failures refresh and reselect only unpinned work
   confirmed stopped or unstarted, and only as permitted by the host.

## Dispatch and stop

- **T3.** Read orchestrator_capabilities once per thread before the first delegate, then follow
  host refresh rules. Include instanceId and the exact effortOption key from the returned
  catalog for every T3 model. Use native foreground helpers for eligible same-provider work. Use
  delegate_task for background work, isolation, cross-provider work or requested settings.
  Put provider/model and supported options in target. For independent writes request
  isolation=worktree. The host creates the child checkout. Never create it in a shell or tell
  the child to create or switch branches. Supply acceptance criteria and expected base. If
  the base is unsuitable, withhold integration and replan from the correct committed parent.
  Follow the returned next instruction without polling or watchdogs. Cancel with task_cancel
  and retain the task ID. Reviews and rechecks are fresh delegates. Never use a CLI as a
  fallback for a T3 rejection. Use host PR tools and let the lead handle watches.
- **Standalone.** Use approved native facilities where available. For a CLI route use the
  sibling cross-model skill's scripts/peer.mjs with its documented provider, effort, model,
  prompt file, absolute working directory, fresh output directory and label. Prepare an isolated
  worktree at the integration revision for a CLI builder. Verify the working directory and
  revision before assigning edits. Use only supported controls, wait for the actual result,
  and stop only an owned worker via its handle. A synchronous executor must explain that
  steering waits until the current call returns. Never promise background execution on it.
- **Inline.** Do the permitted work directly. Do not represent this as a live provider route
  or independent review. If an independent check is required and unavailable, leave that
  item pending and continue unrelated work.

## Swarm leases and recovery

From the owning Brain run `python3 <swarm>/swarm_db.py init` before the first write or upgrade.
The lead alone manages local attempts. Store unit dependencies and resource tags as comma-separated
keys. Assign an exclusive resource tag to each overlapping file territory at setup.

1. `python3 <swarm>/attempt.py inspect RUN` shows units, current leases and unmet dependencies.
   Use --stacked for a PR run only where shipped dependency branches are valid bases.
   Select disjoint ready units. Before each dispatch use
   `python3 <swarm>/attempt.py reserve RUN UNIT HOST LEAD BASE` with that same option.
   Reservation atomically moves a pending unit to working. If refused, recompute the ready set.
2. Keep the returned token private to the lead. Immediately save
   `python3 <swarm>/attempt.py checkpoint TOKEN dispatched --worker HANDLE --checkout ABS_PATH`.
   Omit unavailable fields and add them as soon as known. Repeat with step built, reviewed or
   integrated and --evidence containing the revision and a proof reference. Before accepting any
   result check its handle and assignment version against the active lease. Reject stale results.
   If a dispatch failed, record why and move the unit to pending or parked only after confirming
   it did not start. Leaving working/review closes the lease. Terminal run states close all leases.
3. On interruption, inspect before dispatch. Match active handles to host evidence, compare
   recorded paths with git worktree list --porcelain and verify commits against the integration
   tip. A missing host handle or lost session alone does not prove a worker stopped. Preserve
   unresolved ownership and worktrees. If contact is impossible, park dependent dispatches
   and reconcile independent units. For an already integrated commit record its proof and mark
   merged without merging again. Recover committed work through the remaining review path.
   Preserve dirty work. Only a confirmed stopped worker without usable output can return to
   pending. A pre-upgrade working row without a token requires this same reconciliation.
4. Release only resources you own. The host owns its own worktrees and lifecycle. Do not
   unlock or delete host-managed checkouts. On abort stop owned workers first, retain all
   branches and evidence, close the run and record any workers whose stop is unconfirmed.
