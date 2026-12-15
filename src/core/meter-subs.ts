import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { packageRoot } from './wire.js';
import { bar } from './meter-render.js';

type Mapping = {instanceId:string; status:string; account?:string; provider:string; reason?:string};
type Sub = {
  mappings?: Mapping[]; mappingOnly?: boolean;
  provider: string; nickname: string; plan: string; five: number | null; week: number | null;
  fable?: number | null; fableReset?: string | null;
  pool?: string; group?: string; fiveReset?: string; weekReset?: string;
  observedAt?: string; stale?: boolean; source?: string; threshold?: number; availability?: string;
};
type Worker = {
  id?: string; pool?: string; provider: string; role?: string; state: string; reserved?: number;
  adapter?: string; instanceId?: string; mapping?: string;
  brain?: string; ref?: string; model?: string; effort?: string; reason?: string;
  served?: { provider?: string; model?: string; effort?: string }; alternatives?: { provider?: string; reason?: string }[];
};
type Workers = { active: Worker[]; recent: Worker[]; suspended?: string[] };
const empty: Workers = { active: [], recent: [] };
const load = (file: string) => import(pathToFileURL(path.join(packageRoot(), file)).href);

export async function readSubs(): Promise<Sub[]> {
  try {
    const usage = await load('hooks/usage.mjs');
    const { threshold } = usage.settings();
    const { workerInventory } = await load('tools/workers.mjs');
    const {subscriptions, mappings}: {subscriptions:Sub[]; mappings:Mapping[]} = await workerInventory();
    if (!subscriptions.length && mappings.length)
      return [{ provider:'', nickname:'', plan:'', five:null, week:null, mappings, mappingOnly:true }];
    return subscriptions.map(r => ({ threshold, ...r, mappings }));
  } catch {
    return [];
  }
}

async function registry(): Promise<() => Workers> {
  try {
    const { workerState } = await load('tools/workers.mjs');
    return () => {
      try { return workerState(); } catch { return empty; }
    };
  } catch { return () => empty; }
}

const clean = (s?: string) => String(s ?? '').replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
const clip = (s: string, width: number) => s.length <= width ? s : s.slice(0, Math.max(0, width - 1)) + '…';
const join = (parts: (string | undefined)[]) => parts.filter(Boolean).join(' · ');
const percent = (n: number) => Math.round(n * 100) / 100 + '%';
const local = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
});
const when = (iso?: string) => iso && Number.isFinite(Date.parse(iso)) ? local.format(Date.parse(iso)) : 'unknown';

function name(r: Sub) {
  const plan = clean(r.plan).replace(/^prolite$/i, 'Pro Lite').replace(/^./, c => c.toUpperCase());
  const group = clean(r.group);
  return [clean(r.provider), plan || 'tier unknown', clean(r.nickname),
    ![plan, clean(r.provider)].some(n => n.toLowerCase() === group.toLowerCase()) ? group : ''].filter(Boolean).join(' ');
}

function health(r: Sub, workers: Workers) {
  if (r.pool && workers.suspended?.includes(r.pool)) return 'routing suspended';
  if (r.pool && workers.active.some(w => w.pool === r.pool && w.state === 'uncertain')) return 'worker uncertain';
  if (r.availability && r.availability !== 'available') return clean(r.availability);
  return r.stale ? 'stale' : '';
}

function loadText(active: Worker[]) {
  const reserved = active.reduce((n, w) => n + (w.reserved ?? 0), 0);
  return join([active.length ? active.length + ' active' : '', reserved ? '~' + percent(reserved) + ' reserved' : '']);
}

// Older T3 reservations predate the mapping field. Today's instance identity
// cannot establish which subscription was used when they started.
function quotaNote(w: Worker, rows: Sub[], mappings: Mapping[]) {
  if (w.pool && rows.some(r => r.pool === w.pool)) return '';
  if (w.adapter === 'delegate_task' && !w.mapping && w.pool?.startsWith('unknown/') &&
      mappings.some(m => m.instanceId === w.instanceId && m.provider === w.provider && m.status === 'verified'))
    return 'launch account unrecorded';
  return 'unmapped quota';
}

