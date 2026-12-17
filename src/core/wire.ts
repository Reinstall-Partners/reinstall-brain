// Wiring: what makes a repo (or a hub) usable by an agent straight away. Brain and Hub ship their
// own skills and agent guidance from this package; wiring links them into the folder and keeps them
// current:
//
//   - .claude/skills/<brain, next, epic, plan, sweep, orchestrate, swarm, cross-model, sub-switcher> (every brain), .claude/skills/hub (hubs
//     only): links into this package's skills/ folder, through the machine pointer ~/.reinstall-brain when it
//     points here, so a `git pull` in the clone updates every wired folder at once. Windows gets junctions.
//   - .claude/agents/<file>: the agent definitions the skills dispatch (swarm-agent.md), linked the same way
//     (Windows: copies, refreshed on every wiring).
//   - .claude/settings.json: a SessionStart hook that loads the brain's (or hub's) context and a line of plan
//     usage, a PreToolUse hook on subagent spawns that reminds the agent when that usage is near the limit, and
//     the live-progress hooks (SubagentStart, SubagentStop, Stop, SessionEnd: hooks/progress.mjs) that record
//     subagents, ask for a state word for a claimed item that did not move (`reinstall-brain claim`), and clear a
//     session's claims when it ends. Every command runs its script only when the script is there
//     (`if [ -f <script> ]; then node <script>; fi`): settings.json is committed, and a teammate without
//     reinstall-brain (no ~/.reinstall-brain) gets silence, not a hook error. Claude Code runs hook commands
//     in bash (Git Bash on Windows) or /bin/sh, where that form works.
//   - CLAUDE.md and AGENTS.md: a short managed block telling any agent where the guide is.
//   - .gitignore: the links hold this machine's paths, so they are ignored (managed block).
//   - hubs only: brain/HUB.md, the hub guide, refreshed from the package on every wiring.
//
// Wiring is idempotent: run it again (reinstall-hub sync) and only what drifted changes. It never
// replaces a real file or folder: those are reported as occupied.

import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmdirSync, symlinkSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HUB_TEMPLATES, TEMPLATES } from './templates.gen.js';

const IS_WIN = process.platform === 'win32';

export const POINTER = path.join(os.homedir(), '.reinstall-brain');
export const POINTER_SHOWN = '~/.reinstall-brain';

const BLOCK_BEGIN = '<!-- >>> reinstall-brain (managed by reinstall-brain; edit outside this block) >>> -->';
const BLOCK_END = '<!-- <<< reinstall-brain <<< -->';
const IGNORE_BEGIN = '# >>> reinstall-brain (managed by reinstall-brain; edit outside this block) >>>';
const IGNORE_END = '# <<< reinstall-brain <<<';
const HOOK_MARK = 'reinstall-brain/hooks/session-start.mjs';
/** Recognize our own installed path even under an arbitrary checkout name. Also
 * migrate older ~/.reinstall-brain commands and sibling worktree installs.
 * A similarly named script in an unrelated project belongs to its owner. */
export function isBrainHook(command: string, script: string): boolean {
  const normalized = command.replaceAll('\\', '/');
  const pkg = escapeRe(packageRoot().replaceAll('\\', '/'));
  const legacy = String.raw`(?:^|[/"'\s])\.?reinstall-brain(?:/\.claude/worktrees/[^/]+)?`;
  return new RegExp(String.raw`(?:${pkg}|${legacy})/hooks/${escapeRe(script)}(?=$|["'\s;])`).test(normalized);
}

const HOOK_SKILL_RE = /reinstall-brain[\\/]+skills[\\/]+(brain|hub|next|epic|plan|refresh|sweep|orchestrate|swarm|ci)$/;
const AGENT_RE = /reinstall-brain[\\/]+agents[\\/]+[^\\/]+\.md$/;

export type Role = 'brain' | 'hub';

/**
 * Where skills are linked: `.claude/skills` (Claude Code) and `.agents/skills`, the open Agent Skills folder
 * that Codex, Cursor, Copilot and Gemini read.
 */
export const SKILL_DIRS = ['.claude/skills', '.agents/skills'] as const;

export interface WireLine {
  kind: 'ok' | 'link' | 'relink' | 'write' | 'remove' | 'occupied' | 'skip';
  what: string;
  note?: string;
}

/** This package's root (the clone, or wherever npm put it): the folder holding skills/ and hooks/. */
export function packageRoot(): string {
  // dist/core/wire.js or src/core/wire.ts -> two levels up.
  return realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'));
}

