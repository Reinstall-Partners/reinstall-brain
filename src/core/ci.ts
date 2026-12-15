import path from 'node:path';
import type { Brain } from './brain.js';
import { indexHub, openHubDb } from './hub.js';
import { refresh } from './indexer.js';
import { createRecord, findRecord, openFresh, updateRecord, type Opened } from './ops.js';
import { CI_STATUSES, nowIso } from './record.js';
import type { Db } from './sqlite.js';
import { withBrainLock } from './write.js';

export type Observation = {
  id: string; evidence: string; author: string; kind: string; date?: string;
  agent?: string; model?: string; environment?: string; skill?: string; effort?: string;
  outcome?: string; work?: string; provider?: string; verified?: string;
  interventions?: string; rework?: string;
};

function observations(meta: unknown): Observation[] {
  const data = (meta as { observations?: Observation[] } | null)?.observations;
  if (data === undefined) return [];
  if (!Array.isArray(data) || data.some(o => !o || typeof o.id !== 'string' || !o.id))
    throw Error('invalid CI observations, repair the source record before continuing');
  return data;
}

export function observe(opened: Opened, title: string, key: string, event: Observation) {
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(key)) throw Error('use a lowercase topic key without spaces');
  if (!event.id.trim() || !event.author.trim() || !event.evidence.trim() || !title.trim())
    throw Error('title, event, author and evidence are required');
  if (!['friction', 'correction', 'success', 'opportunity'].includes(event.kind)) throw Error('invalid observation kind');
  if (event.verified !== undefined && !['true', 'false'].includes(event.verified)) throw Error('expected true or false for --verified');
  for (const count of [event.interventions, event.rework])
    if (count !== undefined && (!/^\d+$/.test(count) || !Number.isSafeInteger(Number(count)))) throw Error('expected a nonnegative integer count');
  // Serialize lookup and append, including the first two simultaneous sightings.
  return withBrainLock(opened.brain.dir, () => {
    refresh(opened.brain, opened.db);
    const matches = opened.db.prepare("SELECT id FROM records WHERE type = 'ci' AND json_extract(meta,'$.key') = ?").all(key);
    if (matches.length > 1) throw Error('multiple CI records for ' + key + ', reconcile the files first');
    const record = matches.length ? findRecord(opened, String(matches[0].id)) : undefined;
    if (record && record.type !== 'ci') throw Error('ambiguous CI record id');
    const prior = observations(record?.fields.meta);
    if (record && prior.some(o => o.id === event.id)) return record;
    const entry = { ...event, date: nowIso() };
    const meta = { key, observations: [...prior, entry] };
    const line = event.author + ' (' + event.kind + '): ' + event.evidence;
    if (record) return updateRecord(opened, record.id, { meta }, line, undefined, record);
    return createRecord(opened, {
      type: 'ci', title, status: 'observing', author: event.author, extra: { meta },
      body: '## Log\n- ' + entry.date.slice(0, 10) + ' ' + line,
    });
  });
}

export function changeStatus(opened: Opened, id: string, status: string, reason: string, author: string) {
  const record = findRecord(opened, id);
  if (record?.type !== 'ci') throw Error('expected a local CI record');
  if (!reason.trim() || !author.trim()) throw Error('author and reason required');
  if (!CI_STATUSES.some(s => s === status)) throw Error('invalid CI status');
  return updateRecord(opened, id, { status, meta: { reason } }, author + ' → ' + status + ': ' + reason, undefined, record);
}

// The same owner can use several agents. Count the owner in the standard author format.
function contributor(o: Observation): string {
  return /\(for (.+)\)$/.exec(o.author)?.[1] ?? o.author;
}

interface Source { brain: string; id: string; path: string; status: string; title: string; reason?: string }
interface Group { key: string; sources: Source[]; observations: Observation[] }
export async function findings(brain: Brain, options: { local?: boolean; query?: string; status?: string } = {}) {
  const groups = new Map<string, Group>();
  const warnings: string[] = [];
  const seen = new Set<string>();
  const files = new Set<string>();
  const terms = options.query?.toLowerCase().split(/\s+/) ?? [];
  function collect(name: string, root: string, db: Db) {
    const rows = db.prepare("SELECT id, title, status, path, meta, body, tags FROM records WHERE type='ci' ORDER BY created, path").all();
    for (const r of rows) {
      if (options.status && options.status !== r.status) continue;
      const text = [r.title, r.body, r.meta, r.tags].join(' ').toLowerCase();
      if (!terms.every(word => text.includes(word))) continue;
      const file = path.join(root, 'brain', String(r.path));
      if (files.has(file)) continue;
      files.add(file);
      const meta = JSON.parse(String(r.meta ?? '{}'));
      const key = String(meta.key ?? name + '/' + r.id);
      const group: Group = groups.get(key) ?? { key, sources: [], observations: [] };
      group.sources.push({ brain: name, id: String(r.id), title: String(r.title), status: String(r.status),
        path: path.relative(brain.root, file).split(path.sep).join('/'), reason: meta.reason });
      for (const event of observations(meta)) {
        const identity = JSON.stringify([key, event.id]);
        if (seen.has(identity)) continue;
        seen.add(identity);
        group.observations.push(event);
      }
      groups.set(key, group);
    }
  }
  if (brain.config.hub && !options.local) {
    const db = await openHubDb(brain);
    try {
      const result = await indexHub(brain, db, collect);
      for (const b of result.brains) if (b.error) warnings.push(b.name + ': ' + b.error);
    } finally { db.close(); }
  } else {
    const opened = await openFresh(brain);
    try { collect(brain.config.name, brain.root, opened.db); } finally { opened.db.close(); }
  }
  const items = Array.from(groups.values(), g => {
    const dates = g.observations.flatMap(o => o.date ? [o.date] : []).sort((a, b) => Date.parse(a) - Date.parse(b));
    return { ...g, occurrences: g.observations.length, contributors: new Set(g.observations.map(contributor)).size,
      first: dates[0] ?? null, last: dates.at(-1) ?? null };
  }).sort((a, b) => b.occurrences - a.occurrences || a.key.localeCompare(b.key));
  return { warnings, items };
}

export function summarize({ warnings, items }: Awaited<ReturnType<typeof findings>>) {
  const records = items.flatMap(i => i.sources);
  const events = items.flatMap(i => i.observations);
  const outcomes = new Set<string>();
  const evidence = events.flatMap(o => {
    if (!o.work || outcomes.has(o.id)) return [];
    outcomes.add(o.id);
    return [{ id: o.id, work: o.work, provider: o.provider ?? null, model: o.model ?? null, effort: o.effort ?? null,
      verified: o.verified === undefined ? null : o.verified === 'true', interventions: o.interventions === undefined ? null : Number(o.interventions),
      rework: o.rework === undefined ? null : Number(o.rework) }];
  });
  return { warnings, topics: items.length, records: records.length, occurrences: events.length,
    contributors: new Set(events.map(contributor)).size,
    statuses: Object.fromEntries(CI_STATUSES.map(s => [s, records.filter(r => r.status === s).length])), evidence };
}
