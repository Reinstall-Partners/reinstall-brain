// `next`: one answer to "what should I work on now?", with its reasons. It reads three things the
// order alone does not: recent git activity (the thread you were on), plan files themselves (where a
// plan really stands), and deadlines. The same code runs on one brain or on a hub over its spokes; in a
// brain on its own it never looks up at a hub (a spoke does not know its hubs).
//
// What it picks (no judgment left for the skill but wording):
//   1. with words: the best match among open tasks and plans;
//   2. else the thread: the most recent commit that touched a task or a plan, when that work still has
//      an open next step and is not blocked;
//   3. else the order: candidates by the owner's ranking (pins, project, goal), and inside one rank by
//      what the work needs (WEIGHTS: a phase in progress, then cleanup, then a phase not started), with
//      a plan's open questions and review items weighing least (D17).

import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import type { Brain } from './brain.js';
import type { Db } from './sqlite.js';
import { orderBuckets, readPrioritiesFile } from './hub.js';

/** How much the state of a plan's work counts inside one rank of the owner's order (D17). Higher first. */
export const WEIGHTS = { continue: 30, cleanup: 20, start: 10, task: 10, questions: 0 } as const;
export type Group = keyof typeof WEIGHTS;

/** How far back recent activity reaches, and how near a due date has to be to be flagged (D8). */
export const RECENT_DAYS = 7;
export const DUE_SOON_DAYS = 3;
/** A phase with this many unticked items or fewer, ticked ones before them, and no recent work is cleanup. */
export const LOOSE_ITEMS = 2;

// ---- reading a plan file ----

export interface PlanItem { text: string; done: boolean; line: number }
export interface PlanPhase { num: string; title: string; line: number; done: boolean; items: PlanItem[] }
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
        phase = { num: ph[1].toLowerCase(), title: ph[2].trim(), line: n, done: false, items: [] };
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
      if (/^\*\*Status:\*\*\s*done\b/i.test(line.trim())) phase.done = true;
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

// ---- recent activity from git ----

export interface Activity {
  /** Unix seconds. */
  time: number;
  brain: string;
  kind: 'record' | 'plan';
  /** A record id, or a plan file's path from the repository root. */
  ref: string;
  subject: string;
}

/** The plan file a changed path belongs to: itself (`NNN_…md`), or the plan in a plan directory (`NNN_…/`). */
export function planOfPath(p: string): string | null {
  if (!/^brain\/plans\/.+\.md$/.test(p)) return null;
  const parts = p.split('/');
  const base = parts[parts.length - 1];
  if (/^\d{3}[a-z]?_/.test(base)) return p;
  for (let i = parts.length - 2; i >= 2; i--) {
    if (/^\d{3}[a-z]?_/.test(parts[i])) return [...parts.slice(0, i + 1), `${parts[i]}.md`].join('/');
  }
  return null;
}

