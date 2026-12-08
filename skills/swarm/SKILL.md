---
name: swarm
description: Prep a plan for autonomous parallel execution, then run it with an orchestrated agent swarm. Phase is inferred from the swarm's state in the brain — unregistered plan -> Setup, registered ready -> Run, running -> Resume. A team-repository run ends at the push; `land` then follows its open pull requests to merged. Also status / abort / report, review — the owner's optional batch look from a parallel session while the run keeps going — and prune, which reviews a repo's git worktrees and removes only the ones the user picks (`prune report` changes nothing). Agents decide and continue; only critical issues park. Needs reinstall-brain.
argument-hint: "[plan ref | scope NNN | status | abort | report | land [plan ref] | review [plan ref] | prune [report] [path]]"
---

> **Claude Code only.** A swarm runs on Claude Code's background agents and worktrees. In another agent
> (Codex, Cursor…), run the plan with `/plan` instead.

## Swarm State
!`reinstall-brain kitdb swarm "SELECT id, plan_id, status, substr(created_at,1,10) AS created FROM swarm_runs ORDER BY id DESC LIMIT 8" 2>/dev/null | grep . || echo "No swarm runs on this machine yet"`

## Past Runs (records)
!`reinstall-brain list --type swarm-run --limit 8 2>/dev/null || echo "No swarm-run records yet"`

## Available Plans
!`ROOTS=$(reinstall-brain settings --json 2>/dev/null | jq -r '.plan.roots[]?' 2>/dev/null); [ -z "$ROOTS" ] && ROOTS="brain/plans"; OUT=$(echo "$ROOTS" | while IFS= read -r r; do find . -path "./$r/*.md" -not -name '.gitkeep' 2>/dev/null; done | sed 's|^\./||' | sort); [ -n "$OUT" ] && echo "$OUT" || echo "No plans yet"`

---

# Swarm

Take a `/plan`-style plan file and complete it end-to-end without stopping — orchestrated by this session, parallel where the dependency graph allows. Two distinct phases, **inferred — never asked**. Route by the plan's **most recent** `swarm_runs` row (a remainder run supersedes the run it salvages). Those rows are live state on this machine (**Brain schema**); a finished run also leaves a `swarm-run` record, which every clone sees. When this machine has no row for the plan but a `swarm-run` record names it (`meta.plan_path`), the run happened elsewhere: route by the record's `meta.swarm.verdict` as if it were a `done` or `aborted` row.

| Swarm state for the plan | Phase |
|---|---|
| No `swarm_runs` row and no `swarm-run` record | **Setup** — decompose, resolve every open question with the user, register the swarm |
| Row with `status = 'ready'` | **Run** — dispatch agents, review, merge, report |
| Row with `status = 'running'` | **Resume** — reconcile live state, continue the run |
| Row with `status = 'done'`, PR-mode, units still `shipped` or stacked | **Landing** — follow the open pull requests to merged (**Landing**); holds no builder slots |
| Row with `status = 'done'` / `'aborted'`, unfinished units remain | Report the outcome, then run **Remainder setup** — a new, smaller run over what's left — under **Autopilot** (asked first only when a project sets `autopilot: ask` or `off`, or the run was aborted by the owner) |
| Row with `status = 'done'`, everything merged | Report the outcome; a re-swarm requires the user to say so explicitly |

**Parallelism is an optimization, not the point.** The skill's promise is that the plan gets completed end-to-end without stopping. A plan that decomposes into a single serial chain still swarms — as a sequence of autonomous units — and setup reports that profile honestly rather than manufacturing fake parallelism.

The intended workflow: `/plan` generates the plan → `/swarm <ref>` (setup) → user reviews + `/commit` → **fresh session** → `/swarm <ref>` (run) → user reads `REPORT.md`.

**The core contract** is `/plan`'s **Batches** standard, applied to a whole run:
- Every question a human must answer is answered during Setup, and written into the plan.
- During Run, no agent stops to ask the user anything, and that includes the orchestrator. Agents make the call a senior developer would, build it to work, keep going, and record it as a call in the plan. At a genuine fork they still decide, but build the lean functional version and leave polish for a later pass.
- **Nothing parks for the owner unless it is critical** (`/plan`, **Batches**: irreversible, outward-facing, security or data exposure, money, or reversing an explicit owner decision). A fork in the road is not critical: decide it and build lean. Everything else ships through the normal pipeline.
- **UI is verified by code first, a headless browser second** (`/look`, **Headless**). This is every run's default and needs no setting. **No agent, and not the orchestrator, verifies in a headed browser on its own:** nobody drives the owner's shared window, and nobody launches a visible browser of their own. A visible browser appears only in `/swarm review`, which the owner runs. What neither code nor headless can verify is written down as unverified in the plan and the PR notes, and the unit moves on. Nobody spends time on UI that code or a headless browser cannot easily check.
- Calls, unverified items and critical parks all land in one numbered block in the plan. Only the critical parks wait on the owner; the rest they read when they choose.

## Branches live in worktrees

**The primary checkout belongs to the owner.** That is the repository root the owner's IDE has open. No swarm session or agent ever runs `git checkout`, `git switch`, `git reset`, `git stash` or a rebase there, and none writes the owner's branch. A run can take hours, and the owner keeps working in that checkout the whole time.

