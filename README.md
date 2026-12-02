# Reinstall Brain

**Memory for your coding agents, and one ranked to-do list across all your repos.**

Your agent forgets everything when the session ends. The decision you made on Tuesday, the bug you
parked, the plan you agreed: gone, unless you paste it back in. And once you have more than one repo,
nobody (you included) knows what to work on next across all of them.

Reinstall Brain fixes both, with plain markdown files in git:

- **A brain in every repo.** `brain/` holds the project's tasks, decisions, questions, goals and plans,
  one small markdown file each. When an agent opens the repo, it already knows the open tasks and what
  was decided, and it writes down what it learns as it works.
- **An order in every repo.** Rank a repo's goals and pin a task in its own `brain/priorities.md`, and
  every open task there falls into one order.
- **One hub over all of them.** A hub is a folder that connects your repos' brains, its spokes. You
  rank your projects and your goals; every task in every repo then falls into one order, and each
  spoke's own order sorts what you have not ranked. Open the hub, type
  `/hub`, and your agent plans the day with you from the whole picture.
- **Nothing to run, nothing to lose.** The files are the truth. Any agent can read them with `cat` and
  `grep`, git merges them cleanly, and the small CLI that makes it fast is optional.

```
            my-hub/   your project order · your goals · one ranked list
               │
     ┌─────────┼──────────┐
     ▼         ▼          ▼
  web-app/   site/     client-x/      each repo keeps its own brain/
  brain/     brain/    brain/         (tasks, decisions, goals, plans)
```

**[How a hub works →](docs/hub.md)** (what lives where, how the order is made, a worked example)

> Status: early. The format and commands may still change.

## Try it in two minutes

```bash
git clone https://github.com/Reinstall-Partners/reinstall-brain ~/reinstall-brain
node ~/reinstall-brain/setup.mjs
cd ~/reinstall-brain
reinstall-hub priorities --hub examples/demo/acme-hub
```

