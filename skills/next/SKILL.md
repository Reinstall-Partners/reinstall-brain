---
name: next
description: Say what to work on now, in one line, and do it once the user agrees. Reads the brain's recent work, its plans and the owner's order through `reinstall-brain next`, in a repo or a hub. Use when the user types /next, or asks "what's next?", "what should I work on?". `/next <words>` picks the best match; `/next loop` keeps going until a stop condition the user agrees to.
argument-hint: "[words|loop]"
---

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
   `reinstall-brain set <task id> left_off="<where it stopped, what comes next>" --log "claude (for <owner>): <what was done>"`
   (`done` clears it when the task is finished). In a hub, run it in the task's repo.
2. Report in a line or two: what was done, what is next.
3. End the turn. Never ask "want me to keep going?" and never start a second piece of work on your own:
   plain `/next` is one piece of work. A loop starts only from `/next loop` (below), or `/loop` after `/next`.

## /next loop

Loop mode is not built yet: say so in one line, then do plain `/next`.