/** Where wiring points: the machine pointer when it resolves to this package, else the package itself. */
export function sourceRoot(): { abs: string; shown: string; viaPointer: boolean } {
  const pkg = packageRoot();
  try {
    if (realpathSync(POINTER) === pkg) return { abs: POINTER, shown: POINTER_SHOWN, viaPointer: true };
  } catch {
    /* no pointer */
  }
  return { abs: pkg, shown: pkg, viaPointer: false };
}

/** The skills every brain gets: the brain itself, what to do next, and the planning skills built on it. */
const BRAIN_SKILLS = ['brain', 'next', 'epic', 'plan', 'sweep', 'orchestrate', 'swarm', 'cross-model', 'sub-switcher', 'ci', 'look', 'disk', 'commit', 'brainstorm'];

export function skillsFor(role: Role): string[] {
  return role === 'hub' ? [...BRAIN_SKILLS, 'hub'] : [...BRAIN_SKILLS];
}

/** Agent definitions the skills dispatch (Claude Code reads them from .claude/agents/). */
export const AGENTS_DIR = '.claude/agents';
export function agentFiles(): string[] {
  try {
    return readdirSync(path.join(packageRoot(), 'agents')).filter((n) => n.endsWith('.md')).sort();
  } catch {
    return [];
  }
}

function lstat(p: string) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

