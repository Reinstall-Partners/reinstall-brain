---
name: disk
description: See where this machine's disk space went across every drive, internal and external, and win it back. Says what created each big item, then clears it, redirects the tool that makes it, moves it to another drive, or archives a dormant project whose remote is current, only what the user picks. Also measures and clears dev caches (npm, pnpm, uv, pip, Homebrew, extra Puppeteer/Playwright browsers, Docker build cache). `/disk setup` maps the drives once; `/disk report` changes nothing; `/disk cache` clears the safe caches, `/disk cache report` measures only, `/disk cache deep` also offers the costlier cleanups. macOS only for the drive map, report and moves; `cache` also runs on Linux.
user_only: true
---

# Disk

A small internal drive fills up from things nobody chose to keep: caches, build output, leftover
agent worktrees, a project untouched since spring. Most of it either comes back on its own or has a
better home on another drive. This skill works across the **whole machine** and every drive attached
to it, and it never deletes or moves anything the user didn't pick.

| Argument | What happens |
|---|---|
| `setup` | Map this machine's drives: which is for what, how much free space each must keep. Run once, and again when a drive is added. |
| *(none)* | Report, then offer the recommended actions and carry out the ones the user picks. Runs `setup` first when there is no config. |
| `report` | Measure and recommend only. Changes nothing. |
| `cache` | Dev caches only: measure, clear the **safe** tier, measure again, report. No questions asked. See **Caches**. |
| `cache report` | Measure the caches and report what each tier would free. Changes nothing. |
| `cache deep` | The safe tier, then list the **deep** tier with sizes and ask which items to clear. |

The drive map, the whole-machine report and moves are **macOS only** (they read `diskutil` and
`/Volumes`). `cache` needs no setup and also runs on Linux.

## The machine config

Drive layout belongs to the machine, not to a project, so it lives outside every repository:
`~/.config/reinstall-brain/disk.json` (or `$REINSTALL_BRAIN_DISK_CONFIG`). `~/.reinstall-brain/tools/disk` reads
and writes it. Edit it through that script, not by hand.

```json
{
  "drives": [
    { "uuid": "58CF…", "label": "Macintosh HD", "role": "hot",  "floorGB": 40, "alwaysAttached": true },
    { "uuid": "65EF…", "label": "External",     "role": "warm", "floorGB": 50, "alwaysAttached": true }
  ],
  "projectRoots": ["/Volumes/External/dev"],
  "warmAfterDays": 60,
  "coldAfterDays": 365,
  "archiveDir": null,
  "worktreeDir": null,
  "knownItems": []
}
```

- **Drives are keyed by volume UUID.** Names change and collide; the UUID doesn't.
- **`role`:**
  - `hot` is for active work. It is usually the internal drive.
  - `warm` takes dormant projects, caches and tool data moved off a hot drive.
  - `archive` holds archives of projects dropped from disk.
  A machine with one external drive gives it `warm`. It then holds archives too.
- **`floorGB`:** the free space this drive must keep. The session-start hook warns below it.
- **`alwaysAttached`:** true for a drive that never leaves the machine (a desktop's dock or a
  second internal disk). Only an always-attached drive takes tool data, caches or worktrees,
  because anything pointed at a missing drive breaks. For a drive that comes and goes (a laptop's
  USB disk), recently touched projects stay on the internal drive.
- **`projectRoots`:** extra folders that hold git projects, beyond the dev folder (the machine's
  one project folder, `~/.reinstall-brain/tools/dev`): a folder on an external drive. `/disk cache`
  reads both, through `tools/dev --roots`.
- **`warmAfterDays` / `coldAfterDays`:** a project untouched this long is a candidate to move to a
  warm drive / to drop from disk (remote only, after its archive).
- **`archiveDir`:** where dropped projects' archives go. Default: `disk-archive/` on the first
  `archive` drive, else on the first `warm` drive.
- **`worktreeDir`:** where git worktrees go. Default: `worktrees/` on the first always-attached
  `warm` drive.
- **`knownItems`:** this user's additions to the skill's knowledge file (see **Known items**).

> **The shell is zsh.** It aborts on a glob that matches nothing and doesn't word-split variables.
> Every block below runs under `bash` for that reason.

## Setup

1. List the drives and any existing config:
   ```bash
   ~/.reinstall-brain/tools/disk drives
   ~/.reinstall-brain/tools/disk config
   ```
   `drives` lists the internal data volume and every browsable, writable volume under `/Volumes`.
   Network shares and disk images are left out.

