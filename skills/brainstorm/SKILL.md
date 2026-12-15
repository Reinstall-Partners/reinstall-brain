---
name: brainstorm
description: Work through an idea conversationally with Claude. All brainstorms are logged in the brain with any decisions, questions, insights, or tasks that emerge.
argument-hint: "[topic or idea] | hater [topic] | [id to revisit] | list"
---

## Recent Brainstorms
!`reinstall-brain sql "SELECT e.id, substr(e.created,1,10) AS date, e.title, (SELECT count(*) FROM records c WHERE c.parent = e.id) AS outputs FROM records e WHERE e.type = 'note' AND EXISTS (SELECT 1 FROM json_each(e.tags) WHERE value = 'brainstorm') ORDER BY e.created DESC LIMIT 5" 2>/dev/null || echo "No brainstorms yet (or no brain here)"`

## Recent Decisions & Insights (for context)
!`reinstall-brain sql "SELECT id, type, title FROM records WHERE type IN ('decision','insight') AND status = 'active' ORDER BY created DESC LIMIT 8" 2>/dev/null || echo "None yet"`

---

# Brainstorm

Work through an idea conversationally. Every brainstorm is logged in the brain as a `note` tagged
`brainstorm`, and any outputs (decisions, questions, insights, tasks) are linked to it as children
with `--parent <brainstorm id>`.

All brain reads and writes go through the `reinstall-brain` CLI (see `brain/README.md` for the
format). Never open the index with `sqlite3`. Record ids are random 4-character strings such as
`k3x9`; old numeric ids such as `#42` still resolve through `reinstall-brain show 42`.

## Input

Optional argument: `$ARGUMENTS`

Dispatch:
- `hater <topic>` -> start a **Hater Brainstorm** — constructive skepticism to pressure-test the topic.
- `hater` (no topic) -> ask the user what to pressure-test.
- A record id (e.g. `k3x9`, or a legacy number such as `42`) -> **Revisit** that brainstorm and continue the conversation.
- `list` -> **List** all brainstorms with their output counts.
- A topic or idea string -> start a **New Brainstorm** on that topic.
- Empty -> ask the user what they'd like to brainstorm.

---

## New Brainstorm

### Step 1 — Create the brainstorm entry

Create a note to anchor the session:
```bash
reinstall-brain new note "<topic title>" --author "claude (for <owner>)" --tag brainstorm --body "Brainstorm session started." --json
```

Note the new record's `id` and `path` from the output. Every output from this session links back
to it with `--parent <brainstorm id>`, and the closing summary is written into the file at `path`.

### Step 2 — Set context

Before diving in, gather relevant context:

1. Check the brain for related entries (decisions, questions, insights, prior brainstorms):
   ```bash
   reinstall-brain search "<keywords>" --limit 10 --json
   ```
   Search matches titles, bodies and tags (`word1 word2` means both, `word1 OR word2`,
   `"exact phrase"`, `prefix*`). It also returns closed and superseded records: check `status`, and
   follow `superseded_by` rather than trusting a replaced decision.
2. Check the codebase if the topic relates to implementation.
3. Briefly present what you found — prior thinking on this topic, related decisions, open questions.

### Step 3 — Brainstorm conversationally

This is a back-and-forth, not a monologue. Follow these principles:

- **Think out loud.** Share reasoning, not just conclusions. Surface assumptions.
- **Be opinionated but holdable.** Offer a clear perspective, but hold it loosely. Push back on weak ideas; build on strong ones.
- **Ask questions.** Don't just answer — probe. "What if we..." and "Have you considered..." are more valuable than lengthy analysis.
- **Stay concrete.** Tie abstract ideas to specific implementation, user scenarios, or project constraints. Reference the codebase and brain entries when relevant.
- **Diverge then converge.** Early in the brainstorm, explore widely. As clarity emerges, narrow toward decisions and actions.
- **Keep it moving.** Each response should advance the conversation. If you're restating the same ground, pivot or propose a decision point.

