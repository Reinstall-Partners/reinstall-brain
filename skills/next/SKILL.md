---
name: next
description: Say what to work on now, in one line, and do it once the user agrees. Reads the brain's recent work, its plans and the owner's order through `reinstall-brain next`, in a repo or a hub. Use when the user types /next, or asks "what's next?", "what should I work on?". `/next <words>` picks the best match; `/next loop` keeps going until a stop condition the user agrees to.
argument-hint: "[words|loop]"
---

In T3, a pick.thread is a local hint. Read it with t3_thread_read. Offer only its returned link
when the project and work still match. Never transfer ownership or launch a thread automatically.
On missing access, stale context or standalone hosts, use the Brain handoff and current checkout.


# Next

Quiet on purpose: one recommendation, one confirmation, the work, then stop. No menus, no goal talk, no
upkeep offers. Goal upkeep and re-ranking belong to `/hub`.

## 1. Ask the brain

```bash
reinstall-brain next --json            # in a repo or a hub; a hub answers across its spokes
reinstall-brain next <words> --json    # when the user named something: the best match
```

It returns `pick` (or null), `reason` (`thread`, `order`, `match`), `confident`, and at most one deadline
`flag`. A pick carries `title`, `why`, `file`, `left_off`, `task` (the task to log on), `differs` (where a
plan and its tasks disagree) and, for plan work, `plan` (`phase`, `item` to resume at, `done` of `total`).
In a repo it never looks at a hub; in a hub, `key` starts with the spoke's name.

If state is blocked, waiting, missing or ambiguous, show the reason and stop. Only actionable
picks can start. Use --explain when asked. After actually displaying a deadline, acknowledge its
key with `reinstall-brain presented KEY`. Record the actual reply with `reinstall-brain response KEY
OUTCOME` (accepted, redirected, rejected, already-done, wrong-continuation, blocked or unknown).
Never infer acceptance from silence. Claim standalone work with `reinstall-brain claim task:ID`
in the owning repo. Release it with --state done or --clear on handoff.

## 2. Say one thing

Your whole reply is the line (or two) below, as plain text: no preface ("Not confident, so…", "Per the
skill…"), no code block, no summary of what `next` returned. The examples are fenced here only to mark them.

**Not confident** (`confident: false`, or no pick): ask exactly this, and nothing more:

```confirm
What's top priority right now?
```

**Otherwise:** one line naming the work and why, as a link to its file, ending in a question. For plan
work name the plan, the phase and the item; in a hub, name the spoke when it is not the hub itself. Add a
second line only for a deadline `flag`. Examples:

```confirm
[Plan 008 Phase 9](brain/plans/008_2026-11-30_website.md), from the Bing step: picking up where you left off yesterday. Go?
```

```confirm
[Renew the TLS certificate](brain/records/tasks/k3x9-renew-the-tls-certificate.md): next in your order. Start it?
Heads-up: the invoice run is due Thursday.
```

```confirm
In web-app: [Plan 003 Phase 2](../web-app/brain/plans/003_2026-11-02_importer.md), 2 loose items left in Phase 1 first. Go?
```

Use `left_off` for the why when there is one ("you stopped at the install section"). Mention `differs`
only when the pick is cleanup because of it, in the same line.

**Something else:** when the user says no, "something else", or asks for options, run
`reinstall-brain next --alternatives 3 --json` and list the alternatives, one line each, numbered. When
they name a thing, `reinstall-brain next <their words> --json`, then confirm the match in one line.

## 3. Do the work

Once the user agrees:

- **Plan work:** resume the plan at the phase and item `next` named: with the kit's `/plan` installed,
  run it on that plan (`/plan <plan id>`); otherwise open the plan file and work from that item, ticking
  items and marking the phase done as the plan's own rules say.
- **A task:** work it directly, in its repo (in a hub, by path).

## 4. Stop

When the piece of work is done, or the session must stop:

1. Write where it stands on the task, one line, replacing the last:
   `reinstall-brain set <task id> left_off="<where it stopped, what comes next>" --log "<agent> (for <owner>): <what was done>"`
   (`done` clears it when the task is finished). In a hub, run it in the task's repo.
2. Report in a line or two: what was done, what is next.
3. End the turn. Never ask "want me to keep going?" and never start a second piece of work on your own:
   plain `/next` is one piece of work. A loop starts only from `/next loop` (below), or `/loop` after `/next`.
   Inside an agreed loop, go back to step 2 of the loop instead of ending.

## /next loop

Only on the user's word: `/next loop`, or `/loop` around `/next`. Plain `/next` never becomes a loop.

1. **Propose, once.** Run `reinstall-brain next --json`, then propose the scope and a stop condition the
   brain can check, in one line, and wait for one yes:

   ```confirm
   Loop on [Plan 008](brain/plans/008_2026-11-30_website.md) until its open phases reach zero, stopping for anything only you can do. Go?
   ```

   | Scope (`--within`) | Stop condition |
   |---|---|
   | `plan:<plan id>`, the pick's plan | its open phases reach zero (`within.done`) |
   | `goal:<goal id>`, the pick's goal | a reading of its `measure_cmd` (`reinstall-brain pace --run`) reaches the finish line, or nothing open serves it |
   | `pins` | the pinned list is empty |

   Every loop also stops when the next item is the owner's (below). In a hub, prefix the spoke:
   `--within <spoke>/plan:<id>`.
2. **Persist the agreement** with `reinstall-brain loop start SCOPE --stop TEXT --json`. After interruption
   check `loop status`, verify claims and files and use `loop resume`. Check the agreed stop rule
   before doing the returned pick. Update the file and task, then `loop done --item TOKEN` using the
   returned current token. Use `loop fail --item TOKEN --note TEXT` on a failed attempt. Continue
   with `loop next --json` only when ready. Stop at paused or complete. Use `loop stop` when the
   agreed outcome is reached. Report blockers instead of treating them as completion.
3. **Stop and report** when the condition is met, when `within.done` is true (the next candidate would be
   outside the scope), when the next item is the owner's (a task assigned to a person, or one only a person
   can do: approve, sign, send to a client, spend, decide), or when a failure repeats after two honest
   fixes. The report lists what was done and what waits, as links, in a few lines. Then end.
4. **`/loop` after `/next`** (Claude Code): the first round's confirmation carries the proposed stop
   condition, as in step 1. Later rounds see the agreed scope earlier in the conversation and do not ask
   again: each round is step 2. When a stop in step 3 is reached, end the loop (stop the wakeups) and report.
