// Background jobs on generic fixtures (a widgets plan): measures, the events' fold, the monitor (run in this
// process with a short sample time, and once detached through the built CLI), and what meter, the overview and
// the navigator show. Notifications go to stub `osascript` / `notify-send` scripts on PATH, so nothing pops up.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { initBrain } from '../src/core/ops.js';
import { openBrain } from '../src/core/brain.js';
import { meter } from '../src/core/meter.js';
import { renderMeter, renderOverview } from '../src/core/meter-render.js';
import { brainOverview, meterOverview } from '../src/core/meter-hub.js';
import { buildMachine, frameFor, renderFrame, step, type NavState } from '../src/core/meter-nav.js';
import { activity, appendEvent, progressLog, readEvents } from '../src/core/progress.js';
import {
  jobFigures, jobsFrom, parseMeasure, rateOf, readMeasure, runMonitor, startJob, stopJob, machineJobs, LOST_AFTER_MS, type Measure,
} from '../src/core/jobs.js';
import { jobCommand } from '../src/cli/live.js';
import { packageRoot } from '../src/core/wire.js';

vi.setConfig({ testTimeout: 30000 });

const PLAN = [
  '# Plan: widgets', '', '## Build Order', '',
  '### Phase 1 — Parts', '**Size:** M', '- [ ] make parts', '',
  '### Phase 2 — Paint',
  '| Unit | Covers | Size | Depends | State |', '|---|---|---|---|---|',
  '| U1 | primer | M | none | open |', '| U2 | colour | S | U1 | open |', '',
].join('\n');

const OPTS = { width: 100, color: false, detail: false };
let root: string;
let tmp: string;
let notified: string;
const saved: Record<string, string | undefined> = {};
const ENV = ['PATH', 'REINSTALL_BRAIN_CONFIG_DIR', 'REINSTALL_BRAIN_SESSION', 'REINSTALL_BRAIN_NOTIFY', 'REINSTALL_BRAIN_JOB_SAMPLE_MS'];

beforeEach(() => {
  for (const k of ENV) saved[k] = process.env[k];
  tmp = mkdtempSync(path.join(os.tmpdir(), 'rb-jobs-'));
  root = path.join(tmp, 'acme');
  mkdirSync(root);
  execFileSync('git', ['init', '-q', root]);
  initBrain(root, 'acme');
  mkdirSync(path.join(root, 'brain', 'plans'), { recursive: true });
  writeFileSync(path.join(root, 'brain', 'plans', '001_2026-01-01_widgets.md'), PLAN);
  // Stub notifiers: each call is a line in notified.txt.
  const bin = path.join(tmp, 'bin');
  mkdirSync(bin);
  notified = path.join(tmp, 'notified.txt');
  for (const name of ['osascript', 'notify-send']) {
    writeFileSync(path.join(bin, name), `#!/bin/sh\necho "$*" >> "${notified}"\n`);
    chmodSync(path.join(bin, name), 0o755);
  }
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  process.env.REINSTALL_BRAIN_CONFIG_DIR = path.join(tmp, 'cfg');
  process.env.REINSTALL_BRAIN_SESSION = 'sess-jobs';
  delete process.env.REINSTALL_BRAIN_NOTIFY;
});
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const log = () => progressLog(path.join(root, 'brain'));
const notes = () => (existsSync(notified) ? readFileSync(notified, 'utf8').trim().split('\n') : []);
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const PLAN_FILE = () => path.join(root, 'brain', 'plans', '001_2026-01-01_widgets.md');

