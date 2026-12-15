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

import { existsSync, realpathSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { readPlan, dependenciesMet, readyPhases, planFiles, planRefId, phaseId, planRoots, parseScopeRef, epicTagFor, readState, planHeaderStatus, PLAN_CLOSED, type PlanItem } from './plans.js';
import { activity as sessionActivity, readEvents, progressLog, sessionId } from './progress.js';
import { resolveMeterRef } from './meter.js';
export * from './plans.js';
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
export function planOfPath(p: string, roots = ['brain/plans']): string | null {
  const prefix = roots.find(root => p.startsWith(root + '/'));
  if (!prefix || !p.endsWith('.md')) return null;
  const parts = p.split('/');
  const base = parts[parts.length - 1];
  if (/^\d{3}[a-z]?_/.test(base)) return p;
  for (let i = parts.length - 2; i >= prefix.split('/').length; i--) {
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
  const dirs = planRoots(root);
  for (const chunk of out.split('\x1e')) {
    if (!chunk.trim()) continue;
    const [head, ...files] = chunk.split('\n');
    const [ct, subject] = head.split('\x1f');
    const time = Number(ct);
    const seen = new Set<string>();
    for (const f of files.map((x) => x.trim()).filter(Boolean)) {
      const rec = /^brain\/records\/[^/]+\/([a-z0-9]+)-[^/]*\.md$/.exec(f);
      const plan = planOfPath(f, dirs);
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
  /** Local hint only. Resolve through the host before surfacing a link. */
  thread?: string;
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
  hold?: { state: 'blocked' | 'waiting'; reason: string };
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
  reason: 'match' | 'session' | 'thread' | 'order' | 'none';
  state: 'missing' | 'ambiguous' | 'blocked' | 'waiting' | 'complete' | 'actionable';
  message?: string;
  explanation?: string[];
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

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00`);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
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
    const text = readFileSync(file, 'utf8');
    if (PLAN_CLOSED.test(planHeaderStatus(text) ?? '')) continue;
    const doc = readPlan(text);
    if (!doc.phases.length && !hasOpenTask) continue; // not a phased plan, and nothing open points at it
    const phaseTask = (num: string) => p.tasks.find((t) => phaseId(String(t.title)) === num);
    const differs: string[] = [];
    for (const ph of doc.phases) {
      const t = phaseTask(ph.num);
      const finished = ph.done || (ph.items.length > 0 && ph.items.every((i) => i.done));
      if (ph.done && t && OPEN.includes(String(t.status))) differs.push(`Phase ${ph.num} is marked done in the plan; its task ${t.id} is open`);
      if (!finished && t && String(t.status) === 'done') differs.push(`Phase ${ph.num} has open items; its task ${t.id} is done`);
      if (!finished && !t && p.tasks.length) differs.push(`Phase ${ph.num} is open in the plan and has no task`);
      if (ph.warning) differs.push(`Phase ${ph.num}: ${ph.warning}`);
    }
    if (!p.tasks.length && doc.phases.some((ph) => !ph.done)) differs.push('the plan has open phases and no tasks');

    const openPhases = doc.phases.filter((ph) => !ph.done && readState(ph.status).state !== 'dropped');
    // The plan's own banner wins: an open phase it sits in is where the work resumes, even past an earlier open one.
    const first = doc.phases.some(ph => ph.dependsOn)
      ? readyPhases(doc)[0] ?? openPhases.find(ph => ph.warning || !ph.dependsOn?.length) ?? openPhases[0] ?? null
      : openPhases.find((ph) => doc.banner && ph.num === doc.banner.phase) ?? openPhases[0] ?? null;
    const anyTask = p.tasks[0] ?? null;
    const t = first ? phaseTask(first.num) ?? null : null;
    const last = Math.max(lastFor(p.brain, 'plan', p.path) ?? 0, ...p.tasks.map((x) => lastFor(String(x.brain), 'record', String(x.id)) ?? 0));
    const recent = last > 0;
    const handle = planRefId(p.path, root);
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
    const state = readState(first?.status).state;
    let hold: Candidate['hold'];
    if (state === 'waiting' || state === 'parked') hold = { state: 'waiting', reason: first!.status! };
    if (state === 'blocked') hold = { state: 'blocked', reason: first!.status! };
    if (first && !dependenciesMet(doc, first)) {
      hold = { state: 'blocked', reason: first.dependencyError ?? 'unmet phase dependencies: ' + first.dependsOn?.join(', ') };
      item = null;
    }
    if (first?.warning) {
      group = 'cleanup';
      why = 'reconcile phase status: ' + first.warning;
      item = null;
    }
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
      differs, blocked: blocked || !!hold, hold, last_activity: last || null, assignee: t?.assignee ? String(t.assignee) : null,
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

function shownToday(scope: Brain) {
  const day = today();
  const stateFile = path.join(scope.dir, '.local', 'next-shown.json');
  let shown: { day: string; keys: string[] } = { day, keys: [] };
  try {
    const s = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (s.day === day && Array.isArray(s.keys)) shown = s;
  } catch { /* none yet */ }
  return shown;
}

/** Only an actual presentation consumes the daily reminder. */
export function acknowledgeDeadline(scope: Brain, key: string): void {
  const shown = shownToday(scope);
  if (shown.keys.includes(key)) return;
  shown.keys.push(key);
  const stateFile = path.join(scope.dir, '.local', 'next-shown.json');
  mkdirSync(path.dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify(shown));
}

/** The nearest open task or goal that is overdue or due within DUE_SOON_DAYS, other than the pick. An overdue one is shown once a day. */
function deadline(scope: Brain, db: Db, pick: Candidate | null, record: boolean): DeadlineFlag | null {
  const day = today();
  const soon = addDays(day, DUE_SOON_DAYS);
  const rows = db.prepare("SELECT key, title, type, due, file, plan, plan_brain, brain FROM items WHERE type IN ('task','goal') AND status IN ('active','blocked') AND due IS NOT NULL AND due <= ? ORDER BY due").all(soon);
  const shown = shownToday(scope);
  for (const r of rows) {
    const key = String(r.key);
    const due = String(r.due).slice(0, 10);
    const inPick = pick && (pick.key === key || pick.task === key || (r.plan && pick.key === `${r.plan_brain ?? r.brain}/plan:${r.plan}`));
    if (inPick) continue;
    const overdue = due < day;
    if (overdue && shown.keys.includes(key)) continue;
    if (overdue && record) acknowledgeDeadline(scope, key);
    return { key, title: String(r.title), type: String(r.type), due, overdue, file: String(r.file) };
  }
  return null;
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
  if (m.kind === 'goal') {
    const goals = db.prepare("SELECT key, covers FROM items WHERE type = 'goal' AND (id = ? OR key = ?)").all(m.ref, m.ref)
      .filter(row => !m.brain || String(row.key).startsWith(m.brain + '/'));
    if (!goals.length) throw new Error(`no goal "${m.ref}"`);
    if (goals.length > 1) throw new Error(`${within} names ${goals.length} goals: ${goals.map(g => g.key).join(', ')}`);
    const covered = new Set<string>(JSON.parse(String(goals[0].covers ?? '[]')));
    return c => c.goal === goals[0].key || !!c.goal && covered.has(c.goal) || !!c.task && covered.has(c.task);
  }
  const target = resolveMeterRef(scope, within);
  const brain = target.brain.config.name;
  if (m.kind === 'plan') {
    const file = path.relative(target.brain.root, target.file).split(path.sep).join('/');
    const tasks = new Set(db.prepare("SELECT key FROM items WHERE type='task' AND coalesce(plan_brain, brain) = ? AND plan = ?")
      .all(brain, file).map(r => String(r.key)));
    return c => c.key === brain + '/plan:' + file || tasks.has(c.key);
  }
  const tagsOf = (r: Row) => JSON.parse(String(r.tags ?? '[]')) as string[];
  const rec = db.prepare("SELECT tags FROM items WHERE type = 'epic' AND brain = ? AND file = ?").get(brain, realpathSync.native(target.file));
  const tag = rec && tagsOf(rec).find(t => /^epic-.+/.test(t)) || epicTagFor(m.ref);
  if (!tag) throw new Error(`${within}: that epic carries no epic-NNN tag`);
  const keys = new Set<string>();
  for (const r of db.prepare("SELECT key, brain, plan, plan_brain, tags FROM items WHERE type = 'task' AND status IN ('active','blocked')").all()) {
    if (r.brain !== brain || !tagsOf(r).includes(tag)) continue;
    keys.add(String(r.key));
    if (r.plan) keys.add(`${r.plan_brain ?? r.brain}/plan:${r.plan}`);
  }
  return (c) => keys.has(c.key) || (!!c.task && keys.has(c.task));
}

export function next(scope: Brain, db: Db, opts: { words?: string[]; alternatives?: number; record?: boolean; days?: number; within?: string; session?: string; resume?: string; explain?: boolean } = {}): NextResult {
  const roots = brainRoots(db);
  const activity = [...roots].flatMap(([name, root]) => gitActivity(root, name, opts.days ?? RECENT_DAYS)).sort((a, b) => b.time - a.time);
  let fits: (candidate: Candidate) => boolean = () => true;
  if (opts.within) {
    try { fits = inScope(scope, db, opts.within); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/^(no |spoke |.* names [0-9]+ )/.test(message)) throw error;
      return { state: / names [0-9]+ /.test(message) ? 'ambiguous' : 'missing', message, pick: null,
        reason: 'none', confident: false, flag: null, alternatives: [], within: { scope: opts.within, open: 0, done: false } };
    }
  }
  const all = candidates(scope, db, { activity }).filter(fits);
  const current = opts.session ?? sessionId();
  const logs = [...roots.values()].map(root => readEvents(progressLog(path.join(root, 'brain'))));
  const claims = logs.flatMap(events => sessionActivity(events).claims)
    .map(claim => ({ ...claim, file: existsSync(claim.file) ? realpathSync.native(claim.file) : claim.file }))
    .sort((a, b) => b.since.localeCompare(a.since));
  const taskFiles = new Map(db.prepare("SELECT key, file FROM items WHERE type = 'task'").all().map(r => [String(r.key), String(r.file)]));
  const owned = new Map<string, string>();
  for (const c of all) {
    if (c.blocked) c.hold ??= { state: 'blocked', reason: 'blocked by task status, dependency or review hold' };
    if (c.assignee && !/^(agent|codex|claude)$/i.test(c.assignee)) c.hold ??= { state: 'waiting', reason: 'assigned to ' + c.assignee };
    for (const claim of claims) {
      const taskMatch = c.task && taskFiles.get(c.task) === claim.file;
      if (!taskMatch && c.file !== claim.file) continue;
      if (!taskMatch && c.plan?.phase && claim.phase && claim.phase !== c.plan.phase) continue;
      if (!taskMatch && c.plan?.phase && /^\d+[a-z]?(?:\/|$)/i.test(claim.item) && claim.item.split('/')[0] !== c.plan.phase) continue;
      if (claim.session !== current) c.hold ??= { state: 'waiting', reason: 'claimed by session ' + claim.session.slice(0, 8) };
      else if (claim.word && /^(waiting|parked|blocked)/.test(claim.word)) c.hold ??= { state: claim.word === 'blocked' ? 'blocked' : 'waiting', reason: claim.word };
      else if (!owned.has(c.key)) owned.set(c.key, claim.since);
    }
    c.blocked = !!c.hold;
  }
  const ranked = rankCandidates(scope, db, all);
  const words = (opts.words ?? []).map((w) => w.toLowerCase()).filter(Boolean);

  const ready = ranked.filter(c => !c.blocked);
  const explicit = opts.resume && ready.find(c => c.key === opts.resume || c.task === opts.resume);
  const active = ready.filter(c => owned.has(c.key)).sort((a,b) => owned.get(b.key)!.localeCompare(owned.get(a.key)!))[0];
  let held: Candidate | undefined;
  let pick: Candidate | null = null;
  let reason: NextResult['reason'] = 'none';
  if (words.length) {
    const best = ranked.map((c) => ({ c, s: matchScore(c, words) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s)[0];
    if (best?.c.blocked) held = best.c;
    else if (best) { pick = best.c; reason = 'match'; }
  } else if (explicit || active) {
    pick = { ...(explicit || active), why: 'resume work in this session' };
    reason = 'session';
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
      pick = ready[0] ?? null;
      if (!pick) held = ranked[0];
      if (pick) reason = 'order';
    }
  }
  if (pick && process.env.T3CODE_THREAD_ID) {
    const selected = pick;
    const last = logs.flatMap(events => events.filter(e => e.ev === 'claim' && e.file === selected.file &&
      (!selected.plan?.phase || (e.phase ?? e.item?.split('/')[0]) === selected.plan.phase)))
      .sort((a,b) => b.t.localeCompare(a.t))[0];
    if (last?.thread && last.thread !== process.env.T3CODE_THREAD_ID) pick = { ...pick, thread: last.thread };
  }
  const prio = readPrioritiesFile(scope);
  const spokeOrder = Number(db.prepare('SELECT count(*) AS n FROM spoke_order').get()?.n ?? 0);
  const confident = reason === 'session' || reason === 'match' || reason === 'thread' || (reason === 'order' && (prio.goals.length > 0 || prio.tasks.length > 0 || spokeOrder > 0));
  const alternatives = opts.alternatives ? ranked.filter((c) => c.key !== pick?.key && !c.blocked).slice(0, opts.alternatives) : [];
  const open = all.length;
  const within = opts.within ? { scope: opts.within, open, done: open === 0 } : undefined;
  const state = pick ? 'actionable' : held?.hold?.state ?? (words.length ? 'missing' : 'complete');
  const message = held ? held.title + ': ' + held.hold!.reason : undefined;
  const explanation = opts.explain ? [
    pick ? `${reason}: ${pick.why}` : message ?? state,
    ...ranked.map((c,i) => `${i+1}. ${c.key} — ${c.hold ? 'excluded: ' + c.hold.reason : 'goal rank ' + (c.goal_rank ?? 'unranked') + ', ' + c.group + ' weight ' + WEIGHTS[c.group]}`),
  ] : undefined;
  return { pick, reason, state, message, explanation, confident: !!pick && (!!within || confident),
    flag: deadline(scope, db, pick, opts.record === true), alternatives, ...(within ? { within } : {}) };
}

function ago(t: number | null): string {
  if (!t) return 'recently';
  const days = Math.floor((Date.now() / 1000 - t) / 86400);
  return days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`;
}
