// `next` on fixture repos with real commits: the thread, plan files read for position, D17's weighting,
// deadlines, confidence, and the same answers from a hub over the same repo.
import { describe, it, expect } from 'vitest';
import { realpathSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { initBrain, openFresh, createRecord, updateRecord } from '../src/core/ops.js';
import { openBrain } from '../src/core/brain.js';
import { openHubDb, indexHub, placeGoal, locateHub } from '../src/core/hub.js';
import { next, readPlan, planOfPath, WEIGHTS, inScope } from '../src/core/next.js';

const DAY = 86400;

function git(dir: string, args: string[], ago = 0) {
  const when = new Date(Date.now() - ago * 1000).toISOString();
  execFileSync('git', args, { cwd: dir, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when } });
}

/** Commit everything in the repo, `ago` seconds in the past. */
function commit(dir: string, msg: string, ago = 0) {
  git(dir, ['add', '-A'], ago);
  git(dir, ['-c', 'user.name=Sam', '-c', 'user.email=sam@example.com', 'commit', '-q', '--allow-empty', '-m', msg], ago);
}

function repo(name: string, base = mkdtempSync(path.join(os.tmpdir(), 'rb-next-'))): string {
  const dir = path.join(base, name);
  execFileSync('git', ['init', '-q', dir]);
  initBrain(dir, name);
  commit(dir, 'set up the brain', 30 * DAY);
  return dir;
}

interface Phase { num: number; title: string; done?: boolean; items?: [boolean, string][]; banner?: string }

/** A plan file the way the kit writes one (every marker optional). */
function planText(title: string, phases: Phase[], extra = ''): string {
  let s = `# Plan: ${title}\n\n## Build Order\n\n`;
  for (const p of phases) {
    s += `### Phase ${p.num}: ${p.title}\n${p.done ? '**Status:** done — shipped\n' : ''}\n`;
    for (const [done, text] of p.items ?? []) {
      if (p.banner === text) s += '> **RESUME WORK HERE:** this item.\n\n';
      s += `- [${done ? 'x' : ' '}] **${text}.** Details of ${text.toLowerCase()}.\n`;
    }
    s += '\n';
  }
  return s + extra;
}

async function addPlan(dir: string, file: string, title: string, phases: Phase[], opts: { extra?: string; tasks?: boolean; serves?: string; created?: number } = {}) {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), planText(title, phases, opts.extra));
  const ids: Record<number, string> = {};
  if (opts.tasks !== false) {
    const o = await openFresh(openBrain(dir));
    for (const p of phases) {
      const r = createRecord(o, { type: 'task', title: `Plan 00${p.num} Phase ${p.num}: ${p.title}`.replace(/^Plan 00\d/, `Plan ${path.basename(file).slice(0, 3)}`), extra: { meta: { plan_path: file }, serves: opts.serves, created: `2026-01-${String((opts.created ?? 1) + p.num).padStart(2, '0')}T09:00:00Z` } });
      if (p.done) updateRecord(o, r.id, { status: 'done' });
      ids[p.num] = r.id;
    }
    o.db.close();
  }
  return ids;
}

async function run(dir: string, opts: Parameters<typeof next>[2] = {}) {
  const brain = openBrain(dir);
  const db = await openHubDb(brain);
  await indexHub(brain, db);
  try {
    return next(brain, db, opts);
  } finally {
    db.close();
  }
}

