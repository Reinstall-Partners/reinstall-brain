import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { packageRoot } from './wire.js';
import path from 'node:path';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import type { Brain } from './brain.js';
import {
  activity,
  elapsedText,
  formatRunner,
  isPassiveWord,
  normalizeItem,
  normalizeWorkRef,
  parseRunner,
  progressLog,
  readEvents,
  workIdentityKey,
} from './progress.js';
import { jobsFrom } from './jobs.js';
import { brainsFor, meterHours } from './meter.js';
import { listRecords, openFresh, type Opened } from './ops.js';
import { isBun, openDb } from './sqlite.js';
import { atomicWrite } from './write.js';
import { lintBrain } from './indexer.js';
import { feedback } from './continuation.js';
import { readSettings, getSetting } from './settings.js';
import { meterOverview, overviewJson, type MeterRow } from './meter-hub.js';
import { goals as hubGoals, indexHub, lastPace, openHubDb } from './hub.js';
import { readRecordFile } from './record.js';
import { bar, percentText, truncateWords } from './meter-render.js';

const AGED_CLAIM_MIN = 120;
const WORKER_UNCERTAIN_MS = 30 * 60_000;
const load = createRequire(import.meta.url);

const realOr = (p: string) => {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};

export interface WorkerReservation {
  id: string;
  provider?: string;
  model?: string;
  effort?: string;
  pool?: string;
  account?: string;
  adapter?: string;
  role?: string;
  work?: string;
  brain?: string;
  ref?: string;
  item?: string;
  owner?: string;
  state?: string;
  reserved?: number;
  started?: number;
  updated?: number;
  handle?: string;
}

export type AssignmentCategory = 'active' | 'waiting' | 'stale' | 'unknown';

export interface AssignmentJob {
  id: string;
  name: string;
  state: string;
  elapsed_min: number;
}

export interface LiveAssignment {
  key: string;
  project: string;
  /** Plan, epic or task destination (never a chat thread). */
  destination: string | null;
  file: string | null;
  phase: string | null;
  provider: string | null;
  model: string | null;
  /** Formatted provider/model (`codex/gpt-5`, `codex`, `job`, or `unknown`). */
  runner: string;
  elapsed_min: number;
  elapsed: string;
  state: string;
  category: AssignmentCategory;
  counts_toward_capacity: boolean;
  sources: ('reservation' | 'claim' | 'job')[];
  reservation_id?: string;
  session?: string;
  agents: number;
  jobs: AssignmentJob[];
}

function readWorkerReservations(now = Date.now()): WorkerReservation[] {
  const dir = path.join(
    process.env.REINSTALL_BRAIN_CONFIG_DIR || path.join(os.homedir(), '.config', 'reinstall-brain'),
    'workers',
  );
  const file = path.join(dir, 'state.db');
  if (!existsSync(file)) return [];
  let db: { prepare: (sql: string) => { get: () => { data?: string } | undefined }; close: () => void } | null = null;
  try {
    db = isBun
      ? new (load('bun:sqlite').Database)(file, { readonly: true })
      : new (load('node:sqlite').DatabaseSync)(file, { readOnly: true });
    const row = db!.prepare('SELECT data FROM ledger WHERE id=1').get();
    if (!row?.data) return [];
    const parsed = JSON.parse(row.data) as { active?: WorkerReservation[] };
    const active = Array.isArray(parsed.active) ? parsed.active : [];
    return active.map((r) => ({
      ...r,
      state:
        typeof r.updated === 'number' && now - r.updated > WORKER_UNCERTAIN_MS
          ? 'uncertain'
          : r.state,
    }));
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore close errors */
    }
  }
}

function refProjectPrefix(ref?: string | null): string | null {
  const m = /^([^/]+)\/(?:plan|epic|task):/i.exec((ref ?? '').trim());
  return m ? m[1] : null;
}

function cleanDestination(ref?: string | null, project?: string | null, file?: string | null, root?: string | null): string | null {
  let s = (ref ?? '').trim();
  if (s) {
    if (project && project !== 'unknown') {
      const prefix = `${project.toLowerCase()}/`;
      if (s.toLowerCase().startsWith(prefix)) s = s.slice(prefix.length);
    }
    return s;
  }
  if (file && root) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    return rel && !rel.startsWith('..') ? rel : file;
  }
  return file?.trim() || null;
}

function relativeFile(file?: string | null, root?: string | null): string | null {
  if (!file) return null;
  if (!root) return file;
  const rel = path.relative(root, file).split(path.sep).join('/');
  return rel && !rel.startsWith('..') ? rel : file;
}

