---
name: sub-switcher
description: Check and set up the Claude and ChatGPT subscription accounts on this machine (several of each), who is signed in to each, which browser profile and VS Code profile each uses, which account the terminal and each folder are on, how much of each plan's usage is left, the priority ladder that orders them all, and removing one. `/sub-switcher` checks; `/sub-switcher add <name>` walks a new account through. The person's own tool is `reinstall-brain sub-switcher`, an arrow-key menu.
argument-hint: "[check | add <name> | usage | ladder | remove <name>]"
user_only: true
---

# sub-switcher

Several subscription accounts on one machine: Claude (Claude Code) and ChatGPT (the Codex CLI), any number
of each. Typical reasons: a personal plan and an employer's, a client that needs its own account, a second
account for the same work when one runs out of usage, or a second brand to hand work to.

This skill works on the **whole machine**, not just the project it runs from.

| Argument | What happens |
|---|---|
| *(none)* or `check` | Every account, who is signed in, its browser and VS Code profile, its folders, what is off. Changes nothing. |
| `add <name>` | A new account: point the person at the menu, or do the steps below with them. |
| `usage` | Plan usage per account, both brands, in ladder order. |
| `ladder` | The priority ladder; reorder it on the person's word. |
| `remove <name>` | Remove an account the person names (sign-out, folder to the Trash). |

## How it works

- **An account is a folder.** Claude Code keeps one sign-in per config folder (`~/.claude`, `~/.claude-<name>`,
  picked by `CLAUDE_CONFIG_DIR`); Codex one per home (`~/.codex`, `~/.codex-<name>`, picked by `CODEX_HOME`).
  `default` is the plain folder. **A name can exist for both brands**: switching to it switches both.
- **The registry** (`~/.config/reinstall-brain/subs.json`) remembers what the folders can't: a label, the
  browser profile a sign-in opens in, the email last seen, the machine default, folder pins. No credentials.
- **A browser profile per account** keeps each login in its own cookies, so a sign-in never lands on the
  wrong account. Claude's sign-in opens in it through `$BROWSER`; ChatGPT's uses Codex's device-code sign-in,
  with the page opened in the profile and the code copied.
- **A VS Code profile per account.** The profile's settings set the account's variable for the Claude panel
  and for the integrated terminal (Codex: the terminal). VS Code remembers a profile per folder, so "which
  account" becomes "which profile". Switching: `Profiles: Switch Profile`, then `Developer: Reload Window`.
- **VS Code profiles are made and mapped here too.** `reinstall-brain sub vscode` shows every profile with the
  Claude and ChatGPT account it runs on and its folders. A new profile (`sub vscode new`, the menu's **VS Code
  profiles › Make a new profile**, or picking *A new profile* while adding an account) is made with `code
  --profile`, then filled from the Default profile: its extensions installed, its settings, keybindings and
  snippets copied, and pointed at the accounts. A VS Code window opens on it. Deleting a profile stays a VS Code
  step (`Profiles: Delete Profile`): VS Code has no command for it.
- **The priority ladder** is one order across every account of both brands: the account to use first, then
  the next when it is full. /orchestrate, /swarm and cross-model's `--account auto` take the highest account
  with room. Accounts it doesn't list follow it, Claude before ChatGPT. `reinstall-brain sub ladder` shows it.
- **The terminal.** With the shell hook (`eval "$(reinstall-brain sub shell-init zsh)"` in `~/.zshrc`):
  `sub use <name>` switches the current shell, `sub here` goes back, a pinned folder switches as you `cd` into
  it, and new shells start on the machine default. A VS Code profile's own setting stands unless a pin says
  otherwise. `$SUB_PROMPT` shows the account when it isn't the default.

## The person's tool: the menu

```bash
reinstall-brain subs          # or: reinstall-brain sub-switcher
```

Arrow keys and enter. It lists every account (brand, email, plan, which one this shell is on) and does
everything here: add an account (brand, name, label, browser profile, VS Code profile, history or config
sharing, sign in), sign in again, change an account's profiles, switch this shell, set the machine default,
pin a folder, a full check, and setting up the shell hook. Suggest it first whenever a person wants to set up
or switch accounts: it is faster for them than a conversation.

## Procedure

### Check (every mode starts here)

```bash
reinstall-brain sub check          # --json for the data
```

Relay it as a short table (brand, account, signed in as, browser profile, VS Code profile, folders), then
**Needs attention** and **Notes** in plain words with the fix for each. `<- this shell` marks the accounts
this session runs on: say it outright, since "which account am I on" is usually the real question.
In `check` mode, stop here. Fix nothing without being asked.

### Add an account

Send the person to the menu (`reinstall-brain sub-switcher` → Add an account) unless they want it done for
them. Then:

1. **Settle**, asking only what the request didn't say: brand; name (short, lowercase; reuse a name from the
   other brand to switch them together); browser profile (an existing Chrome profile, or a new one); VS Code
   profile; for Claude, shared or separate history (*shared* for a second login to the same work, *separate*
   for a client's or an employer's); for ChatGPT, shared config (the default: config, AGENTS.md and skills
   linked to `~/.codex`, sign-in and history its own) or separate.
2. **A new VS Code profile** is made by `--create-profile` (or `sub vscode new`), filled from Default; without
   the `code` command, the person makes it: `Profiles: Create Profile`, the exact name, copy from Default.
