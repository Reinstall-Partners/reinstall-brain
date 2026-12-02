# Reinstall Brain

**Context and project management for coding agents: a brain in every repo, and a hub over all of them.**

An agent harness (Claude Code, Codex, Cursor) gives your agent a repo, tools and a session. It does not
give it the project: what was decided and why, what is open, what the work is for, where yesterday's
session stopped. And nothing sits above your repos to say which of them matters most this week. Today
you are that layer. You carry the context in your head and paste it back in every morning.

Reinstall Brain is that layer, kept as plain markdown in git:

- **A brain in every repo.** `brain/` holds the project's context and its work: goals, plans, tasks,
  decisions, questions. Every session starts from it and writes back to it.
- **An order in every brain.** You rank a project's goals; every open task takes its place from them.
- **A hub over all of them.** One folder connects your repos' brains, its spokes. You rank your projects
  and your goals once, and every task in every repo falls into one order.
- **`/next`.** Type it in a repo or in the hub. Your agent says what to work on now, in one line, and
  does it once you agree. `/next importer` picks the best match for what you name.

```
you     /next
agent   In web-app: Plan 003 Phase 2, from the column mapping item. You stopped there yesterday. Go?
        Heads-up: the launch post is due Thursday.
you     go
agent   (does the work, ticks the plan's items, records the decision it made, notes where it stopped)
        Done: a customer's column mapping is saved and reused. Phase 3, the error report, is next.
```

```
            my-hub/   your project order · your goals · one order of work · /next across repos
               │
     ┌─────────┼──────────┐
     ▼         ▼          ▼
  web-app/   site/     client-x/      each repo is a spoke with its own brain/
  brain/     brain/    brain/         (goals, plans, tasks, decisions) and its own /next
```

No server and no account. The files are the truth: any agent can read them with `cat` and `grep`, git
merges them, and the small CLI that makes it fast is optional.

> Status: early. The format and commands may still change.

## The loop you work in

1. **You say what the work is for.** A goal is a record with a finish line (`done_when`), a measure and
   a pace log. Tasks name the goal they serve.
2. **You rank, briefly.** Projects in the hub, goals in the hub or in a repo. Those are short lists.
   Every open task then takes its place on its own: by project, by goal, by plan phase, by due date.
   Adding a task never means re-ranking a list by hand.
3. **`/next` picks.** It reads the plan files, your order, and the last week of commits to the brain's
   tasks and plans. If the latest of that work still has an open step, it picks that up where it
   stopped. If not, it takes the top of your order. You get one line and a question, plus one more line
   when something is overdue or due within three days. Say "something else" and it offers three
   alternatives. In a brain with no recent work and nothing ranked it does not guess: it asks what is
   top priority right now.
4. **The work is written down as it happens.** The agent closes tasks, ticks plan items, records
   decisions with their reasons, and leaves one line on the task saying where it stopped.
5. **The next session starts there.** Tomorrow, another agent, another machine: the session hook loads
   the brain's goals, open tasks, questions and decisions, and `/next` picks up the thread.

`/next` is one piece of work, then it stops. **`/next loop`** keeps going: the agent proposes a scope and
a stop condition the brain can check (a plan's open phases reach zero, a goal's measure reaches its
finish line, the pinned list is empty), you agree once, and it works round after round until the
condition is met or the next item is one only you can do.

## Try it in two minutes

```bash
git clone https://github.com/Reinstall-Partners/reinstall-brain ~/reinstall-brain
node ~/reinstall-brain/setup.mjs
cd ~/reinstall-brain
reinstall-hub priorities --hub examples/demo/acme-hub    # every open task in two projects, in one order
reinstall-hub next --hub examples/demo/acme-hub          # the one to work on now, and why
```

```
Plan 001 Phase 2: Column mapping screen: the next phase
  ~/reinstall-brain/examples/demo/widgets/brain/plans/001_importer.md
heads-up: Write the launch post was due 2026-12-01
```

