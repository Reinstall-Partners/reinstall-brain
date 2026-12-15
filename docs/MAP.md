# Where each idea is explained

Each concept is explained in **one** place. Every other file names it in a line and links there, so a
change is made once and nothing contradicts it. When you change how something works, change its home
first, then check the files that link to it. The tests check the parts that can be checked (commands,
types and fields, links).

| Concept | Explained in | Also mentioned (link, don't re-explain) |
|---|---|---|
| What this is: context and project management for agents, the loop, why | `README.md` (top, The loop you work in) | `docs/brain-spec.md`, `templates/brain/README.md` |
| Records: file name, ids, fields, field order, body, log | `docs/brain-spec.md` (Records) | `templates/brain/README.md`, `skills/brain/SKILL.md` |
| Record types (note, decision, question, insight, task, milestone, goal) | `docs/brain-spec.md` (Core types) | `templates/brain/README.md`, `skills/brain/SKILL.md` |
| Merge safety, worktrees share one brain | `docs/brain-spec.md` (Principles, Layout) | `README.md` |
| The index | `docs/brain-spec.md` (The index) | `guide/session.md` |
| Extending a brain: registered types, workflow folders, `schema: loose` | `docs/brain-spec.md` (Extending a brain) | `README.md` |
| Plans and phases | `docs/brain-spec.md` (Plans and phases) | `templates/hub/HUB.md`, `skills/hub/SKILL.md` |
| What a hub is, hub and spoke, why, the demo | `docs/hub.md` | `README.md`, `docs/brain-spec.md` (Hub), `templates/hub/HUB.md` |
| Ranking: projects, goals, plans, pins | `docs/brain-spec.md` (Hub) | `docs/hub.md`, `templates/hub/HUB.md`, `skills/hub/SKILL.md` |
| `/next`: what the agent says and does, the loop | `skills/next/SKILL.md` | `README.md`, `guide/session.md` |
| Epics: the `epic` type, `brain/epics/`, the `epic-NNN` tag, `next --within epic:` | `docs/brain-spec.md` (Epics, Order) | `skills/epic/SKILL.md`, `README.md`, `templates/brain/README.md`, `guide/session.md` |
| `/epic`: making and working an epic | `skills/epic/SKILL.md` | `README.md`, `guide/session.md` |
| `/plan`, `/orchestrate`, `/swarm`: writing a plan and working it through subagents; model tiers; the machine budget | `skills/plan/SKILL.md`, `skills/orchestrate/SKILL.md`, `skills/swarm/SKILL.md` (Model tiers), `skills/swarm/machine-budget.md` | `README.md`, `guide/session.md` |
| Worktree placement and tidying (`tools/wt-path`, `tools/worktree-sweep`, `~/.config/reinstall-brain/worktrees.json`) | the two tools' header comments | `skills/plan/SKILL.md`, `skills/swarm/SKILL.md` |
| A project's settings for the brain's skills (`settings:`, `reinstall-brain settings`) | `docs/brain-spec.md` (brain.yaml) | `src/core/settings.ts`, the skills |
| How `next` picks: the thread, plan markers, the order | `docs/brain-spec.md` (Plans and phases, Order) | `README.md`, `skills/next/SKILL.md` |
| Goals: levels, `serves`, `covers`, pace | `docs/hub.md` (Goals at two levels) | `docs/brain-spec.md`, `templates/hub/HUB.md`, `skills/hub/SKILL.md` |
| Plan usage: the session line, the spawn reminder, the stop at a wave boundary, `tools/usage` | `docs/brain-spec.md` (Plan usage); the mechanics in `hooks/usage.mjs`'s header | `README.md`, `skills/orchestrate/SKILL.md`, `skills/swarm/SKILL.md`, `skills/plan/SKILL.md` |
| Wiring: skills, session hook, CLAUDE.md / AGENTS.md blocks | `docs/brain-spec.md` (Wiring) | `README.md`, `skills/brain/SKILL.md`, `skills/hub/SKILL.md` |
| Working a brain day to day (agent guide) | `templates/brain/README.md` | `guide/session.md` |
| Working a hub day to day (agent guide) | `templates/hub/HUB.md` | `skills/hub/SKILL.md` |
| Commands and flags | `reinstall-brain --help`, `reinstall-hub --help` | `README.md`, `templates/hub/HUB.md` |
| Install and update | `README.md` (Set it up) | `skills/brain/SKILL.md` |

**Templates stand alone.** `templates/brain/README.md` and `templates/hub/HUB.md` are copied into
people's repos, where the rest of these docs are not, so they repeat what an agent needs to work. Their
home row above still wins: change the home first, then bring the template in line.