function workerTagMatches(worker: string | undefined, r: WorkerReservation): boolean {
  if (!worker) return false;
  const w = worker.trim().toLowerCase();
  if (w === r.id.toLowerCase()) return true;
  const full = [r.provider, r.model, r.effort].filter(Boolean).join('/').toLowerCase();
  const short = [r.provider, r.model].filter(Boolean).join('/').toLowerCase();
  return Boolean((full && w === full) || (short && w === short));
}

function activeCapacityUsed(assignments: LiveAssignment[]): number {
  const active = assignments.filter((a) => a.counts_toward_capacity);
  const reservedIds = new Set<string>();
  const claimSessions = new Map<string, number>();
  let anonymous = 0;
  for (const a of active) {
    if (a.reservation_id) {
      reservedIds.add(a.reservation_id);
    } else if (a.session) {
      claimSessions.set(a.session, Math.max(claimSessions.get(a.session) ?? 0, a.agents));
    } else {
      anonymous++;
    }
  }
  const sessionAgents = [...claimSessions.values()].reduce((sum, n) => sum + n, 0);
  return reservedIds.size + claimSessions.size + sessionAgents + anonymous;
}

export interface GoalDashboardRow {
  rank: number;
  key: string;
  title: string;
  open_tasks: number;
  due: string | null;
  overdue: boolean;
  pace_days: number | null;
  last_pace: string | null;
  plan?: { ref: string; percent_done: number | null; agent_hours_left: number; shares: { done: number; running: number } };
}

function matchGoalPlan(
  file: string,
  measure: string | null,
  docs: unknown,
  rows: MeterRow[],
): GoalDashboardRow['plan'] | undefined {
  const docList = Array.isArray(docs) ? docs.map(String) : typeof docs === 'string' ? [docs] : [];
  for (const d of docList) {
    const hit = rows.find((r) => r.file.endsWith(d) || r.file.endsWith('/' + d));
    if (hit) return { ref: hit.ref, percent_done: hit.percent_done, agent_hours_left: hit.agent_hours_left, shares: hit.shares };
  }
  const m = /\b(plan|epic)\s+([a-z0-9-]+)\b/i.exec(measure ?? '');
  if (m) {
    const want = `${m[1].toLowerCase()}:${m[2].toLowerCase()}`;
    const hit = rows.find((r) => r.ref.toLowerCase() === want || r.ref.toLowerCase().endsWith('/' + want));
    if (hit) return { ref: hit.ref, percent_done: hit.percent_done, agent_hours_left: hit.agent_hours_left, shares: hit.shares };
  }
  void file;
  return undefined;
}

function paceAgeDays(line: string | null, nowMs: number): number | null {
  const m = /^(\d{4}-\d{2}-\d{2})\b/.exec(line ?? '');
  if (!m) return null;
  const t = Date.parse(m[1] + 'T00:00:00Z');
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.floor((nowMs - t) / 86_400_000));
}

