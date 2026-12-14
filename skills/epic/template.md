<!-- The body of an epic record. `reinstall-brain new epic` writes the front matter (id, type, title,
status, tags, meta.epic_id); this body goes under it. Delete this comment. -->

# Epic NNN: <title>

**Goal:** <the outcome in one line, in the owner's terms>
**Done when:** <one line: what is true when the epic closes>
**Lead:** the session that writes this file; nobody else edits it (see `/epic`, Rules).

## Where it stands

**Updated:** YYYY-MM-DD · <n> slices: <n> done, <n> running, <n> ready, <n> waiting, <n> parked
**Ready now:** S2 (track A), S5 (track B) <the open slices whose dependencies are done: the next wave>
**Waiting on the owner:** <count, or none> · **Parked:** <count, or none>

## Members

One line of state each. The plan is the source of truth for how; this line only says where it stands.

- [Plan 080](../plans/080_YYYY-MM-DD_<slug>.md) · <state: Phase 4 in review, Phases 5-6 open>
- [Plan 078](../plans/078_YYYY-MM-DD_<slug>.md) · <state>
- [Task k3x9](../records/tasks/k3x9-<slug>.md) · <a loose task that belongs, with its state>
- <unplanned work> · no plan yet: <one line; the slice that writes its plan, if any>

## Tracks and slices

A track is a line of slices that can run beside the other tracks. Inside a track, order is top to
bottom. Slice ids (S1, S2, …) are given once and never reused or renumbered.

State cells start with one word: `done`, `running`, `open`, `blocked`, `waiting:<who>`, `parked` or
`dropped`; detail follows after a dash or colon. A slice partly done leads with `running` and says
which parts are done. Size: S (under about half an hour of agent work), M (about an hour), L (a few
hours or several units: a plan of its own, or `/swarm`).

### Track A: <name>

| Slice | Covers | Size | Depends on | Owns | State | Task |
|---|---|---|---|---|---|---|
| S1 | Plan 080 Phase 4, the review fixes | M | none | `infra/export/` | done 2026-12-09 — reviewed; widgets service a1b2c3d | c5lm |
| S2 | Plan 080 Phase 5, items 1-3 only | M | S1 | `infra/export/`, bucket config | open | 7xmi |

### Track B: <name>

| Slice | Covers | Size | Depends on | Owns | State | Task |
|---|---|---|---|---|---|---|
| S4 | Plan 078 Phase 7 | S | none | `scripts/neon-*` | running — items 1-2 done | fv4a |
| S5 | Scoring rebuild: write its plan | M | S4 | `brain/plans/` | open | <new task id> |

<!-- Covers: name the plan and phase, or the items, or "part of Phase N: <which part>". Never copy the
plan's steps here. Owns: the files or modules the slice writes, when that matters for running slices
side by side; leave it blank otherwise. Task: the brain task that carries the slice's place in the
order (the plan's phase task, a loose task, or one made for the slice). -->

## The owner's queue

Decisions and approvals only the owner can give, batched, each with the slices it holds.

- [ ] **O1** — <the decision or approval, in plain words> · holds: S2, S6 · recommended: <option and why>
- [x] **O2** — <…> — answered YYYY-MM-DD: "<the owner's words>" (see the decision log)

## Parked

Waiting on a conversation or an outside party. Parked slices hold nothing else.

- **S7** — waits on <who: a person, a vendor, a client> for <what> · since YYYY-MM-DD · next: <what happens when it comes>

## Decision log

Dated, the owner's words quoted. Each is also a brain decision record with `meta.epic_id`.

- YYYY-MM-DD — <what was decided> — <owner>: "<their words>"