3. ```bash
   reinstall-brain sub add <name> --brand claude|chatgpt --profile "<Profile>" --browser "<Chrome profile folder>" \
     [--share-history default] [--separate-config] [--label "<text>"]
   ```
   Add `--create-profile --folder <project>` to make a missing profile. Safe to re-run. `[todo]`: the VS Code
   profile doesn't exist yet (step 2). `[manual]`: that profile's
   settings file has comments, so it was left alone; add the setting it prints by hand.
4. **The person signs in, in a terminal** (it opens a browser and waits):
   `reinstall-brain sub login <name> --brand <brand>`, or the menu's Sign in.
5. **The person switches the project's window**: `Profiles: Switch Profile` → the profile, then `Developer:
   Reload Window`. Or, in a terminal with the hook: `sub use <name>` / `sub pin <name>`.
6. **Check again**: the right email, the profile, the folder.

### VS Code profiles

```bash
reinstall-brain sub vscode                                        # profile -> Claude account, ChatGPT account, folders
reinstall-brain sub vscode new "Acme" --folder ~/dev/acme --claude acme --chatgpt acme
reinstall-brain sub vscode map "Acme" --claude work               # point a profile at accounts (default undoes it)
reinstall-brain sub vscode open "Acme" ~/dev/acme-site            # this folder opens in the profile from now on
reinstall-brain sub add acme --brand claude --profile "Acme" --create-profile --folder ~/dev/acme
```

`new` and `open` open a VS Code window: say so before running them. After `map`, the profile's open windows
need `Developer: Reload Window`.

### The ladder

```bash
reinstall-brain sub ladder                                  # the order
reinstall-brain sub ladder set claude/default chatgpt/default claude/work
reinstall-brain sub ladder move chatgpt/work 2              # or up, down, top, bottom
reinstall-brain sub next [--after claude/default] [--brand chatgpt]   # the highest with room now
```

In the menu: **Priority ladder**, then enter picks an account up, the arrows carry it, enter puts it down,
esc saves. Change it only on the person's word.

### Remove an account

```bash
reinstall-brain sub rm <name> --brand claude|chatgpt [--keep-folder] --yes
```

It signs the account out, points every VS Code profile that used it back at the default, takes it off the
registry, pins, machine default and ladder, and moves its folder to the Trash (recoverable from there).
`--keep-folder` only forgets it. Without `--yes` it asks in a terminal and refuses elsewhere. In the menu: the
account, then **Remove this account**. Run it only when the person asked for that account to go; say which
folder went to the Trash.

### Usage

```bash
reinstall-brain sub usage
```

Claude, Codex app-server and Antigravity provide live usage. A dated Codex rollout is a
stale fallback. Use `rb workers --json` for active reservations, freshness and quota groups.
For T3, `rb workers sync` checks local logins and prompts for ambiguous matching aliases.
Only the owner confirms an alias. Use `rb workers sync --json` for unattended checks.
In `rb subs` choose Worker preferences to set a mode, rank or pin model/effort pairs by role,
disable choices or undo learning. Personal choices stay local.

## Other accounts for agents

/orchestrate, /swarm and /cross-model hand work to other accounts through cross-model's runner:
`node <reinstall-brain>/skills/cross-model/scripts/peer.mjs --account <name>|auto:<brand> …`. The rules
(spill-over and on request, down the ladder) are in /swarm's **Model tiers**, **Other accounts**.

## What goes wrong (all of these happened)

- **Signing in from the VS Code panel lands in the wrong folder.** It reported "failed to retrieve auth status
  after login" and had replaced the *default* account's login. Sign in from a terminal, always. The tell is one
  email signed in to two accounts, which the check reports. Undo: sign in to the right one again.
- **A new, empty window on the profile shows the wrong session list.** The list is per folder. Switch the
  profile in the project's own window.
- **Switching profile without reloading.** A Claude process already running keeps its account. Reload.
- **One folder cannot be open in two windows.** To have two accounts on one project side by side, open the
  folder in one profile and the project's `.code-workspace` file in the other.
- **Hidden and archived sessions are remembered per VS Code profile**, even with shared history.
- **Each Claude account has its own settings, plugins and MCP sign-ins.** `add` copies `settings.json` once;
  sign-in-based MCP servers need `/mcp` once per account.
- **Codex can rewrite `config.toml` in place of its link**, which quietly un-shares it. The check reports it;
  the menu (or `sub relink <name>`) shares it again and keeps the old copy beside it.
- **ChatGPT device-code sign-in can be off** for an account: ChatGPT Settings › Security allows it.

## Rules

- **Never sign in on the person's behalf.** `sub login` is theirs to run, in their terminal. Signing out
  happens only as part of a removal they asked for.
- **Never read, copy or print a credential.** Only the signed-in email and plan are read (Claude: `claude
  auth status`; ChatGPT: those two claims of the id token, in memory).
- **Remove an account only on the person's word**, through `sub rm` (sign-out, folder to the Trash), never by
  deleting a folder by hand. The default accounts (`~/.claude`, `~/.codex`) are never removed.
- **Leave a process wrapper alone.** If the check notes `claudeCode.claudeProcessWrapper`, the project has its
  own account routing.
- **`check` changes nothing.** The `.zshrc` line is added only on the person's yes.

---

## Project overrides

If the project's settings (`reinstall-brain settings`) have a `rules."sub-switcher"` entry (or the older
`rules."claude-switcher"`), read it and apply it as an additional instruction for this skill.

```bash
reinstall-brain settings --json 2>/dev/null | jq -r '.rules."sub-switcher" // .rules."claude-switcher" // empty'
```