describe('reading a plan file', () => {
  it('never recommends an unresolved dependency when no phase is ready', async () => {
    const dir = repo('widgets');
    const file = 'brain/plans/001_import.md';
    await addPlan(dir, file, 'Import', [{num: 1, title: 'Map'}]);
    writeFileSync(path.join(dir, file), '# Plan: Import\n### Phase 1 — Map\n**Depends on:** 9\n- [ ] Write');
    const result = await run(dir, {within:'plan:001'});
    expect(result.pick).toBeNull();
    expect(result.state).toBe('blocked');
  });

  it('reads phases, items, the banner, questions, review items, work ahead and the goal', () => {
    const text = planText('Importer', [
      { num: 1, title: 'Parse', done: true, items: [[true, 'Read CSV']] },
      { num: 2, title: 'Map', items: [[true, 'Columns'], [false, 'Dates'], [false, 'Totals']], banner: 'Totals' },
    ], `## Open questions\n\n**Q1 — Which banks?** · bites: Phase 2\n- **Answer:** _(open)_\n\n**Q2 — Keep it?**\n- **Answer:** yes\n\n## Review\n\n- [ ] **1 · critical** — no fixtures yet\n  Options: wait · Holds: Totals\n- [x] **2 · call** — cleared\n- [ ] **3 · call** — named it widgets\n\n## Work ahead\n1. Totals — runs now\n2. Dates\n\n## Goal\n**Done when:** every bank file imports\n`);
    const d = readPlan(text);
    expect(d.title).toBe('Importer');
    expect(d.phases.map((p) => [p.num, p.done, p.items.length])).toEqual([['1', true, 1], ['2', false, 3]]);
    expect(d.banner).toMatchObject({ phase: '2', item: 'Totals' });
    expect(d.open_questions).toBe(1);
    expect(d.review.map((r) => [r.kind, r.holds])).toEqual([['critical', 'Totals'], ['call', null]]);
    expect(d.work_ahead).toBe('Totals — runs now');
    expect(d.done_when).toBe('every bank file imports');
    // The phrase inside a sentence is a mention, not a banner.
    expect(readPlan('# Plan: X\n\n### Phase 1: A\n\n- [ ] **One.** Finds a `RESUME WORK HERE` banner.\n').banner).toBeNull();
  });

  it('maps a changed file to its plan: the file itself, or the plan of its plan directory', () => {
    expect(planOfPath('brain/plans/003_2026-01-01_importer.md')).toBe('brain/plans/003_2026-01-01_importer.md');
    expect(planOfPath('brain/plans/web/001_x/audit.md')).toBe('brain/plans/web/001_x/001_x.md');
    expect(planOfPath('brain/plans/README.md')).toBeNull();
    expect(planOfPath('src/app.ts')).toBeNull();
  });
});