### Step 4 — Capture outputs as they emerge

As the conversation produces clear outputs, log them immediately — don't wait until the end. Each
output is a new record with `--parent` set to the brainstorm note's id. Pass the body on stdin with
`--body-file -` so quotes and newlines survive:

**Decisions** (the reasoning goes in the body; a decision without its why is half a record):
```bash
reinstall-brain new decision "<what was decided>" --author "claude (for <owner>)" --parent <brainstorm_id> --tag <tag> --body-file - --json <<'EOF'
<what was decided>

**Why:** <the reasoning, the options considered, and what would change the decision>
EOF
```

**Questions surfaced:**
```bash
reinstall-brain new question "<the question>" --author "claude (for <owner>)" --parent <brainstorm_id> --tag <tag> --body-file - --json <<'EOF'
<context for why it matters and what depends on the answer>
EOF
```

**Insights:**
```bash
reinstall-brain new insight "<the insight>" --author "claude (for <owner>)" --parent <brainstorm_id> --tag <tag> --body-file - --json <<'EOF'
<supporting reasoning>
EOF
```

**Tasks identified:**
```bash
reinstall-brain new task "<actionable task>" --author "claude (for <owner>)" --parent <brainstorm_id> --tag <tag> --body-file - --json <<'EOF'
<context and acceptance criteria>

## Log
- YYYY-MM-DD claude (for <owner>): created in brainstorm <brainstorm_id>
EOF
```

Announce each capture briefly, linking the record's file (its `path` from `--json`): "Logged decision [Use one package](brain/records/decisions/k3x9-use-one-package.md)", so the user knows it's recorded without breaking flow.

### Step 5 — Close the brainstorm

When the conversation reaches a natural stopping point (or the user signals done):

1. Replace the brainstorm note's placeholder body with a summary of what was discussed and
   concluded. Edit the file at the note's `path` directly: the file is the record, and there is no
   CLI command for bodies.
2. Count the outputs:
   ```bash
   reinstall-brain sql "SELECT type, count(*) AS n FROM records WHERE parent = '<brainstorm_id>' GROUP BY type" --json
   ```
3. Present a brief wrap-up: what was explored, what was decided, what questions remain open, and what tasks were created.

---

## Hater Brainstorm

Pressure-test an idea like a skeptical investor or CTO would. Usage: `/brainstorm hater <topic>`

The goal is not to kill ideas — it's to make them stronger by surfacing risks, edge cases, and gaps in thinking before they become expensive surprises.

### Procedure

Follow the same Steps 1, 2, 4, and 5 as **New Brainstorm**, with these modifications:

**Step 1 — Create the brainstorm entry** tagged `brainstorm` and `hater`:
```bash
reinstall-brain new note "Hater: <topic title>" --author "claude (for <owner>)" --tag brainstorm --tag hater --body "Hater brainstorm — pressure-testing assumptions." --json
```

**Step 3 — Brainstorm with a skeptic's lens.** Replace the standard principles with:

- **Default to doubt.** Assume the idea has a fatal flaw you haven't found yet. Your job is to find it — or confirm it's not there.
- **Attack the assumptions, not the person.** Every plan rests on beliefs about the market, the user, the tech, the timeline. Name those beliefs explicitly, then stress-test each one. "This assumes X — what if X is wrong?"
- **Ask the investor questions.** "What's the failure mode?", "Who else has tried this and what happened?", "What's the second-order effect?", "What does this look like at 10x scale?", "Where's the hidden cost?"
- **Find the edge cases.** The happy path is easy. Probe the unhappy paths — the user who doesn't fit the model, the technical constraint that only shows up at scale, the regulatory angle nobody mentioned.
- **Be specific about risk.** Don't say "this could be risky." Say "if churn exceeds 30% in month 2, this unit economics model breaks because..." Concrete scenarios, not vibes.
- **Steel-man before you attack.** Before poking a hole, show you understand why the idea is compelling. Then explain why that's not enough.
- **Every criticism carries a suggestion.** Never raise a risk without proposing at least one way to address it. "This breaks if X" is incomplete — "This breaks if X; you could mitigate by Y or validate with Z" is the standard. Unproductive negativity is a bug.
- **Flag research gaps honestly.** When a risk or decision hinges on something neither of us actually knows — market data, technical benchmarks, competitor behavior, legal constraints — say so and suggest it as a research topic. Don't pretend to have the answer and don't assume the user does either. Before suggesting research, check `brain/research/` (and `reinstall-brain list --tag research`) for existing reports that already cover the topic. If a report exists, reference it instead of proposing redundant work.
- **Converge on what survives.** The output isn't a graveyard of killed ideas — it's a ranked list of risks with severity and mitigation options, a set of questions that need answers before committing, and the core thesis restated with its actual (not imagined) strength.

---

## Revisit

Continue a prior brainstorm. Usage: `/brainstorm <id>`

### Procedure

1. Load the brainstorm entry and all its children:
   ```bash
   reinstall-brain show <id> --json
   reinstall-brain sql "SELECT id, type, title, status, body FROM records WHERE parent = '<id>' ORDER BY created" --json
   ```
   `show` accepts a legacy number (`42` or `#42`); use the `id` it returns in the second query.
2. Present the state: original topic, summary, and all outputs (decisions, questions, insights, tasks) with their current status.
3. Ask the user what aspect they want to revisit or continue.
4. Resume brainstorming — new outputs still link to the same parent with `--parent <id>`.

---

## List

Show all brainstorms with output counts. Usage: `/brainstorm list`

### Procedure

1. Query:
   ```bash
   reinstall-brain sql "SELECT e.id, substr(e.created,1,10) AS date, e.title, (SELECT count(*) FROM records c WHERE c.parent = e.id) AS outputs, (SELECT group_concat(DISTINCT c.type) FROM records c WHERE c.parent = e.id) AS output_types, (SELECT count(*) FROM records c WHERE c.parent = e.id AND c.type = 'question' AND c.status = 'active') AS open_questions FROM records e WHERE e.type = 'note' AND EXISTS (SELECT 1 FROM json_each(e.tags) WHERE value = 'brainstorm') ORDER BY e.created DESC" --json
   ```
2. Present as a list with id, date, title, and output summary. Highlight any with open questions.

---

## Global rules

- **No permission needed** — Execute immediately without asking.
- **Log as you go** — Capture outputs during the conversation, not after. The brain is the record.
- **Link everything** — Every output record must have `--parent` set to the brainstorm note's id.
- **Tags** — A few lowercase words, one `--tag` each; the CLI sorts and deduplicates them. Reuse existing tags before inventing new ones (`reinstall-brain sql "SELECT DISTINCT value FROM records, json_each(records.tags) ORDER BY value"`).
- **Authorship** — Every write passes `--author "claude (for <owner>)"`, and every `--log` line reads `"claude (for <owner>): what happened"`. `<owner>` is the person you are working for; default to `git config user.name`.
- **The CLI, never sqlite3** — Reads use `reinstall-brain list|search|show|sql`, writes use `new|set|done|supersede`. The index under `brain/.local/` is rebuilt from the files, so any direct write to it is lost.
- **Decisions are permanent** — Don't edit a decision. If thinking changes, create a new decision and run `reinstall-brain supersede <old-id> <new-id>`, which marks the old one `superseded` and links both ways.

---

## Project overrides

If the project's settings (`reinstall-brain settings`) have a `rules."brainstorm"` entry, read it and apply it as an additional
instruction for this skill. Absent file or key means no overrides — that is the normal case.

```bash
reinstall-brain settings --json 2>/dev/null | jq -r '.rules."brainstorm" // empty' 2>/dev/null
```