2. Interview the user in **one round** with the question tool: one question per drive. When a
   config exists, recommend the values it already holds.
   - **The internal drive** is `hot`, and always attached. Ask only for its floor. Recommend 15%
     of its size, rounded to 5 GB, and at least 20 GB.
   - **Each external drive:**
     - Ask its role. Recommend `warm` for the first one; for a second one, `archive` when it is
       slower or larger, else `warm`.
     - Ask whether it is always attached. A Mac mini, Studio or iMac suggests yes; a laptop
       suggests no. Run `sysctl -n hw.model` to see which.
     - Ask its floor. Recommend 5% of its size, rounded to 5 GB.
   - **Where else projects live.** The dev folder (`~/.reinstall-brain/tools/dev`) is always
     scanned; ask only about extra folders, such as one on an external drive that holds git
     repositories. Find those with
     `find /Volumes/<name> -maxdepth 3 -name .git -prune 2>/dev/null | head`.

3. Write the answers:
   ```bash
   ~/.reinstall-brain/tools/disk set-drive <uuid> --role hot --floor 40 --attached yes
   ~/.reinstall-brain/tools/disk set-drive <uuid> --role warm --floor 50 --attached yes
   ~/.reinstall-brain/tools/disk set projectRoots '["/Volumes/External/dev"]'
   ```

4. **Worktrees off the internal drive.** Skip this step unless a `warm` drive is always attached.
   Each git worktree Claude Code makes (`--worktree`, `EnterWorktree`, subagents with worktree
   isolation) is a full checkout, often with its own `node_modules`. They pile up inside the repo.
   Claude Code has no setting that moves them, and it refuses a symlinked `.claude/worktrees`, so
   moving them takes a `WorktreeCreate`/`WorktreeRemove` hook pair.
   - Offer to register the pair in `~/.claude/settings.json`:
     - `wt-create` puts each worktree at `<worktreeDir>/<repo>-<hash>/<name>`. It copies
       `.worktreeinclude` files such as `.env`, and falls back to the repo when the drive isn't
       mounted.
     - `wt-remove` keeps a worktree that has uncommitted changes, and keeps a branch that isn't
       merged.
   - On yes, register them, then check the result with `jq '.hooks' ~/.claude/settings.json`:
   ```bash
   bash <<'SH'
   f=~/.claude/settings.json; [ -f "$f" ] || echo '{}' > "$f"
   cp "$f" "$f.bak-disk-$(date +%Y%m%d%H%M%S)"
   tmp=$(mktemp)
   jq --arg c "$HOME/.reinstall-brain/tools/wt-create" --arg r "$HOME/.reinstall-brain/tools/wt-remove" \
     '.hooks = ((.hooks // {}) + {WorktreeCreate: [{hooks: [{type: "command", command: $c}]}],
                                  WorktreeRemove: [{hooks: [{type: "command", command: $r}]}]})' \
     "$f" > "$tmp" && jq empty "$tmp" && mv "$tmp" "$f"
   SH
   ```
   If a `WorktreeCreate` hook is already there and isn't this one, don't replace it. Say so and
   leave it.

5. Show `~/.reinstall-brain/tools/disk status` as a short table: each drive's role, free space and
   floor. Then say what the setup turned on: the session-start warning below each floor, and the
   worktree hooks when registered.

## Report

```bash
~/.reinstall-brain/tools/disk report          # readable; --json for the full data
```

It measures every drive and changes nothing. It takes a few minutes on a full disk, so run it in
the background and say so. It reports:

- **Each drive:** free space against its floor.
- **Known items:** `known-items.json` in this skill's folder, plus the user's `knownItems` in
  `disk.json`, where a user entry replaces one with the same id. Each item shows its size per
  drive, what creates it, whether it comes back on its own, and the best action. An item whose
  folder is already a symlink to another drive shows under **Already moved off**.
- **Unknown big folders:** anything of 1 GB or more directly under `~/Library/Caches`,
  `Application Support`, `Containers`, `Group Containers`, `~/.cache` or `~/Library/Developer`
  that no known item claims. Name the app from the folder or bundle id, look inside
  (`du -d 3 -h <path> | sort -rh | head`) to see what it holds, and suggest an entry for the
  user's `knownItems`.
