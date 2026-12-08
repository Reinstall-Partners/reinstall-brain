---
name: cross-model
description: Put models from different providers (Claude and OpenAI today) to work on one job: as a team where each takes a specialized role, in competition where each does the same work and the takes are compared blind, or simply sent to one other model ("have ChatGPT draw this", "get the other model to do that"). Works from Claude Code (driving Codex) or from Codex (driving Claude). Every run names each participant's model and reasoning level. `/cross-model <profile> <team|compete|send> <task>`; profiles add the domain specifics (first: `design`).
argument-hint: "<profile> <team|compete|send> [--with <model>:<effort> ...] <task>"
---

# Cross-model

Models from **more than one provider** work on one job:

- **`compete`**: every participant gets the same brief and inputs, works alone, and the outputs are
  compared blind. Use it to get competing takes, to find out which model is better at a kind of
  work, or to catch what one model misses.
- **`team`**: the profile names roles (a reviewer, an illustrator, a judge…), each role goes to the
  model best suited to it, and outputs hand off in order.
- **`send`**: one job goes to one other model, and its output comes back to the lead. Use it when
  the owner says "have <model> do this" or the job needs something the lead's own model lacks (an
  image model, a second opinion on one point). No second participant, no judge, no comparison.

The session that runs this skill is the **lead**: it writes the brief, runs the participants, keeps
the run's record and writes the comparison. Participants always run as separate headless CLI
processes (`scripts/peer.mjs`), even one from the lead's own provider, so each works alone, at the
reasoning level chosen for it, and both directions behave the same.

## Arguments

`/cross-model <profile> <team|compete|send> [--with <model>:<effort> ...] <task>` (in Codex,
`$cross-model …` or ask for it by name).

- **profile**: a file in `profiles/` (`design`), or `general` for none. Read the profile before
  anything else; it adds inputs, schemas, roles and gotchas.
- **mode**: `team`, `compete` or `send`. When the owner names one model and a job and no mode
  ("use /cross-model to have ChatGPT generate…"), it is `send`: do not ask for a second participant.
- **`--with <model>:<effort>`**, once per participant: e.g. `--with fable:high --with
  gpt-6.2-astra:high`. Claude models are always the aliases `fable`, `opus`, `sonnet`, `haiku` (never a dated id), so a run uses the latest public version; `run.json` records the exact id that ran (`resolved_model`). Model names and the reasoning levels each CLI takes are in `models.md`. The
  provider follows from the model (`fable`, `opus`, `sonnet`, `haiku` and `claude-*` are Anthropic; `gpt-*`, `o*`, `codex-*` are OpenAI).
- **Accounts**: a participant may name one of the machine's subscription accounts (`/sub-switcher`):
  `--with work/opus:high`, `--with chatgpt-2/gpt-6.2-astra:high`. Left out, it runs on its CLI's default
  account. Two participants of one brand on two accounts split the load across both plans.
- **task**: what the participants are to do, in the owner's words.

## Step 1: participants (always chosen, never defaulted)

Every participant needs a model **and** a reasoning level. If any is missing, ask before doing
anything else: the question tool in Claude Code (AskUserQuestion; one question per missing
choice, the models from `models.md` as options), `request_user_input` or a short numbered list in
Codex. Never fill one in yourself, even when the answer seems obvious, and never reuse an earlier
run's choice unless the owner says to.

- `team` and `compete`: at least two participants, from at least two providers. One provider only:
  say so and ask for another participant.
- `send`: exactly one participant, from a provider other than the lead's. Ask for its model and
  reasoning level in one question, and nothing else.
- In `team` mode, also ask which participant takes each of the profile's roles when the owner
  hasn't said, with your recommendation first.
- Check each model is reachable before the real run: `models.md`, **Probe**. A model the account
  can't use fails fast there instead of an hour into a run.

## Step 2: the run folder and the brief

1. **Where:** the folder that holds the work's record: the plan's directory for plan work, the
   research run's folder for research. With neither, the session's scratch directory, and say
   where. Layout:
   ```
   <run>/
     brief.md            the shared brief (compete) or one per role (team: brief-<role>.md)
     inputs/             screenshots, files, anything the participants read
     A/ B/ …             one folder per participant (compete), or <role>/ (team)
     run.json            participants, labels, models, efforts, times, exits, usage
     out/                send only: the one participant's output
     cross-review/       compete only
     compare.md          compete only: the lead's comparison
   ```
2. **The brief** stands alone: the participant has no other context. It names the audience and
   the goal, lists the inputs by path, states what is settled (decisions and dead ends it must not
   reopen without a reason), and the output wanted. The profile gives the brief's template.
