# Brain format, version 1

A **brain** is a folder of plain markdown files in a git repository that holds a project's context and
its work: goals, tasks, decisions, questions, insights, notes and milestones, and the order the work is
done in. It is what an agent reads at the start of a session to know where the project stands, and what
it writes to as it works. Humans and agents read and write it with ordinary tools. The `reinstall-brain` CLI is optional: it makes the brain faster
and safer to use, but a brain must stay fully usable with only a text editor.

A brain may keep its own order of work: its goals ranked and a few tasks pinned, in
`brain/priorities.md` (see [Order](#order)). A **hub** is a brain that also connects other brains, its
**spokes**, and holds one person's ranking of what matters across all of them (see [Hub](#hub)). A **kit** is a set of skills, hooks and scripts that a team layers
on brains for its own workflows (planning, research, agent swarms); the core never needs one (see
[Extending a brain](#extending-a-brain)).

## Principles

1. **The files are the truth.** Every record is one markdown file, committed to git. Nothing else
   holds data that the files don't.
2. **The index is disposable.** `brain/.local/index.db` (SQLite) is built from the files, in one
   direction only. Delete it at any time; the next command rebuilds it.
3. **Merge-friendly by construction.** One record per file, random IDs, append-only logs, and no
   shared index file. Two people or agents editing different records never conflict, including
   through GitHub's merge button, which ignores custom merge drivers.
4. **No ranking in a record.** A record holds facts: what, status, who, when. Order lives in one file
   per brain, `brain/priorities.md`, never in a field: a brain's own order there, and a hub's order
   across its spokes in the hub's.
5. **Primitives, not workflows.** The core defines records and how to find them. Workflows such as
   planning, research or agent swarms are built on top by kits, using the extension points below.

## Layout

```
<repo>/
└── brain/
    ├── README.md        the agent guide: how to use this brain with or without the CLI
    ├── brain.yaml       this brain's identity and settings
    ├── templates/       one blank record per type
    ├── records/         the records, one folder per type
    │   ├── decisions/
    │   ├── goals/
    │   ├── insights/
    │   ├── milestones/
    │   ├── notes/
    │   ├── questions/
    │   └── tasks/
    ├── priorities.md    optional: this brain's own order (ranked goals, pinned tasks; see Order)
    ├── epics/           optional: epic records, the order across many plans (see Epics)
    ├── swarm/           optional: swarm-run records, one per finished /swarm run (see Epics)
    ├── <kit folders>/   optional folders owned by kits (for example plans/, research/)
    ├── .gitignore       contains `.local/`
    └── .local/          NOT committed: index.db, progress.jsonl (live progress), jobs/ (job monitors' logs) and any kit's live state
```

The folder is named `brain/`, not `.brain/`. Search tools such as ripgrep skip hidden folders by
default, and a brain agents cannot find is no use to them.

**One brain per repository**, at its root. In a monorepo, records carry a `scope` field naming the
sub-project they belong to (see below), rather than each package having its own brain.

**Git worktrees share one brain.** From any worktree of a repository, tools read and write the brain
of the primary checkout (found through git's common directory). Records written in a worktree would
otherwise sit on that branch, invisible to everyone else until it merges.

## Records

A record is a file at `brain/records/<type folder>/<id>-<slug>.md`:

```markdown
---
id: 7f3a
type: task
title: Build the import screen
status: active
created: 2026-11-16T14:02:00-06:00
scope: apps/web
tags: [import, ui]
assignee: sam
author: sam
updated: 2026-11-16T14:02:00-06:00
parent: 2b10
due: 2026-12-01
---

What to build, why, and when it counts as done. Any markdown, any length.

## Log
- 2026-11-16 sam: created
- 2026-11-17 claude-code (for sam): first pass done, tests pending
```

### File name

`<id>-<slug>.md`. The **id** is the stable part: find a record by globbing `*/<id>-*.md`. The
**slug** is the title at creation, lowercased, non-alphanumerics replaced by `-`, at most 60
characters. It is never changed afterwards, so renaming a title never renames the file.

### IDs

Random, lowercase base36 (`0-9a-z`), 4 characters by default. A tool creating a record checks that
the id is not already used in this brain and draws again if it is. When a brain passes 10,000
records, new ids use 5 characters; past 300,000, 6. Random ids mean two branches can create records
at the same time without ever colliding. Never reuse the id of a deleted record.

At the hub layer, a record is named `<brain name>/<id>`, for example `web-app/7f3a`.

### Fields

| Field | Required | Type | Meaning |
|---|---|---|---|
| `id` | yes | string | Matches the file name |
| `type` | yes | string | A core or registered type (below) |
| `title` | yes | string | One line |
| `status` | yes | string | `active`, `blocked`, `done`, `dropped` or `superseded` |
| `created` | yes | ISO 8601 date-time | When the record was created |
| `updated` | no | ISO 8601 date-time | Last meaningful change |
| `author` | no | string | Who created it: a person, or `<agent> (for <person>)` |
| `tags` | no | list of strings | Lowercase, sorted, no duplicates |
| `scope` | no | string | Monorepo sub-project path, for example `packages/billing` |
| `assignee` | no | string | The person who owns it (tasks) |
| `delegate` | no | string | The agent doing it on the assignee's behalf (tasks) |
| `parent` | no | id | The record this came out of |
| `supersedes` | no | id | The record this one replaces |
| `superseded_by` | no | id | Set on the old record when it is replaced |
| `serves` | no | id | The goal this record works toward (tasks; a goal can serve a larger goal). One goal |
| `blocked_by` | no | list of ids | Records that must be done first (tasks) |
| `due` | no | ISO 8601 date | When it is due (tasks, milestones) |
| `completed` | no | ISO 8601 date-time | When `status` became `done` |
| `left_off` | no | string | One line on where open work stopped ("left off here"), replaced each time; `done` clears it (tasks) |
| `importance` | no | integer 0–10 | How much it matters, for notes and insights. Not a rank |
| `done_when` | no | string | When a goal counts as reached (goals) |
| `measure` | no | string | How to read a goal's progress: a command, a query or a count (goals) |
| `measure_cmd` | no | string | A shell command whose output is the goal's current reading; `reinstall-hub pace --run` runs it and appends a Pace line (goals) |
| `ranking` | no | `off` | Keeps a goal out of a hub's ranking on purpose (goals) |
| `managed_by` | no | string | The tool that creates, re-dates and closes this record; people and hubs leave its status to that tool (tasks) |
| `project` | no | string | In a hub's own brain: the spoke project a task is for, so it ranks with that project (tasks) |
| `covers` | no | list of `<brain>/<id>` | Project goals and tasks a hub goal counts (hub goals) |
| `docs` | no | list of paths | Long documents this record points to, relative to `brain/` |
| `legacy_id` | no | string | The record's id in a system it was migrated from |
| `meta` | no | mapping | Anything else a tool needs to keep, under its own key |

Unknown top-level fields are allowed and preserved by every tool, but `lint` warns about them:
put tool-specific data under `meta.<tool>`.

**Field order.** Tools write fields in this order, and keep unknown fields after them:

`id`, `type`, `title`, `status`, `created`, `scope`, `tags`, `assignee`, `author`, `delegate`,
`updated`, `parent`, `serves`, `supersedes`, `superseded_by`, `blocked_by`, `due`, `completed`,
`left_off`, `importance`, `done_when`, `measure`, `covers`, `measure_cmd`, `ranking`, `managed_by`, `project`,
`docs`, `legacy_id`, `meta`.

The fields that change most (`status`, `scope`, `assignee`) are separated by fields that rarely
change. Git treats changes on neighbouring lines as one block, so two branches changing two
neighbouring fields would conflict; keeping them apart lets those merges succeed.

### The body

Free markdown. By convention, a record that collects updates over time ends with a `## Log`
section where each update is one new line appended at the end. Appending, never editing, keeps
concurrent updates mergeable.

### Changing records

- **Edit in place** for status changes, corrections and log lines. Tools do not stamp `updated`
  automatically: a field that changes on every edit makes any two concurrent edits to the same
  record conflict, and git already records when a file changed. Set it by hand only when it means
  something to a reader.
- **Decisions are permanent.** When a decision changes, create a new decision with
  `supersedes: <old id>`, and set the old one's `status: superseded` and `superseded_by: <new id>`.
  The same pattern works for any type whose history matters.
- **Do not delete records.** Set `status: dropped`. Deleting loses history and breaks links.

### Core types

| Type | Folder | Use |
|---|---|---|
| `note` | `notes/` | Context, observations, meeting notes, summaries |
| `decision` | `decisions/` | A choice made, with the reasoning in the body |
| `question` | `questions/` | Something unresolved that needs an answer |
| `insight` | `insights/` | Something learned that should change future work |
| `task` | `tasks/` | Work to do |
| `milestone` | `milestones/` | A notable point reached, or a dated target |
| `goal` | `goals/` | An outcome the work is for, with `done_when`, `measure` and a `## Pace` log; `done` when reached |

### Epics

`epic` is built in too, but its records live in their own folder, `brain/epics/` (subfolders are
scopes), and are named freely like a kit's `path` type (see [Extending a brain](#extending-a-brain)):
`brain/epics/NNN_YYYY-MM-DD_<slug>.md`. An epic is one file that puts many plans in one order: tracks of
slices, the owner's queue, what is parked, a decision log. It carries `meta.epic_id` (`'001'`, or
`<scope>-001`) and the tags `epic` and `epic-NNN`; every task that carries a slice's place in its order
is tagged `epic-NNN` too, and its order is written as pins in `priorities.md`. The `/epic` skill
(`skills/epic/SKILL.md`) writes and works epics. A `brain.yaml` written before `epic` was built in may
still list it under `types:` with `path: epics`: that entry is harmless.

`swarm-run` is built in the same way: one record per finished `/swarm` run, anywhere under
`brain/swarm/`, written by the `/swarm` skill (its live state stays in `brain/.local/swarm.db`, through
`reinstall-brain kitdb swarm`). An older `types:` entry for it is harmless too.

## brain.yaml

```yaml
format: 1                 # this spec's version
name: web-app             # how hubs name this brain; lowercase, a-z 0-9 and -
title: Web App            # optional display name
scopes:                   # optional: monorepo sub-projects records may name
  - apps/web
  - packages/billing
types:                    # optional: extra record types (see Extending)
  - name: memory
    folder: memories        # records in brain/records/memories/
    kit: example-kit
  - name: swarm-run
    path: swarm             # records anywhere under brain/swarm/ (a kit-owned folder)
    kit: example-kit
hub: true                 # hubs only (see Hub)
spokes: []                # hubs only (see Hub); older hubs: connects:
kit:                      # hubs only, optional: the toolkit its projects use
  install: node ~/path/to/kit/install.mjs
  marker: .claude/kit-installed.json
settings:                 # optional: this project's settings for the brain's skills (see below)
  rules:
    epic: Keep every epic to three tracks at most.
```

**`settings:`** holds what this project tells the brain's own skills: `rules.<skill>` (an extra
instruction the skill applies), `plan.roots` and `plan.issues` (`/plan`), `swarm.*` and `prune.*`
(`/swarm`; `swarm.machine` is read by its `machine.sh`), each as the skill's own file names them, and
`commands.check` and `commands.test`: the project's quick check and its unit tests, each one command
for the repository or a map from a package folder to that package's command, which every planning
skill runs instead of inventing its own (`/plan`, **Checks**). `reinstall-brain settings [<key>]`
prints them. `meter.hours` (`S`, `M`, `L`: agent hours per size, default 0.1, 0.7 and 1.0, measured on
finished items and provisional), `meter.width` (agents on one item at once, default 1),
`meter.session_overhead` (session hours per hour of agent work, default 1.9: the main session's own time
while no agent runs; an item's session hours are its agent hours / width × this) and `meter.owner` (who
the owner's queue items `O<n>` wait on, and the name `needs <owner>` reads as) are read by
`reinstall-brain meter`, which says whether its hours are the measured defaults or the settings (JSON:
`hours_per_size.from`, `measured-default` or `settings`). A project set up before these skills shipped with the brain may keep the same keys
(`plan`, `swarm`, `prune`, `issues`, `rules`) in `.claude/kit.json`: they are still read, and
`settings:` wins key by key where both set one.

## Extending a brain

Kits build workflows on a brain without changing the core:

- **Register a record type** in `brain.yaml` under `types`. Its records live in
  `brain/records/<folder>/`, or, with `path` instead of `folder`, anywhere under a kit-owned folder
  `brain/<path>/`. They use the same file format and core fields, and are indexed and searched like
  core records. A record under a `path` folder may be named freely (for example
  `brain/swarm/<run-id>/run.md`); its `id` field is what identifies it.
- **Own a folder** at `brain/<folder>/` for long documents or structured output, such as
  `brain/plans/` or `brain/research/`. The index ignores kit folders unless a registered type points
  at them. Records link to these documents with `docs`.
- **Keep live state in `brain/.local/<kit>.db`** or similar. Anything under `.local/` is local to the
  machine, never committed, and never treated as truth by other tools.

- **Index another tool's files** with `schema: loose` on a registered type, for example Claude Code's
  memory files (`- name: memory` / `path: memory` / `schema: loose`). Loose files are indexed and
  searchable but never linted: their id is `<type>:<file name>`, the title comes from `title`,
  `name`, the first heading or the file name, and files without frontmatter are indexed whole.

A kit must not write fields with core meanings for other purposes, and must not store data only in
`.local/` that other people need to see.

## Plans and phases

A plan is a long piece of work written as one markdown document in a kit folder, usually
`brain/plans/` (a team may group plans in subfolders, such as `brain/plans/<project>/`). The core does not
define what a plan says, only how tasks point at it, because a hub groups and orders work by plan:

- A task that is a step of a plan carries `meta.plan_path`: the plan file's path from the repository
  root (`brain/plans/003_importer.md`). `meta.plan_id` is a short handle for people (`'003'`, always a
  string). When the task lives in a different brain from the plan (a plan in a hub whose work lands in a
  project), `meta.plan_brain` names the brain that holds the plan file.
- A plan is cut into **phases**: headings `## Phase N — <name>` (or `###`, `####`; `N` is a number with
  an optional letter, `3b`). Each phase's task names it in its title: `Plan 003 Phase 2: Import screen`.
- A phase is finished when the first line under its heading that starts with `**Status:** done` says so.
  `lint` reports open phase tasks whose phase the plan marks done; `lint --fix` closes them.
- The order keeps a plan's open phases together, in phase order, and the inbox shows each plan as one
  row (its next open phase). A whole plan can be pinned (see [Order](#order)).

**Markers `next` reads.** `reinstall-brain next` reads plan files themselves, not only their tasks, because
a plan is where a piece of work really stands. Every marker below is optional and read loosely, so a plan
written by hand or by any tool still works:

| Marker | What `next` takes from it |
|---|---|
| `## Phase N …` headings, `**Status:** done` | the first open phase (a phase with every item ticked counts as finished, and is reported as not marked done) |
| `- [ ]` / `- [x]` items under a phase | the item to resume at, and how many are ticked; an item's name is its bold lead (`**Add the parser.**`) |
| A line starting `RESUME WORK HERE` (also `> **RESUME WORK HERE:** …`) | the item it names, else the first item after it |
| `## Open questions` entries whose `**Answer:**` is `_(open)_` | counted; they weigh little |
| `## Review` items `- [ ] **N · <kind>** — …`, with `Holds: …` | counted; a `critical` item that holds the next item moves the pick past it |
| `## Work ahead`, first line | the plan's own next step, shown with the plan |
| `## Goal`, `**Done when:**` | the plan's finish line |

Where the plan file and its tasks disagree (a phase the plan marks done whose task is open, a phase with
open items whose task is done, an open phase with no task), `next` follows the plan and reports the
difference.

## The index

`brain/.local/index.db` is a SQLite database built from the files:

- one row per record with every field (lists as JSON), the file path, its modification time and a
  content hash;
- an FTS5 full-text table over title, body and tags.

Before every query, tools re-read files whose modification time or size changed since the last
build, add new files and drop rows whose file is gone. `index --rebuild` starts from scratch.
Agents may query the index with any SQLite client, but must never write to it: a write there is
lost on the next refresh.

## Order

Any brain can say what matters most in its own work, in an optional `brain/priorities.md`. The owner
ranks **goals**, as a numbered list under `## Goals`, and may **pin** a few tasks ahead of everything
else, as a numbered list under `## Tasks`:

```markdown
# Priorities

## Goals

1. q8r1  Importer handles every bank's CSV
2. 7f3a  Faster widgets

## Tasks

1. 91c2  Fix the proration bug
```

Each line is a record id (a bare id in a brain's own file), then the title as a reminder. Line order is
the rank: no two items are equal. Only the owner (or tools acting for them) edits this file. A pinned
task whose status is no longer `active` or `blocked` drops off; `plan:<plan id or path>` pins a whole
plan, which brings its open phases. Any other `##` section is the owner's own and is kept as written.

Every open task then takes its place, in this order:

1. pins first, in file order;
2. the rank of the goal it serves (ranked goals first, then unranked goals, then none);
3. its plan: a plan's open phases stay together, in phase order (see [Plans and phases](#plans-and-phases));
4. its due date, then its age (oldest first); tasks still level are ordered by key.

`reinstall-brain priorities` prints the order, `inbox` the same with each plan as one row,
`place`/`unrank` pin and unpin, `place-goal`/`unrank-goal` rank goals, and `pace` reads each goal's
progress. A hub runs the same commands across its spokes (`reinstall-hub priorities`, …).

**Next.** `reinstall-brain next` turns the order into one answer to "what now?":

1. with words, the best match among open tasks and plans;
2. else the **thread**: the most recent commit (within 7 days) that touched a task or a plan file, when
   that work still has an open next step and is not blocked;
3. else the order: candidates by the owner's ranking (pins, project, goal), and inside one rank by what
   the work needs: a phase in progress, then cleanup (loose items, a plan and its tasks that disagree),
   then a phase not started. A plan with only open questions or review items left comes last.

A plan's candidate is its next batch: the first open phase and the item to resume at. With the pick come
`why`, the goal and its rank, the file, `left_off` when the task has one, and one deadline heads-up: the
nearest open task or goal overdue or due within 3 days (an overdue one once a day). `confident` is false
when there is no recent work and nothing ranked: then ask the owner what matters most. `next --within <scope>`
(`plan:<id>`, `goal:<id>`, `epic:<ref>`, or `pins`) keeps to a loop's scope and reports `within.done` once
nothing open is left in it: the stop condition a loop of `/next` checks. `epic:<ref>` is the open tasks
tagged `epic-NNN` and the plans those tasks belong to; `<ref>` is the epic's number (`001`, `1`,
`<scope>-001`) or its record id, whose own `epic-NNN` tag names it.

## Hub

A hub is a brain whose `brain.yaml` says `hub: true` and lists other brains, its **spokes**, under
`spokes`, in the owner's project order (a non-empty `spokes` alone also makes a brain a hub). Hubs
written before the name changed list them under `connects`: tools read either, `reinstall-hub sync`
renames it in place, and `lint` reports a file that has both.

```yaml
format: 1
name: sams-hub
hub: true
spokes:
  - name: web-app
    path: ~/dev/web-app          # local clone
    remote: github.com/acme/web-app
  - name: billing
    path: ~/dev/billing
```

The hub keeps its own records like any brain: goals and decisions that span projects, plans for work
across repos, a plan for the day as a note. It adds the bird's-eye view: the owner's **ranking across
spokes**, by two things:

- **projects**, by the order of `spokes:` (the first is the most important);
- **goals**, as a numbered list under `## Goals` in the hub's `brain/priorities.md`, where every key
  names its brain: `<brain>/<id>`.

Every open task in every spoke then takes its place from those, in this order:

1. its project's rank. A task kept in the hub's own brain ranks as the project it is for: its
   `project:` field, or else its plan's folder when that names a project (`brain/plans/<project>/…`);
   a hub task for no project comes after every project;
2. inside a project, the spoke's own pins (its `priorities.md`), in its file order;
3. the rank of the goal it serves: goals the hub ranks first, in the hub's order; then goals only the
   spoke ranks, in the spoke's order; then unranked goals, then none;
4. its plan: a plan's open phases stay together, in phase order (see [Plans and phases](#plans-and-phases));
5. its due date, then its age (oldest first); tasks still level are ordered by key.

A task the owner wants ahead of all of that is **pinned** in the hub: a numbered line under `## Tasks`
in the hub's `priorities.md`. Hub pins come first, in file order; a pinned plan
(`<brain>/plan:<plan id or path>`) brings its open phases. Pins are exceptions.

```markdown
# Priorities

## Goals

1. sams-hub/q8r1  First paying customer by March
2. web-app/k2m4  Importer handles every bank's CSV

## Tasks

1. billing/91c2  Fix the proration bug
```

**Goals live at both levels.** A project's goals are in its own brain; goals that span projects are in
the hub's brain. A task `serves` one goal in its own brain. A hub goal reaches project work one way, by
listing `<brain>/<id>` keys in `covers`: a spoke never knows which hubs read it, and holds no hub
settings, so a brain can belong to many hubs and a machine can hold many hubs, each with its owner's
own ranking. A spoke's own `priorities.md` is its owner's view of that one project; each hub that
connects it reads it, and the hub's ranking wins where both say something.

A hub also carries `brain/HUB.md`, the agent guide for working it, refreshed by the tools.

### Wiring

Tools set up the folders that use a brain or a hub so an agent can work in them straight away
(`reinstall-brain init|wire`, `reinstall-hub init|connect|sync`):

- the `brain`, `next`, `epic`, `plan`, `orchestrate` and `swarm` skills (and the `hub` skill in a hub) linked into `.claude/skills/` (Claude Code) and
  `.agents/skills/` (the open Agent Skills folder that Codex, Cursor, Copilot and Gemini read);
- the agent definitions those skills dispatch (`swarm-agent.md`) linked into `.claude/agents/` (copied on
  Windows);
- a session hook that loads the brain's context: in `.claude/settings.json` per folder, and for Codex once
  per machine in `~/.codex/hooks.json`. `reinstall-brain context` prints the same text for an agent with no
  hook;
- a `PreToolUse` hook on subagent spawns (`Agent`) in `.claude/settings.json`, the plan-usage reminder
  (below);
- the live-progress hooks in `.claude/settings.json`: `SubagentStart`, `SubagentStop`, `Stop` and
  `SessionEnd`, all running `hooks/progress.mjs` (Live progress, below);
- a managed block in `CLAUDE.md` and `AGENTS.md` pointing at the guide, the skill and `reinstall-brain context`.

The links are git-ignored, since they hold one machine's paths; everything else is committed. Since
`.claude/settings.json` is committed, every hook command runs its script only when it is there:
`if [ -f ~/.reinstall-brain/hooks/<script> ]; then node ~/.reinstall-brain/hooks/<script>; fi`. A teammate
without the tool installed gets exit 0 and no output, not a hook error. Claude Code runs hook commands in
`/bin/sh` (Git Bash on Windows), where this form works. Wiring replaces a plain `node <script>` command an
older version wrote with this form, in place.
`reinstall-brain unwire` removes all of it and leaves `brain/` alone. A folder wired before a newer
version added a skill, an agent, the reminder hook or the progress hooks gets them at its next session start.

### Live progress

`reinstall-brain meter <plan|epic>:<ref>` reads how far work has come from the files (ticked items, unit
and slice states). A plan id as tasks carry it (`meta.plan_id`, `<scope>-NNN`) names the plan in
`brain/plans/<scope>/NNN_*.md`, looked for in the current brain first (a hub's own, then its spokes); a plain
number in a scoped folder matches too, and several matches are listed. With no ref, `meter` prints one line
per open epic (status active) and open plan (header Status not closed or done, an open phase, something sized)
of this brain, and in a hub of every spoke in project order: brain, ref, bar, percent, agent and session hours
left (a `P` or `W` after them when some are parked or waiting), waiting, claims and agents; plans with nothing sized are only
counted. `--json` is an array of those figures. Parked and waiting work count like open work (parked is set
aside, waiting is on someone's word; neither is dropped): they are in the percent done, the agent and session
hours left and the critical path, and the parts of the agent hours left that are parked or waiting are said on
their own (`agent_hours_parked` and `agent_hours_waiting` in the JSON at every level;
`44.2 agent h left (incl. 12.6 h parked, 3.1 h waiting)`; a parked row shows `parked` with its hours, a waiting
row `wait` with its hours and `waiting on <who>` ahead of its title). Waiting items keep their own footer line
(`waiting`, per who) and the `waiting` lists in the JSON, parked ones theirs; only dropped items leave the
totals. In an epic, a slice whose Covers names plan phases (`Plan 012 Phases 1-2`) takes its figures from
them; bare phases (`Phases 1-2: …`) are the phases of the one plan its track heading names (`### Track H: …
(Plan 012)`; a heading naming several plans gives none, and a plan named in the Covers wins). A parked or
waiting slice takes its hours from its linked phases (their done units credited, the rest read as parked or
waiting) and keeps its state; a done or dropped slice keeps its own figures. Every open, parked or waiting,
sized phase of a plan the epic's `## Members` section links to that no slice names (a slice that keeps its own
State still names its phases) is counted too: one row per plan, under the track whose heading names it, else
under "Unsliced plan work", listed as `unsliced` in the footer and the JSON. A closed member plan adds
nothing. What sessions are doing right now comes from claims and hooks, kept as events in
`brain/.local/progress.jsonl`:

- `reinstall-brain claim <plan|epic>:<ref> <item id>` records that this session works on an item: an epic's
  slice (`S12`), a plan's phase (`8`) or unit (`U4`, or `8/U4` when two phases have a `U4`). The ref is
  resolved as `meter` resolves it, a hub's `<spoke>/` prefix included; an unknown item is refused with the
  file's items. A session may hold several claims. `claim` alone lists them; `claim --clear [<ref>] [<id>]`
  ends one or all; `claim <ref> <id> --state <word>` records one state word (`done`, `running`, `blocked`,
  `waiting:<who>`, `parked`) for an item this session has claimed, and `done` ends the claim; a word for an
  item the session has not claimed is refused with the `claim` command to run first. A phase may be named
  `8`, `Phase 8`, `Ph8` or `P8`. A claim never edits the plan or epic: the agent
  keeps writing State cells and ticks as it always does.
- The **session** is Claude Code's session id: `session_id` in hook input, `CLAUDE_CODE_SESSION_ID` in the
  agent's shell (subagents share their parent's). Codex's `CODEX_THREAD_ID` is used when it is set;
  `REINSTALL_BRAIN_SESSION` overrides all of them; with none, every plain terminal of the user is one
  session, `terminal`.
- The **hooks** (`hooks/progress.mjs`) act only for a session that holds a claim, and write nothing
  otherwise. `SubagentStart` and `SubagentStop` record each subagent and its duration. `Stop` looks at each
  claimed item's lines (its state, State text, checklist and what is inside it):
  - its file marks it done or dropped: the hook writes a `clear` for it (the claim is over) and does not ask;
  - they changed since the baseline (taken at the claim, the last answer or the last change it saw): the
    change becomes the new baseline (`moved`), no ask;
  - they did not change: it asks, in one block with one line per item, for one state word with the
    `claim --state` command, when the wait for the last answer has passed. A fresh claim (no answer yet)
    waits 5 minutes. After `running` it waits max(45 minutes, the item's expected session hours: its agent
    hours over `meter.width`, times `meter.session_overhead`). After `blocked`, `waiting:<who>` or `parked`
    it does not ask again until the item moves in its file; once it has moved, a still item is asked
    about after 5 minutes.

  It never asks while the input's `stop_hook_active` is set, so it cannot loop. The brain setting
  `meter.stop_ask: off` turns the ask off; claims, `clear`s for finished items, baselines and subagents
  are still recorded. `SessionEnd` writes a `clear` for every claim the ending session holds, so a closed
  session no longer reads as running. Every hook exits 0 and is silent on any error.
- **Events**, one JSON object per line, appended in one write each: `claim`, `clear`, `state`, `moved`
  (fields `t`, `session`, `ref`, `file`, `kind`, `root`, `item`, `mark`, `word`) and `agent_start`,
  `agent_stop` (`agent`, `type`, `ms`). They go to the log of the brain the session runs in and to the
  log of the brain that holds the claimed file. A claim whose session wrote nothing for 24 hours, and a
  subagent with no stop after 12, count as gone.
- **meter** shows a claimed item as `running · N agents · 1h20 in` beside its bar (or the last word given,
  when it is not running): N is the subagents running in the sessions that claim it. An open item that is
  claimed counts as running; a claimed leaf estimates progress from elapsed time divided by
  expected session time (agent hours divided by width, times overhead), capped at 95%.
  Checklist ticks set a floor and elapsed time can credit at most 95% of the next item.
  Size accepts positive agent durations such as `20m`, `30min` and `1.5h`.
  A complete valid phase dependency graph sets the critical path, otherwise phases run in sequence. Done and total still come from the files; an item
  its file calls done shows no claim. With no ref on a terminal, `meter` is an arrow-key navigator over Machine > Hub > Brain > one epic or plan: hubs come
from the hub registry (`reinstall-hub list`), brains that no hub lists from the dev folder (one level), the start
level from the folder you run it in; a list row rolls its items up (bar and percent weighted by agent hours, agent
hours and waiting summed, session hours the largest); a brain's unsized items sit under one row that opens. On a terminal `meter <ref>` stays live on the terminal's alternate screen
  (so the frames leave nothing in the scrollback): it redraws when the plan or epic, a plan it links, or
  `progress.jsonl` changes, and every 5 seconds for the times, until Ctrl-C. When stdout is not a terminal
  (an agent's shell), with `--json`, or with `--once`, it prints once. The old `--watch` flag still names
  the live view on a terminal; when stdout is not a terminal it is refused (exit 2), so an agent cannot
  hang on it.

### Jobs

A long background job (an import, a render, a batch, anything expected to run 5 minutes or more) is registered
with `reinstall-brain job start`, and `meter` shows it moving. It replaces one-off watcher scripts.

```
reinstall-brain job start "<name>" [--for <plan|epic>:<ref> <item id>] --count <measure> [--total N]
                         [--alive <pgrep -f pattern>] [--stall <minutes>]
reinstall-brain job start "<name>" ... --count-cmd "<shell command printing a number>" ...
reinstall-brain job stop <id> [--state done|failed]
reinstall-brain job list
```

- **What it counts** (`--count`), paths resolved to absolute when the job starts: `lines:<file>` (newlines; a
  growing file is read on from where the last count stopped), `bytes:<file>`, `files:<dir>[:<glob>]` (files
  directly in the folder, `*` and `?` over the name; hidden files only when the glob starts with a dot), and
  `log:<file>:<regex>` (the number in the one capture group of the regex's last match, commas allowed, as in
  `log:run.log:processed ([\d,]+) rows`). The path ends at the first `:`; a path that holds a colon ends at a
  `::` instead (`log:/srv/a:b/run.log::done (\d+)`, `files:/srv/a:b::*.png`). A file measure refuses a folder or
  anything but a regular file (a FIFO would block the read) when the job starts, and `files:` a path that is not a
  folder; a path that does not exist yet is fine. Each reading checks again: a path that cannot be read (gone, a
  folder, a FIFO, no permission) is no count, never an error. `--count-cmd` is the escape hatch for counts only a
  command gives (a database `count(*)`): it runs through `/bin/sh` in its own process group with a 10-second
  timeout, only in the job's monitor. Its count is the last number on the last non-empty line it prints (a date
  before the figure does not count); it must exit 0, except that exit 1 with `0` as that line is 0 (`grep -c`
  finding nothing). A failure or a timeout is no count; on the timeout the whole group is killed (the shell and
  whatever it started), and anything it leaves running in the background is killed when it exits.
- **No honest total, no bar.** `--total` is the number the count grows to. Without one, the job shows its count,
  its rate and the time since it started, never a percent. A total probed once is an assumption: the count stays
  honest when the total shifts.
- **Liveness** is separate from progress: `--alive` is a `pgrep -f` pattern that matches the job's process while
  it runs (run as `pgrep -f -- <pattern>`, so a pattern may start with `-`). Write it as `'[m]y-job'` so the
  pattern never matches a shell whose own command line holds it. `job start` refuses a pattern pgrep does not
  take. When pgrep fails (exit 2 or 3, a timeout, pgrep missing) the sample is unknown, never gone; and no match
  reads as gone only once the process was seen at least once, or 60 seconds after the start (a job slow to
  start is not over).
- **`--for`** puts the job under an item of a plan or epic (named as `claim` names it: `8`, `U4`, `8/U4`, `S12`);
  without it the job belongs to the brain it was started in.
- `job start` prints the job id on its first line, writes `job_start`, and launches the job's **monitor**: a
  detached process (`reinstall-brain job monitor <id> <log>`, run with node and the CLI's real script path, so it
  starts the same through a bin link such as `rb`; its output in `brain/.local/jobs/<id>.log`). A job with the
  same name and measure already running or stalled in the same brain is refused, with its id. Every 10 seconds
  the monitor reads the count and, with `--alive`, whether the process is there:
  - the process is gone: `done` when the count reached the total, else `ended`;
  - with no `--alive`, a count that reaches the total is `done`;
  - the count has not moved for `--stall` minutes (15): `job_stall`, once per still stretch; the monitor keeps
    watching, and the job reads as running again when the count moves. A gap since the last sample of more than
    3 sample intervals (the machine slept) starts the stall clock again instead of counting as a stall;
  - with no `--alive`, nothing says the job is still there: a count still for 4 times `--stall` (at least an hour)
    ends the watch as `ended`;
  - `job stop` wrote the end (`stopped`, or the `--state` given): the monitor exits at its next sample;
  - the brain's `.local` folder is gone (the brain was deleted or moved): it exits and writes nothing; the
    monitor never makes a folder;
  - after 48 hours it writes `expired` and exits.

  On finished, ended and stalled it sends one desktop notification (`osascript` on macOS, `notify-send` elsewhere
  when present, with `--` before its arguments, else none; `REINSTALL_BRAIN_NOTIFY=off` turns them off). It exits within one sample of the job's
  end. Nothing is ever killed: stopping a job's watch never touches the job.
- **Events** in `progress.jsonl`, in the log of the brain the job was started in and, with `--for`, of the brain
  that holds the item: `job_start` (`job`, `spec`: name, measure, total, alive, stall_min, ref, file, kind, item,
  root, from), `job_sample` (`count`, `alive`, `moved` after a stall, the monitor's `pid`), `job_stall` (`count`,
  `minutes`) and `job_end` (`state`: done, failed, ended, stopped, expired; `count`). Samples are throttled: when
  the count moved and a minute has passed or it moved by 1% of the total, and a heartbeat every 5 minutes. A
  running job with no event for 15 minutes reads as `monitor gone`; one with no end 49 hours after its start
  (the 48-hour watch and an hour) reads as `expired`, ended at that mark, and leaves meter an hour later. Job events do not keep a session's claims
  alive. Their start and end are kept for calibration later; no figure uses them yet.
- **meter** shows a job as one line, `⧗ <name>  <bar>  1,234/5,000 24% · 120/min · 31m left · running · 8s ago`
  (rate over the last 10 minutes of samples; the time left at that rate; the age of the count). The line always
  fits the width and never wraps: when it is too wide it drops the count's age, then the time left (or
  elapsed), then the rate, and only then cuts the name. Running, stalled and lost jobs appear first in each
  meter view. Machine and hub lists include jobs across their brains. Plan and epic screens also show active jobs
  registered elsewhere on this machine. JSON stays scoped to the requested report. For an hour after finishing, jobs remain under their item or in
  the Jobs block below the list. In the navigator, expand Jobs at the brain level to see finished jobs.
  `meter` only reads the samples, and re-reads a file-based measure
  for a fresher count; it never runs a `--count-cmd`. `job list` prints this machine's running jobs in any brain
  (from a list kept in the config folder, `~/.config/reinstall-brain/jobs.jsonl`); `job stop` finds any job in
  that list, however old, and writes the end of one that only reads as expired; `--json` on any of them.

### Plan usage

So that no Claude Code session is cut off mid-work by its subscription limit, the agent sees the
account's plan usage (the 5-hour and weekly windows' percent used, and when each resets) at the moments
that spend the most, and nowhere else:

- **Session start:** one line, from the session hook.
- **A subagent spawn, at or past the threshold** (90% by default): a short reminder from the
  `PreToolUse` hook, which never blocks the spawn. Below the threshold it says nothing.
- **Wave boundaries:** `/orchestrate`, `/swarm` and `/plan` read `tools/usage`. Past the threshold they
  finish the unit in hand, write the handoff, start nothing new, and say when the window resets.

The figures come from the endpoint behind Claude Code's `/usage`, asked with the account's own sign-in;
the account is the Claude config folder the session runs under (`CLAUDE_CONFIG_DIR`). When it is past the
threshold, the line names another account on the machine that has room. The endpoint is undocumented,
so every failure is silent: no figure, no line. The threshold, the account list and the cache are
explained in `hooks/usage.mjs`'s header.

## Versioning

`format` in `brain.yaml` is this spec's major version. Tools refuse to write to a brain with a newer
format than they know, and may read it.

## Continuous improvement

A `ci` record lives in `brain/ci/`. Its status is observing, proposed, accepted, implemented or
dismissed. It never enters the task queue. The built-in path type works in existing brains
without a configuration change. The first observation creates the folder.
`reinstall-brain ci observe` groups events by `meta.key` and appends to `meta.observations` under
the project write lock. A repeated event ID within a topic is idempotent. Each event identifies
the author, date, kind and evidence. Optional fields cover context, effort and verified outcomes.
`reinstall-brain ci set` records a reason and preserves prior decisions in the log.

Use `reinstall-brain ci list`, `reinstall-brain ci search "terms"` and `reinstall-brain ci stats`
with `--json` for structured results. Search matches all terms across the title, body, tags and
metadata. Filter by `--status` or use `--local` to exclude spokes. Each brain's disposable index
stores the record. Hub queries collect from the same refreshed sources used for other hub views
in memory, count distinct topic/event pairs, preserve source paths and warn about missing spokes.
The routing evidence array counts a run once even when it informed multiple topics.