// The registry is the sole source for this count. Hook activity belongs to plan progress.
export function renderSubs(rows: Sub[], width = process.stdout.columns || 100, workers = empty): string[] {
  if (!rows.length && !workers.active.length) return [];
  const out = ['', join(['Subs · used', workers.active.length ? workers.active.length + ' active' : ''])];
  const mappings = rows[0]?.mappings || [];
  if (mappings.length) out.push('T3 · '+['verified','manual','unmapped'].map(status => {
    const count = mappings.filter(m=>m.status===status).length;
    return count ? count+' '+status : '';
  }).filter(Boolean).join(' · '));
  rows = rows.filter(r=>!r.mappingOnly);
  const label = Math.min(Math.max(...rows.map(name).map(n => n.length), 0), Math.max(10, width - 44));
  for (const r of rows) {
    const load = loadText(workers.active.filter(w => r.pool && w.pool === r.pool));
    const status = join([health(r, workers), load]);
    const room = width - label - (status ? status.length + 3 : 0);
    const size = Math.min(14, Math.floor((room - 24) / 2));
    const window = (key: string, used: number | null) => used == null ? '' :
      key + ' ' + (size >= 3 ? bar(used / 100, 0, size, (_, s) => s) + ' ' : '') + percent(used);
    const values = [r.five == null && r.week != null ? '5h —' : window('5h', r.five), window('week', r.week)].filter(Boolean).join('  ') || 'usage unavailable';
    const title = clip(name(r), Math.min(label, Math.max(8, width - values.length - 2)));
    const line = title.padEnd(Math.min(label, Math.max(0, width - values.length - 2))) + '  ' + values;
    if (status && line.length + status.length + 3 > width) out.push(line, '  ' + status);
    else out.push(join([line, status]));
    if (r.fable !== undefined)
      out.push('  Fable'.padEnd(label) + '  ' + (window('week', r.fable) || 'week —'));
  }
  let unmapped = 0;
  const earlier = new Map<string, number>();
  for (const w of workers.active) {
    const note = quotaNote(w, rows, mappings);
    if (!note) continue;
    if (note === 'unmapped quota') unmapped++;
    else earlier.set(w.provider, (earlier.get(w.provider) ?? 0) + 1);
  }
  for (const [provider, count] of earlier)
    out.push(join(['Earlier T3 workers', count + ' ' + clean(provider), 'launch account unrecorded']));
  if (unmapped) out.push('Unmapped quota · ' + unmapped + ' active');
  return out.map(s => clip(s, width));
}