- **Every swarm branch is checked out in its own worktree under `.claude/worktrees/`:**
  - the integration branch `swarm/<plan_id>` at `.claude/worktrees/swarm-<plan_id>`;
  - each unit's branch in the worktree the Agent tool's `isolation: "worktree"` creates there;
  - a branch the review serves that has no worktree yet at `.claude/worktrees/review-<slug>`.

  A PR-mode plan whose code lives in another repository follows the same layout inside that repository (**Where the code lives**).
- **Where `.claude/worktrees/<slug>` really is.** In this skill that path is shorthand for
  `$(~/.reinstall-brain/tools/wt-path <slug>)`. It is the repo's `.claude/worktrees/<slug>` unless
  `/disk` moved worktrees to an always-attached external drive. Resolve it once when you create a
  worktree, and use the absolute path from then on. Claude Code's own agent worktrees follow the
  same rule through the `WorktreeCreate` hook, so take a unit's path from what the Agent tool
  returns.
- **Address a worktree by its path.** Git work goes through `git -C <worktree>`, and files are read and written at the worktree's absolute path. The orchestrator's own working directory stays at the primary checkout. Switching branches is allowed only inside a worktree the session or agent created itself.
- **Point other agents only at the integration worktree.** A path given to another agent (a tool to run, a dossier to read, research to build on) names `.claude/worktrees/swarm-<plan_id>`, never a unit's own worktree: unit worktrees are removed at merge, and an agent still holding that path then fails or reads nothing. When an agent must read a unit's work before it merges, record which agent holds that path, and repoint it to the integration worktree before removing the unit's worktree. (Swarm 051 removed a worktree three times while a running agent was reading from it: a tool, two county dossiers, the final reviewer's input.)
- **Branch without checking out.** Use `git worktree add -b <branch> <path> <base>` or `git branch <branch> <base>`. Git refuses to check out one branch in two worktrees, so when a branch is needed, use the worktree that already has it (`git worktree list`). Never move that branch out of its worktree.
- **Keep worktrees out of `git status`.** Unless `git check-ignore -q .claude/worktrees/` already succeeds, append `/.claude/worktrees/` to `.git/info/exclude`. That file is local to this clone, so the project's `.gitignore` stays the project's decision.
- **The brain has one copy.** The brain is the primary checkout's `brain/` folder. `reinstall-brain` resolves it through git's common directory, so a command run from any worktree of the repo reads and writes the primary checkout's brain, records and swarm state alike. A worktree's own `brain/` folder is a stale snapshot from its base commit: never read it or write it by path. The swarm's live state (`brain/.local/swarm.db`) is git-ignored and exists only in the primary checkout. From a checkout of **another** repository (a PR-mode target), run brain commands as `env -C <primary> reinstall-brain …`.
- **The bookkeeping stays in the primary checkout, shared with the owner.** The plan, `SWARM.md`, `REPORT.md`, the review handoffs and the brain records the run writes are read and written only there. The orchestrator edits them in the same files the owner has open and marks, so every `path:line` it gives points into the owner's IDE.
  - **Worktrees hold code only.** Their copies of the plan, `SWARM.md` and `brain/` are stale snapshots from the base commit. No session reads its state from them or writes them.
  - **No mid-run commits.** The orchestrator's edits sit uncommitted in the primary checkout beside the owner's own, and the owner may commit them whenever they like. At the end, the orchestrator commits just its bookkeeping paths, once (R4).
  - **Git never merges these files.** The integration branch never changes them, so the final fast-forward cannot conflict with them.

## Input

Optional argument: `$ARGUMENTS`

- `status` → **Status flow** (read-only)
- `abort` → **Abort flow**
- `report` → print the most recent run's `REPORT.md` path and summarize it
- `land [plan ref]` → **Landing**: follow a PR-mode run's open pull requests to merged, after the build run has ended. With no ref, every plan that has units still `shipped` or stacked
- `review [plan ref]` → **Review flow**: the owner's optional batch look, run from a **parallel session** while the run keeps going. Never the orchestrator's own session
- `prune [report] [path]` → **Prune flow**: review the repo's git worktrees (or the repo at `path`) and recommend which to remove; remove only what the user picks. `prune report` changes nothing. Swarm creates worktrees, so it owns cleaning them up
- A plan ref (`021`, `mvp 001`, filename fragment, or full path) → resolve using the same rules as `/plan` (check `meta.plan_path` on brain tasks first, then scan roots; ask if ambiguous), then route by the table above
- Empty → if exactly one run is `ready` or `running`, use it; otherwise list and ask

## Phase files — read before acting

Each phase's steps live in their own file in this skill's folder. Once the phase is inferred (or the argument names it), **Read its files BEFORE taking any action in that phase**: before writing a file, touching the brain, dispatching an agent or messaging anyone. Read them whole; this file holds only what every phase shares.

