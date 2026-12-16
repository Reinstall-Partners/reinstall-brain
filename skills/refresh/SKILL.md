---
name: refresh
description: Bring an epic and its plans, one plan, or the whole repo up to date with what really happened. Reconciles plan and epic status against brain tasks, git, live claims, jobs, swarm runs and handoffs; finds stale handoffs, dependency gaps, lost jobs, settled claims and old worktrees; keeps `reinstall-brain meter` current. Writes plan and epic status itself, applies only safe bookkeeping on its own, and asks before anything destructive. Use when the user types /refresh, or says "where does this really stand", "the meter looks wrong", "tidy up after that run", "catch the plan up".
argument-hint: "[epic:REF|plan:REF]"
---

# Refresh

The plan and epic files are the source of truth for how work is ordered and how far it has come, and
`reinstall-brain meter` reads them. They drift: a phase lands in git but its plan still says open, a task is
closed by hand, a session ends without clearing its claim, a job's monitor dies, a swarm finishes and leaves its
worktrees. `/refresh` gathers that evidence in one deterministic report, settles what is mechanical, writes what
needs judgement, and asks the user about everything else.

| Argument | Scope |
|---|---|
| `epic:REF` | the epic and every plan its slices cover or its Members section names |
| `plan:REF` | that plan |
| (none) | the whole repo: every open plan and epic, and all its worktrees |

Run it in the repo whose brain owns the plan or epic. In a hub, run it in the spoke (`env -C <spoke path> …`).

## 1. Gather

```bash
reinstall-brain refresh [epic:REF|plan:REF] --json
```

It only reads (no network: ahead and behind are as last fetched). The report holds `scope`, `git`, `plans`
(each phase as the plan marks it, its linked task, readiness and handoff), `epics`, `claims`, `jobs`, `swarm`,
`worktrees`, and `findings`. Each finding has a stable `id`, the `subject` it is about, `evidence`, and an
`action` when a safe, mechanical change would settle it (else null: it needs judgement).

If the user wants the remote's current state first, run `git fetch --prune` once, then gather again.

## 2. Check the evidence

Never act on a finding's message alone. Open what it points at:

| Kind | What to check |
|---|---|
| `task-behind-plan` | The plan marks the phase done. Read its `**Status:**` line and proof. |
| `phase-behind-task` | The task is done but the plan is not. Read the task's log and `git log` for the phase's work. |
| `plan-behind-git` | Commits name the plan after its file last changed. Read them (`git show --stat`). |
| `plan-finished`, `plan-closed-open-tasks` | Whole-plan status disagrees with its phases or tasks. |
| `stale-handoff` | A handoff or `left_off` note outlived its phase. |
| `dependency` | A phase or slice depends on something missing, finished, or circular. |
| `epic-differs`, `epic-unlinked` | A slice and its plan phases disagree, or a slice names work the meter cannot find. |
| `claim-settled`, `claim-stale` | A claim with evidence it is over, or with only its age. `reinstall-brain working` shows every session. |
| `job-lost` | A job with no heartbeat. Its process may still run: say so. |
| `swarm-attempts` | Open swarm attempts. `/swarm status` and `/swarm resume` own them; refresh never changes swarm state. |
| `worktree-landed`, `worktree-ask` | The sweep's verdict and why, and any protection refresh adds. |
| `blocker-verified`, `blocker-pending`, `blocker-unresolved`, `blocker-preserved` | Tasks sharing explicit `meta.prerequisites` (`pr_merge` on repository + number + intended branch + checkout, including squash merges; `installed_build` verified separately). Grouped into one finding per shared blocker set. Incomplete, conflicting, or inaccessible evidence stays unresolved. |

When the evidence conflicts (git says shipped, a reviewer note says reopened), resolve it before writing, or ask.

## 3. Write plan and epic status

This is the skill's part; the CLI never writes prose.

- **Phases.** Finish a phase whose work is proven with `reinstall-brain plan finish REF PHASE --proof "<commit,
  check or evidence>"` (it also closes the linked task). Tick proven checklist items with `reinstall-brain plan
  tick REF PHASE ITEM`. A phase that is partly done keeps its status; add one dated line under it saying what
  landed and what is left.