describe('next', () => {
  it('picks the thread first, resumed at its banner item, and the order once the thread is finished', async () => {
    const dir = repo('acme');
    let o = await openFresh(openBrain(dir));
    const goal = createRecord(o, { type: 'goal', title: 'Faster widgets' });
    const ranked = createRecord(o, { type: 'task', title: 'Tune the widget cache', extra: { serves: goal.id } });
    o.db.close();
    commit(dir, 'tasks', 20 * DAY);
    const file = 'brain/plans/001_2026-01-01_importer.md';
    const phases: Phase[] = [
      { num: 1, title: 'Parse', items: [[true, 'Read CSV'], [false, 'Dates'], [false, 'Totals']], banner: 'Totals' },
      { num: 2, title: 'Screen', items: [[false, 'Layout']] },
    ];
    await addPlan(dir, file, 'Importer', phases);
    commit(dir, 'importer plan', 10 * DAY);
    // The owner ranks the cache goal first: the order would pick the cache task.
    let brain = openBrain(dir);
    let db = await openHubDb(brain);
    await indexHub(brain, db);
    placeGoal(brain, db, `acme/${goal.id}`, { top: true });
    db.close();
    commit(dir, 'rank', 9 * DAY);
    // Work on the importer today: the thread.
    writeFileSync(path.join(dir, file), readFileSync(path.join(dir, file), 'utf8').replace('- [ ] **Dates', '- [x] **Dates'));
    commit(dir, 'importer: dates', 3600);

    let r = await run(dir);
    expect(r.reason).toBe('thread');
    expect(r.confident).toBe(true);
    expect(r.pick).toMatchObject({ kind: 'plan', key: `acme/plan:${file}`, title: 'Plan 001 Phase 1: Parse' });
    expect(r.pick!.plan).toMatchObject({ phase: '1', item: 'Totals', done: 2, total: 3 });
    expect(r.pick!.why).toMatch(/where you left off/);

    // The thread is finished (every phase done): the order decides, and the ranked goal's task leads.
    writeFileSync(path.join(dir, file), planText('Importer', phases.map((p) => ({ ...p, done: true, items: p.items!.map(([, t]) => [true, t] as [boolean, string]) }))));
    o = await openFresh(openBrain(dir));
    for (const t of o.db.prepare("SELECT id FROM records WHERE type = 'task' AND title LIKE 'Plan 001%'").all()) updateRecord(o, String(t.id), { status: 'done' });
    o.db.close();
    commit(dir, 'importer: done', 60);
    r = await run(dir);
    expect(r.reason).toBe('order');
    expect(r.pick).toMatchObject({ kind: 'task', key: `acme/${ranked.id}` });

    // The same repo seen through a hub gives the same answer.
    const hubDir = path.join(path.dirname(dir), 'the-hub');
    execFileSync('git', ['init', '-q', hubDir]);
    initBrain(hubDir, 'the-hub');
    writeFileSync(path.join(hubDir, 'brain', 'brain.yaml'), `format: 1\nname: the-hub\nhub: true\nspokes:\n  - name: acme\n    path: ${dir}\n`);
    commit(hubDir, 'hub', 20 * DAY);
    const hub = locateHub(hubDir);
    db = await openHubDb(hub);
    await indexHub(hub, db);
    const viaHub = next(hub, db);
    db.close();
    expect(viaHub.pick?.key).toBe(`acme/${ranked.id}`);
    brain = openBrain(dir);
  });

  it('reports where a plan and its tasks disagree, and the plan wins for position', async () => {
    const dir = repo('acme');
    const file = 'brain/plans/002_2026-01-01_billing.md';
    const ids = await addPlan(dir, file, 'Billing', [
      { num: 1, title: 'Invoices', done: true, items: [[true, 'Model']] },
      { num: 2, title: 'Refunds', items: [[true, 'Rules'], [false, 'Screen']] },
    ]);
    // The records lag the plan: phase 1's task is still open, phase 2's was closed early.
    const o = await openFresh(openBrain(dir));
    updateRecord(o, ids[1], { status: 'active' });
    updateRecord(o, ids[2], { status: 'done' });
    o.db.close();
    commit(dir, 'billing', 2 * 3600);
    const r = await run(dir);
    expect(r.pick?.plan).toMatchObject({ phase: '2', item: 'Screen' });
    expect(r.pick?.differs).toEqual([
      `Phase 1 is marked done in the plan; its task ${ids[1]} is open`,
      `Phase 2 has open items; its task ${ids[2]} is done`,
    ]);
  });

  it('offers a phase with loose items as cleanup ahead of an unstarted phase', async () => {
    const dir = repo('acme');
    // The unstarted plan is older, so the plain order would put it first.
    await addPlan(dir, 'brain/plans/001_2026-01-01_new.md', 'New work', [{ num: 1, title: 'Start', items: [[false, 'First'], [false, 'Second']] }], { created: 1 });
    await addPlan(dir, 'brain/plans/002_2026-01-01_old.md', 'Old work', [
      { num: 1, title: 'Mostly done', items: [[true, 'A'], [true, 'B'], [true, 'C'], [false, 'Loose end']] },
      { num: 2, title: 'Later', items: [[false, 'D']] },
    ], { created: 5 });
    commit(dir, 'plans', 20 * DAY);
    const r = await run(dir, { alternatives: 3 });
    expect(r.reason).toBe('order');
    expect(r.pick).toMatchObject({ title: 'Plan 002 Phase 1: Mostly done', group: 'cleanup' });
    expect(r.pick!.plan!.item).toBe('Loose end');
    expect(r.alternatives[0]).toMatchObject({ title: 'Plan 001 Phase 1: Start', group: 'start' });
    expect(WEIGHTS.cleanup).toBeGreaterThan(WEIGHTS.start);
  });

  it('weighs open questions and review items little: phase work wins, and a questions-only plan ranks last', async () => {
    const dir = repo('acme');
    const o = await openFresh(openBrain(dir));
    const g = createRecord(o, { type: 'goal', title: 'Top goal' });
    o.db.close();
    const qs = `## Open questions\n\n${[1, 2, 3].map((n) => `**Q${n} — Something minor?**\n- **Answer:** _(open)_\n`).join('\n')}\n## Review\n\n- [ ] **1 · call** — picked blue\n- [ ] **2 · unverified** — the phone layout\n`;
    // Only questions left, but serving the top-ranked goal.
    await addPlan(dir, 'brain/plans/001_2026-01-01_done.md', 'All built', [{ num: 1, title: 'Built', done: true, items: [[true, 'Everything']] }], { extra: qs, serves: g.id });
    // Full of questions and minor review items, and phase work to do.
    await addPlan(dir, 'brain/plans/002_2026-01-01_busy.md', 'Busy', [{ num: 1, title: 'Build', items: [[false, 'The thing']] }], { extra: qs });
    commit(dir, 'plans', 20 * DAY);
    const brain = openBrain(dir);
    const db = await openHubDb(brain);
    await indexHub(brain, db);
    placeGoal(brain, db, `acme/${g.id}`, { top: true });
    const r = next(brain, db, { alternatives: 5 });
    db.close();
    expect(r.pick).toMatchObject({ title: 'Plan 002 Phase 1: Build', group: 'start' });
    expect(r.pick!.plan!.open_questions).toBe(3);
    const last = r.alternatives[r.alternatives.length - 1];
    expect(last).toMatchObject({ group: 'questions', title: 'Plan 001: All built' });
  });

  it('moves past an item a critical review item holds, and treats a plan held entirely as blocked', async () => {
    const dir = repo('acme');
    const file = 'brain/plans/001_2026-01-01_x.md';
    await addPlan(dir, file, 'Held', [{ num: 1, title: 'Ship', items: [[false, 'Deploy'], [false, 'Docs']] }], {
      extra: '## Review\n\n- [ ] **1 · critical** — production write\n  Options: wait · Recommended: wait · Holds: Deploy\n',
    });
    commit(dir, 'plan', 3600);
    let r = await run(dir);
    expect(r.pick?.plan?.item).toBe('Docs');
    writeFileSync(path.join(dir, file), readFileSync(path.join(dir, file), 'utf8').replace('Holds: Deploy', 'Holds: Phase 1'));
    commit(dir, 'held', 60);
    r = await run(dir);
    expect(r.pick?.key).not.toBe(`acme/plan:${file}`);
  });

  it('flags an overdue task once a day, and a task due soon every time', async () => {
    const dir = repo('acme');
    const o = await openFresh(openBrain(dir));
    const late = createRecord(o, { type: 'task', title: 'Renew the certificate', extra: { due: '2020-01-01' } });
    const day = new Date(Date.now() + DAY * 1000 * 2);
    const soonDue = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
    const soon = createRecord(o, { type: 'task', title: 'Send the invoice', extra: { due: soonDue } });
    createRecord(o, { type: 'task', title: 'Something else', extra: { created: '2019-01-01T09:00:00Z' } });
    o.db.close();
    commit(dir, 'tasks', 20 * DAY);
    expect((await run(dir, { words: ['something'] })).flag?.key).toBe(`acme/${late.id}`);
    const first = await run(dir, { words: ['something'], record: true });
    expect(first.flag).toMatchObject({ key: `acme/${late.id}`, overdue: true });
    const second = await run(dir, { words: ['something'] });
    expect(second.flag).toMatchObject({ key: `acme/${soon.id}`, overdue: false });
    const third = await run(dir, { words: ['something'] });
    expect(third.flag?.key).toBe(`acme/${soon.id}`);
  });

  it('is not confident with no recent work and nothing ranked; a left_off line rides along and done clears it', async () => {
    const dir = repo('acme');
    let o = await openFresh(openBrain(dir));
    const t = createRecord(o, { type: 'task', title: 'Write the docs' });
    o.db.close();
    commit(dir, 'old work', 20 * DAY);
    let r = await run(dir);
    expect(r.reason).toBe('order');
    expect(r.confident).toBe(false);
    o = await openFresh(openBrain(dir));
    updateRecord(o, t.id, { left_off: 'stopped at the install section' });
    o.db.close();
    r = await run(dir);
    expect(r.pick).toMatchObject({ key: `acme/${t.id}`, left_off: 'stopped at the install section' });
    o = await openFresh(openBrain(dir));
    const done = updateRecord(o, t.id, { status: 'done' });
    o.db.close();
    expect(readFileSync(path.join(dir, done.path), 'utf8')).not.toContain('left_off');
  });
});