describe('measures', () => {
  it('parses each measure, paths made absolute, and refuses bad ones', () => {
    expect(parseMeasure('lines:out/rows.csv', '/w')).toEqual({ kind: 'lines', file: '/w/out/rows.csv' });
    expect(parseMeasure('bytes:/abs/f.bin', '/w')).toEqual({ kind: 'bytes', file: '/abs/f.bin' });
    expect(parseMeasure('files:tiles:*.png', '/w')).toEqual({ kind: 'files', dir: '/w/tiles', glob: '*.png' });
    expect(parseMeasure('files:tiles', '/w')).toEqual({ kind: 'files', dir: '/w/tiles', glob: null });
    expect(parseMeasure('log:job.log:done (\\d+) of', '/w')).toEqual({ kind: 'log', file: '/w/job.log', regex: 'done (\\d+) of' });
    expect(() => parseMeasure('rows:x', '/w')).toThrow(/--count takes/);
    expect(() => parseMeasure('log:job.log:done \\d+', '/w')).toThrow(/capture group/);
  });

  it('reads lines (a growing file incrementally), bytes, files by glob, a log number, and a command only when allowed', () => {
    const f = path.join(tmp, 'rows.txt');
    writeFileSync(f, 'a\nb\n');
    const lines: Measure = { kind: 'lines', file: f };
    expect(readMeasure(lines)).toBe(2);
    appendFileSync(f, 'c\nd\ne\n');
    expect(readMeasure(lines)).toBe(5);
    writeFileSync(f, 'x\n'); // rewritten smaller: counted again from the start
    expect(readMeasure(lines)).toBe(1);
    expect(readMeasure({ kind: 'bytes', file: f })).toBe(2);
    expect(readMeasure({ kind: 'lines', file: path.join(tmp, 'none') })).toBeNull();
    const d = path.join(tmp, 'tiles');
    mkdirSync(d);
    for (const n of ['a.png', 'b.png', 'c.txt', '.d.png']) writeFileSync(path.join(d, n), '');
    expect(readMeasure({ kind: 'files', dir: d, glob: '*.png' })).toBe(2);
    expect(readMeasure({ kind: 'files', dir: d, glob: null })).toBe(3);
    const lg = path.join(tmp, 'job.log');
    writeFileSync(lg, 'start\nprocessed 1,200 rows\nprocessed 3,450 rows\nwarn\n');
    expect(readMeasure({ kind: 'log', file: lg, regex: 'processed ([\\d,]+) rows' })).toBe(3450);
    const cmd: Measure = { kind: 'cmd', cmd: 'echo "count: 42"', cwd: tmp };
    expect(readMeasure(cmd)).toBeNull();
    expect(readMeasure(cmd, true)).toBe(42);
    expect(readMeasure({ kind: 'cmd', cmd: 'exit 3', cwd: tmp }, true)).toBeNull();
  });
});