| Phase / argument | Read first |
|---|---|
| **Setup** (no `swarm_runs` row and no `swarm-run` record) | `<this skill's folder>/setup.md`, `<this skill's folder>/run-rules.md` (S4 copies it into SWARM.md), `<this skill's folder>/machine-budget.md`; plus `<this skill's folder>/pr-mode.md` when the plan carries `**Mode:** pr` |
| **Remainder setup** (`done` / `aborted` with unfinished units, once the owner says yes) | `<this skill's folder>/setup.md` (its **Remainder Setup** section runs S1–S5 again), plus the other Setup files |
| **Run** (`ready`) and **Resume** (`running`) | `<this skill's folder>/run.md`, `<this skill's folder>/run-rules.md`, `<this skill's folder>/machine-budget.md`, the plan skill's `autopilot.md` (`../plan/autopilot.md`); plus `<this skill's folder>/pr-mode.md` for a PR-mode plan, or when a review is announced or its handoff arrives; plus `<this skill's folder>/land.md` before a PR-mode run enters **Landing** after R4 |
| **Landing** (`land`, or a `done` PR-mode row with units still `shipped` or stacked) | `<this skill's folder>/land.md`, `<this skill's folder>/pr-mode.md`, `<this skill's folder>/machine-budget.md` |
| `review` | `<this skill's folder>/review.md` |
| `status`, `abort` | `<this skill's folder>/status.md`; `abort` also `<this skill's folder>/machine-budget.md` |
| `prune`, `prune report` | `<this skill's folder>/prune.md` |
| `report` | nothing more: the **Input** line above says what to do |

**Where each section lives.** The files cite each other by bold section name. When a step relies on a section whose file is not loaded yet, Read that file first.

| Section | File |
|---|---|
| **Branches live in worktrees**, **Input**, **Brain schema**, **Model tiers** (with **Escalation**, **How a swarm dispatches a tier**, **Checking what was served**, **When the tiers are missing**), **Global rules**, **Project overrides** | this file |
| **Setup Flow** (S1–S5), **Remainder Setup** | `<this skill's folder>/setup.md` |
| **Run Flow** (R1–R4), **Resume** | `<this skill's folder>/run.md` |
| **Run rules** (the agent protocol) | `<this skill's folder>/run-rules.md` |
| **Machine budget** | `<this skill's folder>/machine-budget.md` |
| **Team repositories** (with **Where the code lives** and the batch look) | `<this skill's folder>/pr-mode.md` |
| **Landing** | `<this skill's folder>/land.md` |
| **Review flow** (V1–V9) | `<this skill's folder>/review.md` |
| **Status flow**, **Abort flow** | `<this skill's folder>/status.md` |
| **Prune flow** | `<this skill's folder>/prune.md` |

## Brain schema

Swarm needs the project's brain (`reinstall-brain where` prints it; with none, stop and tell the
owner to create one with `reinstall-brain init`). It keeps two kinds of state there, and never
touches a brain any other way than through `reinstall-brain`:

| What | Where | Committed | How |
|---|---|---|---|
| **Live state:** runs, units, review holds, status events | `brain/.local/swarm.db` | no, local to this machine | `reinstall-brain kitdb swarm "<sql>" [--json]` |
| **Durable outcome:** one record per finished run | `brain/swarm/<id>-<slug>.md`, type `swarm-run` | yes | `reinstall-brain new swarm-run …` at the run's end (R4, Abort) |
| **Working documents:** `SWARM.md`, `REPORT.md`, review handoffs | `brain/swarm-docs/<plan_id>/` | yes | ordinary files the orchestrator writes |

The working documents cannot sit beside the records: every `.md` file under `brain/swarm/` is read
as a record of the registered type, and one without frontmatter fails `reinstall-brain lint`.

**Before any flow, ensure the live tables exist** (idempotent, safe on every invocation):

```bash
python3 <this skill's folder>/swarm_db.py init
```

It applies `<this skill's folder>/schema.sql` through `kitdb`, and on first use imports any swarm
history an older kit left in `brain/.local/legacy-swarm.json`, so time estimates keep learning from
earlier runs. Every other
read and write is a plain `kitdb` call, from the primary checkout or any of its worktrees:

```bash
reinstall-brain kitdb swarm "SELECT id, status FROM swarm_runs WHERE plan_path = 'brain/plans/002_….md' ORDER BY id DESC LIMIT 1" --json
reinstall-brain kitdb swarm "UPDATE swarm_units SET status = 'working', model = 'sonnet/medium', updated_at = datetime('now','localtime') WHERE run_id = 3 AND unit_key = 'U2'"
```

- **A write prints nothing, and `INSERT … RETURNING` returns nothing.** After inserting a run, read
  its id back with a `SELECT` (`… WHERE plan_path = '…' ORDER BY id DESC LIMIT 1`).
- **Keep the percent sign out of `kitdb` SQL** where you can (use `instr()` rather than `LIKE '%x%'`):
  on Windows the CLI is a `.cmd` shim and cmd.exe expands `%…%` in its arguments.
- **`swarm_runs.id` is local to this machine.** Two people's run 1 are different runs. Anything
  meant for other people names a run by its record id or by plan and date, never by that number.

The tables (`schema.sql` holds the exact DDL):