That is a ready-made hub with two small projects, and the answer `/next` gives from it: the importer
plan's next phase, because that project is ranked first and the plan serves its top goal. (The heads-up
for an overdue item shows once a day, so a second run leaves it out.)
[docs/hub.md](docs/hub.md#try-it) explains the order you see and what to try next. Nothing in your own
repos is touched.

## Set it up

You need Node 22.13 or newer and git. Install once (the first two lines above): `setup.mjs` builds the
CLI, puts `reinstall-brain` and `reinstall-hub` on your PATH, and points `~/.reinstall-brain` at the
clone. `reinstall-brain update` pulls and rebuilds later. The session hook tells you when your copy is
stale (a pull that wasn't rebuilt, commits on GitHub you haven't pulled, checked once a day, or a second
`reinstall-brain` on your PATH); `reinstall-brain doctor --fetch` checks now.

**With your agent (easiest).** Make a hub and let your agent do the rest:

```bash
reinstall-hub init ~/my-hub
```

Open `~/my-hub` in your agent (Claude Code: `claude` in that folder) and type **`/hub`**. It finds the
repos in your dev folder (`~/dev` unless you say otherwise) and asks which to connect, sets up a brain in each, then asks a few short
questions to rank your projects and goals. Commit what it wrote in each repo when it's done. Then type
**`/next`**.

**By hand.**

```bash
reinstall-hub init ~/my-hub
reinstall-hub connect ~/dev/web-app --hub ~/my-hub    # makes web-app/brain/ if it has none
reinstall-hub connect ~/dev/site --hub ~/my-hub
reinstall-hub place-project web-app --top --hub ~/my-hub
reinstall-hub priorities --hub ~/my-hub
```

**Just one repo, no hub.** `cd <repo> && reinstall-brain init`. The repo gets its own brain, its own
order and its own `/next`. A hub adds the view across repos, and you can connect the repo to one later
without changing anything in it.

## What a brain holds

Everything is a small markdown file with a few fields on top, in `brain/`, committed with the code.

| | What it is |
|---|---|
| **Goals** | The outcomes the work is for: a finish line, a measure, a pace log. Give a goal a command and `reinstall-brain pace --run` reads its progress for you. |
| **Plans** | A long piece of work as one markdown document cut into phases, with a task per phase. You or your agent write it, by hand or with a planning skill of your own; the [few markers](docs/brain-spec.md#plans-and-phases) `/next` reads (phase headings, checkboxes, a done line) are all optional. `/next` reads the plan itself to find the phase and the item to resume at. |
| **Tasks** | What is open: status, who owns it, what blocks it, when it is due, the goal it serves, where the last session left off. |
| **Decisions** | What was decided and why. A changed decision is a new record that supersedes the old one, so the reasoning behind the code survives. |
| **Questions, insights, notes, milestones** | What is still unknown, what was learned, what happened. |
| **`priorities.md`** | The order: goals ranked, a few tasks pinned. One file, so no record ever carries a priority number. |

At the start of a session the agent is given what is live: the goals, the open and blocked tasks, the
open questions, the latest decisions, and the order. It searches the rest when it needs it
(`reinstall-brain search`, or plain `grep`). [The brain format](docs/brain-spec.md) is the full spec.

## Hub and spokes

A hub is a brain that also lists other brains, its spokes, in your project order. It reads them; they
never know it exists. So a repo works the same on its own, and it can sit in several hubs (yours, your
team's), each ranked its own way.

- **In a spoke** the agent sees that project's context and nothing else's. `/next` there stays inside
  the project.
- **In the hub** the agent sees every project. `/next` answers across all of them, `/hub` ranks with you
  in short rounds of choices, `/hub today` plans the day, and a plan that spans repos lives here with its phase
  tasks in the repos they change.
- **Goals roll up.** A hub goal ("first paying customer by March") counts the project goals and tasks
  it covers, so work in three repos shows as progress on one outcome.

**[How a hub works →](docs/hub.md)** (what lives where, how the order is made, a worked example)

## Why it's built this way

- **Many agents at once, no conflicts.** One file per record, random ids, append-only logs and a field
  order chosen so concurrent edits land on different lines. Two agents, two branches, two people: git
  merges them.
- **Worktrees share one brain.** An agent in a git worktree reads and writes the main checkout's brain,
  so parallel agents see each other's records straight away.
- **Plain files first.** No server, no database to back up. The SQLite index in `brain/.local/` is
  rebuilt from the files whenever they change, and any agent without the CLI can still work from
  `brain/README.md`.
- **Order lives apart from facts.** A record never stores a rank, so the same repo can belong to your
  hub and your team's hub, and re-prioritizing is an edit to one file, not a commit in every repo.
- **The pick is computed, not guessed.** `reinstall-brain next` works out the answer from git, the plans
  and the order, with its reasons, and tests hold the rules. The agent only words it: one
  recommendation, never a menu.
- **Bring your agent's own memory in.** Index another tool's files (Claude Code's memory folder, say)
  with `schema: loose`, and they become searchable alongside the records.

## How it compares

| | What it's good at | What it doesn't do |
|---|---|---|
| `CLAUDE.md` / `AGENTS.md` | Standing instructions for every session | It's one file everyone edits: no tasks, no history, merge conflicts |
| Your agent's built-in memory | Remembers facts about you | Private to one agent and one machine; not in the repo, not shared |
| A harness's plan mode and to-do list | Steering one session | Kept by the harness for that session, not in the repo for the next agent or a teammate; nothing spans repos |
| GitHub Issues, Linear | Team tracking with a UI | Outside the repo, so the agent needs an API to see it; no cross-repo ranking you control |
| Obsidian, Notion | Notes for humans | Not next to the code; agents don't load it by default |
| **Reinstall Brain** | The project's context and its work in the repo, loaded every session; one order across repos; `/next` | No UI yet: you work through your agent and the files |

It doesn't replace your issue tracker for a team; plenty of people use both.

## What it writes in your repo, and how to undo it

| File | What | Commit it? |
|---|---|---|
| `brain/` | the records, the guide (`brain/README.md`), record templates | yes |
| `CLAUDE.md`, `AGENTS.md` | a short block between `reinstall-brain` markers pointing the agent at `brain/README.md` | yes |
| `.claude/settings.json` | a session-start hook that loads the brain's goals, open tasks, questions and decisions | yes |
| `.claude/skills/` and `.agents/skills/`: `brain`, `next` (and `hub` in a hub) | links to the skills in your clone, for Claude Code and for every agent that reads the open `.agents/skills` folder | no: git-ignored (managed block in `.gitignore`) |
| in a hub only: `brain/HUB.md`, `brain/priorities.md` | the hub's agent guide, and your goal ranking | yes |
| `brain/priorities.md` in a repo, once you rank something there | that repo's own goal ranking and pins | yes |

Everything outside `brain/` is in clearly marked blocks, and your own lines are never touched.
`reinstall-brain unwire` removes all of it again (`--dry-run` shows what it would remove) and leaves
`brain/` alone. Take the repo out of any hub first (`reinstall-hub disconnect <name>`), or the hub's next
`sync` wires it again; `unwire` tells you when one still connects it.

`setup.mjs` itself adds three things outside your repos: the `~/.reinstall-brain` pointer to the clone,
the two commands on your PATH (`npm link`), and, when Codex is installed, a session hook in
`~/.codex/hooks.json`.

## Agents

| | Claude Code | Codex | Cursor, Copilot, Gemini and others |
|---|---|---|---|
| Reads the guide block | `CLAUDE.md` | `AGENTS.md` | `AGENTS.md` |
| `/brain`, `/next` and `/hub` skills | `.claude/skills/` | `.agents/skills/` (`$brain`, `$next`, `$hub`) | `.agents/skills/` |
| Brain loaded at session start | hook in `.claude/settings.json` | hook in `~/.codex/hooks.json`, added by `setup.mjs` (trust it once: `/hooks`) | `reinstall-brain context`, which the guide block tells the agent to run |

Codex is tested; the others read the same files by their docs. Whatever the agent, the brain is plain
files and `brain/README.md` says how to work it by hand. Two agents from different vendors can work the
same repo and read each other's records.

## Commands

Your agent runs these for you; they are here so you can see what it does and do it by hand.

```
What now
reinstall-brain next                       what to work on now, and why; in a hub it answers across repos
                                           (reinstall-hub next does the same from any folder, with --hub)
reinstall-brain set <id> left_off="…"      where you stopped on a task; next shows it, done clears it

Records
reinstall-brain new task "Ship the importer" --tag import     # also: decision, question, goal, …
reinstall-brain list --type task --status active [--json]
reinstall-brain search "importer"
reinstall-brain show <id>
reinstall-brain set <id> status=blocked --log "sam: waiting on review"
reinstall-brain done <id>
reinstall-brain supersede <old> <new>      replace a decision, keeping the old one's history

Order in one repo
reinstall-brain goals                      this brain's goals (ranked first) and the tasks serving each
reinstall-brain priorities | inbox         this brain's open tasks in its own order (no hub needed)
reinstall-brain place-goal <id> --top      rank a goal in this brain (unrank-goal <id> takes it out)
reinstall-brain place <id> --top           pin a task ahead of the order (unrank <id> unpins it)
reinstall-brain pace [--run]               each goal's progress

Order across repos
reinstall-hub priorities                   every open task across your repos, in order
reinstall-hub inbox                        the same, each plan as one row
reinstall-hub projects | goals             what you rank
reinstall-hub place-project <name> --top   rank a project
reinstall-hub place-goal <brain>/<id> --at 2
reinstall-hub unrank-goal <brain>/<id>     take a goal out of the ranking
reinstall-hub place <brain>/<id> --top     pin a task ahead of the order
reinstall-hub use <name>                   make a hub the default

Upkeep
reinstall-brain lint                       check every record; doctor checks the machine
reinstall-brain doctor
reinstall-brain wire | unwire              add or remove this repo's skills, hook and guide blocks
reinstall-brain feedback "<what broke>"    report a rough edge here, as you (shows it; --yes files it)
```

`reinstall-brain --help` and `reinstall-hub --help` list every command and flag. Every command
refreshes the index from the files first, so hand edits are always picked up.

## Docs

- [How a hub works](docs/hub.md): hub and spoke, what lives where, how the order is made, the demo.
- [The brain format](docs/brain-spec.md): records, fields, types, plans, the order, the hub, extending a brain.
- [The `/next` skill](skills/next/SKILL.md): exactly what the agent says and does, and the loop.
- [Where each idea is explained](docs/MAP.md): for contributors keeping the docs in step.

## License

MIT
