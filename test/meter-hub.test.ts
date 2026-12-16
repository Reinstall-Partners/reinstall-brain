// `meter` plan ids (`<scope>-NNN`) and the no-ref overview, on generic fixtures (a widgets hub, an acme spoke).
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initBrain } from '../src/core/ops.js';
import { openBrain } from '../src/core/brain.js';
import { meter, resolveMeterRef } from '../src/core/meter.js';
import { meterOverview, overviewJson, planHeaderStatus, planRefId } from '../src/core/meter-hub.js';
import { renderOverview } from '../src/core/meter-render.js';

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'rb-meter-hub-'));
const put = (root: string, rel: string, text: string) => {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
};
const plan = (title: string, status: string, units: string) =>
  `# Plan: ${title}\n\n**Created:** 2026-01-01 · **Status:** ${status}\n\n## Phase 1: Build\n\n| Unit | Covers | Depends | Size | State |\n|---|---|---|---|---|\n${units}`;
const u = (id: string, size: string, state: string) => `| ${id} | x | — | ${size} | ${state} |\n`;

function fixture() {
  const base = tmp();
  const acme = path.join(base, 'acme');
  initBrain(acme, 'acme');
  put(acme, 'brain/plans/001_2026-01-01_gadgets.md', plan('gadgets', 'open', u('U1', 'M', 'open') + u('U2', 'S', 'done')));
  put(acme, 'brain/plans/002_2026-01-01_old.md', plan('old', 'closed', u('U1', 'M', 'open')));
  put(acme, 'brain/plans/003_2026-01-01_unsized.md', plan('unsized', 'open', u('U1', '—', 'open')));
  const hub = path.join(base, 'hq');
  initBrain(hub, 'hq');
  put(hub, 'brain/brain.yaml', 'name: hq\nhub: true\nspokes:\n  - name: acme\n    path: ../acme\n');
  put(hub, 'brain/plans/acme/001_2026-01-01_widgets.md', plan('widgets', 'open', u('U1', 'L', 'open')));
  put(hub, 'brain/plans/acme/002_2026-01-01_done.md', plan('finished', 'done', u('U1', 'L', 'done')));
  return { acme: openBrain(acme), hub: openBrain(hub) };
}

describe('plan ids by scope', () => {
  it('resolves <scope>-NNN in the current brain first, and keeps plain numbers and prefixes working', () => {
    const { hub } = fixture();
    expect(resolveMeterRef(hub, 'plan:acme-001').file).toMatch(/hq\/brain\/plans\/acme\/001_2026-01-01_widgets\.md$/);
    expect(resolveMeterRef(hub, 'plan:acme-1').brain.config.name).toBe('hq');
    expect(resolveMeterRef(hub, 'hq/plan:acme-001').brain.config.name).toBe('hq');
    expect(resolveMeterRef(hub, 'acme/plan:003').file).toMatch(/acme\/brain\/plans\/003_/);
    // A plain number in a scoped folder and in a spoke is still ambiguous: both are listed.
    expect(() => resolveMeterRef(hub, 'plan:001')).toThrow(/names 2 files/);
    expect(() => resolveMeterRef(hub, 'plan:acme-404')).toThrow(/no plan/);
  });
});

describe('overview', () => {
  it('lists open plans across the hub, skips closed ones and counts the unsized', () => {
    const { hub, acme } = fixture();
    const o = meterOverview(hub);
    expect(o.rows.map((r) => `${r.brain} ${r.ref}`)).toEqual(['hq hq/plan:acme-001', 'acme acme/plan:001']);
    expect(o).toMatchObject({ hub: true, unmeasurable: 1, closed: 2 });
    const json = overviewJson(o) as any[];
    expect(json[1]).toMatchObject({ brain: 'acme', kind: 'plan', percent_done: 12.5, waiting: 0, live: { claims: 0, agents: 0 } });
    expect(json[1].shares).toBeUndefined();
    expect(renderOverview(o, { width: 100, color: false, detail: false })).toMatch(/hq\n\s+ref[\s\S]*plan:acme-001[\s\S]*acme\n\s+ref[\s\S]*plan:001/);
    const solo = meterOverview(acme);
    expect(solo.hub).toBe(false);
    expect(solo.rows.map((r) => r.ref)).toEqual(['plan:001']);
  });

  it('reads the header status and the scope of a plan path', () => {
    expect(planHeaderStatus('# P\n\n**Created:** x · **Status:** closed 2026-01-02\n\n## Phase 1')).toBe('closed');
    expect(planHeaderStatus('# P\n\n## Phase 1\n**Status:** done')).toBeNull();
    expect(planRefId('brain/plans/acme/004_x.md')).toBe('acme-004');
    expect(planRefId('brain/plans/004_x.md')).toBe('004');
    expect(planRefId('brain/plans/004_x/004_x.md')).toBe('004');
  });
});

it('follows swarm reviews after handoff and retires only claims predating a merge', async () => {
  const { acme, hub } = fixture();
  const { openDb } = await import('../src/core/sqlite.js');
  const local = path.join(acme.dir, '.local');
  mkdirSync(local, { recursive: true });
  const db = await openDb(path.join(local, 'swarm.db'));
  const rel = 'brain/plans/001_2026-01-01_gadgets.md';
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60000).toISOString();
  const claim = (session: string, minutes: number) => JSON.stringify({
    ev: 'claim', session, t: ago(minutes), file: path.join(acme.root, rel), item: 'U1', kind: 'plan',
  });
  try {
    db.exec(`CREATE TABLE swarm_runs(id,plan_path,status);
      CREATE TABLE swarm_units(run_id,unit_key,status);
      CREATE TABLE swarm_unit_events(id INTEGER PRIMARY KEY,run_id,unit_key,to_status,at);
      INSERT INTO swarm_runs VALUES(1,'${rel}','running');
      INSERT INTO swarm_units VALUES(1,'U1','review');
      INSERT INTO swarm_unit_events VALUES(1,1,'U1','review','${ago(6)}');`);
    expect(meter(acme, 'plan:001').live).toMatchObject([{ id: 'U1', word: 'review', agents: 0 }]);
    expect(meterOverview(hub).rows.find(r => r.ref === 'acme/plan:001')?.live.claims).toBe(1);
    const log = path.join(local, 'progress.jsonl');
    writeFileSync(log, claim('old', 9) + '\n');
    expect(meter(acme, 'plan:001').live).toMatchObject([{ word: 'review', sessions: 1 }]);
    db.exec(`UPDATE swarm_units SET status='merged';
      INSERT INTO swarm_unit_events VALUES(2,1,'U1','merged','${ago(3)}');`);
    expect(meter(acme, 'plan:001').live).toEqual([]);
    writeFileSync(log, claim('old', 9) + '\n' + claim('new', 1) + '\n');
    expect(meter(acme, 'plan:001').live).toMatchObject([{ word: 'running', sessions: 1 }]);
  } finally {
    db.close();
  }
});
