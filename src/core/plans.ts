// Shared Markdown interpretation and exact plan identity for navigation and mutations.
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { openBrain, type Brain } from './brain.js';
import { readSettings, getSetting } from './settings.js';

export type MeterState = 'done' | 'running' | 'open' | 'blocked' | 'waiting' | 'parked' | 'dropped' | 'unread';
// ---- state words (D3) ----

const STATE_WORDS: [Exclude<MeterState, 'waiting' | 'unread'>, RegExp][] = [
  ['done', /^(done|on main|deployed|released|shipped|merged|passed|complete|completed|closed|finished|live)\b/],
  ['running', /^(running|in review|in fixes|in progress|under review|started|building)\b/],
  ['dropped', /^(dropped|moved to|superseded|cancell?ed|won'?t do|not needed)\b/],
  ['parked', /^parked\b/],
  ['blocked', /^blocked\b/],
  ['open', /^(open|not started|to ?do|ready|planned)\b/],
];

/** After `needs` / `waiting on`: a step the work is going through, not a person. The item is in flight: running. */
const PROCESS_WHO = /^(reviews?|ci|checks?|tests?|merge|deploy|build|qa)$/i;

/**
 * A State cell (or a `**Status:**` line) read by its leading words: struck-through text (`~~…~~`), leading
 * marks and emoji (`✅ done`) and a leading date are skipped. `needs <Name>'s word` and `waits on <Name>` are
 * waiting on that name when it is a person-like word (a capitalised name: `Sam`, not `CI`) or `owner` (the
 * configured owner, `meter.owner`). `needs review`, `waiting on CI` and the like are running: the work is in
 * a review or a check, not waiting on someone's word. Anything else is unread.
 */
export function readState(text: string | null | undefined, owner = 'owner'): { state: MeterState; who: string | null } {
  const lead = /^[^\p{L}\p{N}]+/u;
  const raw = (text ?? '').replace(/~~[^~]*~~/g, ' ').replace(lead, '').replace(/^\d{4}-\d{2}-\d{2}\b[\s:,—–-]*/, '').replace(lead, '');
  if (!raw) return { state: 'unread', who: null };
  const wait = /^(?:needs|waits (?:on|for)|waiting (?:on|for))\s+(?:the\s+)?([\p{L}][\w-]*)(?:'s\b|\b)/iu.exec(raw);
  if (wait) {
    const who = wait[1];
    if (PROCESS_WHO.test(who)) return { state: 'running', who: null };
    if (who.toLowerCase() === owner.toLowerCase()) return { state: 'waiting', who: owner.toLowerCase() };
    if (/^\p{Lu}\p{Ll}/u.test(who)) return { state: 'waiting', who: who.toLowerCase() };
  }
  const lower = raw.toLowerCase();
  for (const [state, re] of STATE_WORDS) if (re.test(lower)) return { state, who: null };
  return { state: 'unread', who: null };
}

/** A plan header's Status word (the first `**Status:**` before the first `## ` heading), or null. */
export function planHeaderStatus(text: string): string | null {
  const lines = text.split(/\r?\n/);
  const mask = fenceMask(lines);
  const head = lines.filter((_, i) => !mask[i]).join('\n').split(/^#{2,4}\s/m, 1)[0];
  return /\*\*Status:?\*\*:?\s*([^\s·|*]+)/i.exec(head)?.[1] ?? null;
}

/** A plan header Status that closes the plan. */
export const PLAN_CLOSED = /^(closed|done|complete|completed|shipped|dropped|abandoned|superseded|cancelled|canceled|finished)\b/i;

// ---- reading a plan file ----

export interface PlanItem { text: string; done: boolean; line: number }
export interface PlanPhase { num: string; title: string; line: number; done: boolean; status: string | null; warning?: string; dependsOn?: string[]; owner?: string; dependencyError?: string; items: PlanItem[] }
export interface ReviewItem { kind: string; text: string; holds: string | null }
export interface PlanDoc {
  title: string;
  phases: PlanPhase[];
  /** The RESUME WORK HERE banner: its line, the phase it sits in, and the item it points at. */
  banner: { line: number; phase: string | null; item: string | null } | null;
  open_questions: number;
  review: ReviewItem[];
  /** The first line of `## Work ahead`. */
  work_ahead: string | null;
  /** The `## Goal` block's finish line. */
  done_when: string | null;
}

/** An item's short name: its bold lead (`**Add the parser.** …` -> `Add the parser`), else its first words. */
export function itemName(text: string): string {
  const bold = /^\*\*(.+?)\*\*/.exec(text.trim());
  const t = (bold ? bold[1] : text.trim()).replace(/[.:]\s*$/, '').replace(/[`*]/g, '');
  return t.length > 80 ? `${t.slice(0, 77)}…` : t;
}

/**
 * Which lines sit inside a fenced code block (``` or ~~~), the fence lines included: a heading, a table or
 * a checklist item shown as an example in a fence is not the file's own.
 */
export function fenceMask(lines: string[]): boolean[] {
  const out: boolean[] = new Array(lines.length).fill(false);
  let open: { ch: string; len: number } | null = null;
  lines.forEach((line, i) => {
    const m = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open) {
      out[i] = true;
      if (m && m[1][0] === open.ch && m[1].length >= open.len && !m[2].trim()) open = null;
      return;
    }
    if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
      open = { ch: m[1][0], len: m[1].length };
      out[i] = true;
    }
  });
  return out;
}

/**
 * Read a plan file loosely: every marker is optional, so a plan written without any kit still reads.
 * Phases are headings `## Phase N …` (`###`, `####` too); a phase is done when a line under it starts
 * `**Status:** done`; items are `- [ ]` / `- [x]` lines under a phase.
 */
export function readPlan(text: string): PlanDoc {
  const doc: PlanDoc = { title: '', phases: [], banner: null, open_questions: 0, review: [], work_ahead: null, done_when: null };
  let phase: PlanPhase | null = null;
  let phaseLevel = 0;
  let section = '';
  const lines = text.split(/\r?\n/);
  const fenced = fenceMask(lines);
  lines.forEach((line, i) => {
    if (fenced[i]) return;
    const n = i + 1;
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const level = h[1].length;
      const ph = /^Phase\s+(\d+[a-z]?)\b[\s:—–-]*(.*)$/i.exec(h[2]);
      if (level === 1 && !doc.title) doc.title = h[2].replace(/^Plan:\s*/i, '').trim();
      if (ph && level >= 2 && level <= 4) {
        phase = { num: ph[1].toLowerCase(), title: ph[2].trim(), line: n, done: false, status: null, items: [] };
        phaseLevel = level;
        doc.phases.push(phase);
        section = 'phase';
        return;
      }
      if (phase && level > phaseLevel) return; // a subsection inside a phase
      phase = null;
      section = level === 2 ? h[2].trim().toLowerCase() : section;
      return;
    }
    // A banner starts its line (`> **RESUME WORK HERE:** …`, `**RESUME WORK HERE**`, `🔶 RESUME WORK HERE`); the
    // phrase inside a sentence or in backticks is only a mention.
    if (/^\s*(?:>\s*)?(?:[*_]{1,2}\s*)?(?:[^\w\s`*>]{1,4}\s*)?RESUME WORK HERE\b/.test(line)) {
      const after = /RESUME WORK HERE[*:\s]*(.*)$/.exec(line)?.[1]?.replace(/\*+/g, '').trim() || null;
      doc.banner = { line: n, phase: phase?.num ?? null, item: after };
      return;
    }
    if (phase) {
      // Only interpret the explicit metadata line. Narrative text in old plans stays opaque.
      const deps = /^\s{0,3}\*\*Depends on:\*\*\s*(.*?)(?:\s+·\s+\*\*Owner:\*\*\s*(.*))?$/i.exec(line);
      if (deps) {
        const raw = deps[1].trim().toLowerCase();
        if (phase.dependsOn || !/^(?:none|\d+[a-z]?(?:\s*,\s*\d+[a-z]?)*)$/.test(raw))
          phase.dependencyError = 'expected one Depends on line with None or comma-separated phase numbers';
        phase.dependsOn = raw === 'none' ? [] : [...new Set(raw.split(/\s*,\s*/))];
        if (deps[2]) phase.owner = deps[2].trim();
      }
      const owner = /^\s{0,3}\*\*Owner:\*\*\s*(.+)$/i.exec(line);
      if (owner) phase.owner = owner[1].trim();
      const status = /^\s{0,3}\*\*Status:?\*\*:?\s*(.*)$/i.exec(line);
      if (status) {
        if (phase.status !== null) phase.warning = 'multiple Status lines, reconcile before closing';
        else {
          phase.status = status[1].trim();
          phase.done = readState(phase.status).state === 'done';
        }
      }
      const it = /^\s{0,3}[-*]\s+\[( |x|X)\]\s+(.*)$/.exec(line);
      if (it) phase.items.push({ text: itemName(it[2]), done: it[1] !== ' ', line: n });
      return;
    }
    if (section === 'open questions' && /\*\*Answer:\*\*\s*_?\(open\)_?/i.test(line)) doc.open_questions++;
    if (section === 'review') {
      const r = /^\s*[-*]\s+\[ \]\s+\*\*\d+\s*·\s*([a-z]+)\*\*\s*[—–-]?\s*(.*)$/i.exec(line);
      if (r) doc.review.push({ kind: r[1].toLowerCase(), text: r[2].trim(), holds: null });
      const holds = /Holds:\s*(.+?)\s*$/.exec(line);
      if (holds && doc.review.length) doc.review[doc.review.length - 1].holds = holds[1];
    }
    if (section === 'work ahead' && !doc.work_ahead) {
      const w = /^\s*1[.)]\s+(.*)$/.exec(line);
      if (w) doc.work_ahead = w[1].trim();
    }
    if (section === 'goal') {
      const d = /^\*\*Done when:\*\*\s*(.*)$/.exec(line.trim());
      if (d) doc.done_when = d[1].trim();
    }
  });
  const seen = new Map<string, PlanPhase>();
  for (const ph of doc.phases) {
    const duplicate = seen.get(ph.num);
    if (duplicate) duplicate.warning = ph.warning = 'duplicate phase number, reconcile before closing';
    seen.set(ph.num, ph);
    if (ph.done && ph.items.some(i => !i.done)) ph.warning ??= 'marked done with open checklist items';
    if (!ph.done && ph.items.length && ph.items.every(i => i.done)) ph.warning ??= 'every item is ticked, but the phase is not marked done';
  }
  const visiting = new Set<string>(), visited = new Set<string>();
  function visit(ph: PlanPhase) {
    if (visiting.has(ph.num)) {
      ph.dependencyError = 'cyclic phase dependency';
      return;
    }
    if (visited.has(ph.num)) return;
    visiting.add(ph.num);
    for (const num of ph.dependsOn ?? []) {
      const parent = seen.get(num);
      if (parent) visit(parent);
      if (!parent || parent.dependencyError || parent.warning?.startsWith('duplicate'))
        ph.dependencyError ??= 'unresolved dependency on phase ' + num;
    }
    visiting.delete(ph.num);
    visited.add(ph.num);
    if (ph.dependencyError) ph.warning ??= ph.dependencyError;
  }
  for (const ph of doc.phases) visit(ph);
  // The banner points at the item its text names, else at the first item after it in its phase.
  const b = doc.banner;
  const ph = b && doc.phases.find((p) => p.num === b.phase);
  if (b && ph) {
    const said = (b.item ?? '').toLowerCase();
    const named = said ? ph.items.find((it) => said.includes(it.text.toLowerCase())) : undefined;
    b.item = (named ?? ph.items.find((it) => it.line > b.line))?.text ?? b.item;
  }
  return doc;
}

/** A scope ref as `--within` and `meter` take it: `[<brain>/](plan|goal|epic):<ref>`. */
export interface ScopeRef {
  /** The brain named by a `<brain>/` prefix; else this brain's own name, or null in a hub (any brain). */
  brain: string | null;
  /** True when the ref named its brain with a prefix. */
  prefixed: boolean;
  kind: 'plan' | 'goal' | 'epic';
  ref: string;
}

export function parseScopeRef(scope: Brain, text: string): ScopeRef | null {
  const m = /^(?:([a-z0-9-]+)\/)?(plan|goal|epic):(.+)$/.exec(text);
  if (!m) return null;
  return { brain: m[1] ?? (scope.config.hub ? null : scope.config.name), prefixed: !!m[1], kind: m[2] as ScopeRef['kind'], ref: m[3] };
}

/** The `epic-NNN` tag an epic number names (`001`, `1`, `<scope>-001`), or null when the ref is not a number. */
export function epicTagFor(ref: string): string | null {
  const num = /^(?:([a-z0-9-]+)-)?(\d+)$/.exec(ref);
  return num ? `epic-${num[1] ? `${num[1]}-` : ''}${num[2].padStart(3, '0')}` : null;
}

/** A plan number as one key: `12`, `012` and `0012` are the same plan (a letter suffix is kept, lower case). */
export function normPlan(num: string): string {
  const m = /^0*(\d+)([a-z]?)$/i.exec(num.trim());
  return m ? `${m[1].padStart(3, '0')}${m[2].toLowerCase()}` : num.trim().toLowerCase();
}

/** A plan's handle for people: its tasks' plan_id, else its file's number. */
export function planHandle(planPath: string, planId: string | null): string {
  if (planId) return planId;
  return /\/(\d{3}[a-z]?)_[^/]*$/.exec(planPath)?.[1] ?? path.basename(planPath, '.md');
}

/** `<scope>-NNN`: the hub-style plan id tasks carry as `meta.plan_id` (`acme-004` is brain/plans/acme/004_*.md). */
export function scopedPlanId(ref: string): { scope: string; num: string } | null {
  const m = /^([a-z0-9][a-z0-9-]*?)-(\d{1,4}[a-z]?)$/i.exec(ref);
  return m ? { scope: m[1], num: normPlan(m[2]) } : null;
}

export function phaseId(title: string): string | undefined {
  return /\bphase\s+(\d+[a-z]?)\b/i.exec(title)?.[1].toLowerCase();
}

/** Expand one directory component at a time. Do not follow symlinks into other projects. */
export function planRoots(root: string): string[] {
  const configured = existsSync(path.join(root, 'brain', 'brain.yaml'))
    ? getSetting(readSettings(openBrain(root)), 'plan.roots') : undefined;
  const patterns = Array.isArray(configured) && configured.length ? configured : ['brain/plans'];
  let result: string[] = [];
  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || path.isAbsolute(pattern) || pattern.split('/').includes('..')) continue;
    let dirs = [''];
    for (const part of pattern.split('/').filter(p => p && p !== '.')) {
      dirs = dirs.flatMap(dir => {
        try {
          return readdirSync(path.join(root, dir), { withFileTypes: true })
            .filter(e => e.isDirectory() && (e.name === part || part === '*'))
            .map(e => path.posix.join(dir, e.name));
        } catch { return []; }
      });
    }
    result.push(...dirs);
  }
  return [...new Set(result)];
}

export function planFiles(root: string): string[] {
  const out = new Set<string>();
  function walk(dir: string) {
    const entries = readdirSync(path.join(root, dir), { withFileTypes: true });
    for (const e of entries) {
      const file = path.posix.join(dir, e.name);
      if (e.isDirectory()) walk(file);
      else if (e.isFile() && /^\d{3,4}[a-z]?_.*\.md$/i.test(e.name)) out.add(file);
    }
  }
  for (const dir of planRoots(root)) walk(dir);
  return [...out].sort();
}

/** A numbered directory belongs to the plan and contributes no scope. */
export function planRefId(file: string, root?: string): string {
  const config = root && existsSync(path.join(root, 'brain', 'brain.yaml'))
    ? getSetting(readSettings(openBrain(root)), 'plan.roots') : undefined;
  const patterns: string[] = Array.isArray(config) ? config.filter(x => typeof x === 'string') : [];
  const parts = file.split('/');
  const number = normPlan(planHandle(file, null));
  const prefix = patterns.map(p => p.split('/').filter(Boolean))
    .filter(xs => xs.every((x, i) => x === '*' || x === parts[i]))
    .sort((a, b) => b.length - a.length)[0] ?? ['brain', 'plans'];
  const scope = parts.slice(prefix.length, -1).filter(x => !/^\d{3,4}[a-z]?_/i.test(x));
  if (prefix.includes('*')) scope.unshift(parts[prefix.lastIndexOf('*')]);
  return [...scope, number].join('-');
}

/** Paths outrank handles. Bare numbers consider every matching scope regardless of depth. */
export function planMatches(root: string, ref: string, files = planFiles(root)): string[] {
  const exact = files.filter(file => file === ref || path.join(root, file) === ref);
  if (exact.length) return exact;
  const scoped = scopedPlanId(ref);
  if (scoped) return files.filter(file => planRefId(file, root) === scoped.scope + '-' + scoped.num);
  if (/^\d+[a-z]?$/i.test(ref)) return files.filter(file => normPlan(planHandle(file, null)) === normPlan(ref));
  return files.filter(file => file === 'brain/plans/' + ref);
}

/** Dependency readiness only. Claims, owner holds and overlapping files still constrain dispatch. */
export function dependenciesMet(doc: PlanDoc, phase: PlanPhase): boolean {
  return !phase.dependencyError && (phase.dependsOn ?? []).every(num =>
    doc.phases.some(p => p.num === num && p.done && !p.warning));
}

export function readyPhases(doc: PlanDoc): PlanPhase[] {
  const ready = doc.phases.filter(p => !p.done && !['blocked', 'parked', 'waiting', 'dropped'].includes(readState(p.status).state)
    && !p.warning?.startsWith('duplicate') && dependenciesMet(doc, p));
  // Undeclared dependencies never authorize a parallel wave. Retain legacy banner order.
  const first = ready.find(p => p.num === doc.banner?.phase) ?? ready[0];
  if (!first) return [];
  return first.dependsOn ? [first, ...ready.filter(p => p !== first && p.dependsOn)] : [first];
}