export function subscriptionDetails(rows: Sub[], workers: Workers, ref?: string, brain?: string, width = process.stdout.columns || 100) {
  const out: string[] = [];
  const mappings = rows[0]?.mappings || [];
  rows = rows.filter(r=>!r.mappingOnly);
  for (const r of rows) {
    const assigned = workers.active.filter(w => r.pool && w.pool === r.pool);
    out.push(join([name(r), loadText(assigned)]));
    out.push('  ' + join([health(r, workers), clean(r.source), 'observed ' + when(r.observedAt)]));
    const reserved = assigned.reduce((n, w) => n + (w.reserved ?? 0), 0);
    for (const [key, used, reset] of [['5h', r.five, r.fiveReset], ['week', r.week, r.weekReset]] as const) {
      if (used == null && !reset && !r.stale && r.source && (r.five != null || r.week != null)) {
        out.push('  ' + join([key, 'not reported']));
        continue;
      }
      const limited = !r.stale && used != null && used + reserved >= (r.threshold ?? 90);
      out.push('  ' + join([key, used == null ? 'unknown' : percent(used) + ' used',
        limited ? 'at routing limit' : '', 'resets ' + when(reset)]));
    }
    if (r.fable !== undefined)
      out.push('  ' + join(['Fable week', r.fable == null ? 'unknown' : percent(r.fable) + ' used',
        'resets ' + when(r.fableReset ?? undefined)]));
    out.push('');
  }
  for (const m of mappings) {
    out.push(join(['T3 '+clean(m.instanceId),m.status==='manual'?'manually confirmed':clean(m.status),
      m.account ? clean(m.provider)+'/'+clean(m.account) : clean(m.reason)]));
  }
  if (!rows.length) out.push('Usage unavailable', '');
  // Unqualified plan numbers repeat across projects. Only show selection reasons for the named owner.
  const target = ref?.includes('/') ? ref : brain && ref ? brain + '/' + ref : undefined;
  const match = (w: Worker) => target && (!w.brain || w.brain === target.split('/')[0]) &&
    (w.ref?.includes('/') ? w.ref : w.brain + '/' + w.ref) === target;
  if (!target) {
    out.push('Workers · all sessions');
    const counts = new Map<string, number>();
    for (const w of workers.active) {
      const key = join([clean(w.provider), clean(w.role), quotaNote(w, rows, mappings)]);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    if (!counts.size) out.push('  No active workers');
    for (const [key, n] of counts) out.push('  ' + key + ' × ' + n);
  } else {
    out.push('Workers · ' + clean(target));
    const active = workers.active.filter(match);
    const recent = workers.recent.filter(w => match(w) && !active.some(a => a.id && a.id === w.id)).slice(0, 3);
    if (!active.length) out.push('  No active workers');
    for (const w of [...active, ...recent]) {
      out.push(join([clean(w.state), clean(w.role), clean(w.provider), quotaNote(w, rows, mappings)]));
      out.push('  Requested ' + join([clean(w.model), clean(w.effort)]));
      out.push('  Observed ' + join([clean(w.served?.provider), clean(w.served?.model) || 'unknown', clean(w.served?.effort) || 'unknown']));
      if (w.reason) out.push('  ' + clean(w.reason));
      for (const alt of w.alternatives ?? []) {
        if (alt.reason) out.push('  ' + join([clean(alt.provider), clean(alt.reason)]));
      }
    }
  }
  // Keep full reasons available through paging on narrow screens.
  return out.flatMap(line => {
    const parts = [];
    while (line.length > width && width > 4) {
      const cut = line.lastIndexOf(' ', width);
      const n = cut > 3 ? cut : width;
      parts.push(line.slice(0, n));
      line = '  ' + line.slice(n).trimStart();
    }
    return [...parts, clip(line, width)];
  });
}

export async function subsSuffix(json: boolean, detail = false, ref?: string, brain?: string) {
  if (json) return '';
  const [rows, read] = await Promise.all([readSubs(), registry()]);
  const workers = read();
  if (detail) return '\n\n' + subscriptionDetails(rows, workers, ref, brain).join('\n');
  return renderSubs(rows, undefined, workers).join('\n').replace(/^\n/, '\n\n');
}

export function watchSubs(redraw: () => void) {
  let rows: Sub[] = [];
  let workers = empty;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let poll: NodeJS.Timeout | undefined;
  const refresh = async () => {
    const next = await readSubs();
    if (stopped) return;
    rows = next;
    timer = setTimeout(refresh, 60_000);
    redraw();
  };
  void refresh();
  void registry().then(read => {
    if (stopped) return;
    const update = () => {
      const next = read();
      if (JSON.stringify(next) === JSON.stringify(workers)) return;
      workers = next;
      redraw();
    };
    poll = setInterval(update, 2000);
    update();
  });
  return {
    lines: () => renderSubs(rows, undefined, workers),
    details: (ref?: string, brain?: string) => subscriptionDetails(rows, workers, ref, brain),
    stop() { stopped = true; clearTimeout(timer); clearInterval(poll); },
  };
}