/** Commits in the last `days` days in one repo, as touches on records and plans. */
export function gitActivity(root: string, brain: string, days = RECENT_DAYS): Activity[] {
  let out = '';
  try {
    out = execFileSync('git', ['log', `--since=${days} days ago`, '--name-only', '--no-renames', '--format=%x1e%ct%x1f%s'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return [];
  }
  const acts: Activity[] = [];
  for (const chunk of out.split('\x1e')) {
    if (!chunk.trim()) continue;
    const [head, ...files] = chunk.split('\n');
    const [ct, subject] = head.split('\x1f');
    const time = Number(ct);
    const seen = new Set<string>();
    for (const f of files.map((x) => x.trim()).filter(Boolean)) {
      const rec = /^brain\/records\/[^/]+\/([a-z0-9]+)-[^/]*\.md$/.exec(f);
      const plan = planOfPath(f);
      const a: Activity | null = rec ? { time, brain, kind: 'record', ref: rec[1], subject } : plan ? { time, brain, kind: 'plan', ref: plan, subject } : null;
      if (a && !seen.has(`${a.kind}:${a.ref}`)) {
        seen.add(`${a.kind}:${a.ref}`);
        acts.push(a);
      }
    }
  }
  return acts;
}

// ---- candidates ----

export interface PlanInfo {
  /** `<brain>:<plan path>`. */
  key: string;
  /** The plan's handle for people: its tasks' plan_id, else its file's number. */
  id: string;
  file: string;
  title: string;
  /** The first open phase, the item to resume at, and items ticked of all in that phase. */
  phase: string | null;
  phase_title: string | null;
  item: string | null;
  done: number;
  total: number;
  open_phases: number;
  open_questions: number;
  review: number;
}

export interface Candidate {
  kind: 'plan' | 'task';
  /** A task's key (`<brain>/<id>`), or a plan's (`<brain>/plan:<path>`). */
  key: string;
  title: string;
  group: Group;
  /** A short phrase: why this, now. */
  why: string;
  goal: string | null;
  goal_title: string | null;
  goal_rank: number | null;
  /** The record to open: the task, or for a plan its file. */
  file: string;
  /** The task to log progress on (a plan's current phase task), when there is one. */
  task: string | null;
  left_off: string | null;
  plan?: PlanInfo;
  /** Where the plan file and its tasks disagree; the plan wins for position. */
  differs: string[];
  blocked: boolean;
  /** Unix seconds of the latest commit that touched it, in the recent window. */
  last_activity: number | null;
  /** Who the task is assigned to, when someone is: work for a person, not an agent, may be theirs. */
  assignee: string | null;
}

export interface DeadlineFlag {
  key: string;
  title: string;
  type: string;
  due: string;
  overdue: boolean;
  file: string;
}

/** A loop's scope (D4): only work inside it is picked, and `done` says when nothing open is left in it. */
export interface Within {
  scope: string;
  open: number;
  done: boolean;
}

export interface NextResult {
  pick: Candidate | null;
  /** How the pick was made. */
  reason: 'match' | 'thread' | 'order' | 'none';
  confident: boolean;
  flag: DeadlineFlag | null;
  alternatives: Candidate[];
  within?: Within;
}

type Row = Record<string, unknown>;
const OPEN = ['active', 'blocked'];

function brainRoots(db: Db): Map<string, string> {
  return new Map(db.prepare('SELECT name, root FROM brains WHERE root IS NOT NULL ORDER BY ord').all().map((b) => [String(b.name), String(b.root)]));
}

/** Plan files under a brain's brain/plans/ (`NNN_…md`, at any depth), as paths from the repository root. */
export function planFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    const abs = path.join(root, rel);
    let entries: string[] = [];
    try { entries = readdirSync(abs); } catch { return; }
    for (const e of entries) {
      const r = `${rel}/${e}`;
      let st;
      try { st = statSync(path.join(root, r)); } catch { continue; }
      if (st.isDirectory()) walk(r);
      else if (/^\d{3}[a-z]?_.*\.md$/.test(e)) out.push(r);
    }
  };
  walk('brain/plans');
  return out;
}

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00`);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** A plan's handle for people: its tasks' plan_id, else its file's number. */
export function planHandle(planPath: string, planId: string | null): string {
  if (planId) return planId;
  return /\/(\d{3}[a-z]?)_[^/]*$/.exec(planPath)?.[1] ?? path.basename(planPath, '.md');
}

/**
 * Build every candidate: one per plan with open work (its tasks' plans, and plan files with no tasks),
 * one per open task outside any plan.
 */
export function candidates(scope: Brain, db: Db, opts: { activity?: Activity[] } = {}): Candidate[] {
  const roots = brainRoots(db);
  const activity = opts.activity ?? [];
  const goalTitle = new Map(db.prepare("SELECT key, title FROM items WHERE type = 'goal'").all().map((g) => [String(g.key), String(g.title)]));
  const goalRanks = readPrioritiesFile(scope).goals;
  const spokeGoals = new Map(db.prepare("SELECT key, ord FROM spoke_order WHERE kind = 'goal'").all().map((r) => [String(r.key), Number(r.ord)]));
  const rankOfGoal = (g: string | null) => (g && goalRanks.includes(g) ? goalRanks.indexOf(g) + 1 : g && spokeGoals.has(g) ? spokeGoals.get(g)! + 1 : null);
  const openStatus = new Map(db.prepare('SELECT key, status FROM items').all().map((r) => [String(r.key), String(r.status)]));
  const isBlocked = (r: Row) => r.status === 'blocked' || (JSON.parse(String(r.blocked_by ?? '[]')) as string[]).some((b) => OPEN.includes(openStatus.get(`${r.brain}/${b}`) ?? ''));
  const goalOf = (r: Row): string | null => (r.serves ? `${r.brain}/${r.serves}` : null);
  const lastFor = (brain: string, kind: Activity['kind'], ref: string) => activity.filter((a) => a.brain === brain && a.kind === kind && a.ref === ref).reduce<number | null>((m, a) => (m === null || a.time > m ? a.time : m), null);

  const tasks = db.prepare("SELECT * FROM items WHERE type = 'task'").all();
  const out: Candidate[] = [];

  // Plans: every plan an open task belongs to, plus plan files that have no tasks at all.
  const plans = new Map<string, { brain: string; path: string; tasks: Row[] }>();
  for (const t of tasks) {
    if (!t.plan) continue;
    const brain = String(t.plan_brain ?? t.brain);
    const k = `${brain}:${t.plan}`;
    if (!plans.has(k)) plans.set(k, { brain, path: String(t.plan), tasks: [] });
    plans.get(k)!.tasks.push(t);
  }
  for (const [brain, root] of roots) {
    for (const p of planFiles(root)) {
      const k = `${brain}:${p}`;
      if (!plans.has(k)) plans.set(k, { brain, path: p, tasks: [] });
    }
  }

  for (const [k, p] of plans) {
    const root = roots.get(p.brain);
    const file = root ? path.join(root, p.path) : null;
    const hasOpenTask = p.tasks.some((t) => OPEN.includes(String(t.status)));
    if (!file || !existsSync(file)) {
      if (hasOpenTask) for (const t of p.tasks.filter((x) => OPEN.includes(String(x.status)))) out.push(taskCandidate(t));
      continue;
    }
    const doc = readPlan(readFileSync(file, 'utf8'));
    if (!doc.phases.length && !hasOpenTask) continue; // not a phased plan, and nothing open points at it
    const phaseTask = (num: string) => p.tasks.find((t) => /\bphase\s+(\d+[a-z]?)\b/i.exec(String(t.title))?.[1].toLowerCase() === num);
    const differs: string[] = [];
    for (const ph of doc.phases) {
      const t = phaseTask(ph.num);
      const finished = ph.done || (ph.items.length > 0 && ph.items.every((i) => i.done));
      if (ph.done && t && OPEN.includes(String(t.status))) differs.push(`Phase ${ph.num} is marked done in the plan; its task ${t.id} is open`);
      if (!finished && t && String(t.status) === 'done') differs.push(`Phase ${ph.num} has open items; its task ${t.id} is done`);
      if (!finished && !t && p.tasks.length) differs.push(`Phase ${ph.num} is open in the plan and has no task`);
      if (!ph.done && ph.items.length > 0 && ph.items.every((i) => i.done)) differs.push(`Phase ${ph.num}: every item is ticked, but the phase is not marked done`);
    }
    if (!p.tasks.length && doc.phases.some((ph) => !ph.done)) differs.push('the plan has open phases and no tasks');

    const openPhases = doc.phases.filter((ph) => !ph.done && !(ph.items.length > 0 && ph.items.every((i) => i.done)));
    // The plan's own banner wins: an open phase it sits in is where the work resumes, even past an earlier open one.
    const first = openPhases.find((ph) => doc.banner && ph.num === doc.banner.phase) ?? openPhases[0] ?? null;
    const anyTask = p.tasks[0] ?? null;
    const t = first ? phaseTask(first.num) ?? null : null;
    const last = Math.max(lastFor(p.brain, 'plan', p.path) ?? 0, ...p.tasks.map((x) => lastFor(String(x.brain), 'record', String(x.id)) ?? 0));
    const recent = last > 0;
    const handle = planHandle(p.path, anyTask?.plan_id ? String(anyTask.plan_id) : null);
    const goal = t ? goalOf(t) : anyTask ? goalOf(anyTask) : null;

    if (!first && !doc.phases.length && hasOpenTask) {
      // A plan file with no phases: its open tasks stand on their own.
      for (const x of p.tasks.filter((y) => OPEN.includes(String(y.status)))) out.push(taskCandidate(x));
      continue;
    }
    if (!first && !doc.open_questions && !doc.review.length && !differs.length) continue; // finished

    let group: Group;
    let item: string | null = null;
    let why = '';
    const blockedBy = (it: PlanItem) => doc.review.some((r) => r.kind === 'critical' && r.holds && (r.holds.toLowerCase().includes(it.text.toLowerCase()) || new RegExp(`\\bphase\\s+${first?.num}\\b`, 'i').test(r.holds)));
    let blocked = !!t && isBlocked(t);
    if (first) {
      const ticked = first.items.filter((i) => i.done).length;
      const open = first.items.filter((i) => !i.done);
      const bannerHere = doc.banner && doc.banner.phase === first.num;
      const laterProgress = openPhases.slice(1).some((ph) => ph.items.some((i) => i.done));
      const atBanner = bannerHere && doc.banner!.item ? open.find((i) => i.text === doc.banner!.item || doc.banner!.item!.includes(i.text)) : undefined;
      const free = open.filter((i) => !blockedBy(i));
      if (open.length && !free.length) blocked = true;
      item = (atBanner && !blockedBy(atBanner) ? atBanner : free[0] ?? open[0])?.text ?? null;
      const loose = ticked > 0 && open.length > 0 && open.length <= LOOSE_ITEMS && !bannerHere && !recent;
      if (loose || laterProgress) { group = 'cleanup'; why = laterProgress ? 'items left behind in an earlier phase' : `${open.length} loose item(s) left in a phase`; }
      else if ((ticked > 0 && open.length > 0) || bannerHere || recent) { group = 'continue'; why = bannerHere ? 'the plan says to resume here' : recent ? 'recent work on this plan' : 'a phase in progress'; }
      else if (differs.length) { group = 'cleanup'; why = 'the plan and its tasks disagree'; }
      else { group = 'start'; why = 'the next phase'; }
    } else if (differs.length) {
      group = 'cleanup';
      why = 'the plan and its tasks disagree';
    } else {
      group = 'questions';
      why = `${doc.open_questions} open question(s), ${doc.review.length} review item(s) left`;
    }
    const total = first?.items.length ?? 0;
    out.push({
      kind: 'plan',
      key: `${p.brain}/plan:${p.path}`,
      title: first ? `Plan ${handle} Phase ${first.num}${first.title ? `: ${first.title}` : ''}` : `Plan ${handle}: ${doc.title}`,
      group, why, goal, goal_title: goal ? goalTitle.get(goal) ?? null : null, goal_rank: rankOfGoal(goal),
      file, task: t ? String(t.key) : null, left_off: t?.left_off ? String(t.left_off) : null,
      plan: {
        key: k, id: handle, file, title: doc.title, phase: first?.num ?? null, phase_title: first?.title || null, item,
        done: first?.items.filter((i) => i.done).length ?? 0, total, open_phases: openPhases.length,
        open_questions: doc.open_questions, review: doc.review.length,
      },
      differs, blocked, last_activity: last || null, assignee: t?.assignee ? String(t.assignee) : null,
    });
  }

  // Tasks outside any plan.
  for (const t of tasks) if (!t.plan && OPEN.includes(String(t.status))) out.push(taskCandidate(t));
  return out;

  function taskCandidate(t: Row): Candidate {
    const goal = goalOf(t);
    const last = lastFor(String(t.brain), 'record', String(t.id));
    return {
      kind: 'task', key: String(t.key), title: String(t.title), group: 'task',
      why: t.left_off ? 'you left off here' : last ? 'recent work on this task' : 'next in your order',
      goal, goal_title: goal ? goalTitle.get(goal) ?? null : null, goal_rank: rankOfGoal(goal),
      file: String(t.file), task: String(t.key), left_off: t.left_off ? String(t.left_off) : null,
      differs: [], blocked: isBlocked(t), last_activity: last, assignee: t.assignee ? String(t.assignee) : null,
    };
  }
}

/** Candidates in the owner's order (pins, project, goal), and inside one rank by WEIGHTS; questions-only plans last. */
export function rankCandidates(scope: Brain, db: Db, list: Candidate[]): Candidate[] {
  const buckets = orderBuckets(scope, db);
  const LAST = [Number.MAX_SAFE_INTEGER];
  const planTasks = new Map<string, string[]>();
  for (const r of db.prepare("SELECT key, brain, plan, plan_brain FROM items WHERE type = 'task' AND status IN ('active','blocked') AND plan IS NOT NULL").all()) {
    const k = `${r.plan_brain ?? r.brain}/plan:${r.plan}`;
    if (!planTasks.has(k)) planTasks.set(k, []);
    planTasks.get(k)!.push(String(r.key));
  }
  const bucketOf = (c: Candidate): number[] => {
    const keys = c.kind === 'plan' ? (c.task ? [c.task] : planTasks.get(c.key) ?? []) : [c.key];
    const bs = keys.map((k) => buckets.get(k)).filter(Boolean) as number[][];
    return bs.sort(cmp)[0] ?? LAST;
  };
  const order = new Map(list.map((c, i) => [c.key, i]));
  const keyed = list.map((c) => ({ c, k: [c.group === 'questions' ? 1 : 0, c.blocked ? 1 : 0, ...bucketOf(c), -WEIGHTS[c.group], order.get(c.key)!] }));
  keyed.sort((a, b) => cmp(a.k, b.k));
  return keyed.map((x) => x.c);
}

function cmp(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? -Infinity;
    const y = b[i] ?? -Infinity;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** Words against titles: every word that appears counts, a whole-title phrase counts more. */
function matchScore(c: Candidate, words: string[]): number {
  const hay = `${c.title} ${c.plan?.title ?? ''} ${c.plan?.item ?? ''} ${c.key}`.toLowerCase();
  const hits = words.filter((w) => hay.includes(w)).length;
  return hits === 0 ? 0 : hits + (hay.includes(words.join(' ')) ? words.length : 0);
}

/** The nearest open task or goal that is overdue or due within DUE_SOON_DAYS, other than the pick. An overdue one is shown once a day. */
function deadline(scope: Brain, db: Db, pick: Candidate | null, record: boolean): DeadlineFlag | null {
  const day = today();
  const soon = addDays(day, DUE_SOON_DAYS);
  const rows = db.prepare("SELECT key, title, type, due, file, plan, plan_brain, brain FROM items WHERE type IN ('task','goal') AND status IN ('active','blocked') AND due IS NOT NULL AND due <= ? ORDER BY due").all(soon);
  const stateFile = path.join(scope.dir, '.local', 'next-shown.json');
  let shown: { day: string; keys: string[] } = { day, keys: [] };
  try {
    const s = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (s.day === day) shown = s;
  } catch { /* none yet */ }
  for (const r of rows) {
    const key = String(r.key);
    const due = String(r.due).slice(0, 10);
    const inPick = pick && (pick.key === key || pick.task === key || (r.plan && pick.key === `${r.plan_brain ?? r.brain}/plan:${r.plan}`));
    if (inPick) continue;
    const overdue = due < day;
    if (overdue && shown.keys.includes(key)) continue;
    if (overdue && record) {
      shown.keys.push(key);
      mkdirSync(path.dirname(stateFile), { recursive: true });
      writeFileSync(stateFile, JSON.stringify(shown));
    }
    return { key, title: String(r.title), type: String(r.type), due, overdue, file: String(r.file) };
  }
  return null;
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

/**
 * What to work on now. `words` narrows to the best match; `alternatives` returns that many more,
 * in order. `record: false` leaves the shown-today state for overdue flags alone.
 */
/**
 * Does a candidate fall inside a loop's scope? `plan:<id or path>` (a hub may prefix `<brain>/`), `goal:<id>`
 * (`<brain>/<id>` in a hub), or `pins` (the owner's pinned work).
 */
export function inScope(scope: Brain, db: Db, within: string): (c: Candidate) => boolean {
  if (within === 'pins') {
    const pinned = new Set([...orderBuckets(scope, db)].filter(([, b]) => b[0] === -1).map(([k]) => k));
    return (c) => pinned.has(c.key) || (!!c.task && pinned.has(c.task));
  }
  const m = parseScopeRef(scope, within);
  if (!m) throw new Error(`--within takes plan:<id or path>, goal:<id>, epic:<number or id> or pins, not "${within}"`);
  const brain = m.brain;
  if (m.kind === 'epic') return epicScope(db, brain, m.ref);
  if (m.kind === 'plan') {
    const ref = m.ref;
    return (c) => c.kind === 'plan' && !!c.plan && (c.plan.id === ref || c.plan.key.endsWith(`:${ref}`) || c.plan.key.split(':')[1]?.includes(ref)) && (!brain || c.key.startsWith(`${brain}/`));
  }
  const goal = brain ? `${brain}/${m.ref}` : m.ref;
  return (c) => !!c.goal && (c.goal === goal || c.goal.endsWith(`/${goal}`));
}

/**
 * `epic:<ref>`: the open tasks tagged `epic-NNN` (the tag every slice's task carries, /epic), and the plans
 * those tasks belong to. `<ref>` is the epic's number (`001`, `1`, `<scope>-001`) or its record id, whose
 * own `epic-NNN` tag names it. A plan is in scope when any of its open tasks is tagged; `next` still names
 * the plan's next open phase, as it does for pins.
 */
function epicScope(db: Db, brain: string | null, ref: string): (c: Candidate) => boolean {
  const inBrain = (k: string) => !brain || k.startsWith(`${brain}/`);
  const tagsOf = (r: Row) => JSON.parse(String(r.tags ?? '[]')) as string[];
  let tag = epicTagFor(ref);
  if (!tag) {
    const rec = db.prepare("SELECT key, tags FROM items WHERE type = 'epic' AND (id = ? OR key = ?)").all(ref, ref).filter((r) => inBrain(String(r.key)))[0];
    if (!rec) throw new Error(`--within epic:${ref}: no epic record with that id${brain ? ` in ${brain}` : ''}`);
    tag = tagsOf(rec).find((t) => /^epic-.+/.test(t)) ?? null;
    if (!tag) throw new Error(`--within epic:${ref}: that epic carries no epic-NNN tag`);
  }
  const keys = new Set<string>();
  for (const r of db.prepare("SELECT key, brain, plan, plan_brain, tags FROM items WHERE type = 'task' AND status IN ('active','blocked')").all()) {
    if (!inBrain(String(r.key)) || !tagsOf(r).includes(tag)) continue;
    keys.add(String(r.key));
    if (r.plan) keys.add(`${r.plan_brain ?? r.brain}/plan:${r.plan}`);
  }
  return (c) => keys.has(c.key) || (!!c.task && keys.has(c.task));
}

export function next(scope: Brain, db: Db, opts: { words?: string[]; alternatives?: number; record?: boolean; days?: number; within?: string } = {}): NextResult {
  const roots = brainRoots(db);
  const activity = [...roots].flatMap(([name, root]) => gitActivity(root, name, opts.days ?? RECENT_DAYS)).sort((a, b) => b.time - a.time);
  const fits = opts.within ? inScope(scope, db, opts.within) : () => true;
  const all = candidates(scope, db, { activity }).filter(fits);
  const ranked = rankCandidates(scope, db, all);
  const words = (opts.words ?? []).map((w) => w.toLowerCase()).filter(Boolean);

  let pick: Candidate | null = null;
  let reason: NextResult['reason'] = 'none';
  if (words.length) {
    const best = ranked.map((c) => ({ c, s: matchScore(c, words) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s)[0];
    if (best) { pick = best.c; reason = 'match'; }
  } else {
    // The thread (D10): the most recent commit that touched a task or a plan. It wins unless finished or blocked.
    const planOfRecord = new Map(db.prepare("SELECT brain, id, plan, plan_brain FROM items WHERE type = 'task' AND plan IS NOT NULL").all().map((r) => [`${r.brain}/${r.id}`, `${r.plan_brain ?? r.brain}/plan:${r.plan}`]));
    const isTask = new Set(db.prepare("SELECT key FROM items WHERE type = 'task'").all().map((r) => String(r.key)));
    for (const a of activity) {
      const key = a.kind === 'plan' ? `${a.brain}/plan:${a.ref}` : planOfRecord.get(`${a.brain}/${a.ref}`) ?? `${a.brain}/${a.ref}`;
      if (a.kind === 'record' && !isTask.has(`${a.brain}/${a.ref}`)) continue; // a note, a decision: not work
      const c = all.find((x) => x.key === key);
      if (c && c.group !== 'questions' && !c.blocked) { pick = c; reason = 'thread'; }
      break; // only the latest thread counts: finished or blocked, the order decides
    }
    if (pick) pick = { ...pick, why: pick.left_off ? 'picking up where you left off' : `picking up where you left off (${ago(pick.last_activity)})` };
    if (!pick) {
      pick = ranked.find((c) => !c.blocked) ?? null;
      if (pick) reason = 'order';
    }
  }
  const prio = readPrioritiesFile(scope);
  const spokeOrder = Number(db.prepare('SELECT count(*) AS n FROM spoke_order').get()?.n ?? 0);
  const confident = reason === 'match' || reason === 'thread' || (reason === 'order' && (prio.goals.length > 0 || prio.tasks.length > 0 || spokeOrder > 0));
  const alternatives = opts.alternatives ? ranked.filter((c) => c.key !== pick?.key && !c.blocked).slice(0, opts.alternatives) : [];
  const open = all.filter((c) => c.group !== 'questions').length;
  const within = opts.within ? { scope: opts.within, open, done: open === 0 } : undefined;
  return { pick, reason, confident: within ? true : confident, flag: deadline(scope, db, pick, opts.record !== false), alternatives, ...(within ? { within } : {}) };
}

function ago(t: number | null): string {
  if (!t) return 'recently';
  const days = Math.floor((Date.now() / 1000 - t) / 86400);
  return days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`;
}