3. **Everything in `inputs/` and the brief goes to every participant's provider.** Check the
   project allows that (a client's data rules come first), and on a ChatGPT sign-in check that
   "Improve the model for everyone" is off (Settings › Data controls).

## Step 3a: `compete`

1. **Labels.** Give the participants neutral labels (A, B, C…) in a random order. Keep the mapping
   **outside the run folder** (the session's scratch directory) until the reveal: participants can
   read their working folder, and a mapping there gives the game away. Use the labels, never model
   names, in everything a participant or the owner sees until the reveal; copy the mapping into
   `run.json` only then.
2. **Run them in parallel**, one `peer.mjs` each, same brief, same inputs, same schema (the
   profile's), output to `<run>/<label>/`. Give each its own `--cd`: a folder holding only the brief
   and `inputs/` (symlinks are fine), so no participant browses another's output. Name nothing in
   the run folder after a model until the reveal (logs and status files included). Run them in the background (Claude Code: Bash
   `run_in_background`; Codex: start each and wait), and check each `run.json` for `exit` and
   `auth` when it ends. Rerun a participant that failed for a reason outside the work (auth, a
   timeout); say so in `compare.md`.
3. **Blind cross-review** (optional, on by default): each participant scores the others' outputs
   with `schemas/cross-review.schema.json`. Before sending, strip anything that names a model or
   provider from the outputs. Output to `<run>/cross-review/<label>/`.
4. **`compare.md`**, written by the lead: for each participant, what it saw that the others
   missed; where they agree (high confidence); where they disagree, and which side the evidence
   favours; specificity and actionability; how well each respected the brief's settled
   decisions; time and usage from `run.json`; the cross-review scores. End with the reveal
   (label → model and reasoning level).
5. **Show the owner** the outputs side by side, still labelled, then the reveal. Ask which take
   served them better and why. Log their verdict in the brain as an `insight` tagged
   `cross-model` and the profile name ("for design review, X beat Y at high: …"), so later runs
   choose participants from experience.

## Step 3b: `team`

1. Assign each of the profile's roles to a participant (Step 1). Write one brief per role.
2. Run the roles in the profile's order; a role's output goes into the next role's `inputs/`.
   Roles with no dependency run in parallel.
3. The lead checks each handoff against the brief before passing it on and sends work back to a
   role (up to twice) when it misses the brief.
4. Record the chain in `run.json` (role, participant, model, effort, in and out paths).

## Step 3c: `send`

1. Write one brief (`brief.md`); it stands alone like any other. Add the profile's inputs only when
   the job needs them: a single image from a written description needs none.
2. Run one `peer.mjs`, output to `<run>/out/`, in the background. For an image, follow the
   profile's **Making images**. Skip the probe for a job of a few minutes: a model the account
   can't use fails just as fast in the real run.
3. The lead checks the output against the brief itself: for an image, open it and look. Send it
   back once with notes when it misses; after that, show the owner what came back and say what is
   off.
4. Record model, effort, time and exit in `run.json`, and tell the owner which model made it. No
   labels, no cross-review, no `compare.md`.

## Running a participant

```bash
node <this skill>/scripts/peer.mjs --provider anthropic|openai --model <id> --effort <level> \
  --prompt-file <run>/brief.md --image <run>/inputs/a.png [--image …] \
  [--schema <this skill>/schemas/<x>.schema.json] [--sandbox read|write] [--allow-bash] \
  --cd <working dir> [--add-dir <dir>] [--collect-images <dir>] [--timeout 1800] \
  [--account <name>|auto] --label A --out <run>/A
```

- It writes `output.md` (the final message), `output.json` (with `--schema`), `run.json` and
  `log.txt`, and prints one JSON line. Exit 2 means bad arguments (a missing model or effort is
  refused).
- **`--sandbox read`** (default) for reviews; **`write`** only when the participant must change
  files, and then in a scratch copy or a worktree, never the owner's checkout.
- **`--allow-bash`** lets a Claude participant run commands (Codex runs commands inside its
  sandbox regardless). Needed when the profile has participants drive a browser themselves.
- **`--collect-images <dir>`** copies images an OpenAI participant generated (they land under
  `~/.codex/generated_images/`) into `<dir>`: the ones its own log names, or failing that every new
  image in that shared folder, which picks up other runs' images when several run at once. For
  parallel image runs, also ask the participant to save a copy into its `--cd` under a name you
  give, and trust that copy.
- **`--account <name>`** runs it on that subscription account (`reinstall-brain sub` lists them);
  **`auto`** picks the provider's brand's highest account on the priority ladder with room under the
  usage threshold (`reinstall-brain sub ladder`).
  `run.json` records `account`. Record it in `compare.md` beside the model.
- `--dry-run` prints the command and prompt without running.
- Runs take minutes. Claude Code's foreground Bash stops at 2 minutes by default: run peers in the
  background.

## Which direction

- **Claude Code leading** (this skill in `.claude/skills`): runs Codex participants through `codex
  exec` and Claude participants through `claude -p`. Needs the current Codex CLI (`npm i -g
  @openai/codex`) signed in with `codex login`. The copy inside the ChatGPT desktop app is a
  fallback only: it lags the npm release, and an older client can't see the newest models.
- **Codex leading** (the same skill in `.agents/skills`): runs Claude participants through `claude
  -p` and OpenAI ones through a fresh `codex exec`. Codex's sandbox blocks the network a child CLI
  needs, so run `peer.mjs` with escalated permissions (approve the escalation, or start Codex with
  `--sandbox danger-full-access` for this job). Needs Claude Code signed in (`claude`, then
  `/login`).
- Other tools the steps name: the question tool is AskUserQuestion in Claude Code and `request_user_input` in Codex; background runs are Bash `run_in_background` in Claude Code.

## Failures

- **`run.json` has `auth`**: that account's sign-in has expired. Tell the owner the exact command it
  names (`reinstall-brain sub login <name> --brand <brand>`, theirs to run in a terminal), and continue
  other work meanwhile, on another account if one has room.
- **OpenAI `model_not_in_accessible_catalog`**: the CLI can't see that model. Check in this order:
  the CLI is current (`codex --version` against the npm release; an old client sees only older
  models), the sign-in is fresh (`codex login`), the plan includes the model. Then probe again;
  otherwise ask the owner for another model.
- **Empty or schema-less output from a Claude participant with images**: it answered before
  reading them. `peer.mjs` already tells it to read every image first; if it still happens, rerun
  without `--schema` and parse the JSON from `output.md`.
- **One participant much slower**: let it finish; note the time in `compare.md`. Never cut a
  participant's run short to keep pace with the other.