describe('loop mode', () => {
  it('keeps to its scope, says when the scope is done, and plain next stays one piece of work', async () => {
    const dir = repo('acme');
    const a = 'brain/plans/001_2026-01-01_alpha.md';
    const b = 'brain/plans/002_2026-01-01_beta.md';
    await addPlan(dir, a, 'Alpha', [{ num: 1, title: 'One', items: [[false, 'A1']] }, { num: 2, title: 'Two', items: [[false, 'A2']] }]);
    await addPlan(dir, b, 'Beta', [{ num: 1, title: 'One', items: [[false, 'B1']] }]);
    commit(dir, 'plans', 20 * DAY);
    // Recent work is on Beta: plain next follows the thread there, but a loop on Alpha stays in Alpha.
    writeFileSync(path.join(dir, b), `${readFileSync(path.join(dir, b), 'utf8')}\nNotes.\n`);
    commit(dir, 'beta notes', 3600);
    expect((await run(dir)).pick?.key).toBe(`acme/plan:${b}`);
    let r = await run(dir, { within: 'plan:001' });
    expect(r.pick?.key).toBe(`acme/plan:${a}`);
    expect(r.within).toEqual({ scope: 'plan:001', open: 1, done: false });
    // Alpha's phases all done: the loop's stop condition, though Beta is still open (outside the scope).
    writeFileSync(path.join(dir, a), planText('Alpha', [{ num: 1, title: 'One', done: true, items: [[true, 'A1']] }, { num: 2, title: 'Two', done: true, items: [[true, 'A2']] }]));
    const o = await openFresh(openBrain(dir));
    for (const t of o.db.prepare("SELECT id FROM records WHERE type = 'task' AND title LIKE 'Plan 001%'").all()) updateRecord(o, String(t.id), { status: 'done' });
    o.db.close();
    commit(dir, 'alpha done', 60);
    r = await run(dir, { within: 'plan:001' });
    expect(r.within?.done).toBe(true);
    expect(r.pick).toBeNull();
    expect((await run(dir)).pick?.key).toBe(`acme/plan:${b}`);
    expect(() => inScope(openBrain(dir), null as never, 'nonsense')).toThrow(/--within takes/);
    // The skill: plain /next ends after one piece of work; a loop only from /next loop or /loop.
    const skill = readFileSync(path.join(__dirname, '..', 'skills', 'next', 'SKILL.md'), 'utf8');
    expect(skill).toMatch(/Never ask "want me to keep going\?" and never start a second piece of work/);
    expect(skill).toMatch(/Plain `\/next` never becomes a loop/);
  });
});