describe('the fold', () => {
  it('rate over recent samples, time left, stall and recovery, end, and a lost monitor', () => {
    expect(rateOf([{ t: 0, n: 0 }, { t: 60_000, n: 120 }])).toBe(120);
    expect(rateOf([{ t: 0, n: 0 }, { t: 10_000, n: 5 }])).toBeNull();
    expect(rateOf([{ t: 0, n: 0 }, { t: 20_000, n: 5 }])).toBe(15);
    const spec = { name: 'import', measure: { kind: 'lines', file: '/x' } as Measure, total: 1000, alive: null, stall_min: 15, ref: null, file: null, kind: null, item: null, root, from: root };
    const L = [log()];
    appendEvent(L, { t: ago(10 * 60_000), ev: 'job_start', session: 's', job: 'j1', spec });
    appendEvent(L, { t: ago(4 * 60_000), ev: 'job_sample', session: 's', job: 'j1', count: 100 });
    appendEvent(L, { t: ago(2 * 60_000), ev: 'job_sample', session: 's', job: 'j1', count: 300 });
    let [j] = jobsFrom(readEvents(log()));
    expect(j.state).toBe('running');
    expect(Math.round(j.rate!)).toBe(100);
    expect(Math.round(j.eta_min!)).toBe(7);
    expect(jobFigures(j)).toMatch(/^300\/1,000 30% · 100\/min · 7m left · running · 2m ago$/);
    appendEvent(L, { t: ago(60_000), ev: 'job_stall', session: 's', job: 'j1', count: 300, minutes: 15 });
    expect(jobsFrom(readEvents(log()))[0].state).toBe('stalled');
    appendEvent(L, { t: ago(30_000), ev: 'job_sample', session: 's', job: 'j1', count: 310, moved: true });
    expect(jobsFrom(readEvents(log()))[0].state).toBe('running');
    appendEvent(L, { ev: 'job_end', session: 's', job: 'j1', state: 'done', count: 1000 });
    [j] = jobsFrom(readEvents(log()));
    expect(j.state).toBe('done');
    expect(jobFigures(j)).toMatch(/^1,000\/1,000 100% · took 10m · done$/);
    // No total: no percent, count and elapsed only.
    appendEvent(L, { t: ago(LOST_AFTER_MS + 120_000), ev: 'job_start', session: 's', job: 'j2', spec: { ...spec, total: null } });
    appendEvent(L, { t: ago(LOST_AFTER_MS + 60_000), ev: 'job_sample', session: 's', job: 'j2', count: 7 });
    const j2 = jobsFrom(readEvents(log())).find((x) => x.id === 'j2')!;
    expect(j2.state).toBe('lost');
    expect(jobFigures(j2)).toMatch(/^7 · \d+m elapsed · monitor gone · \d+m ago$/);
    // Job events never keep a session's claims alive.
    expect(activity(readEvents(log())).last.has('s')).toBe(false);
  });
});

describe('the monitor (in this process, short samples)', () => {
  const start = (o: Partial<Parameters<typeof startJob>[0]> & { measure: Measure }) =>
    startJob({ name: 'toy', total: null, alive: null, stall_min: 15, target: null, from: root, monitor: null, ...o });
  const quiet = { sampleMs: 100, say: () => {} };

  it('finishes when the process is gone: done at the total, notified once, then returns', async () => {
    const f = path.join(tmp, 'out.txt');
    const marker = `rbjobtest${process.pid}a`;
    const child = spawn('/bin/sh', ['-c', `for i in 1 2 3 4; do echo r >> "${f}"; sleep 0.2; done # ${marker}`], { stdio: 'ignore' });
    const { id } = start({ measure: { kind: 'lines', file: f }, total: 4, alive: `[r]bjobtest${process.pid}a` });
    const state = await runMonitor(id, log(), quiet);
    expect(state).toBe('done');
    const evs = readEvents(log()).filter((e) => e.job === id);
    expect(evs.at(-1)).toMatchObject({ ev: 'job_end', state: 'done', count: 4 });
    expect(notes()).toHaveLength(1);
    expect(notes()[0]).toMatch(/Job done: toy/);
  });

  it('ended short of the total; stalled once while alive and still watched; stop ends it', async () => {
    const f = path.join(tmp, 'short.txt');
    writeFileSync(f, 'a\n');
    const { id } = start({ measure: { kind: 'lines', file: f }, total: 10, alive: `[n]o-such-process-${process.pid}` });
    expect(await runMonitor(id, log(), quiet)).toBe('ended');
    expect(notes()[0]).toMatch(/Job ended: toy/);

    // Stall: alive (this test's own node process), the count never moves.
    const g = path.join(tmp, 'still.txt');
    writeFileSync(g, 'a\n');
    const { id: id2 } = start({ name: 'still', measure: { kind: 'lines', file: g }, alive: null, stall_min: 0.02 });
    const run = runMonitor(id2, log(), quiet);
    await new Promise((r) => setTimeout(r, 1700));
    const mid = jobsFrom(readEvents(log())).find((j) => j.id === id2)!;
    expect(mid.state).toBe('stalled');
    expect(readEvents(log()).filter((e) => e.job === id2 && e.ev === 'job_stall')).toHaveLength(1);
    // It keeps watching: a move brings it back to running.
    appendFileSync(g, 'b\n');
    await new Promise((r) => setTimeout(r, 400));
    expect(jobsFrom(readEvents(log())).find((j) => j.id === id2)!.state).toBe('running');
    stopJob(id2, 'failed');
    expect(await run).toBe('failed');
    expect(notes().filter((n) => /stalled: still/.test(n)).length).toBeGreaterThanOrEqual(1);
  });

  it('a --count-cmd job runs its command in the monitor and is done at the total; 48 hours ends the watch', async () => {
    const f = path.join(tmp, 'n.txt');
    writeFileSync(f, '5');
    const { id } = start({ name: 'db rows', measure: { kind: 'cmd', cmd: `cat "${f}"`, cwd: tmp }, total: 8 });
    const run = runMonitor(id, log(), quiet);
    await new Promise((r) => setTimeout(r, 300));
    expect(jobsFrom(readEvents(log())).find((j) => j.id === id)!.count).toBe(5);
    writeFileSync(f, '8');
    expect(await run).toBe('done');
    expect(notes().at(-1)).toMatch(/Job done: db rows/);

    const { id: id3 } = start({ name: 'long', measure: { kind: 'bytes', file: f } });
    let t = Date.now();
    const state = await runMonitor(id3, log(), { ...quiet, now: () => t, sleep: async () => { t += 3600_000; } });
    expect(state).toBe('expired');
    expect(readEvents(log()).filter((e) => e.job === id3 && e.ev === 'job_end')[0].state).toBe('expired');
  });

  it('REINSTALL_BRAIN_NOTIFY=off sends nothing', async () => {
    process.env.REINSTALL_BRAIN_NOTIFY = 'off';
    const f = path.join(tmp, 'o.txt');
    writeFileSync(f, '1\n2\n');
    const { id } = start({ measure: { kind: 'lines', file: f }, total: 2 });
    expect(await runMonitor(id, log(), quiet)).toBe('done');
    expect(notes()).toEqual([]);
  });
});