function norm(p: string): string {
  let s = String(p).replace(/^\\\\\?\\/, '').replace(/[\\/]+$/, '');
  if (IS_WIN) s = s.replace(/\//g, '\\').toLowerCase();
  return s;
}

/** Windows junctions can report their target in another form (a \\?\ prefix, 8.3 names): compare what both resolve to. */
function sameRealPath(a: string, b: string): boolean {
  try {
    return norm(realpathSync.native(a)) === norm(realpathSync.native(b));
  } catch {
    return false;
  }
}

function removeLink(p: string): void {
  try {
    unlinkSync(p);
  } catch (e) {
    if (IS_WIN) rmdirSync(p);
    else throw e;
  }
}

function linkDir(target: string, at: string, dryRun: boolean): WireLine['kind'] {
  const rel = at;
  const st = lstat(at);
  if (st && st.isSymbolicLink()) {
    let cur = '';
    try {
      cur = readlinkSync(at);
    } catch {}
    // On Windows a junction may report its target in another form, so the same real folder counts. Elsewhere the
    // link's own text must match: a link that reaches our folder through another tool's link (the old home of a
    // skill that moved here, say) is pointed straight at ours, so that tool can drop its link later.
    if (norm(cur) === norm(target) || (IS_WIN && sameRealPath(at, target))) return 'ok';
    if (!dryRun) {
      removeLink(at);
      mkdirSync(path.dirname(at), { recursive: true });
      symlinkSync(target, at, IS_WIN ? 'junction' : 'dir');
    }
    return 'relink';
  }
  if (st) return 'occupied';
  if (!dryRun) {
    mkdirSync(path.dirname(rel), { recursive: true });
    symlinkSync(target, at, IS_WIN ? 'junction' : 'dir');
  }
  return 'link';
}

/** One agent file: a link to ours (a copy on Windows, where file links need rights a user may not have). */
function linkAgent(target: string, at: string, dryRun: boolean): WireLine['kind'] {
  const st = lstat(at);
  if (IS_WIN) {
    const want = readFileSync(target, 'utf8');
    if (st && !st.isSymbolicLink() && readFileSync(at, 'utf8') === want) return 'ok';
    if (st && st.isSymbolicLink() && sameRealPath(at, target)) return 'ok';
    if (!dryRun) {
      if (st && st.isSymbolicLink()) removeLink(at);
      mkdirSync(path.dirname(at), { recursive: true });
      copyFileSync(target, at);
    }
    return st ? 'write' : 'link';
  }
  if (st && st.isSymbolicLink()) {
    let cur = '';
    try {
      cur = readlinkSync(at);
    } catch {}
    if (norm(cur) === norm(target)) return 'ok';
    if (!dryRun) {
      removeLink(at);
      symlinkSync(target, at, 'file');
    }
    return 'relink';
  }
  if (st) return 'occupied';
  if (!dryRun) {
    mkdirSync(path.dirname(at), { recursive: true });
    symlinkSync(target, at, 'file');
  }
  return 'link';
}

function writeIfChanged(p: string, next: string, dryRun: boolean): boolean {
  let cur: string | null = null;
  try {
    cur = readFileSync(p, 'utf8');
  } catch {}
  if (cur === next) return false;
  if (!dryRun) {
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, next);
  }
  return true;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function upsertBlock(text: string, begin: string, end: string, body: string): string {
  const block = `${begin}\n${body}\n${end}`;
  const re = new RegExp(`${escapeRe(begin)}[\\s\\S]*?${escapeRe(end)}`);
  if (re.test(text)) return text.replace(re, block);
  if (!text) return `${block}\n`;
  return `${text.endsWith('\n') ? text : `${text}\n`}\n${block}\n`;
}

function guideBlock(role: Role): string {
  const lines = [
    'This repository keeps its project memory in `brain/` (reinstall-brain): decisions, tasks, questions, insights',
    'and notes, one markdown file per record. Read `brain/README.md` before reading or writing records. With the',
    '`reinstall-brain` CLI, prefer it (`reinstall-brain list|search|show|new|set|done`); without it, edit the files',
    'as the guide says. In messages to a person, name a record by a link to its file, never by its bare id.',
    'The `/brain` skill is in `.agents/skills/brain/` (and `.claude/skills/brain/`). When no session hook has loaded',
    "this brain's open tasks and decisions into your context, run `reinstall-brain context` first and read what it prints.",
  ];
  if (role === 'hub') {
    lines.push(
      '',
      'This folder is a **hub**: `brain/brain.yaml` lists the project brains it connects, in the owner\'s project order,',
      "and `brain/priorities.md` ranks goals (and pins a few tasks); every open task across them takes its place from",
      'those. Read `brain/HUB.md` before working with it. The `/hub` skill sets the hub up, connects repos, and helps',
      'the owner prioritize.',
    );
  }
  return lines.join('\n');
}

/** Our hooks in .claude/settings.json: the event, the matcher (for tool events), the script, and what marks it as ours. */
// The reminder must never slow a spawn: Claude Code gives up on it after 5 seconds (it answers in 1.5). The
// progress hooks answer in well under a second; 5 seconds bounds a slow disk.
const HOOKS = [
  { event: 'SessionStart', matcher: undefined as string | undefined, script: 'session-start.mjs', label: 'SessionStart hook', timeout: undefined as number | undefined },
  { event: 'PreToolUse', matcher: 'Agent|Task', script: 'usage-reminder.mjs', label: 'plan-usage reminder hook (PreToolUse)', timeout: 5 },
  { event: 'SubagentStart', matcher: undefined, script: 'progress.mjs', label: 'progress hook (SubagentStart)', timeout: 5 },
  { event: 'SubagentStop', matcher: undefined, script: 'progress.mjs', label: 'progress hook (SubagentStop)', timeout: 5 },
  { event: 'Stop', matcher: undefined, script: 'progress.mjs', label: 'progress hook (Stop)', timeout: 5 },
  { event: 'SessionEnd', matcher: undefined, script: 'progress.mjs', label: 'progress hook (SessionEnd)', timeout: 5 },
];

/**
 * A hook's command: run the script only when it exists, so a machine without reinstall-brain (a teammate who
 * pulled the committed settings.json) gets exit 0 and no output. The marks above still find it, so an older
 * plain `node <script>` command is replaced by this form, not duplicated.
 */
export function hookCommand(script: string): string {
  return `if [ -f ${script} ]; then node ${script}; fi`;
}

/** Keep exactly one of our hook in cfg.hooks[event], with this command. True when cfg changed. */
function upsertHook(cfg: any, event: string, script: string, command: string, matcher?: string, timeout?: number): boolean {
  cfg.hooks ??= {};
  const groups: any[] = Array.isArray(cfg.hooks[event]) ? cfg.hooks[event] : [];
  let found = false;
  let changed = false;
  for (const g of groups) {
    if (!Array.isArray(g.hooks)) continue;
    const before = g.hooks.length;
    g.hooks = g.hooks.filter((h: any) => {
      if (!(typeof h.command === 'string' && isBrainHook(h.command, script))) return true;
      if (found) return false; // a duplicate of ours beyond the first
      found = true;
      if (h.command !== command) {
        h.command = command;
        changed = true;
      }
      if (matcher !== undefined && g.matcher !== matcher) {
        g.matcher = matcher;
        changed = true;
      }
      return true;
    });
    if (g.hooks.length !== before) changed = true;
  }
  const kept = groups.filter((g) => !Array.isArray(g.hooks) || g.hooks.length);
  if (kept.length !== groups.length) changed = true;
  if (!found) {
    const hook: any = { type: 'command', command };
    if (timeout) hook.timeout = timeout;
    kept.push(matcher !== undefined ? { matcher, hooks: [hook] } : { hooks: [hook] });
    changed = true;
  }
  cfg.hooks[event] = kept;
  return changed;
}

/** Drop our hook from cfg.hooks[event]. True when one was there. */
function dropHook(cfg: any, event: string, script: string): boolean {
  const groups: any[] = Array.isArray(cfg?.hooks?.[event]) ? cfg.hooks[event] : [];
  let removed = false;
  for (const g of groups) {
    if (!Array.isArray(g.hooks)) continue;
    const before = g.hooks.length;
    g.hooks = g.hooks.filter((h: any) => !(typeof h.command === 'string' && isBrainHook(h.command, script)));
    if (g.hooks.length !== before) removed = true;
  }
  if (removed) {
    cfg.hooks[event] = groups.filter((g) => !Array.isArray(g.hooks) || g.hooks.length);
    if (!cfg.hooks[event].length) delete cfg.hooks[event];
  }
  return removed;
}

function settingsHooks(root: string, src: { abs: string; shown: string; viaPointer: boolean }, dryRun: boolean): WireLine[] {
  const p = path.join(root, '.claude', 'settings.json');
  let cfg: any = {};
  if (existsSync(p)) {
    try {
      cfg = JSON.parse(readFileSync(p, 'utf8'));
    } catch {
      return [{ kind: 'occupied', what: '.claude/settings.json', note: 'is not valid JSON; add the SessionStart, PreToolUse, SubagentStart, SubagentStop, Stop and SessionEnd hooks by hand' }];
    }
  }
  const out: WireLine[] = [];
  let changed = false;
  for (const h of HOOKS) {
    const script = src.viaPointer ? `${src.shown}/hooks/${h.script}` : `"${path.join(src.abs, 'hooks', h.script)}"`;
    const command = hookCommand(script);
    const c = upsertHook(cfg, h.event, h.script, command, h.matcher, h.timeout);
    changed ||= c;
    out.push(c ? { kind: 'write', what: `.claude/settings.json ${h.label}`, note: command } : { kind: 'ok', what: `.claude/settings.json ${h.label}` });
  }
  if (changed) writeIfChanged(p, `${JSON.stringify(cfg, null, 2)}\n`, dryRun);
  return out;
}

function gitignoreBlock(root: string, rels: string[], dryRun: boolean): WireLine {
  const p = path.join(root, '.gitignore');
  let text = '';
  try {
    text = readFileSync(p, 'utf8');
  } catch {}
  const body = rels.map((r) => `/${r}`).join('\n');
  const block = `${IGNORE_BEGIN}\n${body}\n${IGNORE_END}`;
  const re = new RegExp(`${escapeRe(IGNORE_BEGIN)}[\\s\\S]*?${escapeRe(IGNORE_END)}`);
  const next = re.test(text) ? text.replace(re, block) : `${text && !text.endsWith('\n') ? `${text}\n` : text}${text ? '\n' : ''}${block}\n`;
  return writeIfChanged(p, next, dryRun) ? { kind: 'write', what: '.gitignore block' } : { kind: 'ok', what: '.gitignore block' };
}

/**
 * Wire one folder that holds a brain. `role: 'hub'` adds the hub skill and the hub guide.
 * Returns what it did, line by line; nothing it reports as occupied was touched.
 */
export function wire(root: string, role: Role, opts: { dryRun?: boolean } = {}): WireLine[] {
  const dryRun = !!opts.dryRun;
  const src = sourceRoot();
  const out: WireLine[] = [];
  if (!existsSync(path.join(root, 'brain', 'brain.yaml'))) throw new Error(`no brain at ${root} (run reinstall-brain init there first)`);

  // Skills.
  const links: string[] = [];
  for (const name of skillsFor(role)) {
    const target = path.join(src.abs, 'skills', name);
    for (const dir of SKILL_DIRS) {
      const rel = `${dir}/${name}`;
      if (!existsSync(path.join(packageRoot(), 'skills', name, 'SKILL.md'))) {
        out.push({ kind: 'skip', what: rel, note: 'this reinstall-brain install has no skills/ folder (install from a git clone to get them)' });
        continue;
      }
      const kind = linkDir(target, path.join(root, rel), dryRun);
      out.push({ kind, what: rel, note: kind === 'occupied' ? 'a real folder is there; remove it to let the shared skill in' : undefined });
      if (kind !== 'occupied') links.push(rel);
      // Retire only our old link, including dangling links after an in-place upgrade.
      if (name === 'sweep' && kind !== 'occupied') {
        const old = path.join(root, dir, 'refresh');
        if (lstat(old)?.isSymbolicLink()) {
          const dest = path.resolve(path.dirname(old), readlinkSync(old));
          if ([src.abs, packageRoot()].some(base => norm(dest) === norm(path.join(base, 'skills', 'refresh')))) {
            if (!dryRun) removeLink(old);
            out.push({ kind: 'remove', what: `${dir}/refresh` });
          }
        }
      }
    }
  }
  // Agents.
  for (const name of agentFiles()) {
    const rel = `${AGENTS_DIR}/${name}`;
    const target = IS_WIN ? path.join(packageRoot(), 'agents', name) : path.join(src.abs, 'agents', name);
    const kind = linkAgent(target, path.join(root, rel), dryRun);
    out.push({ kind, what: rel, note: kind === 'occupied' ? 'a real file is there; remove it to let the shared agent in' : undefined });
    if (kind !== 'occupied') links.push(rel);
  }
  out.push(gitignoreBlock(root, [...links, '.claude/settings.local.json'], dryRun));
  const memoryModule = path.join(packageRoot(), 'hooks/memory.mjs');
  if (existsSync(memoryModule)) {
    const { ensureMemory } = createRequire(import.meta.url)(memoryModule);
    const memory = ensureMemory(root, { dryRun, install: true });
    if (memory.status !== 'ok') out.push({
      kind: memory.status === 'brain' ? 'write' : 'skip',
      what: 'brain/memory', note: memory.lines.join(' ') || memory.status,
    });
  }

  // Session hook, and the plan-usage reminder before a subagent spawn.
  out.push(...settingsHooks(root, src, dryRun));

  // Guide lines for any agent.
  for (const f of ['CLAUDE.md', 'AGENTS.md']) {
    const p = path.join(root, f);
    let text = '';
    try {
      text = readFileSync(p, 'utf8');
    } catch {}
    const next = upsertBlock(text, BLOCK_BEGIN, BLOCK_END, guideBlock(role));
    out.push(writeIfChanged(p, next, dryRun) ? { kind: 'write', what: `${f} guide block` } : { kind: 'ok', what: `${f} guide block` });
  }

  // Record templates a newer version added (a goal template for brains made before goals, say).
  for (const [rel, text] of Object.entries(TEMPLATES)) {
    if (!rel.startsWith('templates/')) continue;
    const p = path.join(root, 'brain', rel);
    if (!existsSync(p)) {
      writeIfChanged(p, text, dryRun);
      out.push({ kind: 'write', what: `brain/${rel}` });
    }
  }

  // Hub guide.
  if (role === 'hub') {
    const p = path.join(root, 'brain', 'HUB.md');
    out.push(writeIfChanged(p, HUB_TEMPLATES['HUB.md'], dryRun) ? { kind: 'write', what: 'brain/HUB.md' } : { kind: 'ok', what: 'brain/HUB.md' });
    const pr = path.join(root, 'brain', 'priorities.md');
    if (!existsSync(pr)) {
      writeIfChanged(pr, HUB_TEMPLATES['priorities.md'], dryRun);
      out.push({ kind: 'write', what: 'brain/priorities.md' });
    }
  }
  return out;
}

/**
 * Undo `wire`: remove the skill links that point at this package, the managed blocks in CLAUDE.md,
 * AGENTS.md and .gitignore, and the session hook. Never touches `brain/` (the records are the
 * project's) or anything it did not write. A file left empty by removing a block is deleted.
 */
export function unwire(root: string, opts: { dryRun?: boolean } = {}): WireLine[] {
  const dryRun = !!opts.dryRun;
  const out: WireLine[] = [];
  for (const rel of [...skillsFor('hub'), 'refresh'].flatMap((name) => SKILL_DIRS.map((d) => `${d}/${name}`))) {
    const name = path.basename(rel);
    const at = path.join(root, rel);
    const st = lstat(at);
    if (!st) continue;
    let cur = '';
    try {
      cur = readlinkSync(at);
    } catch {}
    const ours = st.isSymbolicLink() && (HOOK_SKILL_RE.test(cur) || sameRealPath(at, path.join(packageRoot(), 'skills', name)));
    if (!ours) {
      out.push({ kind: 'occupied', what: rel, note: 'not a link to reinstall-brain; left alone' });
      continue;
    }
    if (!dryRun) removeLink(at);
    out.push({ kind: 'remove', what: rel, note: dryRun ? 'would remove the link' : 'link removed' });
  }
  for (const name of agentFiles()) {
    const rel = `${AGENTS_DIR}/${name}`;
    const at = path.join(root, rel);
    const st = lstat(at);
    if (!st) continue;
    let cur = '';
    try {
      cur = readlinkSync(at);
    } catch {}
    const copy = IS_WIN && !st.isSymbolicLink() && readFileSync(at, 'utf8') === readFileSync(path.join(packageRoot(), 'agents', name), 'utf8');
    const ours = copy || (st.isSymbolicLink() && (AGENT_RE.test(cur) || sameRealPath(at, path.join(packageRoot(), 'agents', name))));
    if (!ours) {
      out.push({ kind: 'occupied', what: rel, note: 'not reinstall-brain\'s; left alone' });
      continue;
    }
    if (!dryRun) unlinkSync(at);
    out.push({ kind: 'remove', what: rel, note: dryRun ? 'would remove' : 'removed' });
  }
  const strip = (rel: string, begin: string, end: string) => {
    const p = path.join(root, rel);
    let text: string;
    try {
      text = readFileSync(p, 'utf8');
    } catch {
      return;
    }
    const re = new RegExp(`\\n?${escapeRe(begin)}[\\s\\S]*?${escapeRe(end)}\\n?`);
    if (!re.test(text)) return;
    const next = text.replace(re, '\n').replace(/^\n+/, '').replace(/\n{3,}/g, '\n\n');
    if (!dryRun) {
      if (next.trim()) writeFileSync(p, `${next.trimEnd()}\n`);
      else unlinkSync(p);
    }
    out.push({ kind: 'remove', what: `${rel} block`, note: `${dryRun ? 'would remove' : 'removed'}${next.trim() ? '' : '; the file held only the block, so it goes too'}` });
  };
  strip('CLAUDE.md', BLOCK_BEGIN, BLOCK_END);
  strip('AGENTS.md', BLOCK_BEGIN, BLOCK_END);
  strip('.gitignore', IGNORE_BEGIN, IGNORE_END);
  const sp = path.join(root, '.claude', 'settings.json');
  if (existsSync(sp)) {
    try {
      const cfg = JSON.parse(readFileSync(sp, 'utf8'));
      const gone = HOOKS.filter((h) => dropHook(cfg, h.event, h.script));
      if (gone.length) {
        if (cfg.hooks && !Object.keys(cfg.hooks).length) delete cfg.hooks;
        if (!dryRun) {
          if (Object.keys(cfg).length) writeFileSync(sp, `${JSON.stringify(cfg, null, 2)}\n`);
          else unlinkSync(sp);
        }
        for (const h of gone) out.push({ kind: 'remove', what: `.claude/settings.json ${h.label}`, note: dryRun ? 'would remove' : 'removed' });
      }
    } catch {
      out.push({ kind: 'occupied', what: '.claude/settings.json', note: 'is not valid JSON; remove the reinstall-brain hooks by hand' });
    }
  }
  return out;
}

/** What a wired folder is missing (for the session hook's drift check). */
export function wiringGaps(root: string, role: Role): string[] {
  const gaps: string[] = [];
  for (const name of skillsFor(role)) {
    for (const dir of SKILL_DIRS) if (!lstat(path.join(root, dir, name))) gaps.push(`${dir}/${name}`);
  }
  for (const name of agentFiles()) if (!lstat(path.join(root, AGENTS_DIR, name))) gaps.push(`${AGENTS_DIR}/${name}`);
  return gaps;
}

export function formatWire(lines: WireLine[], indent = '  '): string {
  return lines
    .filter((l) => l.kind !== 'ok')
    .map((l) => `${indent}[${l.kind}] ${l.what}${l.note ? ` (${l.note})` : ''}`)
    .join('\n');
}

export const HOOK_COMMAND_MARK = HOOK_MARK;