export function working(scope: Brain, now = Date.now()) {
  const brains = brainsFor(scope, null);
  const brainByName = new Map(brains.map((b) => [b.config.name.toLowerCase(), b]));
  const brainByRoot = new Map(brains.map((b) => [realOr(b.root), b]));

  const events = brains
    .flatMap((b) => readEvents(progressLog(b.dir)))
    .sort((a, b) => a.t.localeCompare(b.t));
  const unique = [...new Map(events.map((e) => [JSON.stringify(e), e])).values()];
  const current = activity(unique, now);
  const claims = activity(unique, 0).claims.map((c) => ({
    ...c,
    agents: current.agents.get(c.session) ?? 0,
    status: current.claims.some((x) => x.session === c.session && x.file === c.file && x.item === c.item)
      ? ('live' as const)
      : ('stale' as const),
    minutes: Math.max(0, Math.round((now - Date.parse(c.since)) / 60000)),
  }));
  const activeJobs = jobsFrom(unique, now).filter((j) => !j.ended_at);
  const jobs = activeJobs.map((j) => ({
    id: j.id,
    name: j.name,
    state: j.state,
    count: j.count,
    total: j.total,
    elapsed_min: j.elapsed_min,
    ref: j.ref,
    item: j.item,
    root: j.root,
  }));
  const finished = unique
    .filter((e) => (e.ev === 'state' && e.word === 'done') || e.ev === 'job_end')
    .map((e) => ({ at: e.t, item: e.job ?? [e.ref, e.item].join(' '), state: e.state ?? e.word }));

  const workers = readWorkerReservations(now).filter((r) => {
    const named = r.brain?.trim() || refProjectPrefix(r.ref);
    return !named || brainByName.has(named.toLowerCase());
  });

  // Join worker reservations, phase claims and active jobs by stable work identity.
  const projectOfRoot = (root?: string | null, worktree?: string | null) => {
    if (root) {
      const hit = brainByRoot.get(realOr(root));
      if (hit) return hit.config.name;
      const base = path.basename(root);
      if (base) return base;
    }
    if (worktree) {
      const base = path.basename(worktree);
      if (base) return base;
    }
    return 'unknown';
  };

  const claimMeta = claims.map((c) => {
    const project = projectOfRoot(c.root, c.worktree);
    const refNorm = normalizeWorkRef(c.ref, project);
    const itemNorm = c.kind === 'task' ? '' : normalizeItem(c.item);
    const workKey = workIdentityKey(project, c.ref, c.kind === 'task' ? null : c.item);
    const parsed = parseRunner(c.worker, c.host);
    return { claim: c, project, refNorm, itemNorm, workKey, parsed, matched: false };
  });

  const assignments: LiveAssignment[] = [];

  for (const r of workers) {
    const rawProject = r.brain?.trim() || refProjectPrefix(r.ref) || null;
    const matchedBrain = rawProject ? brainByName.get(rawProject.toLowerCase()) : undefined;
    const rProject = matchedBrain?.config.name ?? rawProject ?? 'unknown';
    const rRefNorm = normalizeWorkRef(r.ref, rProject === 'unknown' ? null : rProject);
    const rItemNorm = rRefNorm.startsWith('task:') ? '' : normalizeItem(r.item);

    // Match reservation to at most one claim (direct reservation id, then exact work identity).
    let pair = claimMeta.find((cm) => !cm.matched && cm.claim.worker?.trim() === r.id);
    if (!pair && rRefNorm) {
      const sameWork = claimMeta.filter(
        (cm) =>
          !cm.matched &&
          cm.refNorm === rRefNorm &&
          cm.itemNorm === rItemNorm &&
          (rProject === 'unknown' || cm.project.toLowerCase() === rProject.toLowerCase()),
      );
      if (sameWork.length) {
        pair =
          sameWork.find((cm) => workerTagMatches(cm.claim.worker, r)) ??
          sameWork.find((cm) => cm.claim.status === 'live') ??
          sameWork[0];
      }
    }

    if (pair) {
      pair.matched = true;
      const c = pair.claim;
      const project = pair.project !== 'unknown' ? pair.project : rProject;
      const destination = cleanDestination(c.ref || r.ref, project, c.file, c.root);
      const file = relativeFile(c.file, c.root);
      const phase = c.kind === 'task' || rRefNorm.startsWith('task:') ? null : (c.item || r.item?.trim() || null);
      const provider = r.provider?.trim() || pair.parsed.provider;
      const model = r.model?.trim() || pair.parsed.model;
      const runner = formatRunner(provider, model);
      const startMs = Math.min(
        Number.isFinite(Date.parse(c.since)) ? Date.parse(c.since) : now,
        typeof r.started === 'number' && Number.isFinite(r.started) ? r.started : now,
      );
      const elapsed_min = Math.max(0, Math.round((now - startMs) / 60000));
      const resFresh = r.state === 'running' || r.state === 'reserved';

      let state: string;
      let category: AssignmentCategory;
      let counts_toward_capacity: boolean;

      if (c.status === 'stale' && !resFresh) {
        state = 'stale';
        category = 'stale';
        counts_toward_capacity = false;
      } else if (isPassiveWord(c.word)) {
        state = c.word!;
        category = 'waiting';
        counts_toward_capacity = false;
      } else if ((r.state === 'uncertain' || !resFresh) && c.minutes >= AGED_CLAIM_MIN) {
        state = 'stale';
        category = 'stale';
        counts_toward_capacity = false;
      } else if (r.state === 'uncertain' && c.status !== 'live') {
        state = 'stale';
        category = 'stale';
        counts_toward_capacity = false;
      } else {
        state = c.word ?? (r.state === 'running' ? 'running' : r.state === 'reserved' ? 'reserved' : 'working');
        if (!state || state === 'unknown') {
          state = 'unknown';
          category = 'unknown';
          counts_toward_capacity = false;
        } else if (runner === 'unknown') {
          category = 'unknown';
          counts_toward_capacity = true;
        } else {
          category = 'active';
          counts_toward_capacity = true;
        }
      }

      assignments.push({
        key: pair.workKey ?? `reservation:${r.id}`,
        project,
        destination,
        file,
        phase,
        provider,
        model,
        runner,
        elapsed_min,
        elapsed: elapsedText(elapsed_min),
        state,
        category,
        counts_toward_capacity,
        sources: ['reservation', 'claim'],
        reservation_id: r.id,
        session: c.session,
        agents: c.agents,
        jobs: [],
      });
    } else {
      const provider = r.provider?.trim() || null;
      const model = r.model?.trim() || null;
      const runner = formatRunner(provider, model);
      const elapsed_min =
        typeof r.started === 'number' && Number.isFinite(r.started)
          ? Math.max(0, Math.round((now - r.started) / 60000))
          : 0;
      const destination = cleanDestination(r.ref, rProject, null, null);
      const phase = rRefNorm.startsWith('task:') ? null : (r.item?.trim() || null);
      const workKey = workIdentityKey(rProject, r.ref, phase) ?? `reservation:${r.id}`;

      let state: string;
      let category: AssignmentCategory;
      let counts_toward_capacity: boolean;

      if (r.state === 'uncertain') {
        state = 'stale';
        category = 'stale';
        counts_toward_capacity = false;
      } else if (isPassiveWord(r.state)) {
        state = r.state!;
        category = 'waiting';
        counts_toward_capacity = false;
      } else if (r.state === 'running' || r.state === 'reserved') {
        state = r.state;
        category = runner === 'unknown' ? 'unknown' : 'active';
        counts_toward_capacity = true;
      } else {
        state = 'unknown';
        category = 'unknown';
        counts_toward_capacity = false;
      }

      assignments.push({
        key: workKey,
        project: rProject,
        destination,
        file: null,
        phase,
        provider,
        model,
        runner,
        elapsed_min,
        elapsed: elapsedText(elapsed_min),
        state,
        category,
        counts_toward_capacity,
        sources: ['reservation'],
        reservation_id: r.id,
        agents: 0,
        jobs: [],
      });
    }
  }

  for (const cm of claimMeta) {
    if (cm.matched) continue;
    const c = cm.claim;
    const { provider, model, runner } = cm.parsed;
    const destination = cleanDestination(c.ref, cm.project, c.file, c.root);
    const file = relativeFile(c.file, c.root);
    const phase = c.kind === 'task' ? null : (c.item || null);
    const elapsed_min = c.minutes;

    let state: string;
    let category: AssignmentCategory;
    let counts_toward_capacity: boolean;

    if (c.status === 'stale') {
      state = 'stale';
      category = 'stale';
      counts_toward_capacity = false;
    } else if (isPassiveWord(c.word)) {
      state = c.word!;
      category = 'waiting';
      counts_toward_capacity = false;
    } else if (c.minutes >= AGED_CLAIM_MIN) {
      state = 'stale';
      category = 'stale';
      counts_toward_capacity = false;
    } else {
      state = c.word ?? 'working';
      category = runner === 'unknown' ? 'unknown' : 'active';
      counts_toward_capacity = true;
    }

    assignments.push({
      key: cm.workKey ?? `claim:${c.session}:${c.file}:${c.item}`,
      project: cm.project,
      destination,
      file,
      phase,
      provider,
      model,
      runner,
      elapsed_min,
      elapsed: elapsedText(elapsed_min),
      state,
      category,
      counts_toward_capacity,
      sources: ['claim'],
      session: c.session,
      agents: c.agents,
      jobs: [],
    });
  }

  // Join active jobs by work identity when they target a plan/epic/task item.
  for (const j of activeJobs) {
    if (!j.ref) continue;
    const jProject = projectOfRoot(j.root, null);
    const jKey = workIdentityKey(jProject, j.ref, j.item);
    const jobSummary: AssignmentJob = { id: j.id, name: j.name, state: j.state, elapsed_min: j.elapsed_min };
    const hit = jKey ? assignments.find((a) => a.key === jKey) : undefined;
    if (hit) {
      hit.jobs.push(jobSummary);
      if (!hit.sources.includes('job')) hit.sources.push('job');
    } else {
      const elapsed_min = Math.max(0, Math.round(j.elapsed_min));
      assignments.push({
        key: jKey ?? `job:${j.id}`,
        project: jProject,
        destination: cleanDestination(j.ref, jProject, j.file, j.root),
        file: relativeFile(j.file, j.root),
        phase: j.item || null,
        provider: null,
        model: null,
        runner: 'job',
        elapsed_min,
        elapsed: elapsedText(elapsed_min),
        state: j.state,
        category: j.state === 'running' ? 'active' : 'stale',
        counts_toward_capacity: false,
        sources: ['job'],
        agents: 0,
        jobs: [jobSummary],
      });
    }
  }

  return {
    claims,
    workers,
    assignments,
    jobs,
    finished,
  };
}