describe('meter, the overview and the navigator', () => {
  it('a job for an item hangs under its row; one without an item is in Jobs; no total, no bar', () => {
    const out = path.join(tmp, 'rows.txt');
    writeFileSync(out, 'a\nb\nc\n');
    const scope = openBrain(root);
    const a = jobCommand(['start', 'primer rows', 'U1'], { for: 'plan:001', count: `lines:${out}`, total: '12' }, root, null);
    const id = (a.lines[0]);
    expect(id).toMatch(/^[0-9a-f]{6}$/);
    jobCommand(['start', 'tiles'], { count: `files:${tmp}:*.txt` }, root, null);
    const text = renderMeter(meter(scope, 'plan:001'), OPTS);
    const lines = text.split('\n');
    const phase2 = lines.findIndex((l) => /^\s*◆?\s*2\s/.test(l));
    expect(lines[phase2 + 1]).toMatch(/^ {4}⧗ primer rows \(U1\) {2}███░░░░░░░ {2}3\/12 25% · \d+s elapsed · running · /);
    const jobsAt = lines.indexOf('Jobs');
    expect(jobsAt).toBeGreaterThan(phase2);
    expect(lines[jobsAt + 1]).toMatch(/^ {2}⧗ tiles {2}\d+ · \d+s elapsed · running/);
    expect(lines[jobsAt + 1]).not.toMatch(/[█░%]/);
    // A job of the same brain shows under its item in any ref; --json carries them.
    expect(meter(scope, 'plan:001').jobs!.map((j) => j.name)).toEqual(['tiles']);

    const o = meterOverview(scope);
    expect(o.jobs.map((j) => j.name)).toEqual(['primer rows', 'tiles']);
    const ov = renderOverview(o, OPTS);
    expect(ov).toMatch(/\nJobs\n {2}⧗ primer rows \(plan:001 U1\) {2}███/);

    // The navigator's brain level: a Jobs row that opens to one row per job.
    const tree = buildMachine([], [root]);
    const b = tree.loose[0];
    expect(b.overview.jobs).toHaveLength(2);
    let state: NavState = { path: [b.id], sel: {}, expanded: [], detail: false };
    let frame = renderFrame(frameFor(tree, state, null), { width: 100, height: 30, color: false });
    expect(frame.some((l) => /▸ Jobs: 2 running/.test(l))).toBe(true);
    state = step(tree, state, 'bottom').state;
    state = step(tree, state, 'open').state;
    frame = renderFrame(frameFor(tree, state, null), { width: 100, height: 30, color: false });
    expect(frame.some((l) => /▾ Jobs/.test(l))).toBe(true);
    expect(frame.some((l) => /⧗ primer rows \(plan:001 U1\)/.test(l))).toBe(true);
    expect(brainOverview(scope).jobs).toHaveLength(2);

    // job list and job stop work from anywhere on the machine.
    expect(machineJobs().map((j) => j.name).sort()).toEqual(['primer rows', 'tiles']);
    expect(jobCommand(['stop', id], { state: 'done' }, tmp, null).lines[0]).toMatch(/primer rows\): done/);
    expect(jobCommand(['list'], {}, tmp, null).lines).toHaveLength(1);
    expect(() => jobCommand(['stop', id], {}, tmp, null)).toThrow(/already ended/);
    expect(() => jobCommand(['start', 'x'], {}, root, null)).toThrow(/one of --count/);
    expect(() => jobCommand(['start', 'x'], { for: 'plan:001', count: 'lines:x' }, root, null)).toThrow(/a ref and an item/);
    expect(() => jobCommand(['start', 'x', 'U9'], { for: 'plan:001', count: 'lines:x' }, root, null)).toThrow(/no item U9/);
  });
});

