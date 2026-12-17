# reinstall-brain

**Context and project management for agents: a brain in every repo, and a hub over all of them.**

Claude Code, Codex and Antigravity/Gemini can each lead or join a session
[in T3 Code or standalone](#t3-code-and-standalone-sessions). Use the same plans and
handoffs across hosts. Use [`/ci`](#continuous-improvement) to improve how the work gets done.

The goal of agentic work should be getting context management down to such an exact science that a
human can simply prompt "next" and the agent knows what to work on.

That takes more than a capable model. An agent harness (Claude Code, Codex, Cursor) gives an agent a
repo, tools and a session. It does not give it the project: what the work is ultimately for, what was
decided and why, what is open, where the last session stopped. And nothing sits above the repos to say
which of them matters most this week. Today a human is that layer, carrying the context in their head
and pasting it back in at the start of every session.

This is that layer, kept as plain markdown in git, and a way for humans and agents to work
together on top of it:

- **A brain in every repo.** `brain/` holds the project's context and its work: goals, plans, tasks,
  decisions, questions. Every session starts from it and writes back to it.
- **An order in every brain.** A human ranks the project's goals; every open task takes its place from
  them.
- **A hub over all of them.** One folder connects the brains of many repos, its spokes. Projects and
  goals are ranked once, and every task in every repo falls into one order.
- **`/next`.** Typed in a repo or in the hub, it has the agent say what to work on now, in one line, and
  do it once the human agrees. With an argument (`/next importer`) it picks the best match for what
  was named.

```
human   /next
agent   In web-app: Plan 003 Phase 2, from the column mapping item. You stopped there yesterday. Go?
        Heads-up: the launch post is due Thursday.
human   go
agent   (does the work, ticks the plan's items, records the decision it made, notes where it stopped)
        Done: a customer's column mapping is saved and reused. Phase 3, the error report, is next.
```

```
            a hub/    the project order · the goals · one order of work · /next across repos
               │
     ┌─────────┼──────────┐
     ▼         ▼          ▼
  web-app/   site/     client-x/      each repo is a spoke with its own brain/
  brain/     brain/    brain/         (goals, plans, tasks, decisions) and its own /next
```

No server and no account. The files are the truth: any agent can read them with `cat` and `grep`, git
merges them, and the small CLI that makes it fast is optional.

> Status: early. The format and commands may still change.

## How humans and agents work together

The framework rests on a division of labour.

- **Humans own the goals and the order.** An agent cannot guide what is next if it does not know what
  the human ultimately wants to accomplish, so goal setting carries the most weight. A goal is a
  record with a finish line (`done_when`), a measure and a pace log, and tasks name the goal they serve.
  Humans rank projects and goals, which are short lists; an agent may propose a ranking but places only
  what was agreed.
- **Agents carry the context.** An agent reads the brain at the start of every session and writes to it
  as it works: tasks closed, plan items ticked, decisions recorded with their reasons, and one line on
  the task saying where it stopped. Nobody has to remember, and nobody has to paste.
- **The order is derived, not maintained.** Every open task takes its place on its own: by project, by
  goal, by plan phase, by due date. Adding a task never means re-ranking a list by hand.
- **Recent work steers the pick.** The most likely thing a human wants is to continue what was being
  worked on. `/next` reads the plan files, the order, and the last week of commits to the brain's tasks
  and plans. If the latest of that work still has an open step, it resumes there. If it is finished or
  blocked, the ranked goals decide.
- **One recommendation, then the work.** The agent gives one line and a question, plus one more line
  when something is overdue or due within three days. It offers alternatives only when asked. When it
  has no recent work and nothing ranked to go on, it does not guess: it asks what is top priority right
  now.
- **Autonomy is given on purpose.** Plain `/next` is one piece of work, then the agent stops. A loop
  starts only on a human's word, and it comes down to one instruction: run next until a condition is
  met. With **`/next loop`** the agent proposes a scope and a stop condition the brain can check (a
  plan's open phases reach zero, a goal's measure reaches its finish line, the pinned list is empty),
  the human agrees once, and the agent works round after round.
- **Some things stay with humans.** Approving, signing, sending to a client, spending and deciding are
  a human's. A loop stops when the next item is one of those, and reports what was done and what waits.
- **The next session starts where this one ended.** Another day, another agent, another machine: the
  session hook loads the brain's goals, open tasks, questions and decisions, and `/next` picks up the
  thread.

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
[docs/hub.md](docs/hub.md#try-it) explains the order and what to try next. No other repo is touched.

## Set it up

It needs Node 22.13 or newer and git. The install is the first two lines above, once per machine:
`setup.mjs` builds the CLI, puts `reinstall-brain` and `reinstall-hub` on the PATH, and points
`~/.reinstall-brain` at the clone. On startup, the Brain hook for Claude Code, Codex and Antigravity fetches
`origin/main`, fast-forwards a clean local `main`, and rebuilds the CLI when its inputs change.
It uses the local checkout if GitHub is unreachable and leaves local work in place. Set
`REINSTALL_BRAIN_NO_AUTO_UPDATE=1` in the agent's environment to skip the automatic update.
`reinstall-brain update` updates by hand, and `reinstall-brain doctor --fetch` checks freshness now.

**With an agent (easiest).** Make a hub and let the agent do the rest:

```bash
reinstall-hub init ~/my-hub
```

Open `~/my-hub` in an agent (Claude Code: `claude` in that folder) and type **`/hub`**. It finds the
repos in the dev folder (`~/dev` unless told otherwise) and asks which to connect, sets up a brain in
each, then asks a few short questions to rank projects and goals. What it wrote in each repo is
committed when it's done. Then type **`/next`**.

**By hand.**

```bash
reinstall-hub init ~/my-hub
reinstall-hub connect ~/dev/web-app --hub ~/my-hub    # makes web-app/brain/ if it has none
reinstall-hub connect ~/dev/site --hub ~/my-hub
reinstall-hub place-project web-app --top --hub ~/my-hub
reinstall-hub priorities --hub ~/my-hub
```

**Just one repo, no hub.** `cd <repo> && reinstall-brain init`. The repo gets its own brain, its own
order and its own `/next`. A hub adds the view across repos, and a repo can be connected to one later
without changing anything in it.

## What a brain holds

Everything is a small markdown file with a few fields on top, in `brain/`, committed with the code.

| | What it is |
|---|---|
| **Goals** | The outcomes the work is for: a finish line, a measure, a pace log. Given a command, `reinstall-brain pace --run` reads a goal's progress. |
| **Plans** | A long piece of work as one markdown document cut into phases, with a task per phase. A human or an agent writes it, by hand or with a planning skill; the [few markers](docs/brain-spec.md#plans-and-phases) `/next` reads (phase headings, checkboxes, a done line) are all optional. `/next` reads the plan itself to find the phase and the item to resume at. |
| **Tasks** | What is open: status, who owns it, what blocks it, when it is due, the goal it serves, where the last session left off. |
| **Decisions** | What was decided and why. A changed decision is a new record that supersedes the old one, so the reasoning behind the work survives. |
| **Continuous improvement** | One evolving record per opportunity in `brain/ci/`, with evidence, decisions and outcomes. |
| **Questions, insights, notes, milestones** | What is still unknown, what was learned, what happened. |
| **`priorities.md`** | The order: goals ranked, a few tasks pinned. One file, so no record ever carries a priority number. |
| **Epics** | When work piles up across many plans, one file in `brain/epics/` orders it: tracks of slices that can run side by side, the owner's queue, what is parked. `/epic` writes it; its order goes into `priorities.md` as pins, and `/next` follows it (`next --within epic:001` keeps a loop to it). |

At the start of a session the agent is given what is live: the goals, the open and blocked tasks, the
open questions, the latest decisions, and the order. It searches the rest when it needs it
(`reinstall-brain search`, or plain `grep`). [The brain format](docs/brain-spec.md) is the full spec.

## Hub and spokes

A hub is a brain that also lists other brains, its spokes, in project order. It reads them; they never
know it exists. So a repo works the same on its own, and it can sit in several hubs (one human's, a
team's), each ranked its own way.

- **In a spoke** the agent sees that project's context and nothing else's. `/next` there stays inside
  the project.
- **In the hub** the agent sees every project. `/next` answers across all of them, `/hub` ranks with the
  owner in short rounds of choices, `/hub today` plans the day, and a plan that spans repos lives here
  with its phase tasks in the repos they change.
- **Goals roll up.** A hub goal ("first paying customer by March") counts the project goals and tasks
  it covers, so work in three repos shows as progress on one outcome.

**[How a hub works →](docs/hub.md)** (what lives where, how the order is made, a worked example)

## Continuous improvement

Use [`/ci`](skills/ci/SKILL.md) to learn from recurring friction, corrections and successful shortcuts.

- **Starting fresh?** Run `/ci` for up to three opportunities supported by the available evidence.
- **In the middle of work?** Run `/ci` when a step feels wasteful. The agent saves your place,
  examines the current process and returns to the task.
- **Have a topic?** Try `/ci release checks` to investigate one process across past observations.

Each repo, including a hub, keeps its own Markdown records in `brain/ci/`. Commit those files
to share them. The local search index in `brain/.local/index.db` can be rebuilt from the files.
A hub groups related findings from its own brain and connected spokes, keeps links to the
sources and counts a repeated event ID once. Use `--local` to see just the current brain.

```sh
reinstall-brain ci list
reinstall-brain ci search "release checks"
reinstall-brain ci stats --local
```

An observation stays out of the task queue. Record the decision and reason as it moves from
observing to proposed, accepted, implemented or dismissed. Create a linked task when you decide
to do the work. Keep raw transcripts and secrets out of the record. See `reinstall-brain ci --help`
for capture and status commands.

## Why it's built this way

- **Many agents at once, no conflicts.** One file per record, random ids, append-only logs and a field
  order chosen so concurrent edits land on different lines. Two agents, two branches, two humans: git
  merges them.
- **Worktrees share one brain.** An agent in a git worktree reads and writes the main checkout's brain,
  so parallel agents see each other's records straight away.
- **Plain files first.** No server, no database to back up. The SQLite index in `brain/.local/` is
  rebuilt from the files whenever they change, and any agent without the CLI can still work from
  `brain/README.md`.
- **Order lives apart from facts.** A record never stores a rank, so the same repo can belong to one
  human's hub and a team's hub, and re-prioritizing is an edit to one file, not a commit in every repo.
- **The pick is computed, not guessed.** `reinstall-brain next` works out the answer from git, the plans
  and the order, with its reasons, and tests hold the rules. The agent only words it.
- **An agent's own memory comes along.** Another tool's files (Claude Code's memory folder, say) can be
  indexed with `schema: loose`, and they become searchable alongside the records.

## How it compares

| | What it's good at | What it doesn't do |
|---|---|---|
| `CLAUDE.md` / `AGENTS.md` | Standing instructions for every session | It's one file everyone edits: no tasks, no history, merge conflicts |
| An agent's built-in memory | Remembers facts about its user | Private to one agent and one machine; not in the repo, not shared |
| A harness's plan mode and to-do list | Steering one session | Kept by the harness for that session, not in the repo for the next agent or a teammate; nothing spans repos |
| GitHub Issues, Linear | Team tracking with a UI | Outside the repo, so the agent needs an API to see it; no cross-repo ranking its owner controls |
| Obsidian, Notion | Notes for humans | Not next to the work; agents don't load it by default |
| **This framework** | The project's context and its work in the repo, loaded every session; one order across repos; `/next` | No UI yet: the work goes through an agent and the files |

It doesn't replace a team's issue tracker; plenty of teams use both.

## What it writes in a repo, and how to undo it

| File | What | Commit it? |
|---|---|---|
| `brain/` | the records, the guide (`brain/README.md`), record templates | yes |
| `CLAUDE.md`, `AGENTS.md` | a short block between `reinstall-brain` markers pointing the agent at `brain/README.md` | yes |
| `.claude/settings.json` | a session-start hook that loads the brain's goals, open tasks, questions and decisions, with one line of plan usage; and a hook on subagent spawns that reminds the agent when that usage is near the limit ([Plan usage](docs/brain-spec.md#plan-usage)); the live-progress hooks (subagents, Stop, SessionEnd: [Live progress](docs/brain-spec.md#live-progress)). Each runs only when its script is there, so a teammate without the tool gets silence | yes |
| `.claude/skills/` and `.agents/skills/`: `brain`, `ci`, `next`, `epic`, `plan`, `orchestrate`, `swarm`, `cross-model`, `sub-switcher`, `look`, `disk`, `commit`, `brainstorm` (and `hub` in a hub) | links to the skills in the clone, for Claude Code and for every agent that reads the open `.agents/skills` folder | no: git-ignored (managed block in `.gitignore`) |
| `.claude/agents/swarm-agent.md` | a link to the Claude Code agent type `/swarm` can dispatch (a copy on Windows) | no: git-ignored (same block) |
| in a hub only: `brain/HUB.md`, `brain/priorities.md` | the hub's agent guide, and the owner's goal ranking | yes |
| `brain/priorities.md` in a repo, once something is ranked there | that repo's own goal ranking and pins | yes |

Everything outside `brain/` is in clearly marked blocks, and lines it did not write are never touched.
`reinstall-brain unwire` removes all of it again (`--dry-run` shows what it would remove) and leaves
`brain/` alone. Take the repo out of any hub first (`reinstall-hub disconnect <name>`), or the hub's next
`sync` wires it again; `unwire` says when one still connects it.

`setup.mjs` itself adds three things outside any repo: the `~/.reinstall-brain` pointer to the clone,
the two commands on the PATH (`npm link`), and session hooks for Codex (`~/.codex/hooks.json`) and
Antigravity/Gemini (`~/.gemini/config/hooks.json`) when installed.

## Agents

| | Claude Code | Codex | Antigravity / Gemini | Cursor, Copilot and others |
|---|---|---|---|---|
| Reads the guide block | `CLAUDE.md` | `AGENTS.md` | `AGENTS.md` | `AGENTS.md` |
| `/brain`, `/ci`, `/next`, `/epic`, `/sweep`, `/plan`, `/orchestrate`, `/swarm`, `/cross-model`, `/sub-switcher`, `/look`, `/disk`, `/commit`, `/brainstorm` and `/hub` skills | `.claude/skills/` | `.agents/skills/` (`$brain`, `$ci`, `$next`, `$plan`…) | `.agents/skills/` | `.agents/skills/` |
| Brain loaded at session start | hook in `.claude/settings.json` | hook in `~/.codex/hooks.json`, added by `setup.mjs` (trust it once: `/hooks`) | hook in `~/.gemini/config/hooks.json`, added by `setup.mjs` (also loads Antigravity plan usage) | `reinstall-brain context`, which the guide block tells the agent to run |

Claude Code, Codex and Antigravity have been tested. Other agents can use the plain Markdown
files and follow `brain/README.md` to read and update records by hand.

### T3 Code and standalone sessions

Use the [same installation](#set-it-up) for both. Open your repo or hub in T3 Code or start
your preferred agent in that folder. If the session hook hasn't loaded the brain, run
`reinstall-brain context`. Brain detects the host separately from the agent and reports
unknown model or tool details when the session doesn't expose them.

- **In T3 Code**, the lead uses native workers or T3 delegation according to the host's rules.
  T3 manages isolated worker checkouts. Adding an external folder to a T3 project leaves hub
  membership and priorities unchanged. Agents can record a potential button or workflow in
  `/ci` without creating it.
- **Standalone**, the lead uses native workers or an authenticated local CLI (`claude`, `codex`
  or `agy`). For cross-provider work, sign in to the requested worker's CLI and allow the lead
  to read the skill and run its launcher. See [headless permissions](skills/cross-model/models.md#headless-leads).

All nine lead and worker combinations among Claude Code, Codex and Antigravity/Gemini have
been exercised in each environment. Available models, effort levels and permissions depend on
the current session. A named participant who is unavailable is reported to the lead.

## Delegation and review

| What you want to do | Skill |
|---|---|
| Break work into phases with dependencies, ownership and acceptance checks | [`/plan`](skills/plan/SKILL.md) |
| Steer a session while the lead delegates independent work and verifies results | [`/orchestrate`](skills/orchestrate/SKILL.md) |
| Run a prepared plan unattended, parallelizing ready work and saving checkpoints | [`/swarm`](skills/swarm/SKILL.md) |
| Send a task to another provider, assign complementary roles or compare independent answers blind | [`/cross-model`](skills/cross-model/SKILL.md) |

During ordinary work, an agent can delegate when permitted and when the time saved justifies
the handoff. Quick tasks stay inline. If a required reviewer is unavailable, the affected work
waits. The [shared routing policy](docs/delegation.md) can use verified outcomes from comparable
work to inform model selection. Sparse evidence leaves defaults in place. A pinned choice must still satisfy the model policy.

**How much effort?** Keep tiny edits in the current session. For a handoff, give the worker
a specific scope, the files it owns and the checks that will show the work is complete.

| Work | Default effort |
|---|---|
| Mechanical work with a known procedure | Low |
| Normal implementation, design and most judgment calls | Medium |
| A specific unresolved problem, such as a race that still reproduces after a medium attempt | High only with the reason recorded |
| Extra-high (`xhigh`) or `max` | Only at the owner's explicit direction |

Model and effort are separate choices. Preserve explicit settings across retries. After an
infrastructure failure, resume with the same model and effort. To choose eligible models by
kind of work, set up a [worker policy](#worker-policy-and-plan-budgets).

**When does a second person or agent review it?** The lead checks the diff against the brief
and verifies the required checks. Ask the worker for any missing evidence. For routine work
that meets the acceptance criteria and stays in scope, skip a separate review.

- Give an independent reviewer one concrete question when a risk remains. For example,
  can two sessions claim the same phase? Other examples include permissions, money,
  destructive data changes and changes to a shared interface.
- If several independent units share one interface risk, review the combined diff and its
  consumers once before merging any unit. Count a team review that covers the same question.
- Required project reviews, pre-push checks and PR rules still apply. Critical actions such
  as publishing externally or reversing an owner decision wait for the owner.

## Several subscriptions on one machine: sub-switcher

Many people who work with agents hold more than one subscription: a personal plan and an employer's, an
account a client requires, a second plan for when the first runs out, or a ChatGPT plan beside a Claude
one. sub-switcher keeps all of them on one machine, each signed in once, each in its own browser profile and
VS Code profile, and lets agents hand work to whichever has room.

```bash
reinstall-brain subs          # the arrow-key menu (also: reinstall-brain sub-switcher)
reinstall-brain sub help      # the same, as commands for scripts and agents
```

**An account is a folder.** Claude Code keeps one sign-in per config folder, chosen by `CLAUDE_CONFIG_DIR`;
the Codex CLI (ChatGPT) keeps one per home, chosen by `CODEX_HOME`. So `~/.claude` and `~/.codex` are the
`default` accounts, and `~/.claude-work` or `~/.codex-acme` are others. A name can exist for both brands:
switching to `work` then switches Claude and ChatGPT together. Sign-ins stay where each CLI keeps them (the
macOS Keychain, `auth.json`); sub-switcher reads only the signed-in email and plan, never a token.

**The menu** lists every account with its email, plan and which one the current shell is on, and does the
rest from there:

- **Add an account**: brand, a short name, a label, its browser profile, its VS Code profile, and whether it
  shares anything with the default (Claude: session history, for a second login to the same work; ChatGPT:
  config, `AGENTS.md` and skills, linked by default), then sign in.
- **Sign in, in the right browser.** Each account can have its own Chrome profile, so a login never lands
  on the wrong account through a leftover cookie. Claude's sign-in opens there through `$BROWSER`; ChatGPT's
  uses Codex's device-code sign-in, with the page opened in the profile and the code copied for you.
- **VS Code profiles.** A VS Code profile runs on one Claude and one ChatGPT account: its settings carry the
  account's folder for the Claude panel and the integrated terminal. The menu shows that map, points a
  profile at other accounts, and makes new profiles with `code --profile`, filled from your Default profile
  (extensions, settings, keybindings, snippets). VS Code reopens each folder in the profile it was last
  opened in, so a project stays on its account. Deleting a profile is still done in VS Code.
- **The priority ladder**: one order across every account of both brands, the account to use first, then
  the next when it is full.
- **Switch this shell, the machine default, folder pins**, a full check, and removing an account (it is
  signed out, its VS Code profiles go back to the default, and its folder moves to the Trash).

**The terminal.** One line in `~/.zshrc` (or `~/.bashrc`):

```bash
eval "$(reinstall-brain sub shell-init zsh)"
```

Then `sub use work` puts the current shell on `work`, `sub here` puts it back, a pinned folder
(`sub pin work` inside it) switches the shell as you `cd` in, and new shells start on the machine default.
A VS Code profile's own account stands in its terminal unless a pin says otherwise. `$SUB_PROMPT` reads
`[work] ` when the shell is off the default, for your prompt.

**Usage, and agents on other accounts.** `reinstall-brain sub usage` shows each account's 5-hour and weekly
use from Claude, Codex app-server and Antigravity. `reinstall-brain workers` shows active assignments.
Use `rb workers sync` to check T3 account mappings and confirm ambiguous matches.
Open Worker preferences in `rb subs` to choose models and reasoning levels by role.

See [worker selection and recovery](docs/delegation.md) for settings and command examples. In standalone sessions, `/orchestrate` and `/swarm` can reach another
Claude or ChatGPT account through `peer.mjs --account <name>|auto`. Antigravity uses its
current default account. In T3, the host determines which provider instances are available.

**What it keeps.** `~/.config/reinstall-brain/subs.json`: each account's label, browser profile, VS Code
profile and last-seen email, the machine default, the ladder and folder pins. No credentials. The folders
on disk are the accounts; one the file doesn't list yet is picked up when found.

### Worker policy and plan budgets

Run `rb workers config init` to copy the [example policy](examples/workers.json) to
`~/.config/reinstall-brain/workers.json`. Edit the file and run `rb workers config validate`.
Brain reads it on every decision. Without a file, Brain uses its built-in defaults.

Both `/orchestrate` and `/swarm` classify each assignment before choosing a worker.
The example allows these model families. Availability, usage and preferences affect the choice.

| Work class | Use it for | Eligible models | Preferred effort |
|---|---|---|---|
| `strategy` | Deep research, analysis and strategic tradeoffs | Fable first, then Astra | Medium |
| `design` | Frontend design and UX | Astra, Neon | Medium |
| `standard` | General implementation and focused reviews | Astra, Neon | Medium |
| `backend` | Server, API and database work | Astra, Neon | Medium |
| `narrow-backend` | Fixed backend change with a known acceptance check | Opus | Medium |
| `mechanical` | A well-defined procedure | Sonnet, Hydrogen | Low |
| `tiny` | Short utility lookups | Usually inline, Haiku when delegated | Low |

**Choosing a backend class.** The lead uses `narrow-backend` only when the brief specifies
one change, how to implement it and a pass/fail check. For example, use it to reject an empty
ID with HTTP 400 and add a test for that response. Use `backend` to decide how several
endpoints should handle invalid IDs. When the scope is unclear, choose `backend`.

Existing policies keep using their `backend` rules for narrow assignments until at least one
model lists `narrow-backend` in its `work` array. Once you opt in, only models that list
`narrow-backend` qualify for those assignments. To reserve a model for narrow work, make
`narrow-backend` its only work class.

The example selects the newest version of each family across accounts and limits Antigravity
to Gemini models. Automatic effort settings accept only low and medium. Fable needs a fresh
weekly reading. If a strategy assignment would bring its separate allowance to 60% used or
more, Brain skips Fable. Shared account limits still apply.

**How plan size affects routing.** With a policy installed, larger plans get more weight when
choices are close. A higher weight never overrides a quota ceiling. For example, Claude Max 20×
has weight 20, Codex Pro Lite has 10 and Gemini starts at 4. These are relative scheduling
weights, not guaranteed shares of work.

Claude and Codex weights update when the provider reports a recognized plan change.
Antigravity reports usage percentages only. After six measurable batches, Brain compares
how much work each weekly percentage point covered in the first three batches and the latest
three. Changes in workload can affect the estimate, and a plan change may take several
batches to register.

Run `rb workers` to see each weight and its source. Use `rb workers explain -` with a
[JSON routing request](docs/delegation.md) on standard input to preview a choice without
reserving a worker. If you request a specific model and Brain blocks it, the reason applies
to that request. For example, requesting Opus for design under the example policy returns
`model policy: not for design work`. See [policy settings and plan weights](docs/delegation.md#set-your-model-policy)
for details.

## Browser, disk, commits and brainstorms

- [`/look`](skills/look/SKILL.md) inspects a page for an agent: in a shared Chrome window the person drives
  (computed styles, the DOM, one confirming screenshot), or in a headless Chrome of the agent's own that
  can click, type and collect errors. In T3 Code, work on a live site the person signs into runs in T3's
  built-in browser, with one sign-in profile per project. The server is `tools/look-server.cjs`;
  `tools/look-port` prints a project's browser port. Projects add `puppeteer` themselves.
- [`/disk`](skills/disk/SKILL.md) says where a Mac's disk space went and wins it back (`tools/disk`), clears
  dev caches, and can keep agent worktrees on an always-attached drive. `tools/shared-chrome` keeps one
  Chrome for every project's Puppeteer.
- [`/commit`](skills/commit/SKILL.md) commits with a generated message; [`/brainstorm`](skills/brainstorm/SKILL.md)
  works through an idea and logs what came of it in the brain.

Their project settings are in `settings:` in `brain/brain.yaml` (`rules.<skill>`, `clearCache`,
`commit.author`, `subtrees`). The brain reads no other settings file: tooling built on top keeps its own,
and moves anything the brain's skills should read into `settings:`.

## Starting or wrapping up a session

Use [`/sweep`](skills/sweep/SKILL.md) at either end of a session. It infers which end from
the conversation. Use `/sweep start` to recover the goal, blockers and next action, or
`/sweep end` to save decisions, lessons and progress, update project docs and run
`/plan handoff` for continuing plans. Scope either with `plan:REF` or `epic:REF`.
You can still use `/plan handoff` directly or `/brain done <id>` for a single task.

Run `rb refresh` in a project to see what needs attention. Ask an agent for `/sweep` to
review the evidence and update the plan and epic files. For example, after a batch lands,
a plan may still list the work as pending while the meter shows a worker on the old assignment.

The [sweep skill](skills/sweep/SKILL.md) compares the handoff with tasks, commits and
run evidence. It keeps unfinished checks visible and preserves the owner's order. It also
reviews claims, jobs and old worktrees. A quiet worker may still be running. Verify who owns
the work before clearing an assignment, and select worktrees explicitly before removal.

```sh
rb refresh epic:001 --json
rb refresh plan:012
rb refresh plan:012 --select task:abcd:close        # preview one finding from the report
rb refresh plan:012 --select task:abcd:close --yes  # recheck and apply
```

Use the finding IDs from your own report. Repeat `--select` for multiple findings. Confirm an age-only claim with its owner before
adding `--owner-confirmed`. Worktrees are inventoried across the repository even when reviewing
one plan. Removal keeps the branch and skips trees with ignored files, unresolved claims and unknown
process activity. Add full-path globs to the `refresh.hostManaged` settings array to protect
additional host checkouts. Put project instructions for the skill in `rules.sweep`. Existing `rules.refresh` instructions still apply to reconciliation.

Use `rb meter` to see the resulting progress. Use `rb cleanup` below when the decision is
whether to retire an entire plan.

## Cleaning up plans

Run `rb cleanup` or ask for `/brain cleanup` in the repo that owns the plans. The preview includes
plans idle for 30 days, finished plans without a closing header and closed plans with open tasks.
Use `--days 14` for a shorter window. Age uses local modification times for the plan and linked records
and the latest progress event for the file. A fresh checkout can make old files look recent.

```
rb cleanup drop widgets-012            preview retiring abandoned work
rb cleanup finish widgets-013          preview closing verified work
rb cleanup drop widgets-012 --yes      apply only that choice
```

Use a full repo-relative plan path for ambiguous numbers. Applying a choice updates the plan header
and its open local tasks linked by exact plan path together. It keeps the files, history and links.
A live claim or job blocks cleanup. Finishing requires completed phases and resolved reviews.
Review goals and tasks owned by other brains separately.


## Progress: meter

`reinstall-brain meter` (short name `rb`, see below) answers "how far along is this, and how long is left?" for a
plan or an epic, from the files alone: ticked checklist items, unit and slice states, and a size on each item.
It never edits anything. The precise rules are in [the brain format](docs/brain-spec.md#live-progress).

### What it shows

- **Percent done**, weighted by size: an item's size (`S`, `M`, `L`) stands for agent hours, so one done `L` moves
  the bar further than one done `S`. Use an explicit size like `15m` or `1.5h` when you know the effort.
  Ticks count even under an open status. A live claim estimates progress within the next unchecked item.
  Running items without ticks or a claim fall back to half when there is no checklist.
- **Agent hours left**, the work summed over every agent, and **estimated session hours left**, the wall clock.
  They differ when work runs side by side: two tracks of 2 agent hours each, run in parallel, are
  `4 agent h left` but about `2 session h left` (times a small overhead for the main session's own time).
- **The critical path** (marked `◆`): the longest chain of slices or phases through their `Depends`, the one that
  decides when it is all done. Plans with valid `**Depends on:**` lines on every phase use that graph.
  Other plans keep their sequential build order.
- **Waiting and parked work.** Work waiting on someone (`waiting on sam`) or parked is still work left, so it
  counts, and its share is said apart: `44.2 agent h left (incl. 12.6 h parked, 3.1 h waiting)`. A footer line
  lists who each waiting item waits on. Only dropped items leave the totals; items with no size or a State that
  cannot be read are listed, not guessed.
- **Provisional hours.** The hours per size are measured on finished items in this project's own history, and
  `meter` says so. Set `meter.hours` (`S`, `M`, `L`), `meter.width` (agents on one item at once),
  `meter.session_overhead` and `meter.owner` under `settings:` in `brain/brain.yaml` to use your own.

### Using it

```
reinstall-brain meter plan:012          one plan: its phases and units
reinstall-brain meter epic:003          one epic: its tracks and slices
reinstall-brain meter widgets-012       a scoped plan id as tasks carry it (<scope>-NNN)
reinstall-brain meter acme/epic:003     in a hub: <spoke>/ names the project
reinstall-brain meter                   no ref: the navigator on a terminal, the overview when piped
reinstall-brain meter epic:003 --detail every slice and unit, not only the running ones
reinstall-brain meter epic:003 --once   print once, no live view (also: --json, or piping the output)
```

On a terminal `meter <ref>` is live: it redraws when the plan, the epic or the progress log changes. With `--once`,
`--json`, or when piped (an agent's shell), it prints once. Bare `meter` on a terminal is an arrow-key navigator
over machine, hub, brain, then one epic or plan (up and down move, Enter or right opens, left or Esc goes back,
`d` shows detail, `q` quits); piped, it prints the overview, one line per open epic and plan. In a hub the
overview covers every project, in the owner's order.

Press `o` for a live overview and `o` or Esc to return to your place. Use arrows to scroll,
Page Up and Page Down to move a screen, and Home or End to jump. Direct live views also accept
`d` to toggle detail. Use `r` to refresh.

**Subs.** Each text view shows the percentage used for each connected Claude, Codex or Antigravity/Gemini
subscription. The label includes the provider's plan and your sub-switcher label or named profile. Live
views refresh every minute. Claude reads its usage service. Codex reads live limits and labels session fallback data stale.
Press `s` for worker details, reservation estimates, reset times and routing reasons. Antigravity reads `agy usage --json` (Gemini and
Claude/GPT quota groups). Missing readings show as unavailable. JSON stays unchanged.

**Jobs.** A long background job (an import, a render, a batch) can show in `meter` too:
`reinstall-brain job start "import rows" --for plan:012 3 --count lines:out/rows.csv --total 50000 --alive '[i]mport.py'`.
The count can be lines, bytes or files in a folder (`files:tiles:*.png`), the last number a log prints
(`log:run.log:processed ([\d,]+) rows`), or, with `--count-cmd`, any command that prints a number (a database
count; the last number on its last line counts). A small detached monitor reads the count every 10 seconds and
sends one desktop notification when the job finishes, ends short of its total, or stalls (no change for `--stall`
minutes, 15 by default). It exits when the job does, and it never kills anything; without `--alive`, a count that
stays still for 4 times `--stall` (at least an hour) ends the watch. `meter` shows active jobs at the top of each view,
with one line per job, like `⧗ import rows  ████░░░░░░  21,400/50,000 42% · 1,200/min · 24m left · running · 6s ago`. Without
`--total` there is no bar or percent, only the count, rate and elapsed time. `job list` shows this machine's
running jobs; `job stop <id>` ends a watch.

`rb` is a short name for `reinstall-brain`. Setup makes it only where the name is free, and leaves any other `rb`
alone.

### Live progress

Files say what is done; sessions say what is happening now. An agent tells the brain it is working on an item:

```
reinstall-brain claim epic:003 S12      this session works on slice S12 (plan:012 8 is a phase, U4 a unit)
reinstall-brain claim epic:003 S12 --state blocked    one state word: done, running, blocked, waiting:<who>, parked
reinstall-brain claim --clear           end this session's claims
```

`meter` then shows the item as running, with its subagents and the time in (`running · 2 agents · 1h20 in`). A claim
never edits the plan or epic; the agent keeps writing State cells and ticks as usual. Hooks keep it honest, and act
only for a session that holds a claim:

- `SubagentStart` and `SubagentStop` record each subagent and how long it ran.
- `Stop` checks the claimed items' lines. If they changed since last time, nothing happens. If they did not, it
  asks the agent once for one state word, after 5 minutes on a fresh claim, after the longer of 45 minutes or the
  item's expected session time once it said `running`, and not again after `blocked`, `waiting` or `parked`
  until the item moves in its file. It never asks while it is itself in a stop hook, so it cannot loop.
- `SessionEnd` clears the session's claims, so a closed session no longer reads as running.

During a swarm, the meter also reads recent unit transitions from `brain/.local/swarm.db`. Working and review units
stay visible across session handoffs for up to 24 hours since their last transition. A merge, shipment, skip or
failure hides older claims for that unit. The meter leaves the plan and session history untouched.

Session events go to `brain/.local/progress.jsonl`, one event per line (git-ignored, local to the machine). To stop the
asks and keep the rest, set `meter.stop_ask: off` under `settings:` in `brain/brain.yaml`.

### What plans and epics need

`meter` reads the files as they are; nothing needs converting, but three things make it useful:

- **Size lines.** Each open phase in a plan has a `**Size:** S`, `M` or `L` line; each unit (a row in a phase's
  table) and each epic slice has a Size cell. An item with no size is listed as unsized, not counted.
- **State cells that start with a state word.** In an epic's slice table or a plan's unit table, begin the State
  cell with `done`, `running`, `open`, `blocked`, `parked`, `dropped` or `waiting on <name>` (or
  `needs <name>`); anything after it is a free note (`parked (after the launch)`). A State it cannot read is listed
  as unread.
- **Members.** An epic's `## Members` section links the plans it gathers. A slice whose Covers names plan phases
  (`Plan 012 Phases 1-2`) takes its hours from them, and the open phases of a member plan that no slice names are
  counted as one row, so nothing in the epic is missed.

## Handing work between sessions

Start with `reinstall-brain working` to see current sessions, stale claims and jobs. In a
shell without a host session ID, set `REINSTALL_BRAIN_SESSION` to a unique value for each
session. The examples use `rb`, the short name for `reinstall-brain`. Replace `012` with
your plan's number, or use a scoped ID like `widgets-012` if several plans share a number.

**Leaving work for another session.** Claim phase 1 before editing. After verifying the
first checklist item, tick it, write a one-line handoff and release just that phase.

```sh
rb claim plan:012 1
rb plan tick 012 1 1
rb plan handoff 012 1 --note "Import tests pass. Check empty rows next. No review pending."
rb claim --clear plan:012 1
```

**Picking it up.** Run `rb plan resume 012 --json` and compare the recorded revision, handoff,
claims and task state with the checkout. Claim the phase again before continuing. Once all
items are checked and open questions and blockers are resolved, finish with evidence.

```sh
rb plan finish 012 1 --proof "Import tests pass, including empty rows"
rb claim plan:012 1 --state done
```

`plan finish` updates the plan and its linked phase task. The last command ends the live
claim. Commit the plan and records to share them through Git. Live claims stay on the machine.

### Switching hosts and recovering a swarm

A committed handoff travels with the repo. T3 thread references and worker handles stay local.
When available, `/next` can point back to the originating T3 thread. Without it, resume from the
plan, task and Git history. Check the ready phases against current claims before dispatching.

After an interruption, run `/swarm status` and match the recorded workers and checkouts to
live processes and commits. Preserve live work, verify any commit already integrated and
resume only unfinished units whose dependencies are satisfied. See the
[swarm recovery procedure](skills/swarm/portable.md).

### Concurrent sessions

The CLI rejects another session's claim on the same item, including a whole phase when
someone holds one of its units and vice versa. If a claim looks stale, check the branch
and handoff before resuming. Claims coordinate agents using the same brain on this machine.
They cannot prevent manual edits or coordinate separate clones.

The CLI serializes record edits per brain and replaces files atomically. A local journal
lets it finish interrupted updates to multiple files. If a file changed in the meantime,
recovery stops and names the conflict. Compare the file with the pending edit before retrying.

### Resuming a loop

The agent checks the agreed stop condition before each step. The CLI tracks scope and
progress. Use the exact `current` value from `rb loop status --json` as a single quoted
argument wherever the command list shows `TOKEN`. Mark an item done only after updating
the plan. Two consecutive failures pause the loop. Check live claims and resolve the
blocker before resuming. See the [workflow guide](docs/workflows.md) for more examples.

## Commands

An agent runs these; they are listed so a human can see what it does and do it by hand.

```
What now
reinstall-brain next                       what to work on now, and why; in a hub it answers across repos
                                           (reinstall-hub next does the same from any folder, with --hub)
reinstall-brain set <id> left_off="…"      where work stopped on a task; next shows it, done clears it
reinstall-brain meter epic:001             how far an epic (or plan:012) has come and how long is left; bare
                                           `meter` is the overview, or on a terminal a navigator (see Progress: meter)
reinstall-brain claim epic:001 S12         this session works on slice S12 (or plan:012 8, a phase; U4, a unit):
                                           meter shows it running, with its agents and time in (see Progress: meter)

Choosing and tracking work
rb explain --within plan:012              see why work was selected or excluded
rb presented KEY                          acknowledge a deadline after showing it
rb response KEY accepted                  log the owner's reply (bare response shows recent replies)
rb context --plan 012                     focus startup context (also --goal ID, --topic TEXT or --full)
rb working --json                         inspect claims and jobs before assigning work
rb meter --overview                       see progress, blockers and review evidence (o in the navigator)
rb health                                 report drift without editing records
rb refresh [plan:012|epic:001]            preview discrepancies in a plan, an epic and its plans, or the whole repo

Plans and checks
rb plan new Import --phase Read --phase Map     create a plan skeleton with linked tasks
rb plan resume 012 --json                 inspect the plan before continuing (see handoff above)
rb claim task:<id>                        claim a standalone task
rb epic sync 001                          reconcile explicit task cells without reordering pins
rb check test packages/import             run the configured tests for a package

Loops (agree on scope and a stop condition first)
rb loop start plan:012 --stop "Finish the importer"
rb loop status                            inspect progress before resuming
rb loop resume                            resume after reconciling live work
rb loop next                              get the next item and its token
rb loop done --item TOKEN                 record progress after updating the plan
rb loop fail --item TOKEN --note "Import test failed"
rb loop pause --item TOKEN --note "Waiting for a sample file"
rb loop stop                              end the loop when the agreed condition is met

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
reinstall-hub priorities                   every open task across the spoke repos, in order
reinstall-hub inbox                        the same, each plan as one row
reinstall-hub projects | goals             what gets ranked
reinstall-hub place-project <name> --top   rank a project
reinstall-hub place-goal <brain>/<id> --at 2
reinstall-hub unrank-goal <brain>/<id>     take a goal out of the ranking
reinstall-hub place <brain>/<id> --top     pin a task ahead of the order
reinstall-hub use <name>                   make a hub the default

Accounts (several Claude and ChatGPT subscriptions on one machine)
reinstall-brain subs                       an arrow-key menu (also: reinstall-brain sub-switcher): add accounts, sign in through each one's browser
                                           profile, tie them to VS Code profiles, switch the terminal, pin folders
reinstall-brain sub                        the same, scriptable: check, add, login, use, pin, ladder, vscode, rm,
                                           usage… (sub help)

Upkeep
reinstall-brain lint                       check every record; doctor checks the machine
reinstall-brain doctor
reinstall-brain wire | unwire              add or remove this repo's skills, hook and guide blocks
reinstall-brain feedback "<what broke>"    report a rough edge here, under the reporter's own GitHub login (shows it; --yes files it)
```

`reinstall-brain --help` and `reinstall-hub --help` list every command and flag. Every command
refreshes the index from the files first, so hand edits are always picked up.

## Docs

- [How a hub works](docs/hub.md): hub and spoke, what lives where, how the order is made, the demo.
- [The brain format](docs/brain-spec.md): records, fields, types, plans, the order, the hub, extending a brain.
- [The `/ci` skill](skills/ci/SKILL.md) for continuous improvement in a repo or across a hub.
- [The `/next` skill](skills/next/SKILL.md): exactly what the agent says and does, and the loop.
- [The `/epic` skill](skills/epic/SKILL.md): one order across many plans, and how `/next` follows it.
- [The `/sweep` skill](skills/sweep/SKILL.md) explains how to reconcile plans and epics with completed work and review stale assignments.
- [The `/plan` skill](skills/plan/SKILL.md): write a plan, resume it, hand it off, or run it as a team's pull-request slices.
- [The `/orchestrate` skill](skills/orchestrate/SKILL.md) and [the `/swarm` skill](skills/swarm/SKILL.md): [delegation, effort and review](#delegation-and-review) in T3 Code and standalone sessions.
- [The `/sub-switcher` skill](skills/sub-switcher/SKILL.md): what an agent does with several subscriptions (above: [how sub-switcher works](#several-subscriptions-on-one-machine-sub-switcher)).
- [The `/cross-model` skill](skills/cross-model/SKILL.md): Claude, Codex and Antigravity/Gemini in send, team and compete modes.
- [Where each idea is explained](docs/MAP.md): for contributors keeping the docs in step.

## Maintainer

Developed and maintained by Tyler Berggren, [Reinstall Partners](https://reinstall.partners):
[tyler@reinstall.partners](mailto:tyler@reinstall.partners).

## License

MIT

### Shared memory for Claude Code, Codex and Antigravity

`reinstall-brain init` and `wire` set up `brain/memory/`. The session hook repairs the local setup.
Claude Code uses its local `autoMemoryDirectory` setting. Codex and Antigravity receive the same `MEMORY.md` index
and instructions to maintain Claude-format notes and commit their own changes with the index.
`reinstall-brain search` indexes these notes without requiring Brain record fields.

Set `memory: {inRepo: false}` in `brain/brain.yaml` to disable setup. Existing notes and links stay
in place. Public GitHub projects require explicit `memory: {inRepo: true}`. Custom memory directories are left alone.
Migration copies missing files from Claude's default directory and keeps the original as a dated backup.