- `swarm_runs` — one row per run: `plan_id`, `plan_path`, `status` (`ready`, `running`, `done`,
  `aborted`), `swarm_dir` (the run's `brain/swarm-docs/<plan_id>/`), `integration_branch`,
  `base_commit`, `started_at`, `completed_at`, `notes`, `orchestrator`, and `record` (the
  `swarm-run` record's id, once written).
- `swarm_units` — one row per unit: `unit_key`, `title`, `plan_phases`, `depends_on`, `resources`,
  `territory`, `model`, `model_reason`, `reviewer_model`, `status` (`pending`, `working`, `review`,
  `parked`, `shipped`, `merged`, `failed`, `skipped`), `branch`, `updated_at`, `result`, `lane`,
  `kind`, `pr`.
- `swarm_holds` — shared state a review session has borrowed from a live run.
- `swarm_unit_events` — every unit status change, with its UTC time.

`swarm_unit_events` is written by triggers, never by hand, so the timing record survives an
orchestrator that forgets. A run that started before the table existed can be **backfilled** from
its host's records (a PR's first commit → `working`, opened → `shipped`, merged → `merged`) with
`source = 'backfill'`. Leave out any stage that included waiting on the owner, so the estimates
learn work time, not waiting time.

`swarm_runs.status` is what makes phase inference work across sessions — keep it accurate at every transition.

`swarm_runs.orchestrator` is the name other sessions use to message the run's orchestrator session (the
name `ListAgents` reports as "This session is …"). `swarm_holds` records shared state a review session
has borrowed from a live run (see **Review flow**): one row per resource tag, open while `released_at`
is empty.

`swarm_units.model` holds the tier the unit was last dispatched on, as `<model>/<effort>` (such as
`sonnet/medium`; a row from before 2026-12-04 may hold an old agent type name such as
`swarm-sonnet-medium`, read as the same pair, **Model tiers**), and `model_reason` holds the signals
behind it and any difference between what was asked for and what was served. `reviewer_model` holds
the reviewer's tier in the same form.
Setup writes the proposal and the orchestrator overwrites them when it dispatches, so the row always
records what actually ran and why.

`parked`, `shipped`, `lane`, `kind` and `pr` serve PR-mode runs (see **Team repositories**): `parked`
is built and held for the owner, normally only for a critical issue (see **Team repositories**);
`shipped` has an open PR on its way through the team's CI and review; `merged` then means the team
merged it.

### The `swarm-run` record

Live state stays on one machine, and a brain must not keep in `.local/` what other people need to
see. So when a run ends (R4 step 6, or **Abort flow**), its outcome becomes a record that is
committed with the run's bookkeeping.

**The type is built in.** `swarm-run` is a record type of the brain itself (records anywhere under
`brain/swarm/`), so nothing is registered. Setup (S4) and finalize (R4) may still run
`python3 <this skill's folder>/swarm_db.py register`: it only says so. An older `brain/brain.yaml` that
lists `swarm-run` under `types:` with `path: swarm` is harmless.

**Write the record** from a body file (a temp file outside the repo). `new` places a `path`-type
record at `brain/swarm/<id>-<slug>.md` and prints its `id` and `path`:

```bash
reinstall-brain new swarm-run "Swarm <plan_id>: <one-line outcome>" --body-file <tmp>/run.md \
  --tag swarm --author "claude (for <owner>)" \
  --set meta.plan_id=<plan_id> --set meta.plan_path=<plan path> \
  --set meta.swarm.verdict=<done|aborted> --set meta.swarm.merge_target=<branch or "left for review"> \
  --set meta.swarm.started=<started_at> --set meta.swarm.ended=<completed_at> \
  --set meta.swarm.units=<n> --set meta.swarm.merged=<n> --set meta.swarm.failed=<n> --set meta.swarm.skipped=<n> \
  --set docs=swarm-docs/<plan_id>/<REPORT file>,swarm-docs/<plan_id>/<SWARM file> \
  --set status=<done for a finished run, dropped for an aborted one> --set completed=<completed_at as ISO 8601> --json
```

`<owner>` is the person the run works for: `git config user.name` unless they have said otherwise.
Every brain write the swarm makes carries that `--author` (and `--log` lines the same form), so the
record says who it was written for. The body holds what a later reader needs without the local
database:

- **Outcome:** the verdict, wall-clock, and whether the integration branch merged or was left.
- **Units:** one table row per unit: key, title, final status, the tier (model and effort) it finished on, fix
  cycles, and the one-line `result` (with the PR for a PR-mode unit).
- **Timing:** the setup profile's expectation against the actual wall-clock.
- **Where to read more:** the report and the plan's `## Review` block.

Then store the id (`UPDATE swarm_runs SET record = '<id>' WHERE id = <run>`), run
`reinstall-brain lint` (it must report 0 errors), and commit the record's path with the rest of the
bookkeeping. Landing appends to the record when it ends: `reinstall-brain set <id>
meta.swarm.merged=<n> --log "claude (for <owner>): landing done, <n> merged, <n> failed"`.

## Model tiers

The one home for which model and reasoning effort a subagent gets. `/swarm` uses it for every
builder, fixer and reviewer it dispatches, and `/orchestrate` (or any session handing work to
agents) uses the same ladder. The tables come first and hold for any session; what a swarm run
records and checks follows them.

**A tier is a (model, effort) pair, chosen per Agent call.** The Agent tool takes `model` and
`effort` on each call. **This skill explicitly asks for a per-call `effort` on every dispatch**, and
for an explicit `model` on every dispatch too: the Agent tool sets a per-call effort only when a
skill or the owner asks for one, and a call without `model` inherits the orchestrator's model.

