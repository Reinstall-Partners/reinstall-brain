import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { packageRoot } from './wire.js';
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import type { Brain } from './brain.js';
import { activity, progressLog, readEvents } from './progress.js';
import { jobsFrom } from './jobs.js';
import { brainsFor, meterHours } from './meter.js';
import { listRecords, openFresh, type Opened } from './ops.js';
import { openDb } from './sqlite.js';
import { atomicWrite } from './write.js';
import { lintBrain } from './indexer.js';
import { feedback } from './continuation.js';
import { readSettings, getSetting } from './settings.js';
import { meterOverview, overviewJson, type MeterRow } from './meter-hub.js';
import { goals as hubGoals, indexHub, lastPace, openHubDb } from './hub.js';
import { readRecordFile } from './record.js';
import { bar, percentText, truncateWords } from './meter-render.js';

const PASSIVE_WORD = /^(waiting(?::|$)|parked$|blocked$)/i;
const AGED_CLAIM_MIN = 120;
const isPassiveWord = (word?: string | null) => Boolean(word && PASSIVE_WORD.test(word.trim()));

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

export function working(scope: Brain) {
  const events = brainsFor(scope, null)
    .flatMap((b) => readEvents(progressLog(b.dir)))
    .sort((a, b) => a.t.localeCompare(b.t));
  const unique = [...new Map(events.map((e) => [JSON.stringify(e), e])).values()];
  const now = Date.now(),
    current = activity(unique, now);
  const claims = activity(unique, 0).claims.map((c) => ({
    ...c,
    agents: current.agents.get(c.session) ?? 0,
    status: current.claims.some((x) => x.session === c.session && x.file === c.file && x.item === c.item)
      ? 'live'
      : 'stale',
    minutes: Math.max(0, Math.round((now - Date.parse(c.since)) / 60000)),
  }));
  const jobs = jobsFrom(unique);
  const finished = unique
    .filter((e) => (e.ev === 'state' && e.word === 'done') || e.ev === 'job_end')
    .map((e) => ({ at: e.t, item: e.job ?? [e.ref, e.item].join(' '), state: e.state ?? e.word }));
  return {
    claims,
    jobs: jobs
      .filter((j) => !j.ended_at)
      .map((j) => ({
        id: j.id,
        name: j.name,
        state: j.state,
        count: j.count,
        total: j.total,
        elapsed_min: j.elapsed_min,
        ref: j.ref,
      })),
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
  const active = w.claims.filter((c) => c.status === 'live' && !isPassiveWord(c.word));
  const used =
    new Set(active.map((c) => c.session)).size +
    [...new Map(active.map((c) => [c.session, c.agents])).values()].reduce((a, b) => a + b, 0);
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
  return (
    [
      ...w.claims.map((c) =>
        [
          c.status,
          c.session.slice(0, 8),
          c.host ?? 'unknown',
          c.ref,
          c.item,
          c.word ?? 'working',
          c.minutes + 'm',
          c.worktree ?? c.root,
        ].join(' '),
      ),
      ...w.jobs.map((j) => 'job ' + j.name + ' · ' + j.state + ' · ' + j.elapsed_min.toFixed(0) + 'm'),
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
  const runningClaims = d.claims.filter((c) => c.status === 'live' && !isPassiveWord(c.word) && c.minutes < AGED_CLAIM_MIN);
  const otherClaims = d.claims.filter((c) => !(c.status === 'live' && !isPassiveWord(c.word) && c.minutes < AGED_CLAIM_MIN));
  const workBadge = [
    `${runningClaims.length} running`,
    otherClaims.length ? `${otherClaims.length} waiting/aged` : '',
    `${d.jobs.length} job${d.jobs.length === 1 ? '' : 's'}`,
  ].filter(Boolean).join(' · ');
  const work: string[] = [head('Working & jobs', workBadge)];
  const formatClaim = (c: (typeof d.claims)[number], refW: number, itemW: number, hostW: number, wordW: number) => {
    const isRunning = c.status === 'live' && !isPassiveWord(c.word) && c.minutes < AGED_CLAIM_MIN;
    const dot = isRunning ? paint('32', '●') : c.status === 'stale' ? paint('31', '○') : paint('33', '◌');
    const repo = path.basename(c.worktree ?? c.root);
    const who = c.worker ? `${c.host ?? 'unknown'}/${c.worker}` : (c.host ?? 'unknown');
    const word = c.word ?? 'working';
    const mins = c.minutes >= 60 ? `${Math.floor(c.minutes / 60)}h${String(c.minutes % 60).padStart(2, '0')}` : `${c.minutes}m`;
    return `  ${dot} ${paint('1', c.ref.padEnd(refW))}  ${c.item.padEnd(itemW)}  ${paint(isRunning ? '32' : '33', word.padEnd(wordW))}  ${mins.padStart(6)}  ${paint('2', who.padEnd(hostW) + '  ' + repo + '  ' + c.session.slice(0, 6))}`;
  };
  if (!d.claims.length && !d.jobs.length) {
    work.push('  ' + paint('2', 'nothing running'));
  } else {
    const refW = Math.max(4, ...d.claims.map((c) => c.ref.length));
    const itemW = Math.max(4, ...d.claims.map((c) => c.item.length));
    const wordW = Math.max(7, ...d.claims.map((c) => (c.word ?? 'working').length));
    const hostW = Math.max(4, ...d.claims.map((c) => (c.worker ? `${c.host ?? 'unknown'}/${c.worker}` : (c.host ?? 'unknown')).length));
    for (const c of runningClaims) work.push(formatClaim(c, refW, itemW, hostW, wordW));
    if (otherClaims.length) {
      if (runningClaims.length) work.push('  ' + paint('2', '— waiting or aged (>2h) —'));
      for (const c of otherClaims) work.push(formatClaim(c, refW, itemW, hostW, wordW));
    }
    for (const j of d.jobs) {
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
