// `reinstall-brain refresh`: the report for a plan, an epic and the repo, and its safe changes, on throwaway
// repositories only. Each change is applied only when named, re-checked at the moment it is made, and refused
// for anything locked, host-managed, owned by a running swarm, or resting on age alone.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createRecord, findRecord, initBrain, openFresh, type Opened } from '../src/core/ops.js';
import { activity, appendEvent, progressLog, readEvents } from '../src/core/progress.js';
import { openDb } from '../src/core/sqlite.js';
import { gatherRefresh } from '../src/core/refresh.js';
import { refreshCommand, showRefresh } from '../src/cli/refresh.js';
import { parseArgs } from '../src/cli/args.js';

const PLAN = [
  '# Plan: widgets', '**Status:** active', '', '## Build Order', '',
  '### Phase 1 — Make', '**Size:** M', '**Status:** done — made', '', '- [x] make', '',
  '### Phase 2 — Ship', '**Size:** S', '', '- [ ] ship', '',
  '## Session handoff 1', 'Phase 1 · abc · agent', 'made it, ship next', '',
].join('\n');
const EPIC = '---\nid: ep01\ntype: epic\ntitle: "Epic 001: widgets"\nstatus: active\ntags: [epic, epic-001]\nmeta:\n  epic_id: "001"\n---\n\n'
  + '# Epic 001: widgets\n\n## Tracks and slices\n\n### Track A: widgets\n\n'
  + '| Slice | Covers | Size | Depends on | Owns | State | Task |\n|---|---|---|---|---|---|---|\n'
  + '| S1 | Plan 001 Phase 2: ship | S | S9 | — | open | — |\n';
const HOUR = 3600_000;
const hasPython = spawnSync('python3', ['--version']).status === 0;
const env = { ...process.env };

beforeEach(() => {
  process.env.REINSTALL_BRAIN_SESSION = 'me';
  process.env.WORKTREE_SWEEP_IDLE_HOURS = '0';
  process.env.REINSTALL_BRAIN_NOTIFY = 'off';
});
afterEach(() => {
  for (const k of ['REINSTALL_BRAIN_SESSION', 'WORKTREE_SWEEP_IDLE_HOURS']) if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k];
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function fixture() {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'rb-refresh-')));
  const root = path.join(base, 'acme');
  mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'dev@example.invalid');
  git(root, 'config', 'user.name', 'Dev');
  const o = await openFresh(initBrain(root, 'acme').brain);
  const plan = 'brain/plans/001_widgets.md';
  mkdirSync(path.join(root, 'brain/plans'), { recursive: true });
  writeFileSync(path.join(root, plan), PLAN);
  mkdirSync(path.join(root, 'brain/epics'), { recursive: true });
  writeFileSync(path.join(root, 'brain/epics/001_widgets.md'), EPIC);
  const meta = { plan_path: plan };
  const t1 = createRecord(o, { type: 'task', title: 'Plan 001 Phase 1: Make', extra: { meta } });
  const t2 = createRecord(o, { type: 'task', title: 'Plan 001 Phase 2: Ship', extra: { meta, status: 'done' } });
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'Start widgets');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'Plan 001: ship the widget');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'Unrelated tidy');
  const run = async (...args: string[]) => {
    const a = parseArgs(args);
    return refreshCommand(o, a.positional, a);
  };
  return { base, root, o, plan, t1, t2, run };
}

const claim = (o: Opened, session: string, file: string, item: string, t: string, extra: Record<string, unknown> = {}) =>
  appendEvent([progressLog(o.brain.dir)], { ev: 'claim', session, ref: 'plan:001', file, kind: 'plan', root: o.brain.root, item, mark: 'm', t, ...extra });
const ids = (r: { findings: { id: string }[] }) => r.findings.map((f) => f.id);