export function health(o: Opened) {
  const issues = lintBrain(o.brain, o.db).map((i) => ({ group: 'integrity', ...i }));
  function flag(group: string, file: string, message: string) {
    issues.push({ group, path: file, message, level: 'warning' });
  }
  const rows = listRecords(o, {}),
    byId = new Map(rows.map((r) => [r.id, r]));
  const open = rows.filter((r) => ['active', 'blocked'].includes(r.status));
  const seen = new Map<string, string>();
  for (const r of open) {
    const f = r.fields;
    if (
      r.status === 'blocked' &&
      Array.isArray(f.blocked_by) &&
      f.blocked_by.length &&
      f.blocked_by.every((k) => byId.get(k)?.status === 'done')
    )
      flag('blockers', r.path, 'all named blockers finished');
    if (
      r.type === 'goal' &&
      !open.some((t) => t.fields.serves === r.id) &&
      !(f.covers as string[])?.length &&
      f.ranking !== 'off' &&
      !f.measure_cmd
    )
      flag('inspect', r.path, 'no open linked work or automatic measure, check outcome');
    if (r.type === 'decision') {
      const key = r.title.trim().toLowerCase();
      if (seen.has(key)) flag('inspect', r.path, 'possible competing decision: ' + seen.get(key));
      seen.set(key, r.path);
      if (f.superseded_by) flag('integrity', r.path, 'active but has a replacement');
    }
    if (r.type === 'task') {
      const meta = f.meta as Record<string, string> | undefined;
      if (meta?.plan_path && !meta.plan_brain && !existsSync(path.resolve(o.brain.root, meta.plan_path)))
        flag('integrity', r.path, 'missing linked plan');
      if (
        f.left_off &&
        typeof f.left_off === 'string' &&
        meta?.plan_path &&
        !meta.plan_brain &&
        byId.get(String(f.serves))?.status === 'done'
      )
        flag('handoffs', r.path, 'handoff remains on finished goal');
      if (f.serves && byId.get(String(f.serves))?.status === 'done')
        flag('goals', r.path, 'open task under finished goal');
    }
  }
  for (const c of working(o.brain).claims)
    if (c.status === 'stale') flag('handoffs', c.file, 'stale claim on ' + c.item);
  const replies = feedback(o.brain);
  for (const k of new Set(replies.recent.map((r) => r.key)))
    if (replies.recent.filter((r) => r.key === k && r.outcome === 'rejected').length >= 2)
      flag('inspect', k, 'repeatedly rejected');
  return { issues, accepted: replies.accepted, sample: replies.sample };
}

