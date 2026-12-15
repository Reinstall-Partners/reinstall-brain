// Shared project memory. Setup runs during wiring and repairs existing installations at session start.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';

const IS_WIN = process.platform === 'win32';

function tilde(p) {
  return p === os.homedir() ? '~' : p.startsWith(os.homedir() + path.sep) ? '~/' + p.slice(os.homedir().length + 1).split(path.sep).join('/') : p;
}

function expandHome(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function readJson(p, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeFileAtomic(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, p);
}

function writeJson(p, obj) {
  writeFileAtomic(p, JSON.stringify(obj, null, 2) + '\n');
}

function lstat(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function norm(p) {
  // The hook resolves a checkout's real path. Wiring may have used a symlinked parent.
  try { p = fs.realpathSync(p); } catch { /* a not-yet-created target */ }
  let s = String(p).replace(/^\\\\\?\\/, '').replace(/[\\/]+$/, '');
  if (IS_WIN) s = s.replace(/\//g, '\\').toLowerCase();
  return s;
}

// A symlink, or on Windows a junction (lstat reports both as symbolic links).
function isLink(st) {
  return !!st && st.isSymbolicLink();
}

function linkTarget(p) {
  try {
    return fs.readlinkSync(p);
  } catch {
    return null;
  }
}

function linkDir(target, at) {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at, IS_WIN ? 'junction' : 'dir');
}
function removeLink(p) {
  // A junction is removed with rmdir on Windows; unlink works for symlinks everywhere.
  try {
    fs.unlinkSync(p);
  } catch (e) {
    if (IS_WIN) fs.rmdirSync(p);
    else throw e;
  }
}
function git(cwd, ...args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}
function trackedPaths(root, rels) {
  if (!rels.length || git(root, 'rev-parse', '--is-inside-work-tree') !== 'true') return [];
  const out = git(root, 'ls-files', '--', ...rels);
  return out ? out.split('\n').filter(Boolean) : [];
}
//
// Claude Code keeps a project's auto-memory in its config folder, at
// <config>/projects/<repo path with every non-alphanumeric turned into ->/memory, where it is lost
// with the machine. Brain keeps it in the project's brain instead, at brain/memory/, committed
// with the brain and indexed by it as a `memory` type with `schema: loose` (Claude Code's own
// frontmatter is indexed and searched, never linted):
//   - .claude/settings.local.json sets autoMemoryDirectory (local settings only: Claude Code
//     ignores the key in the checked-in settings.json, and the value is this machine's path).
//   - the default folder becomes a link to the same place, so anything still using it (a worktree
//     shares the main checkout's default) lands in the brain too. Memories already there are copied
//     across first, never overwriting, and the old folder is kept as memory.moved-<time>.
//   - the old kit's location, .claude/memory, is moved into brain/memory.
// brain.yaml "memory": {"inRepo": false} turns it off. A PUBLIC GitHub repo is left alone unless
// inRepo is true, since memories hold personal notes.

function defaultMemoryDir(root) {
  // Claude Code truncates names past 200 characters and adds a hash; for those, and non-ASCII
  // paths, the link is skipped rather than guessed. The setting alone still moves the memory.
  if (/[^\x00-\x7f]/.test(root)) return null;
  const slug = root.replace(/[^a-zA-Z0-9]/g, '-');
  return slug.length <= 200 ? path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects', slug, 'memory') : null;
}

function githubVisibility(root) {
  const url = git(root, 'config', '--get', 'remote.origin.url') || '';
  const m = url.match(/github\.com[:/]([^/]+\/[^/]+?)(\.git)?$/);
  if (!m) return null;
  const r = spawnSync('gh', ['repo', 'view', m[1], '--json', 'visibility', '-q', '.visibility'], { encoding: 'utf8', shell: IS_WIN, timeout: 15000 });
  return r.status === 0 ? r.stdout.trim().toUpperCase() : 'UNKNOWN';
}


function copyMissing(fromDir, toDir, dryRun) {
  let n = 0;
  for (const name of fs.readdirSync(fromDir)) {
    const a = path.join(fromDir, name), b = path.join(toDir, name);
    if (lstat(b)) continue;
    if (!dryRun) fs.cpSync(a, b, { recursive: true });
    n++;
  }
  return n;
}

// Returns { status: 'brain'|'off'|'public'|'custom'|'blocked'|'skip'|'ok', lines: [string] }.
//   install: true  — install's run: checks a public origin, migrates, reports everything.
//   install: false — the hook's repair: repair the per-machine setting and default link.
export function ensureMemory(root, { dryRun = false, install = false } = {}) {
  const lines = [];
  const out = (status) => ({ status, lines });
  const config = path.join(root, 'brain', 'brain.yaml');
  if (!fs.existsSync(config)) return out('skip');
  const cfg = parse(fs.readFileSync(config, 'utf8')) || {};
  const custom = cfg.types?.find(t => t.name === 'memory');
  if (custom && (custom.path !== 'memory' || custom.schema !== 'loose')) return out('custom');
  const legacy = readJson(path.join(root, '.claude', 'kit.json'), {});
  cfg.memory ??= legacy?.memory;
  const inRepo = cfg.memory && typeof cfg.memory === 'object' ? cfg.memory.inRepo : null;
  const memDir = path.join(root, 'brain', 'memory');
  const oldDir = path.join(root, '.claude', 'memory');
  const localSettings = path.join(root, '.claude', 'settings.local.json');

  if (inRepo === false) {
    lines.push('off (brain.yaml memory.inRepo = false): memory stays in Claude Code\'s config folder');
    return out('off');
  }
  if (['brain', 'brain/memory', '.claude', '.claude/settings.local.json'].some(p => lstat(path.join(root, p))?.isSymbolicLink())) {
    lines.push('custom memory or configuration link left alone');
    return out('custom');
  }
  const gd = git(root, 'rev-parse', '--absolute-git-dir');
  const gc = git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  if (gd && gc && norm(gd) !== norm(gc)) {
    lines.push('a linked worktree: it uses the main checkout\'s memory, so set it up there');
    return out('skip');
  }

  let settings = {};
  if (fs.existsSync(localSettings)) {
    settings = readJson(localSettings, undefined);
    if (!settings || Array.isArray(settings) || typeof settings !== 'object') {
      lines.push('not set up: .claude/settings.local.json is not valid JSON. Fix it and re-run');
      return out('blocked');
    }
  }
  const cur = typeof settings.autoMemoryDirectory === 'string' ? path.resolve(expandHome(settings.autoMemoryDirectory)) : null;
  const ours = cur && norm(cur) === norm(memDir);
  const oldKit = cur && norm(cur) === norm(oldDir);
  if (cur && !ours && !oldKit) {
    lines.push(`autoMemoryDirectory already points at ${tilde(cur)}: left alone`);
    return out('custom');
  }
  if (trackedPaths(root, ['.claude/settings.local.json']).length) {
    lines.push('not set up: .claude/settings.local.json is tracked in git, and the setting holds this machine\'s path. Untrack it (git rm --cached .claude/settings.local.json) and re-run');
    return out('blocked');
  }
  if (inRepo !== true && (!ours || install)) {
    const previous = readJson(path.join(root, '.claude', 'kit-installed.json'))?.memory;
    if (previous === 'public') return out('public');
    const vis = githubVisibility(root);
    if (vis === 'PUBLIC' || vis === 'UNKNOWN') {
      lines.push('left in Claude Code\'s config folder: origin is public or its visibility could not be checked and memories hold personal notes. To keep them in brain/memory anyway, set "memory": {"inRepo": true} in brain/brain.yaml');
      return out('public');
    }
  }

  if (!fs.existsSync(memDir) && !dryRun) {
    const oldSt = lstat(oldDir);
    if (oldSt && oldSt.isDirectory() && !isLink(oldSt)) {
      fs.renameSync(oldDir, memDir);
      lines.push('moved .claude/memory (the old kit\'s place) to brain/memory');
    } else fs.mkdirSync(memDir, { recursive: true });
  } else {
    const oldSt = lstat(oldDir);
    if (oldSt && oldSt.isDirectory() && !isLink(oldSt)) {
      const n = copyMissing(oldDir, memDir, dryRun);
      lines.push(`.claude/memory still exists (the old kit's place)${n ? `: copied ${n} file(s) brain/memory lacked` : ''}. Remove it once you have checked brain/memory`);
    }
  }
  if (!ours) {
    if (!dryRun && gd && git(root, 'check-ignore', '.claude/settings.local.json') === null) {
      // Older wired checkouts lack the local settings exclusion. Keep it across unwire too.
      const exclude = git(root, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude');
      const rel = git(root, 'rev-parse', '--show-prefix');
      if (!exclude || rel === null) return out('blocked');
      fs.mkdirSync(path.dirname(exclude), { recursive: true });
      fs.appendFileSync(exclude, '\n/' + rel + '.claude/settings.local.json\n');
    }
    if (!dryRun) writeJson(localSettings, { ...settings, autoMemoryDirectory: memDir });
    lines.push(`autoMemoryDirectory -> ${tilde(memDir)} (in .claude/settings.local.json)`);
  }

  // Claude Code keys the default folder on the git root, so a project below it gets the setting
  // but no link: that folder is not this project's alone.
  const real = fs.realpathSync(root);
  const top = git(root, 'rev-parse', '--show-toplevel');
  const def = !top || norm(fs.realpathSync(top)) === norm(real) ? defaultMemoryDir(real) : null;
  if (def) {
    const st = lstat(def);
    const tgt = st && isLink(st) ? linkTarget(def) : null;
    if (st && isLink(st) && norm(tgt) === norm(memDir)) {
      // already linked
    } else if (st && isLink(st)) {
      const dangling = !fs.existsSync(def);
      if (dangling || norm(tgt) === norm(oldDir)) {
        if (!dryRun) {
          removeLink(def);
          linkDir(memDir, def);
        }
        lines.push(`relinked ${tilde(def)} -> brain/memory`);
      } else lines.push(`${tilde(def)} links to ${tilde(tgt)}: left alone`);
    } else if (st && st.isDirectory()) {
      const n = copyMissing(def, memDir, dryRun);
      const moved = `${def}.moved-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`;
      if (!dryRun) {
        fs.renameSync(def, moved);
        linkDir(memDir, def);
      }
      lines.push(`copied ${n} memory file(s) from ${tilde(def)} into brain/memory; old folder kept as ${path.basename(moved)}; linked`);
    } else if (!st) {
      if (!dryRun) linkDir(memDir, def);
      lines.push(`linked ${tilde(def)} -> brain/memory`);
    }
  }
  return out(lines.length ? 'brain' : 'ok');
}

export function codexMemoryContext(root) {
  const dir = path.join(root, 'brain', 'memory');
  const file = path.join(dir, 'MEMORY.md');
  if ([path.dirname(dir), dir, file].some(p => fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink())) return '';
  const index = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
  const limit = 6000;
  const preview = index.length > limit ? index.slice(0, limit).split('\n').slice(0, -1).join('\n')
    + '\nRead the rest in brain/memory/MEMORY.md.' : index;
  return [
    '## Shared project memory (Claude, Codex, Gemini)',
    'Read brain/README.md before records and open relevant notes from the index below before acting.',
    'Save durable user corrections, preferences and project knowledge here in brain/memory/. Update an existing note in place when possible. Keep secrets and transient status out.',
    'Use Claude’s Markdown format. Name files <type>_<short_slug>.md with YAML front matter containing name, description and nested metadata (node_type: memory, type: feedback, user, project or reference, modified: UTC ISO timestamp). Preserve existing metadata. For feedback, give the rule, **Why:** and **How to apply:**.',
    'Maintain one relative Markdown link and short summary per note in brain/memory/MEMORY.md. Before finishing, commit your own note and index changes together. Preserve other sessions’ edits and keep unrelated changes out of the commit.',
    preview || 'No index yet. Create it with the first note.',
  ].join('\n\n');
}