describe('job start through the built CLI: a detached monitor', () => {
  const cli = path.join(packageRoot(), 'dist', 'cli', 'brain.js');
  const built = existsSync(cli);
  it.skipIf(!built)('watches a toy job to its end, notifies, writes job_end and exits on its own', async () => {
    const f = path.join(tmp, 'toy.txt');
    const marker = `rbjobcli${process.pid}`;
    const env = { ...process.env, REINSTALL_BRAIN_JOB_SAMPLE_MS: '200' };
    const toy = spawn('/bin/sh', ['-c', `for i in 1 2 3 4 5 6; do echo r >> "${f}"; sleep 0.25; done # ${marker}`], { stdio: 'ignore' });
    const r = spawnSync(process.execPath, [cli, 'job', 'start', 'toy', '--for', 'plan:001', '1', '--count', `lines:${f}`, '--total', '6', '--alive', `[r]bjobcli${process.pid}`], { cwd: root, env, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    const id = r.stdout.split('\n')[0];
    const monitorUp = () => spawnSync('pgrep', ['-f', `job monitor ${id}`]).status === 0;
    expect(monitorUp()).toBe(true);
    const once = spawnSync(process.execPath, [cli, 'meter', 'plan:001', '--once'], { cwd: root, env, encoding: 'utf8' }).stdout;
    expect(once).toMatch(/⧗ toy {2}\S+ {2}\d\/6 /);
    if (toy.exitCode === null) await new Promise((res) => toy.once('exit', res));
    const until = Date.now() + 5000;
    while (monitorUp() && Date.now() < until) await new Promise((res) => setTimeout(res, 100));
    expect(monitorUp()).toBe(false);
    const end = readEvents(log()).filter((e) => e.job === id && e.ev === 'job_end');
    expect(end).toEqual([expect.objectContaining({ state: 'done', count: 6 })]);
    expect(notes()).toEqual([expect.stringMatching(/Job done: toy/)]);
    expect(readFileSync(path.join(root, 'brain', '.local', 'jobs', `${id}.log`), 'utf8')).toMatch(/done: toy \(plan:001 1\): finished at 6\/6/);
  });
});