That is a ready-made hub with two small projects. [docs/hub.md](docs/hub.md#try-it) explains the order
you see and what to try next. Nothing in your own repos is touched.

## Set it up

You need Node 22.13 or newer and git. Install once (the two lines above): `setup.mjs` builds the CLI,
puts `reinstall-brain` and `reinstall-hub` on your PATH, and points `~/.reinstall-brain` at the clone.
`reinstall-brain update` pulls and rebuilds later. The session hook tells you when your copy is stale (a pull that wasn't rebuilt, commits on GitHub you haven't pulled, checked once a day, or a second `reinstall-brain` on your PATH); `reinstall-brain doctor --fetch` checks now.

**With your agent (easiest).** Make a hub and let your agent do the rest:

```bash
reinstall-hub init ~/my-hub
```

Open `~/my-hub` in your agent (Claude Code: `claude` in that folder) and type **`/hub`**. It finds the
repos on your machine and asks which to connect, sets up a brain in each, then asks a few short
questions to rank your projects and goals. Commit what it wrote in each repo when it's done.

**By hand.**

```bash
reinstall-hub init ~/my-hub
reinstall-hub connect ~/dev/web-app --hub ~/my-hub    # makes web-app/brain/ if it has none
reinstall-hub connect ~/dev/site --hub ~/my-hub
reinstall-hub place-project web-app --top --hub ~/my-hub
reinstall-hub priorities --hub ~/my-hub
```

Just one repo, no hub: `cd <repo> && reinstall-brain init`.

### What it writes in your repo, and how to undo it

| File | What | Commit it? |
|---|---|---|
| `brain/` | the records, the guide (`brain/README.md`), record templates | yes |
| `CLAUDE.md`, `AGENTS.md` | a short block between `reinstall-brain` markers pointing the agent at `brain/README.md` | yes |
| `.claude/settings.json` | a session-start hook that loads the brain's open tasks, questions and decisions | yes |
| `.claude/skills/brain`, `.agents/skills/brain` (and `hub` in a hub) | links to the skills in your clone, for Claude Code and for every agent that reads the open `.agents/skills` folder | no: git-ignored (managed block in `.gitignore`) |
| in a hub only: `brain/HUB.md`, `brain/priorities.md` | the hub's agent guide, and your goal ranking | yes |
| `brain/priorities.md` in a repo, once you rank something there | that repo's own goal ranking and pins | yes |

Everything outside `brain/` is in clearly marked blocks, and your own lines are never touched.
`reinstall-brain unwire` removes all of it again (`--dry-run` shows what it would remove) and leaves
`brain/` alone. Take the repo out of any hub first (`reinstall-hub disconnect <name>`), or the hub's next
`sync` wires it again; `unwire` tells you when one still connects it.

`reinstall-hub init` also adds the hub to this machine's list of hubs (in `~/.config/reinstall-brain/`),
so commands find it by name: `reinstall-hub list` shows them, `reinstall-hub forget <name>` takes one off
(the folder is untouched). Set `REINSTALL_BRAIN_CONFIG_DIR` to keep a throwaway hub off that list.

The same file holds the machine's **dev folder**: the one folder you keep your project repos in, side by
side (default `~/dev`). `reinstall-hub dev` prints it, `reinstall-hub dev <folder>` saves another, and
`REINSTALL_DEV` overrides it for one run. `/hub` looks there for projects, and `reinstall-hub connect
web-app` takes a bare name from it.

## How it compares

| | What it's good at | What it doesn't do |
|---|---|---|
| `CLAUDE.md` / `AGENTS.md` | Standing instructions for every session | It's one file everyone edits: no tasks, no history, merge conflicts |
| Your agent's built-in memory | Remembers facts about you | Private to one agent and one machine; not in the repo, not shared |
| GitHub Issues, Linear | Team tracking with a UI | Outside the repo, so the agent needs an API to see it; no cross-repo ranking you control |
| Obsidian, Notion | Notes for humans | Not next to the code; agents don't load it by default |
| **Reinstall Brain** | Project memory in the repo, loaded by the agent every session, and one ranked list across repos | No UI yet: you work through your agent and the files |

It doesn't replace your issue tracker for a team; plenty of people use both.

## Why it's built this way

- **Many agents at once, no conflicts.** One file per record, random ids, append-only logs and a field
  order chosen so concurrent edits land on different lines. Two agents, two branches, two people: git
  merges them.
- **Worktrees share one brain.** An agent in a git worktree reads and writes the main checkout's brain,
  so parallel agents see each other's records straight away.
- **Plain files first.** No server, no database to back up. The SQLite index in `brain/.local/` is
  rebuilt from the files whenever they change, and any agent without the CLI can still work from
  `brain/README.md`.
- **Decisions are permanent.** A changed decision is a new record that supersedes the old one, so the
  why behind the code survives.
- **Priority lives apart from facts.** A repo never stores a rank, so it can belong to your hub and your
  team's hub, each ranked their own way.
- **Goals you can measure.** A goal has a finish line, a measure and a pace log; give it a command and
  the hub reads it for you.
- **Bring your agent's own memory in.** Index another tool's files (Claude Code's memory folder, say)
  with `schema: loose`, and they become searchable alongside the records.

## Agents

| | Claude Code | Codex | Cursor, Copilot, Gemini and others |
|---|---|---|---|
| Reads the guide block | `CLAUDE.md` | `AGENTS.md` | `AGENTS.md` |
| `/brain` and `/hub` skills | `.claude/skills/` | `.agents/skills/` (`$brain`, `$hub`) | `.agents/skills/` |
| Brain loaded at session start | hook in `.claude/settings.json` | hook in `~/.codex/hooks.json`, added by `setup.mjs` (trust it once: `/hooks`) | `reinstall-brain context`, which the guide block tells the agent to run |

Codex is tested; the others read the same files by their docs. Whatever the agent, the brain is plain
files and `brain/README.md` says how to work it by hand.

## Commands

```
reinstall-brain new task "Ship the importer" --tag import     # also: decision, question, goal, …
reinstall-brain list --type task --status active [--json]
reinstall-brain search "importer"
reinstall-brain show <id>
reinstall-brain set <id> status=blocked --log "sam: waiting on review"
reinstall-brain done <id>

reinstall-hub priorities                   every open task across your repos, in order
reinstall-hub inbox                        the same, each plan as one row
reinstall-hub projects | goals             what you rank
reinstall-hub place-project <name> --top   rank a project
reinstall-hub place-goal <brain>/<id> --at 2
reinstall-hub place <brain>/<id> --top     pin a task ahead of the order

reinstall-brain goals                      this brain's goals (ranked first) and the tasks serving each
reinstall-brain next                       what to work on now, and why (also reinstall-hub next, across repos)
reinstall-brain set <id> left_off="…"      where you stopped on a task; next shows it, done clears it
reinstall-brain priorities | inbox         this brain's open tasks in its own order (no hub needed)
reinstall-brain place-goal <id> --top      rank a goal in this brain; place <id> pins a task; unrank undoes it
reinstall-brain pace [--run]               each goal's progress
reinstall-brain supersede <old> <new>      replace a decision, keeping the old one's history
reinstall-brain lint                       check every record; doctor checks the machine
reinstall-brain doctor
reinstall-brain wire | unwire              add or remove this repo's skills, hook and guide blocks
reinstall-hub use <name>                   make a hub the default
reinstall-hub unrank-goal <brain>/<id>     take a goal out of the ranking
reinstall-brain feedback "<what broke>"    report a rough edge here, as you (shows it; --yes files it)
```

`reinstall-brain --help` and `reinstall-hub --help` list every command and flag. Every command
refreshes the index from the files first, so hand edits are always picked up.

## Docs

- [How a hub works](docs/hub.md): hub and spoke, what lives where, how the order is made, the demo.
- [The brain format](docs/brain-spec.md): records, fields, types, plans, the hub, extending a brain.
- [Where each idea is explained](docs/MAP.md): for contributors keeping the docs in step.

## License

MIT
