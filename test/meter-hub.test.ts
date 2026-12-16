// `meter` plan ids (`<scope>-NNN`) and the no-ref overview, on generic fixtures (a widgets hub, an acme spoke).
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initBrain } from '../src/core/ops.js';
import { openBrain } from '../src/core/brain.js';
import { meter, resolveMeterRef } from '../src/core/meter.js';
import { meterOverview, overviewJson, planHeaderStatus, planRefId } from '../src/core/meter-hub.js';
import { renderOverview } from '../src/core/meter-render.js';
import { dashboard, showDashboard, showWorking, working } from '../src/core/overview.js';
import { appendEvent, progressLog } from '../src/core/progress.js';
// @ts-ignore External JS module shared by Node CLI and hooks.
import { choose, transition, workerState } from '../tools/workers.mjs';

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

describe('live assignments in meter overview', () => {
  let cfgDir = '';
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (cfgDir) {
      rmSync(cfgDir, { recursive: true, force: true });
      cfgDir = '';
    }
  });

  const setupWorkers = () => {
    cfgDir = mkdtempSync(path.join(os.tmpdir(), 'rb-meter-workers-'));
    vi.stubEnv('REINSTALL_BRAIN_CONFIG_DIR', cfgDir);
    vi.stubEnv('REINSTALL_BRAIN_USAGE_OFFLINE', '1');
  };

  const catalog = [{ provider: 'codex', model: 'gpt-5', account: 'default', efforts: ['medium'] }];
  const usageRows = [{ provider: 'Codex', account: 'default', pool: 'shared', five: 20, week: 10 }];

  it('joins reservation, claim and job by work identity, deduplicates capacity, and follows start -> wait -> finish', async () => {
    setupWorkers();
    const { acme, hub } = fixture();
    const planFile = path.join(acme.root, 'brain/plans/001_2026-01-01_gadgets.md');
    const log = progressLog(acme.dir);

    // 1. Start: reserve & start worker + claim same work identity + attach a job.
    const res = choose(
      { lead: 'claude', host: 'standalone', catalog, brain: 'acme', ref: 'plan:001', item: 'U1' },
      usageRows,
      true,
    );
    transition(res.id, 'start', { handle: 'worker-handle-1' });
    appendEvent([log], {
      ev: 'claim',
      session: 'sess-codex-1',
      ref: 'acme/plan:001',
      file: planFile,
      kind: 'plan',
      host: 'codex',
      thread: 'thread-do-not-link',
      worker: 'codex/gpt-5/medium',
      root: acme.root,
      item: 'U1',
      mark: 'm1',
    });
    appendEvent([log], {
      ev: 'job_start',
      session: 'sess-codex-1',
      job: 'job1',
      spec: {
        name: 'sync widgets',
        measure: { kind: 'lines', file: path.join(acme.root, 'out.log') },
        total: 10,
        alive: null,
        stall_min: 15,
        ref: 'plan:001',
        file: planFile,
        kind: 'plan',
        item: 'U1',
        root: acme.root,
        from: acme.root,
      },
      pid: null,
    });

    const wStart = working(hub);
    const dStart = await dashboard(hub);
    expect(workerState().active).toHaveLength(1);
    expect(wStart.assignments).toHaveLength(1);
    expect(wStart.assignments[0]).toMatchObject({
      project: 'acme',
      destination: 'plan:001',
      phase: 'U1',
      provider: 'codex',
      model: 'gpt-5',
      runner: 'codex/gpt-5',
      state: 'running',
      category: 'active',
      counts_toward_capacity: true,
      sources: ['reservation', 'claim', 'job'],
      reservation_id: res.id,
      session: 'sess-codex-1',
    });
    expect(wStart.assignments[0].jobs).toHaveLength(1);
    // Deduplicated: reservation + claim for the same worker counts ONCE toward capacity.
    expect(dStart.capacity.used).toBe(1);
    expect(meter(acme, 'plan:001').live).toMatchObject([{ id: 'U1', runners: ['codex/gpt-5'] }]);

    const renderedStart = showDashboard(dStart, { color: false, width: 120 });
    expect(renderedStart).toContain('acme');
    expect(renderedStart).toContain('plan:001');
    expect(renderedStart).toContain('U1');
    expect(renderedStart).toContain('codex/gpt-5');
    expect(renderedStart).toContain('running');
    expect(renderedStart).toContain('[job: sync widgets running]');
    expect(renderedStart).not.toContain('thread-do-not-link');
    expect(showWorking(wStart)).toContain('codex/gpt-5');

    // 2. Wait: passive waiting state leaves active capacity while staying visible as waiting.
    appendEvent([log], {
      ev: 'state',
      session: 'sess-codex-1',
      ref: 'acme/plan:001',
      file: planFile,
      kind: 'plan',
      root: acme.root,
      item: 'U1',
      mark: 'm1',
      word: 'waiting:owner',
    });
    const dWait = await dashboard(hub);
    expect(dWait.assignments[0]).toMatchObject({
      state: 'waiting:owner',
      category: 'waiting',
      counts_toward_capacity: false,
    });
    expect(dWait.capacity.used).toBe(0);
    const renderedWait = showDashboard(dWait, { color: false, width: 120 });
    expect(renderedWait).toContain('1 waiting');
    expect(renderedWait).toContain('waiting:owner');

    // 3. Finish: reservation completed + claim cleared + job ended -> leaves active capacity cleanly.
    transition(res.id, 'finish', { state: 'completed' });
    appendEvent([log], {
      ev: 'state',
      session: 'sess-codex-1',
      ref: 'acme/plan:001',
      file: planFile,
      kind: 'plan',
      root: acme.root,
      item: 'U1',
      mark: 'm2',
      word: 'done',
    });
    appendEvent([log], {
      ev: 'clear',
      session: 'sess-codex-1',
      ref: 'acme/plan:001',
      file: planFile,
      item: 'U1',
    });
    appendEvent([log], {
      ev: 'job_end',
      session: 'sess-codex-1',
      job: 'job1',
      state: 'done',
    });

    const dDone = await dashboard(hub);
    expect(workerState().active).toHaveLength(0);
    expect(dDone.assignments).toHaveLength(0);
    expect(dDone.capacity.used).toBe(0);
  });

  it('distinguishes unknown, stale, waiting and interrupted workers in data and rendered output', async () => {
    setupWorkers();
    const { acme, hub } = fixture();
    const acmePlan = path.join(acme.root, 'brain/plans/001_2026-01-01_gadgets.md');
    const hubPlan = path.join(hub.root, 'brain/plans/acme/001_2026-01-01_widgets.md');
    const now = Date.now();
    const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

    // Unknown runner (terminal claim without provider/model) — still live so counts toward capacity.
    appendEvent([progressLog(acme.dir)], {
      t: ago(5),
      ev: 'claim',
      session: 'sess-term',
      ref: 'plan:001',
      file: acmePlan,
      kind: 'plan',
      host: 'terminal',
      root: acme.root,
      item: 'U1',
      mark: 'm1',
    });

    // Aged claim (>2h) — stale, excluded from capacity.
    appendEvent([progressLog(hub.dir)], {
      t: ago(150),
      ev: 'claim',
      session: 'sess-old',
      ref: 'plan:acme-001',
      file: hubPlan,
      kind: 'plan',
      host: 'claude',
      root: hub.root,
      item: 'U1',
      mark: 'm2',
    });

    // Interrupted worker reservation (>30m without update -> uncertain -> stale, excluded from capacity).
    const res = choose(
      { lead: 'claude', host: 'standalone', catalog, brain: 'acme', ref: 'plan:001', item: 'U2' },
      usageRows,
      true,
    );
    transition(res.id, 'start', { handle: 'interrupted-handle' });

    const futureNow = now + 35 * 60_000;
    vi.spyOn(Date, 'now').mockReturnValue(futureNow);

    const w = working(hub, futureNow);
    const d = await dashboard(hub);

    const unknownRow = w.assignments.find((a) => a.session === 'sess-term');
    const agedRow = w.assignments.find((a) => a.session === 'sess-old');
    const interruptedRow = w.assignments.find((a) => a.reservation_id === res.id);

    expect(unknownRow).toMatchObject({
      project: 'acme',
      destination: 'plan:001',
      phase: 'U1',
      runner: 'unknown',
      state: 'working',
      category: 'unknown',
      counts_toward_capacity: true,
    });
    expect(agedRow).toMatchObject({
      project: 'hq',
      destination: 'plan:acme-001',
      phase: 'U1',
      runner: 'claude',
      state: 'stale',
      category: 'stale',
      counts_toward_capacity: false,
    });
    expect(interruptedRow).toMatchObject({
      project: 'acme',
      destination: 'plan:001',
      phase: 'U2',
      runner: 'codex/gpt-5',
      state: 'stale',
      category: 'stale',
      counts_toward_capacity: false,
    });

    // Only the live terminal claim counts toward capacity; both stale items are excluded.
    expect(d.capacity.used).toBe(1);

    const rendered = showDashboard(d, { color: false, width: 120 });
    expect(rendered).toContain('1 unknown');
    expect(rendered).toContain('2 stale');
    expect(rendered).toContain('— unknown —');
    expect(rendered).toContain('— stale —');
  });
});