async function reviews(b: Brain) {
  const file = path.join(b.dir, '.local', 'swarm.db');
  if (!existsSync(file)) return [];
  const db = await openDb(file);
  try {
    if (!db.prepare("SELECT name FROM sqlite_master WHERE name='swarm_activity'").get()) return [];
    return db
      .prepare(
        `SELECT role,route,requested,served,reason,outcome,count(*) samples,
      sum(event='dispatch') dispatches,sum(event='review') reviews,
      sum(case when event='review' then minutes end) minutes,
      sum(findings) findings,sum(event='reopen') reopened
      FROM swarm_activity GROUP BY role,route,requested,served,reason,outcome`,
      )
      .all()
      .map((r) => ({ ...r, brain: b.config.name }));
  } finally {
    db.close();
  }
}

export async function dashboard(scope: Brain, visit = false, baseline?: string) {
  const stamp = path.join(scope.dir, '.local', 'last-overview');
  const since = baseline ?? (existsSync(stamp) ? readFileSync(stamp, 'utf8') : '');
  const now = new Date().toISOString();
  const w = working(scope),
    overview = meterOverview(scope);
  const issues = [],
    metrics = [];
  for (const b of brainsFor(scope, null)) {
    const o = await openFresh(b);
    try {
      issues.push(...health(o).issues.map((i) => ({ ...i, brain: b.config.name })));
      metrics.push(...(await reviews(b)));
    } finally {
      o.db.close();
    }
  }
  const cap = Number(getSetting(readSettings(scope), 'swarm.maxAgents') ?? 4);
  const used = activeCapacityUsed(w.assignments);
  const available = overview.rows.filter(
    (r) => !r.live.claims && r.agent_hours_left > r.agent_hours_waiting + r.agent_hours_parked,
  );
  const goalSummary: { ranked: GoalDashboardRow[]; unranked: number } = { ranked: [], unranked: 0 };
  try {
    const hdb = await openHubDb(scope);
    try {
      await indexHub(scope, hdb);
      const g = hubGoals(scope, hdb);
      const nowMs = Date.now();
      const today = now.slice(0, 10);
      goalSummary.unranked = g.unranked.length;
      for (const item of g.ranked) {
        let last: string | null = null;
        let docs: unknown;
        try {
          const rec = readRecordFile(item.file);
          last = lastPace(rec.body);
          docs = rec.fields.docs;
        } catch {
          /* unreadable goal file */
        }
        goalSummary.ranked.push({
          rank: item.rank,
          key: item.key,
          title: item.title,
          open_tasks: item.open_tasks,
          due: item.due,
          overdue: Boolean(item.due && item.due < today),
          pace_days: paceAgeDays(last, nowMs),
          last_pace: last,
          plan: matchGoalPlan(item.file, item.measure, docs, overview.rows),
        });
      }
    } finally {
      hdb.close();
    }
  } catch {
    /* Goals unavailable */
  }
  const pressure = spawnSync('bash', [path.join(packageRoot(), 'skills/swarm/machine.sh'), 'pressure'], {
    cwd: scope.root,
    timeout: 3000,
    stdio: 'ignore',
  });
  const memory = pressure.status === 0 ? 'ready' : pressure.status === 1 ? 'short' : 'unknown';
  let account = 'unknown';
  try {
    const usage = await import(pathToFileURL(path.join(packageRoot(), 'hooks/usage.mjs')).href);
    const available = await usage.roomFor(null, {
      env: { ...process.env, REINSTALL_BRAIN_USAGE_OFFLINE: '1' },
      staleMs: 30 * 60_000,
    });
    if (available) account = available.brand + ' has room (cached)';
  } catch {
    /* No local account information. */
  }
  const finished = w.finished.filter((e) => e.at > since);
  if (visit) atomicWrite(stamp, now);
  return {
    ...w,
    goals: goalSummary,
    finished,
    since,
    issues,
    metrics,
    plans: overviewJson(overview),
    waiting: overview.rows.filter((r) => r.waiting).map((r) => ({ ref: r.ref, count: r.waiting })),
    capacity: {
      cap,
      used,
      account,
      memory,
      possible: memory === 'short' ? 0 : Math.max(0, cap - used),
      candidates: available.map((r) => r.ref),
      limits: 'verify machine and account headroom before dispatch',
    },
    calibration: 'Provisional estimates · ' + meterHours(scope).from,
    totals: overview.rows.map((r) => ({ ref: r.ref, agent: r.agent_hours_left, session: r.session_hours_left })),
  };
}
export function showWorking(w: ReturnType<typeof working>) {
  const attachedJobIds = new Set(w.assignments.flatMap((a) => a.jobs.map((j) => j.id)));
  const standaloneJobs = w.jobs.filter((j) => !attachedJobIds.has(j.id));
  return (
    [
      ...w.assignments.map((a) =>
        [
          a.category,
          a.project,
          a.destination ?? 'unknown',
          a.phase ?? '-',
          a.runner,
          a.state,
          a.elapsed,
          ...(a.jobs.length ? [a.jobs.map((j) => `job:${j.name}(${j.state})`).join(',')] : []),
        ].join(' '),
      ),
      ...standaloneJobs.map((j) => 'job ' + j.name + ' · ' + j.state + ' · ' + j.elapsed_min.toFixed(0) + 'm'),
    ].join('\n') || 'No current claims or jobs'
  );
}
export function showDashboard(
  d: Awaited<ReturnType<typeof dashboard>>,
  opts: { color?: boolean; width?: number } = {},
) {
  const color = opts.color ?? Boolean(process.stdout.isTTY && !process.env.NO_COLOR);
  const paint = (code: string, s: string) => (color && s ? `\x1b[${code}m${s}\x1b[0m` : s);
  const head = (title: string, badge?: string) =>
    paint('1', title) + (badge ? '  ' + paint('2', badge) : '');
  const width = Math.max(80, opts.width ?? (process.stdout.isTTY ? Math.min(120, process.stdout.columns || 100) : 100));
  const sections: string[][] = [];

  // Goals
  if (d.goals?.ranked.length) {
    const badge = `${d.goals.ranked.length} ranked${d.goals.unranked ? ` · ${d.goals.unranked} unranked` : ''}`;
    const goalLines = [head('Goals', badge)];
    for (const g of d.goals.ranked) {
      const due = g.due ? (g.overdue ? paint('31', `overdue ${g.due}`) : paint('2', `due ${g.due}`)) : '';
      const tasks = `${g.open_tasks} open`;
      const paceStr = g.pace_days === null ? paint('33', 'no pace') : g.pace_days >= 14 ? paint('33', `pace ${g.pace_days}d ago`) : paint('2', `pace ${g.pace_days}d ago`);
      const planStr = g.plan
        ? `  ${bar(g.plan.shares.done, g.plan.shares.running, 8, paint)} ${paint('1', percentText({ percent_done: g.plan.percent_done, agent_hours_left: g.plan.agent_hours_left }))}`
        : '';
      const meta = [due, tasks, paceStr].filter(Boolean).join(' · ');
      const title = truncateWords(g.title, Math.max(20, width - 48));
      goalLines.push(`  ${paint('1', `${g.rank}.`)} ${title}${planStr}  ${paint('2', '(')}${meta}${paint('2', ')')}`);
    }
    sections.push(goalLines);
  }

  // Working & jobs
  const activeAssignments = d.assignments.filter((a) => a.category === 'active');
  const waitingAssignments = d.assignments.filter((a) => a.category === 'waiting');
  const unknownAssignments = d.assignments.filter((a) => a.category === 'unknown');
  const staleAssignments = d.assignments.filter((a) => a.category === 'stale');
  const attachedJobIds = new Set(d.assignments.flatMap((a) => a.jobs.map((j) => j.id)));
  const standaloneJobs = d.jobs.filter((j) => !attachedJobIds.has(j.id));

  const workBadge = [
    `${activeAssignments.length} running`,
    waitingAssignments.length ? `${waitingAssignments.length} waiting` : '',
    unknownAssignments.length ? `${unknownAssignments.length} unknown` : '',
    staleAssignments.length ? `${staleAssignments.length} stale` : '',
    `${d.jobs.length} job${d.jobs.length === 1 ? '' : 's'}`,
  ]
    .filter(Boolean)
    .join(' · ');
  const work: string[] = [head('Working & jobs', workBadge)];

  const formatAssignment = (
    a: LiveAssignment,
    projW: number,
    destW: number,
    phaseW: number,
    runnerW: number,
    stateW: number,
  ) => {
    const dot =
      a.category === 'active'
        ? paint('32', '●')
        : a.category === 'stale'
          ? paint('31', '○')
          : a.category === 'unknown'
            ? paint('33', '?')
            : paint('33', '◌');
    const stateColor = a.category === 'active' ? '32' : a.category === 'stale' ? '31' : '33';
    const dest = a.destination ?? 'unknown';
    const phase = a.phase ?? '—';
    const jobNote = a.jobs.length
      ? '  ' + paint('2', a.jobs.map((j) => `[job: ${j.name} ${j.state}]`).join(' '))
      : '';
    return `  ${dot} ${paint('1', a.project.padEnd(projW))}  ${dest.padEnd(destW)}  ${phase.padEnd(phaseW)}  ${paint('2', a.runner.padEnd(runnerW))}  ${paint(stateColor, a.state.padEnd(stateW))}  ${a.elapsed.padStart(5)}${jobNote}`;
  };

  if (!d.assignments.length && !standaloneJobs.length) {
    work.push('  ' + paint('2', 'nothing running'));
  } else {
    const all = d.assignments;
    const projW = Math.max(4, ...all.map((a) => a.project.length));
    const destW = Math.max(4, ...all.map((a) => (a.destination ?? 'unknown').length));
    const phaseW = Math.max(1, ...all.map((a) => (a.phase ?? '—').length));
    const runnerW = Math.max(7, ...all.map((a) => a.runner.length));
    const stateW = Math.max(7, ...all.map((a) => a.state.length));
    let hadGroup = false;
    const pushGroup = (label: string | null, items: LiveAssignment[]) => {
      if (!items.length) return;
      if (label && (hadGroup || label !== 'active')) work.push('  ' + paint('2', `— ${label} —`));
      for (const a of items) work.push(formatAssignment(a, projW, destW, phaseW, runnerW, stateW));
      hadGroup = true;
    };
    pushGroup(null, activeAssignments);
    pushGroup('waiting', waitingAssignments);
    pushGroup('unknown', unknownAssignments);
    pushGroup('stale', staleAssignments);
    for (const j of standaloneJobs) {
      const icon = j.state === 'running' ? paint('33', '⏳') : paint('2', '✓');
      work.push(`  ${icon} ${j.name}  ${paint('2', `${j.state} · ${j.elapsed_min.toFixed(0)}m`)}`);
    }
  }
  sections.push(work);

  // Waiting
  if (d.waiting.length) {
    sections.push([
      head('Waiting'),
      '  ' + d.waiting.map((i) => `${paint('33', i.ref)} ${paint('2', `(${i.count})`)}`).join('   '),
    ]);
  }

  // Capacity
  const memColor = d.capacity.memory === 'ready' ? '32' : d.capacity.memory === 'short' ? '31' : '2';
  const slotColor = d.capacity.possible > 0 ? '32' : '33';
  const capLines = [
    head('Capacity'),
    `  ${paint(slotColor, `${d.capacity.possible} free`)} ${paint('2', `(${d.capacity.used}/${d.capacity.cap} used)`)}  ·  memory ${paint(memColor, d.capacity.memory)}  ·  ${paint('2', d.capacity.account)}`,
  ];
  if (d.capacity.candidates.length) {
    capLines.push(`  ${paint('2', 'Next up:')} ${d.capacity.candidates.slice(0, 6).join(', ')}`);
  }
  sections.push(capLines);

  // Health (deduplicated by brain + message)
  if (d.issues.length) {
    const grouped = new Map<string, { brain: string; message: string; count: number }>();
    for (const i of d.issues) {
      const k = `${i.brain}\0${i.message}`;
      const g = grouped.get(k);
      if (g) g.count++;
      else grouped.set(k, { brain: i.brain, message: i.message, count: 1 });
    }
    const rows = [...grouped.values()].sort((a, b) => b.count - a.count);
    const healthLines = [head('Health', `${d.issues.length} issue${d.issues.length === 1 ? '' : 's'}`)];
    for (const g of rows.slice(0, 5)) {
      const count = g.count > 1 ? ' ' + paint('2', `(×${g.count})`) : '';
      healthLines.push(`  ${paint('33', '▲')} ${paint('1', g.brain)}  ${g.message}${count}`);
    }
    if (rows.length > 5) healthLines.push('  ' + paint('2', `… +${rows.length - 5} more groups`));
    sections.push(healthLines);
  }

  // Finished since last visit
  if (d.finished.length) {
    const recent = d.finished.slice(-6).map((e) => `${e.item} ${paint('2', e.state ?? '')}`);
    const more = d.finished.length > 6 ? paint('2', ` (+${d.finished.length - 6} more)`) : '';
    sections.push([head('Finished since last visit', String(d.finished.length)), '  ' + recent.join(' · ') + more]);
  }

  // Reviews (compact table, only when there are observations)
  if (d.metrics.length) {
    const revLines = [head('Reviews', 'by role and route')];
    const rows = d.metrics.slice(0, 6).map((m: Record<string, unknown>) => ({
      model: String(m.requested ?? m.served ?? 'unknown'),
      route: `${m.role ?? 'worker'}/${m.route ?? '-'}`,
      runs: String(m.dispatches ?? m.samples ?? 0),
      rev: String(m.reviews ?? 0),
      reopen: String(m.reopened ?? 0),
      brain: String(m.brain ?? ''),
    }));
    const modelW = Math.max(5, ...rows.map((r) => r.model.length));
    const routeW = Math.max(5, ...rows.map((r) => r.route.length));
    revLines.push(
      '  ' + paint('2', `${'model'.padEnd(modelW)}  ${'route'.padEnd(routeW)}  ${'runs'.padStart(4)}  ${'rev'.padStart(3)}  ${'reopen'.padStart(6)}  brain`),
    );
    for (const r of rows) {
      revLines.push(
        `  ${paint('1', r.model.padEnd(modelW))}  ${r.route.padEnd(routeW)}  ${r.runs.padStart(4)}  ${r.rev.padStart(3)}  ${r.reopen.padStart(6)}  ${paint('2', r.brain)}`,
      );
    }
    sections.push(revLines);
  }

  // Remaining work (non-zero, sorted by agent hours descending)
  const activeTotals = d.totals
    .filter((t) => t.agent >= 0.05 || t.session >= 0.05)
    .sort((a, b) => b.agent - a.agent);
  const zeroCount = d.totals.length - activeTotals.length;
  const calNote = d.calibration.replace(/^Provisional estimates · /, 'provisional · ');
  const totLines = [head('Remaining work', calNote)];
  if (!activeTotals.length) {
    totLines.push('  ' + paint('2', '0h remaining'));
  } else {
    const refW = Math.max(8, ...activeTotals.map((t) => t.ref.length));
    for (const t of activeTotals.slice(0, 12)) {
      totLines.push(
        `  ${paint('1', t.ref.padEnd(refW))}  ${t.agent.toFixed(1).padStart(5)} ${paint('2', 'agent h')}   ${t.session.toFixed(1).padStart(5)} ${paint('2', 'session h')}`,
      );
    }
    const extra: string[] = [];
    if (activeTotals.length > 12) extra.push(`+${activeTotals.length - 12} more`);
    if (zeroCount > 0) extra.push(`${zeroCount} at 0h`);
    if (extra.length) totLines.push('  ' + paint('2', extra.join(' · ')));
  }
  sections.push(totLines);

  return sections.map((s) => s.join('\n')).join('\n\n');
}