- **Plan header.** Change `**Status:**` only on evidence. Keep the old value on the same line
  (`**Status:** done · **Previous status:** active`), as `reinstall-brain cleanup` does. Retire a finished or
  dead plan with `reinstall-brain cleanup finish REF` / `cleanup drop REF` (preview first, `--yes` on the user's word).
- **Handoffs.** Never delete one. Add a first line `Superseded YYYY-MM-DD: phase N done (<evidence>).` to a stale
  `## Session handoff N` section, and clear a stale `left_off` only with a log line
  (`reinstall-brain set <id> left_off="" --log "<agent>: phase N done, handoff settled"`).
- **Dependencies.** Fix a typo'd or renamed dependency in place. A real gap (work nobody has planned) goes to the
  user as a question, not into the file.
- **Epics.** Run `reinstall-brain epic sync REF` (it closes only tasks the epic's own cells prove done), then
  rewrite the epic's **Where it stands** from the gathered facts. Never reorder tracks, slices or the owner's
  queue, never drop a slice, and leave rankings and pins to the owner (`/epic` owns those changes).
- **Order and history.** Keep phase and slice order, numbering, decision logs and earlier status text. Add; do
  not rewrite the past.

## 4. Safe changes

Findings with an `action` are settled by the CLI, only when named, with every fact checked again at the moment of
the change. Preview first, then apply:

```bash
reinstall-brain refresh [scope] --select <id> [--select <id>]... --json          # preview: nothing changes
reinstall-brain refresh [scope] --select <id> ... --yes --author "<agent> (for <owner>)" --json
```

If any named id is unknown or no longer actionable, the whole call is refused and nothing changes: gather again.

| Action | What it does | Ask first? |
|---|---|---|
| `close-task` | closes a task whose plan already marks its phase done | No: show the list, then apply |
| `stop-job` | ends the watch of a lost job whose monitor is confirmed gone (kills nothing) | No: show the list, then apply |
| `reconcile-blocker` | clears proven waits (or finishes tasks with `on_prerequisites_met: done`) once every prerequisite passes, logging prior state and evidence; preserves owner decisions, managed tasks, unrelated `blocked_by`, and concurrent edits | No for enrolled work (`--select enrolled --yes`); preview and confirm for manual `--select blocker:<id>` |
| `clear-claim` (`needs: evidence`) | clears another session's claim on an item its file marks done or dropped, or whose file or worktree is gone | Yes: name the session and item |
| `clear-claim` (`needs: owner-confirmation`) | a claim resting on age alone | Only after the owner confirms that session ended; then add `--owner-confirmed` |
| `remove-worktree` | removes a landed, clean, idle, unlocked worktree through `worktree-sweep`, which re-checks it | Yes, always |

Ask through the question tool, one numbered list per kind with the evidence for each, largest worktrees first:
"Apply all N", "Let me pick", "None for now". Apply only what the user picked.

## 5. Verify and report

Gather again with `reinstall-brain refresh [scope] --json` and read `reinstall-brain meter [ref] --json`. Report in
plain words: what changed in which files (as links), what the CLI applied, what was refused and why, what still
needs the owner (each with its evidence), and the meter's percent before and after.

## Rules

- **Age is not evidence.** A quiet session may be paused, not gone. Never clear another session's claim without
  evidence or its owner's word, and never quietly: every clear is a recorded event naming who cleared it and why.
- **Never remove** a worktree that is dirty, unpushed or unmerged, locked, host-managed (agent and thread
  worktrees a host app makes, and `refresh.hostManaged` globs), the current session's, used by a live claim,
  owned by a running swarm, or uncertain in any way. Those that need the owner's pick go to `/swarm prune`.
- **Never** `--force`, `git clean`, `reset`, delete a remote branch, kill a process, or change swarm state.
- **Never** re-use an earlier preview: every apply gathers again.

`rules."refresh"` in the project's settings (`reinstall-brain settings`), when present, applies to this flow as an
additional instruction: `reinstall-brain settings --json 2>/dev/null | jq -r '.rules."refresh" // empty' 2>/dev/null`.
