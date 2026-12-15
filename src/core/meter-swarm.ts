// Session hooks can end before a delegated unit returns. The swarm's UTC transition
// log survives that handoff, even when updated_at is written in local time.
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Brain } from './brain.js';
import { CLAIM_STALE_MS, liveItems, progressLog, type LiveItem } from './progress.js';
import { isBun } from './sqlite.js';

const load = createRequire(import.meta.url);

function transitions(file: string, since: string) {
  const db = isBun ? new (load('bun:sqlite').Database)(file, { readonly: true })
    : new (load('node:sqlite').DatabaseSync)(file, { readOnly: true });
  try {
    return db.prepare(`SELECT r.plan_path, r.status AS run, u.unit_key, u.status, e.at
      FROM swarm_units u JOIN swarm_runs r ON r.id = u.run_id
      JOIN swarm_unit_events e ON e.id = (SELECT max(id) FROM swarm_unit_events
        WHERE run_id = u.run_id AND unit_key = u.unit_key)
      WHERE e.at >= ? AND e.to_status = u.status
      ORDER BY e.id`).all(since) as {
        plan_path: string; run: string; unit_key: string; status: string; at: string;
      }[];
  } finally {
    db.close();
  }
}

export function meterLive(brain: Brain, now = Date.now()): LiveItem[] {
  const log = progressLog(brain.dir);
  const db = path.join(brain.dir, '.local', 'swarm.db');
  if (!existsSync(db)) return liveItems(log, now);
  const key = (file: string, item: string) => file + '\0' + item;
  const ended = new Map<string, number>();
  const active = new Map<string, LiveItem>();
  try {
    for (const row of transitions(db, new Date(now - CLAIM_STALE_MS).toISOString())) {
      const file = path.resolve(brain.root, row.plan_path);
      const item = row.unit_key;
      const k = key(file, item);
      const age = now - Date.parse(row.at);
      if (!Number.isFinite(age) || age < 0 || age >= CLAIM_STALE_MS) continue;
      active.delete(k);
      if (row.run === 'running' && ['working', 'review'].includes(row.status)) {
        const word = row.status === 'review' ? 'review' : 'running';
        active.set(k, { file, item, since: row.at, minutes: Math.floor(age / 60000),
          word, agents: 0, sessions: 0, agents_by_session: {} });
      } else if (['merged', 'skipped', 'shipped', 'failed'].includes(row.status)) {
        ended.set(k, Date.parse(row.at));
      }
    }
  } catch {
    // A busy or older swarm database must not hide ordinary session claims.
    return liveItems(log, now);
  }
  // Filter before grouping so a new session can pick up a previously merged unit.
  const claims = liveItems(log, now, c => Date.parse(c.since) > (ended.get(key(c.file, c.item)) ?? 0));
  for (const claim of claims) {
    const k = key(claim.file, claim.item);
    // Preserve real agent counts and thread links. A unit alone says nothing about headcount.
    if (active.get(k)?.word === 'review' && claim.word === 'running') claim.word = 'review';
    active.delete(k);
  }
  return [...claims, ...active.values()];
}