describe('refresh', () => {
  it('reconciles one plan against its tasks, handoffs and git, the same way every time', async () => {
    const { root, o, plan, t1, t2, run } = await fixture();
    try {
      const r = await run('plan:001');
      expect(r.report.scope).toMatchObject({ kind: 'plan', file: plan });
      expect(r.report.plans[0].phases.map((p) => [p.num, p.done, p.task?.id, p.ready])).toEqual([['1', true, t1.id, false], ['2', false, t2.id, true]]);
      const f = Object.fromEntries(r.report.findings.map((x) => [x.id, x]));
      expect(f[`task:${t1.id}:close`].action).toEqual({ kind: 'close-task', needs: 'evidence' });
      expect(f[`phase:${plan}:2:task-done`].action).toBeNull();
      expect(f[`handoff:${plan}:1`].kind).toBe('stale-handoff');
      expect(f[`plan:${plan}:commits`].evidence).toEqual([expect.stringMatching(/Plan 001: ship the widget$/)]);
      expect(ids(r.report)).toEqual([...ids(r.report)].sort());
      const again = await run('plan:001');
      expect(again.report.findings).toEqual(r.report.findings);
      expect(showRefresh(r)).toContain(`task:${t1.id}:close`);
      writeFileSync(path.join(root, plan), PLAN.replace('Phase 1 · abc', 'Superseded 2026-01-01\nPhase 1 · abc'));
      expect(ids((await run('plan:001')).report)).not.toContain(`handoff:${plan}:1`);
    } finally { o.db.close(); }
  });

  it('applies only named changes, previews without --yes, and refuses the whole call on an unknown id', async () => {
    const { o, t1, run } = await fixture();
    try {
      const id = `task:${t1.id}:close`;
      await expect(run('plan:001', '--yes')).rejects.toThrow(/need --select/);
      const preview = await run('plan:001', '--select', id);
      expect(preview.applied).toBeNull();
      expect(findRecord(o, t1.id)?.status).toBe('active');
      await expect(run('plan:001', '--select', id, '--select', 'task:nope:close', '--yes')).rejects.toThrow(/no finding task:nope/);
      expect(findRecord(o, t1.id)?.status).toBe('active');
      await expect(run('plan:001', '--select', 'handoff:brain/plans/001_widgets.md:1', '--yes')).rejects.toThrow(/needs judgement/);
      const done = await run('plan:001', '--select', id, '--yes', '--author', 'tester');
      expect(done.applied).toEqual([expect.objectContaining({ id, ok: true })]);
      expect(findRecord(o, t1.id)?.status).toBe('done');
      expect(ids((await run('plan:001')).report)).not.toContain(id);
    } finally { o.db.close(); }
  });

  it('clears another session claim only with evidence or the owner word, and never revives its other claims', async () => {
    const { root, o, plan, run } = await fixture();
    const file = path.join(root, plan);
    const old = new Date(Date.now() - 30 * HOUR).toISOString();
    try {
      claim(o, 'gone', file, '1', old); // phase 1 reads done: evidence
      claim(o, 'gone', file, '2', old); // age alone
      claim(o, 'busy', file, '2', new Date().toISOString()); // live, no evidence: not even a finding
      const r = await run('plan:001');
      const f = Object.fromEntries(r.report.findings.map((x) => [x.id, x]));
      expect(f['claim:gone:plan:001:1']).toMatchObject({ kind: 'claim-settled', action: { needs: 'evidence' } });
      expect(f['claim:gone:plan:001:2']).toMatchObject({ kind: 'claim-stale', action: { needs: 'owner-confirmation' } });
      expect(Object.keys(f).some((k) => k.startsWith('claim:busy'))).toBe(false);
      await expect(run('plan:001', '--select', 'claim:busy:plan:001:2', '--yes')).rejects.toThrow(/no finding/);
      await expect(run('plan:001', '--select', 'claim:gone:plan:001:2', '--yes')).rejects.toThrow(/owner-confirmed/);
      const done = await run('plan:001', '--select', 'claim:gone:plan:001:1', '--yes');
      expect(done.applied?.[0]).toMatchObject({ ok: true });
      const events = readEvents(progressLog(o.brain.dir));
      expect(events.at(-1)).toMatchObject({ ev: 'clear', session: 'gone', item: '1', by: 'me' });
      // The foreign clear does not count as the session at work: its other claim stays stale.
      expect(activity(events).claims.map((c) => `${c.session}:${c.item}`)).toEqual(['busy:2']);
      await run('plan:001', '--select', 'claim:gone:plan:001:2', '--owner-confirmed', '--yes');
      expect(activity(readEvents(progressLog(o.brain.dir)), 0).claims.map((c) => c.session)).toEqual(['busy']);
    } finally { o.db.close(); }
  });

  it('ends a lost job watch only when its monitor is confirmed gone', async () => {
    const { root, o, run } = await fixture();
    const t = new Date(Date.now() - HOUR).toISOString();
    const spec = (name: string) => ({ name, measure: { kind: 'lines' as const, file: path.join(root, 'x') }, total: null, alive: null,
      stall_min: 15, ref: null, file: null, kind: null, item: null, root, from: root });
    try {
      const dead = spawnSync('true').pid;
      appendEvent([progressLog(o.brain.dir)], { ev: 'job_start', session: 'other', job: 'j-dead', spec: spec('dead'), pid: dead, t });
      appendEvent([progressLog(o.brain.dir)], { ev: 'job_start', session: 'other', job: 'j-alive', spec: spec('alive'), pid: process.pid, t });
      const r = await run();
      const f = Object.fromEntries(r.report.findings.map((x) => [x.id, x]));
      expect(f['job:j-dead'].action).toEqual({ kind: 'stop-job', needs: 'evidence' });
      expect(f['job:j-alive'].action).toBeNull();
      await expect(run('--select', 'job:j-alive', '--yes')).rejects.toThrow(/no safe change/);
      expect((await run('--select', 'job:j-dead', '--yes')).applied?.[0].ok).toBe(true);
      expect(ids((await run()).report)).not.toContain('job:j-dead');
    } finally { o.db.close(); }
  });

  it('takes an epic with the plans it covers, and reports its dependency gaps', async () => {
    const { o, plan, t1, run } = await fixture();
    try {
      const r = await run('epic:001');
      expect(r.report.scope.kind).toBe('epic');
      expect(r.report.plans.map((p) => p.file)).toEqual([plan]);
      expect(ids(r.report)).toContain(`task:${t1.id}:close`);
      expect(r.report.findings.find((f) => f.kind === 'dependency' && f.subject.endsWith('#S1'))).toBeTruthy();
      const repo = await run();
      expect(repo.report.epics.map((e) => e.file)).toEqual(['brain/epics/001_widgets.md']);
    } finally { o.db.close(); }
  });

  it.skipIf(!hasPython || spawnSync('lsof', ['-v']).error)('removes a selected landed worktree and protects locked, host-managed and running-swarm ones', async () => {
    const { base, root, o, run } = await fixture();
    const wt = (name: string, branch: string, at = path.join(base, 'wt', name)) => {
      mkdirSync(path.dirname(at), { recursive: true });
      git(root, 'worktree', 'add', '-q', '-b', branch, at);
      return at;
    };
    try {
      const landed = wt('landed', 'landed');
      const locked = wt('locked', 'locked');
      git(root, 'worktree', 'lock', '--reason', 'held by hand', locked);
      const hosted = wt('hosted-one', 'hosted');
      const agent = wt('agent-abc', 'agent', path.join(root, '.claude', 'worktrees', 'agent-abc'));
      const swarmed = wt('swarm-unit', 'swarm/001-u1');
      const claimed = wt('claimed', 'claimed');
      claim(o, 'another', path.join(root, 'brain/plans/002_other.md'), '2', new Date().toISOString(), { worktree: claimed });
      const ignored = wt('ignored', 'ignored');
      appendFileSync(path.join(root, '.git/info/exclude'), '\nlocal-data\n');
      writeFileSync(path.join(ignored, 'local-data'), 'keep');
      const dirty = wt('dirty', 'dirty');
      writeFileSync(path.join(dirty, 'wip.txt'), 'unsaved');
      appendFileSync(path.join(root, 'brain/brain.yaml'), "settings:\n  refresh:\n    hostManaged:\n      - '*/hosted-*'\n");
      const db = await openDb(path.join(root, 'brain/.local/swarm.db'));
      db.exec(readFileSync(path.join(__dirname, '..', 'skills/swarm/schema.sql'), 'utf8'));
      db.prepare("INSERT INTO swarm_runs(plan_id, plan_path, status) VALUES ('001', 'brain/plans/001_widgets.md', 'running')").run();
      db.close();

      const r = await run();
      expect(r.report.worktrees.available).toBe(true);
      const row = (p: string) => r.report.worktrees.rows.find((x) => x.path === realpathSync(p))!;
      expect(row(landed)).toMatchObject({ verdict: 'remove', removable: true, protected_by: [] });
      expect(row(locked).protected_by).toContain('locked (live lock)');
      expect(row(hosted).protected_by).toContain('host-managed');
      expect(row(agent).protected_by).toContain('host-managed');
      expect(row(swarmed).protected_by).toContain('a running swarm owns its branch');
      const scoped = await run('plan:001');
      expect(scoped.report.worktrees.rows.find((w) => w.path === claimed)?.protected_by).toContain('an unresolved claim names it');
      expect(row(ignored).removable).toBe(false);
      expect(row(dirty)).toMatchObject({ verdict: 'keep', removable: false });
      expect(r.report.swarm.runs.map((x) => x.status)).toEqual(['running']);
      const removable = r.report.findings.filter((f) => f.action?.kind === 'remove-worktree').map((f) => f.subject);
      expect(removable).toEqual([realpathSync(landed)]);
      for (const p of [locked, hosted, swarmed])
        await expect(run('--select', `worktree:${realpathSync(p)}`, '--yes')).rejects.toThrow(/no safe change/);

      const done = await run('--select', `worktree:${realpathSync(landed)}`, '--yes');
      expect(done.applied?.[0]).toMatchObject({ ok: true });
      expect(existsSync(landed)).toBe(false);
      for (const p of [locked, hosted, agent, swarmed, dirty]) expect(existsSync(p)).toBe(true);
      expect(git(root, 'branch', '--list', 'landed')).toContain('landed');
    } finally { o.db.close(); }
  }, 120_000);
});
