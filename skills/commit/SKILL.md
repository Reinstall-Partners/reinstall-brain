---
name: commit
description: Commit changes with an auto-generated message. Stages all uncommitted files and commits with a concise summary.
argument-hint: "[only | sub <name>]"
---

# Commit Changes

Commits uncommitted files with an auto-generated commit message.

## Modifiers

- **`/commit`** — Default. Stages and commits **all** uncommitted files in the project.
- **`/commit only`** — Stages and commits only files modified during the **current session**.
- **`/commit sub <name>`** — Commits all changes, then pushes the named subtree to its deploy repo.

## Input

Optional argument: `$ARGUMENTS`

## Procedure

1. **Determine scope** based on modifier (default = all, "only" = session files, "sub" = all + subtree push)

2. **Run `git status`** to see what's uncommitted

3. **Generate commit message** summarizing the changes. Brain records under `brain/` are plain
   files and commit like any other; `brain/.local/` is git-ignored and never staged.

4. **Stage and commit**

   Read the optional author override first — it applies to all modes:
   ```bash
   AUTHOR=$(reinstall-brain settings commit.author 2>/dev/null)
   ```

   Default (all uncommitted files):
   ```bash
   git add -A
   [ -n "$AUTHOR" ] && git commit --author="$AUTHOR" -m "<message>" || git commit -m "<message>"
   ```

   With "only" modifier (session files only):
   ```bash
   git add <file1> <file2> ...
   [ -n "$AUTHOR" ] && git commit --author="$AUTHOR" -m "<message>" || git commit -m "<message>"
   ```

5. **Subtree push** (only with `sub` modifier)

   After committing, push the named subtree to its deploy repo. The subtrees are in the project's
   settings (`settings:` in `brain/brain.yaml`):

   ```yaml
   settings:
     subtrees:
       app:
         prefix: app
         remote: app
         branch: main
   ```

   Resolve the subtree name from the argument:
   ```bash
   PREFIX=$(reinstall-brain settings "subtrees.$NAME.prefix")
   REMOTE=$(reinstall-brain settings "subtrees.$NAME.remote")
   BRANCH=$(reinstall-brain settings "subtrees.$NAME.branch"); BRANCH=${BRANCH:-main}
   ```

   If the name is not found in `subtrees`, list available names and ask the user.

   Then push:
   ```bash
   git subtree push --prefix="$PREFIX" "$REMOTE" "$BRANCH"
   ```

   Report success and the remote URL.

## Author override

A project may pin the commit author in its settings:

```yaml
settings:
  commit:
    author: Jane Dev <jane@example.com>
```

When the key is absent, commits use the repo's git config as normal. This is the common case; most projects should not set it.

> **`--author` sets the author only.** The *committer* still comes from git config, so an override
> produces a commit whose two identities differ. That is usually what's wanted. If both must
> match, set `GIT_AUTHOR_NAME`/`GIT_AUTHOR_EMAIL`/`GIT_COMMITTER_NAME`/`GIT_COMMITTER_EMAIL` in
> the environment instead — the flag cannot do it.

## Rules

- **No permission required** - Execute immediately without asking
- **Concise messages** - Summarize what changed, not every detail
- **Never be selective** - In default mode, commit everything without question. Do not skip log files, generated files, or any other files. `git add -A` means everything.
- **Never skip hooks** (`--no-verify`)

---

## Project overrides

If the project's settings (`reinstall-brain settings`) have a `rules."commit"` entry, read it and apply
it as an additional instruction for this skill. An absent key means no overrides — that is the normal case.

```bash
reinstall-brain settings --json 2>/dev/null | jq -r '.rules."commit" // empty' 2>/dev/null
```
