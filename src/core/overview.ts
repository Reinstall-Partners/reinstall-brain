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
import { meterOverview, overviewJson } from './meter-hub.js';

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
  const active = w.claims.filter((c) => c.status === 'live');
  const used =
    new Set(active.map((c) => c.session)).size +
    [...new Map(active.map((c) => [c.session, c.agents])).values()].reduce((a, b) => a + b, 0);
  const available = overview.rows.filter(
    (r) => !r.live.claims && r.agent_hours_left > r.agent_hours_waiting + r.agent_hours_parked,
  );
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
  const sections: string[][] = [];

  // Working & jobs
  const work: string[] = [head('Working & jobs', `${d.claims.length} live · ${d.jobs.length} jobs`)];
  if (!d.claims.length && !d.jobs.length) {
    work.push('  ' + paint('2', 'nothing running'));
  } else {
    const refW = Math.max(4, ...d.claims.map((c) => c.ref.length));
    const itemW = Math.max(4, ...d.claims.map((c) => c.item.length));
    const hostW = Math.max(4, ...d.claims.map((c) => (c.host ?? 'unknown').length));
    for (const c of d.claims) {
      const dot = c.status === 'live' ? paint('32', '●') : paint('31', '○');
      const repo = path.basename(c.worktree ?? c.root);
      work.push(
        `  ${dot} ${paint('1', c.ref.padEnd(refW))}  ${c.item.padEnd(itemW)}  ${paint('33', (c.word ?? 'working').padEnd(7))}  ${String(c.minutes + 'm').padStart(5)}  ${paint('2', (c.host ?? 'unknown').padEnd(hostW) + '  ' + repo + '  ' + c.session.slice(0, 6))}`,
      );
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

  // Reviews (only when there are observations)
  if (d.metrics.length) {
    const revLines = [head('Reviews', 'by role and route')];
    for (const m of d.metrics.slice(0, 6)) {
      revLines.push(
        '  ' +
          Object.entries(m)
            .filter(([, v]) => v != null)
            .map(([k, v]) => `${paint('2', k + '=')}${v}`)
            .join('  '),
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