- **Worktrees** in every repo under the dev folder and `projectRoots`, through `worktree-sweep`. Names matching
  `worktreeKeep` (default `slot-*`, `pool-*`: pools a project's own tooling reuses) are never
  removed.
- **Recommendations,** grouped by drive. The drive under the most pressure comes first: the
  internal drive, then the least free space. Within a drive, largest first.

The report is cached in `~/.cache/reinstall-brain/disk-report.json` for 7 days; `disk check` names its
biggest item.

Present it in this order:
1. One line per drive.
2. The numbered recommendations, each with size, action and cost.
3. "Yours to judge": reported, never acted on.
4. Unknown folders, each with what it most likely is.
5. Worktrees.

## Act (no argument)

After the report, ask in **one round** which numbered recommendations to carry out. Recommend the
ones on drives below their floor, plus anything that regenerates and costs nothing. Then, for each
pick:

- **Delete:**
  - Check that the app that owns the item isn't running (`pgrep -x "Slack"`, `pgrep -f "Visual
    Studio Code"`). If it is, ask the user to quit it, or skip the item.
  - Use the item's own command where there is one (`npm cache clean --force`, `brew cleanup`).
    Otherwise use `rm -rf` on exactly the measured path.
  - **npx:** first check `ListAgents` for other Claude sessions, since their MCP servers run from
    that folder.
- **Redirect:**
  - Run the `how` line, with `{warm}` already filled in by the report.
  - An env var always goes through `~/.reinstall-brain/tools/disk env VAR VALUE`, never by editing
    `~/.zshenv` by hand. It keeps one marked block, replaces a variable already set there, and
    leaves the user's own lines alone. Remove one with `disk env --unset VAR`.
  - Then deal with the old folder. When the item regenerates, delete it. Otherwise move it with
    `disk move <old> --to <new parent>`, but only once the tool is quit.
  - Run the item's `check` in a fresh shell (`zsh -lc '<check>'`) and show that it prints the new
    path.
- **Move** (no redirect exists): `~/.reinstall-brain/tools/disk move <path>`.
  - It copies to `<warm>/moved/<path under ~>`, checks file count and bytes, then puts a symlink in
    the folder's place.
  - It refuses when any process has files open there, and when the destination isn't empty.
  - Run it with `--dry-run` first and show the line it prints.
  - Never use it for anything the item's `cost` warns against.
- **App data** ("yours to judge", such as Chrome profiles or the Claude desktop app's data):
  never offered. Move it only when the user asks for that folder by name:
  1. Quit the app.
  2. Run `disk move`.
  3. Warn that an app update can replace the symlink with a fresh empty folder. If it does, the
     next report shows the folder back on the internal drive.
- **Worktrees:** `~/.reinstall-brain/tools/worktree-sweep --apply <repos>`. Offer `--apply-ask` only
  when the user picks the "finished agent still locked by a live session" ones.

When the picks are done, run `disk report` again and show free space before and after for each drive.

## Caches (`cache`)

Package managers and browser-automation tools keep a **cache**: a local copy of everything they
ever downloaded, so the next install is instant and works offline. None of it is your work. All
of it can be downloaded again. But nothing ever removes old entries, so on a small internal drive
the caches slowly outgrow the code. Caches live in the home folder and every project shares them,
so this works on the whole machine, not just the project it runs from. It needs no `/disk setup`.

Optional, in the project's settings (`settings:` in `brain/brain.yaml`, read with `reinstall-brain settings`):

```yaml
settings:
  clearCache:
    projectRoots: ["/Volumes/External/dev"]
    staleDays: 30
```

- `projectRoots`: extra folders, beyond the dev folder, that hold this project's neighbours. The deep
  tier looks in the dev folder, the machine config's `projectRoots` (`/disk setup`) and these.
- `staleDays`: a project whose files haven't changed in this many days counts as stale. Default 30.

Cache folders differ by platform: macOS keeps most of them in `~/Library/Caches`, Linux in
`${XDG_CACHE_HOME:-~/.cache}`. Each block below sets `C` to the right one.

### 1. Measure (every `cache` mode)

```bash
bash <<'SH'
shopt -s nullglob
[ "$(uname)" = Darwin ] && C=~/Library/Caches || C="${XDG_CACHE_HOME:-$HOME/.cache}"
# "-" when the path is missing or unreadable (the Trash needs Full Disk Access).
sz() { local s; s=$(du -sh "$1" 2>/dev/null | cut -f1); echo "${s:--}"; }
echo "Home drive free: $(df -h "$HOME" | awk 'NR==2{print $4}')"
printf '%-34s %s\n' \
  "npm cache (~/.npm/_cacache)"      "$(sz ~/.npm/_cacache)" \
  "npx packages (~/.npm/_npx)"       "$(sz ~/.npm/_npx)" \
  "pnpm metadata ($C/pnpm)"          "$(sz "$C/pnpm")" \
  "pnpm store ($(pnpm store path 2>/dev/null || echo n/a))" "$(sz "$(pnpm store path 2>/dev/null)")" \
  "uv (~/.cache/uv)"                 "$(sz ~/.cache/uv)" \
  "pip ($C/pip)"                     "$(sz "$C/pip")" \
  "Homebrew downloads"               "$(sz "$(brew --cache 2>/dev/null)")" \
  "Puppeteer browsers"               "$(sz ~/.cache/puppeteer)" \
  "Playwright browsers"              "$(sz "${PLAYWRIGHT_BROWSERS_PATH:-$C/ms-playwright}")" \
  "Hugging Face models (report only)" "$(sz ~/.cache/huggingface)" \
  "Trash (report only)"              "$(sz ~/.Trash)"
SH
```

In `cache report` mode, also run the **find** halves of steps 3 and 4 (never the delete halves) so
the report shows what those tiers would free. Then stop.

### 2. Safe tier: clear without asking

Everything here re-downloads the next time something needs it. Nothing a project is using right
now gets removed.

```bash
bash <<'SH'
[ "$(uname)" = Darwin ] && C=~/Library/Caches || C="${XDG_CACHE_HOME:-$HOME/.cache}"
# npm: the download cache. Refills itself on the next install.
command -v npm  >/dev/null && npm cache clean --force 2>/dev/null && echo "npm cache cleared"

# pnpm: prune only removes packages that no project links to any more.
# Skip it when the store sits on an external drive that isn't mounted.
if command -v pnpm >/dev/null; then
  store=$(pnpm store path 2>/dev/null)
  if [ -d "$store" ]; then pnpm store prune && echo "pnpm store pruned"
  else echo "pnpm store not reachable ($store) - skipped"; fi
  rm -rf "$C/pnpm" && echo "pnpm metadata cache cleared"
fi

# uv: prune drops entries nothing uses. `uv cache clean` (everything) is deep tier.
command -v uv   >/dev/null && uv cache prune && echo "uv cache pruned"
command -v pip3 >/dev/null && pip3 cache purge 2>/dev/null && echo "pip cache purged"

# Homebrew: old formula versions and downloaded bottles.
command -v brew >/dev/null && brew cleanup --prune=all && echo "Homebrew cleaned"
SH
```

### 3. Safe tier: extra copies of Chrome

Every Puppeteer release pins its own Chrome build and downloads it on `npm install`, so each
upgrade used to leave another ~500 MB copy in `~/.cache/puppeteer`. Every project can share **one**
Chrome (`/look`, and every project skill that starts its browser server), managed by
`~/.reinstall-brain/tools/shared-chrome`. Anything else in that folder is a leftover.

```bash
~/.reinstall-brain/tools/shared-chrome prune     # in `cache report` mode: ~/.reinstall-brain/tools/shared-chrome (status only)
```

If it says there is no shared Chrome yet, delete nothing. Tell the user to run
`~/.reinstall-brain/tools/shared-chrome update` once. It installs the shared Chrome, turns off
Puppeteer's downloads in `~/.zshenv`, and removes the other copies.

Playwright keeps its browsers in `ms-playwright` under the cache folder, one folder per build
(`chromium-1228`, `chromium-1234`). Unlike Puppeteer, **each Playwright version needs its exact
build** and never downloads a missing one on its own, so a test run fails outright until someone
runs `npx playwright install`. Keep every build any project's Playwright pins, plus the newest of
each type, and delete only the rest. Playwright MCP servers also keep profiles there
(`mcp-chrome-*`); **never** touch those.

```bash
bash <<'SH'
shopt -s nullglob
[ "$(uname)" = Darwin ] && C=~/Library/Caches || C="${XDG_CACHE_HOME:-$HOME/.cache}"
# Project roots: the dev folder, then /disk's projectRoots, then this project's clearCache.projectRoots.
roots=$(~/.reinstall-brain/tools/dev --roots)
# Every build a project pins, from each installed playwright-core (npm and pnpm layouts).
# -L follows links, so a project linked into the dev folder from another drive is seen too.
pinned=$(echo "$roots" | while IFS= read -r r; do
  r="${r/#\~/$HOME}"; [ -d "$r" ] || continue
  find -L "$r" -maxdepth 8 -path '*playwright-core/browsers.json' -not -path '*/.git/*' 2>/dev/null
done | sort -u | while IFS= read -r f; do
  jq -r '.browsers[] | "\(.name | gsub("-"; "_"))-\(.revision)"' "$f" 2>/dev/null
done | sort -u)
cd "${PLAYWRIGHT_BROWSERS_PATH:-$C/ms-playwright}" 2>/dev/null || exit 0
for d in *-[0-9]*; do
  case "$d" in mcp-*) continue ;; esac
  type=${d%-*}
  newest=$(ls -d "$type"-[0-9]* | sort -t- -k2 -n | tail -1)
  [ "$d" = "$newest" ] && continue
  echo "$pinned" | grep -qx "$d" && { echo "keep $d (a project pins it)"; continue; }
  echo "remove $d ($(du -sh "$d" | cut -f1))"
  rm -rf "$d"            # in `cache report` mode: print only, skip this line
done
SH
```

A project on an external drive that isn't linked into a project root is invisible to this scan,
so list it in `projectRoots` (`/disk setup`, or `clearCache.projectRoots`), or move it into the dev folder. If a test later reports a missing browser, run
`npx playwright install chromium` in that project.

> **Playwright's installer removes browsers too.** After installing, it deletes every build that
> no *registered* Playwright needs. A Playwright registers only by running `playwright install`
> itself (the list is in `ms-playwright/.links`). So restoring one project's build can delete
> another's. After restoring, run `playwright install chromium` in **each** project that uses
> Playwright, so all of them are registered and the next install keeps every build.

### 4. Deep tier: list, then ask (only with `cache deep`)

Each of these costs something you'd notice: a slow first run, a re-download, or a reinstall.
Measure each one, show a numbered list with sizes and the cost, then clear only what the user picks.

| Item | How to find it | How to clear it | What it costs |
|---|---|---|---|
| **npx packages** `~/.npm/_npx` | size | `rm -rf ~/.npm/_npx` | MCP servers started with `npx` download again on their next start. **Close other Claude sessions first**, since their servers run from this folder. |
| **Whole uv cache** | size of `~/.cache/uv` | `uv cache clean` | Every Python tool and venv rebuilds from the network. |
| **Docker build cache and dangling images** | `docker system df` (skip if no daemon answers) | `docker builder prune -f && docker image prune -f` | The next image build starts cold. **Never** prune volumes (`--volumes`, `system prune -a`), because volumes hold databases. |
| **Stale `node_modules`** | see below | `rm -rf <path>` | `npm install` / `pnpm install` in that project before using it again. |
| **Rust `target/` in stale projects** | same scan, `target` beside a `Cargo.toml` | `cargo clean` in that folder | A full rebuild next time. |

Finding stale dependency folders:

```bash
bash <<'SH'
days=$(reinstall-brain settings clearCache.staleDays 2>/dev/null); [ -z "$days" ] && days=30
# Project roots: the dev folder, then /disk's projectRoots, then this project's clearCache.projectRoots.
roots=$(~/.reinstall-brain/tools/dev --roots)
echo "$roots" | while IFS= read -r r; do
  r="${r/#\~/$HOME}"; [ -d "$r" ] || continue
  find "$r" -maxdepth 4 \( -name node_modules -o -name target \) -type d -prune 2>/dev/null |
  while IFS= read -r d; do
    proj=$(dirname "$d")
    [ "$(basename "$d")" = target ] && [ ! -f "$proj/Cargo.toml" ] && continue
    # Stale = no file in the project (outside dependency/build folders) changed within $days days.
    recent=$(find "$proj" -maxdepth 3 \( -name node_modules -o -name target -o -name .git \) -prune \
             -o -type f -mtime -"$days" -print -quit 2>/dev/null)
    [ -z "$recent" ] && echo "$(du -sh "$d" | cut -f1)	$d"
  done
done | sort -rh
SH
```

### 5. Report

Measure again with step 1's block, then give a short before/after table: each cache, its size
before and after, the total freed, and free space before and after. Call out anything skipped and
why (store not mounted, Docker not running, tool not installed).

## Rules

- **Nothing is deleted or moved without the user picking it.** `report` and `cache report` change
  nothing. The one exception is `cache`'s safe tier, which only clears what re-downloads on its own.
- **`cache` never touches,** in any mode: the Trash, `~/.cache/huggingface` (models are big and
  slow to download again), Docker volumes, Playwright `mcp-chrome-*` profiles, anything inside a
  project except the stale `node_modules` / `target` folders the user picked in `cache deep`.
- **Never `sudo`.** Every cache here belongs to the user.
- **An unmounted drive is skipped, and the report says so.** Never create a folder under `/Volumes/`.
  It would land on the internal drive, at the path where the missing drive should be mounted.
- **Never write the config, a cache or a report inside a repository.**

---

## Project overrides

If the project's settings (`reinstall-brain settings`) have a `rules."disk"` entry, read it and apply
it as an additional instruction for this skill. An absent key means no overrides — that is the normal case.

```bash
reinstall-brain settings --json 2>/dev/null | jq -r '.rules."disk" // empty' 2>/dev/null
```