describe('loop mode on an epic', () => {
  it('keeps to the tasks tagged epic-NNN and their plans, by number or by the epic record id', async () => {
    const dir = repo('acme');
    const a = 'brain/plans/001_2026-01-01_alpha.md';
    const b = 'brain/plans/002_2026-01-01_beta.md';
    const ids = await addPlan(dir, a, 'Alpha', [{ num: 1, title: 'One', items: [[false, 'A1']] }]);
    await addPlan(dir, b, 'Beta', [{ num: 1, title: 'One', items: [[false, 'B1']] }]);
    const o = await openFresh(openBrain(dir));
    updateRecord(o, ids[1], { tags: ['epic-001'] });
    const loose = createRecord(o, { type: 'task', title: 'Loose slice', tags: ['epic-001'] });
    createRecord(o, { type: 'task', title: 'Not in the epic' });
    const epic = createRecord(o, { type: 'epic', title: 'Epic 001: One order', tags: ['epic', 'epic-001'], extra: { meta: { epic_id: '001' } } });
    o.db.close();
    // epic is a built-in type: no brain.yaml entry, and its file sits under brain/epics/.
    expect(epic.path).toMatch(/^brain\/epics\//);
    commit(dir, 'epic', 20 * DAY);
    for (const ref of ['epic:001', 'epic:1', `epic:${epic.id}`]) {
      const r = await run(dir, { within: ref, alternatives: 5 });
      const keys = [r.pick?.key, ...r.alternatives.map((c) => c.key)].sort();
      expect(keys).toEqual([`acme/${loose.id}`, `acme/plan:${a}`].sort());
      expect(r.within).toEqual({ scope: ref, open: 2, done: false });
    }
    expect((await run(dir, { within: 'epic:002' })).state).toBe('missing');
    expect((await run(dir, { within: 'epic:zzzz' })).state).toBe('missing');
  });
});

describe('a banner past the first open phase', () => {
  it('resumes where the banner is, ahead of an earlier open phase', async () => {
    const dir = repo('acme');
    const file = 'brain/plans/001_2026-01-01_x.md';
    await addPlan(dir, file, 'X', [
      { num: 1, title: 'Docs', items: [[false, 'Readme']] },
      { num: 2, title: 'Use it', items: [[false, 'Try it'], [false, 'Tally']], banner: 'Tally' },
    ]);
    commit(dir, 'plan', 3600);
    const r = await run(dir);
    expect(r.pick?.plan).toMatchObject({ phase: '2', item: 'Tally' });
  });
});

describe('safe selection', () => {
  it('resolves nested, scoped and custom paths consistently and refuses ambiguous numbers and fragments', async () => {
    const dir = repo('acme');
    writeFileSync(path.join(dir, 'brain/brain.yaml'), 'name: acme\nsettings:\n  plan:\n    roots: [brain/plans, "projects/*/plans"]\n');
    const a = 'brain/plans/web/part/002_alpha/002_alpha.md';
    const b = 'projects/ops/plans/002_beta.md';
    for (const file of [a, b]) await addPlan(dir, file, file, [{ num: 1, title: 'A' }]);
    const { resolveMeterRef } = await import('../src/core/meter.js');
    const { resolvePlanKey } = await import('../src/core/hub.js');
    const brain = openBrain(dir);
    const db = await openHubDb(brain);
    await indexHub(brain, db);
    try {
      for (const [ref, file] of [['web-part-002', a], ['ops-2', b], [a, a]]) {
        expect(next(brain, db, { within: 'plan:' + ref }).pick?.file).toBe(realpathSync.native(path.join(dir, file)));
        expect(resolveMeterRef(brain, 'plan:' + ref).file).toBe(path.join(dir, file));
        expect(resolvePlanKey(db, 'acme/plan:' + ref)).toBe('acme/plan:' + file);
      }
      expect(next(brain, db, { within: 'plan:002' })).toMatchObject({ state: 'ambiguous', confident: false, within: { done: false } });
      expect(() => resolveMeterRef(brain, 'plan:002')).toThrow(/names 2 files/);
      expect(() => resolvePlanKey(db, 'acme/plan:002')).toThrow(/names 2 files/);
      expect(next(brain, db, { within: 'plan:beta' })).toMatchObject({ state: 'missing', within: { done: false } });
    } finally { db.close(); }
  });

  it('never invites execution for a blocked search, owner action or someone else’s claim', async () => {
    const dir = repo('acme');
    const o = await openFresh(openBrain(dir));
    createRecord(o, { type: 'task', title: 'Blocked widget', status: 'blocked' });
    createRecord(o, { type: 'task', title: 'Signature', extra: { assignee: 'Sam' } });
    o.db.close();
    const file = 'brain/plans/001_live.md';
    await addPlan(dir, file, 'Live', [{ num: 1, title: 'A' }]);
    const { appendEvent, progressLog } = await import('../src/core/progress.js');
    appendEvent([progressLog(path.join(dir, 'brain'))], { session: 'a', ev: 'claim', file: path.join(dir, file), item: '1', kind: 'plan' });
    expect(await run(dir, { words: ['widget'] })).toMatchObject({ state: 'blocked', pick: null, confident: false });
    expect(await run(dir, { words: ['signature'] })).toMatchObject({ state: 'waiting', pick: null, confident: false });
    expect(await run(dir, { session: 'b', within: 'plan:1' })).toMatchObject({ state: 'waiting', pick: null, within: { done: false } });
    expect(await run(dir, { session: 'a', explain: true })).toMatchObject({ state: 'actionable', reason: 'session', explanation: expect.any(Array) });
  });
});

describe('saved recommendation responses and loops', () => {
  it('counts the latest twenty answered recommendations, excluding unknown replies', async () => {
    const { feedback } = await import('../src/core/continuation.js');
    const brain = openBrain(repo('acme'));
    expect(feedback(brain)).toMatchObject({ accepted: 0, sample: 0, unknown: 0 });
    feedback(brain, 'older', 'accepted');
    for (let i = 0; i < 20; i++) feedback(brain, 'task-' + i, i < 4 ? 'redirected' : 'accepted');
    feedback(brain, 'pending', 'unknown');
    expect(() => feedback(brain, 'task', 'invented')).toThrow();
    expect(feedback(openBrain(brain.root))).toMatchObject({ accepted: 16, sample: 20, unknown: 1 });
  });

  it('resumes the same item after interruption, accepts completion once and pauses repeated failures', async () => {
    const { loop } = await import('../src/core/continuation.js');
    const dir = repo('acme');
    const file = 'brain/plans/001_alpha.md';
    await addPlan(dir, file, 'Alpha', [{ num: 1, title: 'Import', items: [[false, 'Read'], [false, 'Map']] }]);
    await addPlan(dir, 'brain/plans/002_beta.md', 'Beta', [{ num: 1, title: 'Unrelated' }]);
    const brain = openBrain(dir);
    const db = await openHubDb(brain);
    await indexHub(brain, db);
    try {
      const stop = 'finish Alpha';
      const first = loop(brain, db, ['start', 'plan:001'], stop);
      if (!('current' in first) || !first.current) throw Error('expected a running item');
      const token = first.current;
      expect(loop(openBrain(dir), db, ['resume'])).toMatchObject({ stop, current: token, state: 'running' });
      expect(() => loop(brain, db, ['done'], undefined, undefined, 'wrong item')).toThrow();
      writeFileSync(path.join(dir, file), readFileSync(path.join(dir, file), 'utf8').replace('[ ]', '[x]'));
      loop(brain, db, ['done'], undefined, undefined, token);
      expect(loop(brain, db, ['done'], undefined, undefined, token)).toMatchObject({ completed: [token] });
      const second = loop(openBrain(dir), db, ['resume']);
      expect(second).toMatchObject({ pick: { plan: { item: 'Map' } }, scope: 'plan:001', stop });
      if (!('current' in second) || !second.current) throw Error('expected the second item');
      const fail = () => loop(brain, db, ['fail'], undefined, 'bad input', second.current);
      expect(fail()).toMatchObject({ state: 'retry', failures: 1 });
      expect(fail()).toMatchObject({ state: 'paused', failures: 2 });
      expect(loop(brain, db, ['next'])).toMatchObject({ state: 'paused', blocker: 'bad input' });
      loop(brain, db, ['stop']);
      expect(loop(brain, db, ['start', 'plan:404'], stop)).toMatchObject({ state: 'paused', pick: null });
    } finally { db.close(); }
  });
});

it('resumes across hosts without surrendering active claims or depending on a thread', async () => {
  const {appendEvent,progressLog} = await import('../src/core/progress.js');
  const dir = repo('widgets');
  const o = await openFresh(openBrain(dir));
  const task = createRecord(o,{type:'task',title:'Pack widgets'});
  o.db.close();
  const log = progressLog(path.join(dir,'brain'));
  const event = {session:'former',thread:'source',file:path.resolve(dir,task.path),kind:'task' as const,item:task.id};
  const original = process.env.T3CODE_THREAD_ID;
  try {
    process.env.T3CODE_THREAD_ID = 'destination';
    const file = (await run(dir)).pick!.file;
    appendEvent([log],{...event,file,ev:'claim'});
    expect((await run(dir,{session:'other'})).pick).toBeNull();
    appendEvent([log],{...event,file,ev:'clear'});
    expect((await run(dir)).pick?.thread).toBe('source');
    delete process.env.T3CODE_THREAD_ID;
    expect((await run(dir)).pick).toMatchObject({file});
    expect((await run(dir)).pick?.thread).toBeUndefined();
    appendEvent([log],{...event,file,ev:'claim',thread:undefined});
    appendEvent([log],{...event,file,ev:'clear',thread:undefined});
    process.env.T3CODE_THREAD_ID = 'destination';
    expect((await run(dir)).pick?.thread).toBeUndefined();
  } finally {
    if (original === undefined) delete process.env.T3CODE_THREAD_ID;
    else process.env.T3CODE_THREAD_ID = original;
  }
});
