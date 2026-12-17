## Working with the brain

All project knowledge lives in `brain/`: one markdown file per record, committed with the repo.
`brain/README.md` is the format; the `/brain` skill is the everyday interface.
Use `/sweep` to get oriented or wrap up a session. It runs `/plan handoff` when needed.

- **Read and write with the `reinstall-brain` CLI.** Reads: `list`, `search`, `show`, `sql "SELECT
  ..."` (table `records`), with `--json`. Writes: `new`, `set`, `done`, `supersede`. Never write to
  `brain/.local/`: the index there is rebuilt from the files, so a write to it is lost. Without the CLI,
  edit the record files as `brain/README.md` says.
- **Author every write** as `<agent> (for <owner>)`, where `<owner>` is the repo's `git config
  user.name` (`--author`, and the same form in `--log` lines).
- **Record types:** note, decision, question, insight, task, milestone, goal, epic (files under
  `brain/epics/`), plus any registered in `brain/brain.yaml`.
- **Ids** are short random strings (`k3x9`). Never compare them or order by them; order by `created`.
  A migrated brain's old numbers still resolve: `reinstall-brain show 512`.
- **Talk to the user in links, not ids.** In every message to the user, name a record by a markdown
  link to its file, with its title as the text: `[Form the LLC](brain/records/tasks/k3x9-form-the-llc.md)`,
  never a bare `k3x9` or `#512`. The path is in `--json` output (`path`) and in the context above. Ids
  stay right in commands, records, plans and commit messages.
- **Decisions are permanent.** A changed decision is a new record, linked with `reinstall-brain
  supersede <old> <new>`. Never delete a record: set `status: dropped`.
- **Goals.** A `goal` record is an outcome the work is for (`done_when`, `measure`, a `## Pace` log).
  A task names the one goal it serves with `serves: <goal id>`. When you add a task, ask which goal it
  serves; `reinstall-brain goals` shows each goal with the open tasks serving it, and the tasks
  serving none.
- **No rankings in a record.** Order lives in `brain/priorities.md` (this brain's own, on the owner's
  word: `reinstall-brain place-goal`, `place`) or in a hub's; never in a field.
- **`/next`** says what to work on now, in one line, and does it once the user agrees (`reinstall-brain
  next` picks it). Nothing is picked at session start; wait for the user.
- **`/plan`** writes and resumes plans (`brain/plans/`); **`/orchestrate`** and **`/swarm`** work one
  with available workers in T3 or standalone sessions. Their project settings: `reinstall-brain settings`.
- **`/epic`** puts work piled up across many plans into one order (`brain/epics/`), written as pins in
  `brain/priorities.md`; `reinstall-brain list --type epic` lists them.
- **Long jobs.** Right after starting anything you expect to run 5 minutes or more (a background
  command, a script looping over an API, a batch), in the same turn and unasked, register it:
  `reinstall-brain job start "<name>" [--for plan:<ref> <item>] --count <measure> [--total N]
  [--alive '<[p]attern>']`. The measure is a quantity that grows (`lines:<file>`, `bytes:<file>`,
  `files:<dir>`, `log:<file>:<regex>`, or `--count-cmd "<command>"`); never invent a total. Check
  the first sample with `reinstall-brain meter --once`, then tell the user in one line that it is
  in `rb meter`. Status questions are answered from `reinstall-brain job list` and the meter.
- **Long documents** (plans, research, specs) live in their own files; a record points at one with
  `--set docs=<path relative to brain/>`.

- **Keep the goal in view.** Choose the simplest change that advances the plan or epic. Before
  adding a test or repeating a check, ask what decision the result could change. If the next action
  is already clear, take it. Fix a reproduced problem, verify the affected path once and reuse
  passing evidence for unchanged work. Note unrelated findings and move on. Keep required safety
  checks and release reviews. Apply the same stopping rule to delegated work.
- **Ordinary work:** When authorized by the host and project, delegate independent deliverables if
  the time saved exceeds briefing and integration. Check ownership first. Keep quick or serial work
  inline. Honor opt-outs. For each handoff use `rb workers reserve -` with the full eligible host
  catalog, then start and finish the reservation following the swarm skill's portable.md.
  Leave the provider open unless requested. Preserve pins and host restrictions. Use /orchestrate for sustained coordination and /swarm for unattended plans.
- **Continuous improvement:** Quietly record concrete, reusable successes, friction and corrections
  with the /ci skill’s observe command in the originating project. Reuse the topic key and a stable
  event ID per incident. Skip routine work, duplicates and dismissed ideas without new evidence.
  Keep transcripts and secrets out. Mention an idea only when it matters and acting now helps.
  /ci investigates available evidence on demand. Return to the original task afterward.