- **Models, by alias only: `haiku`, `sonnet`, `opus`.** "project should always use latest public
  version for all models" (Tyler, 2026-12-04): an alias resolves to the newest public version the
  running Claude Code knows. Never name a dated or versioned model id here, in an agent definition or
  in a project override.
- **Never a Fable subagent.** "we really just don't want fable subagents ever" (Tyler, 2026-12-04).
  Never pass `model: fable`, never dispatch `subagent_type: "fork"` (a fork always runs on the
  orchestrator's model), and never leave `model` out (an omitted model inherits it). A subagent on
  the orchestrator's own model is otherwise fine: an Opus orchestrator may dispatch Opus agents.
- **Effort: medium by default.** "medium reasoning effort is typically all that is required for most
  tasks" (Tyler, 2026-12-04). Medium is the default on every model. Low is for mechanical work. High
  needs a reason you can name: judgment whose failure cascades, a gate, the final integration review.
  `xhigh` and `max` are not used unless the owner asks for them.

### The ladder

| Rung | Model · effort | For a task that is… |
|---|---|---|
| 1 | haiku · low | **mechanical**: a lookup, a search, fetching or gathering pages and files, a mechanical edit from an exact list (a rename, a string swap), a grep-level check |
| 2 | sonnet · low | **very simple**: a copy or label sweep, config plumbing, an explicit item list in one or two files |
| 3 | sonnet · medium | **typical and well defined** (the default): the brief names the files and items, the territory is one module or follows an existing pattern, verification is concrete |
| 4 | opus · medium | **two notches above average**: exactly one unstarred signal from the table below, or a narrow ★ task that has no pattern to copy |
| 5 | opus · high | **three notches above average**: a ★ signal with reach (dependents, several packages, an open fork), or two or more signals |

Other pairs are allowed when the reason is named, and are recorded with it: `haiku · medium` for
mechanical work that must read and condense (summarising fetched pages), `sonnet · high` as the
effort step for a Sonnet task that failed on thoroughness (**Escalation**). "One rung up" means the
next row of the ladder.

A brief that is self-contained and fully specified (objective, the items copied in, territory, what
not to touch, how to verify) is narrow, pre-specified work, and Sonnet does it well. So **`sonnet ·
medium` is the default**, Haiku takes work with no judgment in it, and a task goes to Opus only when
a signal applies. Lean toward the cheaper, faster rung: when a task sits on the line between two
rungs, pick the lower one and let review and **Escalation** catch a miss. A wrong low pick costs one
review cycle, while a wrong high pick costs time and tokens on every task it touches.

| Signal | Why it needs Opus |
|---|---|
| ★ Touches state outside git (a live database, a deploy; a swarm unit's resource tag) | A mistake there is not undone by reverting a branch |
| ★ Is a gate | Everything after it trusts its result |
| ★ Algorithm, scoring, concurrency, auth, permissions or security work | Correctness depends on reasoning, not on following a pattern |
| Two or more tasks depend on it | A weak result spreads to every task after it |
| Its territory spans modules and the codebase has no pattern to copy | The design is being invented, not repeated |
| The brief leaves a genuine fork open ("decide X") | The call is the work |
| Builds on an upstream call marked `uncertain`, or on a conflict the orchestrator resolved | Its footing moved after the brief was written |
| A retry of a task whose earlier attempt failed (a remainder-run unit) | It has already beaten one attempt |

Do not move a task up a rung out of general caution. Each step up, on either axis, needs a reason
you can name.

**Narrow ★ tasks build on Sonnet, reviewed by Opus.** A ★ signal is about what's at stake, not
always about how hard the work is. When a ★ task is **narrow** (one clause, one function, or one
file) and **copies a pattern the codebase already has** (the brief names the precedent), and it has
no other signal (no dependents, no open fork, nothing outside git), build it on `sonnet · medium`
and give it an `opus · high` reviewer. The builder follows the pattern, and the Opus reviewer judges
whether the result is safe. Record `narrow ★, pattern <precedent>` with the pick. A narrow ★ task
with no pattern to copy goes to `opus · medium`. Work outside git and gates never take this route:
they stay on Opus.

**Reviewers** use the same pairs. A reviewer is never the agent that built the work.

| Model · effort | Reviews |
|---|---|
| opus · high | Gates, tasks whose failure cascades, a narrow ★ task built on Sonnet, and the final integration review (R3), which is always this pair |
| opus · medium | A task built below Opus that reports an `uncertain` call, and a task that asked for Opus but ran lower |
| sonnet · medium | **Default reviewer** |
| sonnet · low | A checklist review of a rung 1 or rung 2 task: files changed match the territory, grep-level checks, the project's checks pass |

**Escalation.** A pick that turns out too low costs a review cycle, not a stalled run. Each step goes
along the axis the failure points at:
- **Judgment** (the wrong approach, a missed edge case, a misread of the brief) → **the model axis**.
  The first fix runs at least on `opus · medium`, or one rung above the task's if that is higher. A
  weaker model does not reason its way out by thinking longer.
- **Thoroughness** (items on the list missed, a check not run, verification skipped or shallow, work
  stopped early) → **the effort axis**: the same model, one effort up (low → medium → high). The
  model understood the task and did not finish it.
- **Mechanical** (lint, one failing check with an obvious cause) → the same pair.
- **Second fix cycle:** always `opus · high`, whatever the findings.
- **A hung or dead agent re-dispatched** (the swarm's watchdog): one rung up the ladder.
- **Run-level:** when two tasks built below Opus fail review on judgment in one run, the picks are
  too loose for this work. From then on, every task not yet dispatched and not pinned by the owner
  goes out one rung higher. Record this as an amendment.

**The orchestrator itself** runs on whatever model and effort its session was started with. It
makes the tier calls and resolves every merge conflict, so it should be Opus or above: a Fable
orchestrator leading Opus, Sonnet and Haiku agents is the intended shape. On a session below Opus
(Sonnet or Haiku), the run says so in its dispatch message (R1), names that its own tier calls and
conflict resolutions run on that model, and notes it in REPORT.md; the owner restarts on Opus or
Fable if they want to. Its agents still follow the ladder, so it may dispatch above its own model.

### How a swarm dispatches a tier

Every swarm agent goes out as the **`swarm-agent`** type (`.claude/agents/swarm-agent.md`) with
the pair passed on the call: `subagent_type: "swarm-agent"`, `model: "<haiku|sonnet|opus>"`,
`effort: "<low|medium|high>"`. The type holds what every swarm agent shares and the call cannot
pass: the `disallowedTools` line, the Bash guard hook (`bash-guard.py`) and the protocol preamble.
Its own `model: sonnet` and `effort: medium` are only the fallback when a call leaves them out.
The `disallowedTools` line keeps out tools no unit uses (artifacts, workflows, questions to the
owner, the owner's mail, calendar, accounting and chat connectors): their definitions cost about
35k tokens on every turn of every agent (measured 2026-11-12: 121k → 87k at the start). Research
tools (Firecrawl, web search, Monitor) stay. If a unit ever needs a blocked tool, take it off that
line.

Verified 2026-12-04 on Claude Code 2.1.334: an agent type whose definition says `sonnet`/`low`,
called with `model: haiku, effort: high`, was served `claude-haiku-…` at high effort, its Bash hook
refused a `cd … && git` call, and its disallowed tools were absent. A per-call pair overrides the
definition's, and the definition's restrictions and hook still apply.

**Recording.** `swarm_units.model` and `reviewer_model` hold the pair as `<model>/<effort>`
(`sonnet/medium`), and `model_reason` the signals behind it and any difference between what was
asked for and what was served. A row written before 2026-12-04 holds an old agent type name
(`swarm-<model>-<effort>`, such as `swarm-sonnet-medium`): read it as that pair (`sonnet/medium`)
and write the new form when the unit is next dispatched.

**Who decides.** Setup proposes (S2) and the owner can pin (S3). The orchestrator makes the final
call when it dispatches (R2): it re-runs the tables with what the run has shown so far, and records
the pair and the signals that decided it. It may move an unpinned unit either way. A pinned unit
keeps its pair at dispatch. Escalation after a failure applies to every unit, pinned or not.

**When the tiers are missing.** Agent definitions load when a session starts.
- **No `swarm-agent` type** (the Agent tool answers "Agent type not found": a session started
  before the definition was linked, or a project installed without it). If the session still has
  the retired `swarm-<model>-<effort>` types loaded, dispatch any of them (`swarm-sonnet-medium`)
  with `model` and `effort` passed as usual: the call's pair overrides the type's, and it carries
  the same restrictions and hook. Otherwise
  dispatch `general-purpose` with `model` and `effort` passed. That type has neither the tool
  restrictions nor the Bash guard: lead every prompt with the **Never make the owner approve a
  command** rule under a bold heading. Either way, say so in the dispatch message and tell the
  owner a fresh session picks the type up (the session-start hook links it; at worst the session
  after that one).
- **The Agent tool takes no `effort`** (an older Claude Code). Pass `model` only. The work then runs
  at the definition's medium (`swarm-agent`) or at the orchestrator's effort (`general-purpose`).
  Record the served effort; a unit that wanted high is reviewed one rung higher than planned
  (**Checking what was served**), and a unit that wanted low simply costs a little more.
- **`model` cannot be set either.** A `general-purpose` agent would inherit the orchestrator's model,
  which may be Fable. Dispatch only through a type that names its own model (`swarm-agent`, or a
  retired swarm type), and if there is none, say so and stop dispatching until the owner restarts.

**Checking what was served.** The pair you request is not always what runs:
- **Why it can differ.** Some Claude Code versions have ignored a requested subagent model
  (anthropics/claude-code#83920, #97588), and the `CLAUDE_CODE_SUBAGENT_MODEL` settings can override
  it. The VS Code UI can also show a subagent's model wrongly (#97634), so it is not evidence.
- **Where the truth is.** Every assistant message in a subagent's transcript records the model the API
  served and the effort it ran at. Read them from the transcript the Agent tool's launch result names
  as `output_file`:
  `jq -r 'select(.type=="assistant") | "\(.message.model) \(.effort)"' <output_file> | sort | uniq -c`.
  A pair is honoured when the served model's family matches (`claude-sonnet-…` for `sonnet`) and
  the effort matches. That file's format is internal to Claude Code: extract only those fields, never
  read the whole file, and if they cannot be parsed, record the served pair as `unverified`.
- **When it differs.** A unit that ran above its pair costs more and needs nothing else. A unit that
  asked for Opus and ran lower gets an `opus · medium` reviewer or higher (R2 step 3). One that ran
  at a lower effort than asked is reviewed one rung higher than planned.

### Other accounts

A machine can hold several Claude and ChatGPT subscriptions (`/sub-switcher`; `reinstall-brain sub` lists
them). The Agent tool always runs on the lead's own account, so work for another account goes out as a
**headless worker**: one `claude -p` or `codex exec` process on that account, through cross-model's runner.

**When.** Only two cases; otherwise every unit goes out through the Agent tool as above.
- **Spill-over.** **Plan usage** reads past the threshold and its JSON names an account with `room`. Instead
  of pausing, new units go **down the owner's priority ladder**: the highest account with room, of either
  brand (`reinstall-brain sub next --after <the lead's brand/name> --json`). The account decides the brand,
  and the brand decides the model column below. `peer.mjs --account auto` takes the highest account of one
  brand with room, for a role that must stay on that brand.
- **On request.** The owner or the plan names an account or a brand for a unit or a role ("run the
  front-end units on ChatGPT", "use the work account"). SWARM.md records it per unit as `account:`.

**The ChatGPT column.** A unit that goes to a ChatGPT account takes the rung's equivalent. Model names change:
take them from `/cross-model`'s `models.md` and probe a model once before a run relies on it.

| Rung | Claude | ChatGPT (Codex) |
|---|---|---|
| 1 | haiku · low | gpt-6-luna · low |
| 2 | sonnet · low | gpt-6.2-sol · low |
| 3 | sonnet · medium | gpt-6.2-sol · medium |
| 4 | opus · medium | gpt-6.2-astra · medium |
| 5 | opus · high | gpt-6.2-astra · high |

**Never a Fable worker** on any account: a Claude worker's `--model` is `haiku`, `sonnet` or `opus`.

**Dispatching one.** The orchestrator makes the unit's worktree itself (no Agent `isolation`):
`git worktree add -b swarm/<plan_id>-<unit_key> "$(~/.reinstall-brain/tools/wt-path swarm-<plan_id>-<unit_key>)" <integration sha>`.
It writes the brief (SWARM.md's unit brief, then the agent protocol from `run-rules.md`, then the unit key,
run id, the primary checkout's path and the branch, already created) to `<run dir>/units/<key>/brief.md`,
and starts the worker in the background (Bash `run_in_background`):

```bash
node ~/.reinstall-brain/skills/cross-model/scripts/peer.mjs --provider anthropic|openai \
  --account <name>|auto --model <alias or id> --effort <low|medium|high> \
  --sandbox write --allow-bash --cd <the unit's worktree> \
  --prompt-file <run dir>/units/<key>/brief.md --out <run dir>/units/<key> --timeout 3600 --label <key>
```

- Its completion arrives as the background command's notification. `run.json` says which account and model
  ran (`account`, `resolved_model`), the exit and, when a sign-in expired, `auth` with the command the owner
  runs; `output.md` is the unit's report in the protocol's shape.
- Review it like any unit (R2 step 3). The reviewer goes through the Agent tool on the lead's account, unless
  the lead is past the threshold too; then it is a headless worker as well, read-only (`--sandbox read`).
- A headless Claude worker has no `swarm-agent` Bash guard: the protocol's **Never make the owner approve a
  command** rule leads its brief. A Codex worker runs in its `workspace-write` sandbox, which keeps it inside
  the worktree and off the network; a unit that needs the network stays on a Claude account.
- A worker that exits on `auth` is not a failure of the unit: re-dispatch it on another account with room,
  and tell the owner the sign-in to redo (`reinstall-brain sub login <name>`, theirs to run).

**Recording.** `swarm_units.account` holds `<brand>/<name>` (`claude/work`, `chatgpt/default`) for a
headless unit and stays empty for one on the lead's own account; `model` holds the pair as usual
(`gpt-6.2-sol/medium`). REPORT.md lists the units each account ran.

---

## Global rules

- **Phase inference is silent.** Never ask "setup or run?" — the brain state answers it.
- **Setup is conversational, run is autonomous.** All human judgment is front-loaded into S3.
- **The plan file remains the source of truth for what** (and its `## Review` block for what waits on the owner); SWARM.md for who/when; REPORT.md for what actually happened.
- **One swarm per plan at a time.** A `ready` or `running` row blocks a second setup for the same plan.
- **Point at the line.** Every message to the owner that mentions part of the plan, `SWARM.md` or `REPORT.md` cites its path and line, looked up just before sending (`/plan`, **Pointing at a line**). The files themselves name parts by stable ids (unit keys, D-numbers, review item numbers), never by line.

## Plan usage

A run cut off by the account's plan limit leaves half-done units in worktrees. `~/.reinstall-brain/tools/usage --json` gives the 5-hour and weekly windows (`used`, `resets_at`), the threshold (90% unless set) and `past_threshold`; each `Agent` spawn past it also brings a reminder.

- **Read it at each wave boundary**: in R2 before dispatching a new round, and at Resume before re-entering the loop. Not between.
- **Under the threshold**, or no figure: carry on and say nothing about usage.
- **At or past it, with another account that has room** (`room` in the JSON, or `reinstall-brain sub usage`): keep going on it (**Model tiers**, **Other accounts**: down the ladder). Say so in one line.
- **At or past it, and no account has room**: dispatch nothing new. Units in flight finish, are reviewed and merged as usual. Then pause: the run stays `running` so Resume picks it up; REPORT.md and the `swarm-run` record name the units left and when the window resets. Tell the owner that time.

## Project overrides

The project's settings (`reinstall-brain settings`) — `swarm.maxAgents` (default 4) caps how many units build at once (**Machine budget**); `swarm.checks` is the project's verification command list (reviewers run these verbatim; when absent, setup records the project's named `commands.check` and `commands.test` in SWARM.md, `/plan` **Checks**); `rules."swarm"` applies as an additional instruction. For PR-mode plans (see **Team repositories**):

| Key | What it holds |
|---|---|
| `swarm.worktree.pool` | `{ "acquire": "<command>", "release": "<command>", "list": "<command>", "size": <n> }` — the slot pool (**Where the code lives**); `<lane>`, `<branch>`, `<base>` and `<slot>` are substituted, and `acquire` prints the slot's path on its last line |
| `swarm.worktree.pool.prune` | A command that drops build output from every free slot, when `release` does not already do it |
| `swarm.land` | `{ "maxAgents": <n>, "watch": "<command>" }` — **Landing**: how many fix and replay agents work at once (default 2), and the background watcher that exits when any of `<prs>` changes state |
| `swarm.watch` | The project's CI watcher: what reruns infrastructure reds, and where it logs; the orchestrator dispatches no fix for a red the watcher will rerun |
| `swarm.worktree` | `{ "create": "<command>", "remove": "<command>" }` for a target checkout outside the session's repo; `<slug>` and `<branch>` are substituted. Put the worktree at `.claude/worktrees/<slug>` in the target, and include the repo's own bootstrap in `create` |
| `swarm.machine` | `{ "heavySlots": <n>, "weights": { "<text>": <n> \| "all" }, "nice": <0–19>, "waitMax": <s>, "minFreePct": <n>, "memWait": <s>, "serverSlots": <n>, "serverWait": <s>, "env": { "<NAME>": "<value>" } }` — the machine budget (**Machine budget**): how many heavy slots there are (default 2); how many slots a step takes when its command line contains the text (`"all"` for a native or production build); the priority drop (default 10); how long a step waits for slots before running anyway (default 900); the share of free memory below which memory counts as short (default 10) and how long a step waits for it to ease (default 300); how many leased servers run at once (default 2) and how long `serve` waits for one (default 600); and caps exported to each step (a test runner's maximum workers, a build tool's "no daemon" switch) |
| `swarm.resources` | `{ "<path glob>": "<tag>" }` — shared local state a unit touching that path holds: a fixed-port dev server, the one local database, the package install |
| `swarm.review` | The team's review tool, run against a pushed PR (`<pr>` is substituted); it replaces the swarm's reviewer agent. Or `"team"`: the team's bot reviews every PR itself, so nothing reviews before the push |
| `swarm.ship` | `ready` \| `draft` \| `ask` (default `ask`) — the owner's standing ship policy |
| `swarm.look` | `none` \| `batch` \| `per-slice` (default `none`) — whether user-facing slices wait for the owner's look. `none`: they ship once verified by code, then headless |
| `swarm.reviewStack` | How `/swarm review` serves a look (below) |
| `prune` | `{ "staleDays": <n>, "keep": ["<glob>", …] }` — **Prune flow**: days without a commit or file change before a worktree counts as stale (default 14), and branch or folder globs never recommended for removal (also honoured by `worktree-sweep`) |

`swarm.reviewStack` keys (`<app>` and `<checkout>` are substituted; every key is optional):

| Key | What it holds |
|---|---|
| `shared` | A command that exits 0 when the shared stack every app sits behind (a proxy, an auth service) is up |
| `sharedStart` | How to start that stack when it is down: a command, or a skill to invoke |
| `serve` | The long-running command that serves one app from one checkout |
| `port` | A command printing the port that app listens on |
| `tag` | The resource tag serving that app holds, matching the tags units carry (e.g. `port:<app>`) |
| `holdAlso` | Tags the whole review holds, such as the local database its fixtures live in |
| `restore` | Path globs the dev server rewrites in a checkout; their uncommitted changes are restored when a server stops |
| `logs` | The directory server logs go to |

```bash
reinstall-brain settings --json 2>/dev/null | jq -r '.swarm.maxAgents // 4, ((.swarm.checks // []) | join(" && ")), (.swarm.ship // "ask"), (.swarm.look // "none"), (.rules."swarm" // empty)' 2>/dev/null
reinstall-brain settings --json 2>/dev/null | jq '.swarm.reviewStack // empty' 2>/dev/null
reinstall-brain settings --json 2>/dev/null | jq '.swarm.machine // empty' 2>/dev/null
```
