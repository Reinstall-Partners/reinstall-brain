// Background jobs on generic fixtures (a widgets plan): measures, the events' fold, the monitor (run in this
// process with a short sample time, and once detached through the built CLI), and what meter, the overview and
// the navigator show. Notifications go to stub `osascript` / `notify-send` scripts on PATH, so nothing pops up.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, existsSync, chmodSync, rmSync, symlinkSync, realpathSync } from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { initBrain } from '../src/core/ops.js';
import { openBrain } from '../src/core/brain.js';
import { meter, meterFile } from '../src/core/meter.js';
import { renderMeter, renderOverview } from '../src/core/meter-render.js';
import { brainOverview, meterOverview } from '../src/core/meter-hub.js';
import { buildMachine, frameFor, renderFrame, step, type NavState } from '../src/core/meter-nav.js';
import { activity, appendEvent, progressLog, readEvents } from '../src/core/progress.js';
import {
  jobFigures, jobsFrom, parseMeasure, rateOf, readMeasure, runMonitor, startJob, stopJob, machineJobs, LOST_AFTER_MS, type Measure,
  sampleMeasure, runCountCmd, parseCount, selfCommand, shownJobs, measureText, notify, ALIVE_GRACE_MS, EXPIRE_AFTER_MS, type Job,
} from '../src/core/jobs.js';
import { jobLine } from '../src/core/meter-render.js';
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
    return (async () => {
      expect(await sampleMeasure(cmd)).toBe(42);
      expect(await sampleMeasure({ kind: 'cmd', cmd: 'exit 3', cwd: tmp })).toBeNull();
    })();
  });
});

describe('the fold', () => {
  it('rate over recent samples, time left, stall and recovery, end, and a lost monitor', () => {
    expect(rateOf([{ t: 0, n: 0 }, { t: 60_000, n: 120 }])).toBe(120);
    expect(rateOf([{ t: 0, n: 0 }, { t: 10_000, n: 5 }])).toBeNull();
    expect(rateOf([{ t: 0, n: 0 }, { t: 20_000, n: 5 }])).toBe(15);
    const spec = { name: 'import', measure: { kind: 'lines', file: '/x' } as Measure, total: 1000, alive: null, stall_min: 15, ref: null, file: null, kind: null, item: null, root, from: root };
    const L = [log()];
    // One base time: samples exactly 2 minutes apart, however slow the machine (the rate prints as 100, not 100.1).
    const base = Date.now();
    const at = (ms: number) => new Date(base - ms).toISOString();
    appendEvent(L, { t: at(10 * 60_000), ev: 'job_start', session: 's', job: 'j1', spec });
    appendEvent(L, { t: at(4 * 60_000), ev: 'job_sample', session: 's', job: 'j1', count: 100 });
    appendEvent(L, { t: at(2 * 60_000), ev: 'job_sample', session: 's', job: 'j1', count: 300 });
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
    // Past the grace a process never seen is gone.
    expect(await runMonitor(id, log(), { ...quiet, now: () => Date.now() + ALIVE_GRACE_MS })).toBe('ended');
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
  it('keeps a job from another project above both plan and epic titles', () => {
    jobCommand(['start', 'sync'], { count: `lines:${PLAN_FILE()}` }, root, null);
    for (const kind of ['epic', 'plan'] as const) {
      const other = path.join(tmp, 'other');
      const file = path.join(other, 'brain', kind + 's', '002_2026-01-01_other.md');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, kind === 'plan' ? PLAN : '# Epic 002: other\n\n### Track A: parts\n');
      const report = meterFile(file, kind, { root: other });
      expect(renderMeter(report, OPTS, machineJobs())).toMatch(/^Active jobs\n  ⧗ sync \(acme\).*\n\n/);
      expect(report.jobs).toBeUndefined();
    }
  });

  it('active jobs lead each view, finished jobs stay below, and only totals get bars', () => {
    const out = path.join(tmp, 'rows.txt');
    writeFileSync(out, 'a\nb\nc\n');
    const scope = openBrain(root);
    const a = jobCommand(['start', 'primer rows', 'U1'], { for: 'plan:001', count: `lines:${out}`, total: '12' }, root, null);
    const id = (a.lines[0]);
    expect(id).toMatch(/^[0-9a-f]{6}$/);
    jobCommand(['start', 'tiles'], { count: `files:${tmp}:*.txt` }, root, null);
    const text = renderMeter(meter(scope, 'plan:001'), OPTS, machineJobs());
    const lines = text.split('\n');
    const phase2 = lines.findIndex((l) => /^\s*◆?\s*2\s/.test(l));
    expect(lines[0]).toBe('Active jobs');
    expect(lines[1]).toMatch(/^ {2}⧗ primer rows \(U1\) {2}███░░░░░░░ {2}3\/12 25%/);
    expect(lines[2]).toMatch(/^ {2}⧗ tiles {2}\d+ · \d+s elapsed · running/);
    expect(lines[2]).not.toMatch(/[█░%]/);
    expect(phase2).toBeGreaterThan(2);
    expect(text.match(/⧗/g)).toHaveLength(2);
    expect(meter(scope, 'plan:001').jobs!.map((j) => j.name)).toEqual(['tiles']);

    const o = meterOverview(scope);
    expect(o.jobs.map((j) => j.name)).toEqual(['primer rows', 'tiles']);
    const ov = renderOverview(o, OPTS);
    expect(ov).toMatch(/^Active jobs\n {2}⧗ primer rows \(plan:001 U1\) {2}███/);

    const tree = buildMachine([], [root]);
    const b = tree.loose[0];
    const state: NavState = { path: [b.id], sel: {}, expanded: [], detail: false };
    const screen = { width: 100, height: 12, color: false };
    for (const path of [[], [b.id]]) {
      const frame = renderFrame(frameFor(tree, { ...state, path }, null), screen);
      expect(frame[2]).toContain('⧗ primer rows');
      expect(frame[3]).toContain('⧗ tiles');
    }
    const hubTree = buildMachine([root], []);
    const hubFrame = frameFor(hubTree, { ...state, path: [hubTree.hubs[0].id] }, null);
    expect(hubFrame.rows?.[0].note).toBe(`${b.name} plan:001 U1`);
    expect(brainOverview(scope).jobs).toHaveLength(2);

    // job list and job stop work from anywhere on the machine.
    expect(machineJobs().map((j) => j.name).sort()).toEqual(['primer rows', 'tiles']);
    expect(jobCommand(['stop', id], { state: 'done' }, tmp, null).lines[0]).toMatch(/primer rows\): done/);
    const mixed = renderOverview(meterOverview(scope), OPTS);
    expect(mixed.indexOf('⧗ tiles')).toBeLessThan(mixed.indexOf('progress'));
    expect(mixed.indexOf('⧗ primer rows')).toBeGreaterThan(mixed.indexOf('progress'));
    const updated = buildMachine([], [root]);
    const bottom = step(updated, state, 'bottom').state;
    const opened = step(updated, bottom, 'open').state;
    expect(renderFrame(frameFor(updated, opened, null), screen).join('\n')).toMatch(/▾ Jobs: 1 done\n.*⧗ primer rows/);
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
    // Through a bin link with no .js, as npm and setup install it (`rb`, `reinstall-brain`).
    const bin = path.join(tmp, 'binlink');
    mkdirSync(bin);
    chmodSync(cli, 0o755); // as npm leaves a bin's target
    symlinkSync(cli, path.join(bin, 'rb'));
    env.PATH = `${path.dirname(process.execPath)}${path.delimiter}${env.PATH}`;
    const r = spawnSync(path.join(bin, 'rb'), ['job', 'start', 'toy', '--for', 'plan:001', '1', '--count', `lines:${f}`, '--total', '6', '--alive', `[r]bjobcli${process.pid}`], { cwd: root, env, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    const id = r.stdout.split('\n')[0];
    const monitorUp = () => spawnSync('pgrep', ['-f', `job monitor ${id}`]).status === 0;
    expect(monitorUp()).toBe(true);
    const once = spawnSync(process.execPath, [cli, 'meter', 'plan:001', '--once'], { cwd: root, env, encoding: 'utf8' }).stdout;
    expect(once).toMatch(/^Active jobs\n  ⧗ toy \(1\) {2}\S+ {2}\d\/6 /);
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

describe('review fixes', () => {
  const start = (o: Partial<Parameters<typeof startJob>[0]> & { measure: Measure }) =>
    startJob({ name: 'toy', total: null, alive: null, stall_min: 15, target: null, from: root, monitor: null, ...o });
  /** A clock the monitor reads and its sleep moves: `step(i)` is called before each sleep (i from 1) and returns the ms to move. */
  const clock = (step: (i: number) => number | void) => {
    let t = Date.now();
    let i = 0;
    return { now: () => t, sleep: async () => { i++; t += step(i) ?? 10_000; }, say: () => {}, sampleMs: 10_000 };
  };
  const evs = (id: string) => readEvents(log()).filter((e) => e.job === id);

  it('the monitor runs through a bin link: the real script, not the link', () => {
    const script = path.join(tmp, 'pkg', 'dist', 'cli', 'brain.js');
    mkdirSync(path.dirname(script), { recursive: true });
    writeFileSync(script, '');
    const link = path.join(tmp, 'rb');
    symlinkSync(script, link);
    expect(selfCommand(link)).toEqual({ cmd: process.execPath, args: [realpathSync(script)] });
  });

  it('a job with no end expires 49 hours after its start and leaves meter; job stop finds any job in the list', () => {
    const spec = { name: 'old', measure: { kind: 'lines', file: '/x' } as Measure, total: null, alive: null, stall_min: 15, ref: null, file: null, kind: null, item: null, root, from: root };
    appendEvent([log()], { t: ago(80 * 3600_000), ev: 'job_start', session: 's', job: 'old1', spec });
    appendEvent([log()], { t: ago(79 * 3600_000), ev: 'job_sample', session: 's', job: 'old1', count: 3 });
    const [j] = jobsFrom(readEvents(log()));
    expect(j.state).toBe('expired');
    expect(Date.parse(j.ended_at!) - Date.parse(j.started)).toBe(EXPIRE_AFTER_MS);
    expect(shownJobs(log())).toEqual([]);
    mkdirSync(path.join(tmp, 'cfg'), { recursive: true });
    writeFileSync(path.join(tmp, 'cfg', 'jobs.jsonl'), `${JSON.stringify({ id: 'old1', log: log(), t: ago(80 * 3600_000) })}\n`);
    expect(stopJob('old1', 'stopped').name).toBe('old');
    expect(evs('old1').at(-1)).toMatchObject({ ev: 'job_end', state: 'stopped' });
    expect(() => stopJob('old1', 'stopped')).toThrow(/already ended/);
  });

  it('a measure that cannot be read is no count, never a crash; a folder or a FIFO is refused at start', () => {
    const dir = path.join(tmp, 'adir');
    mkdirSync(dir);
    expect(readMeasure({ kind: 'lines', file: dir })).toBeNull();
    expect(readMeasure({ kind: 'bytes', file: dir })).toBeNull();
    expect(readMeasure({ kind: 'log', file: dir, regex: '(\\d+)' })).toBeNull();
    expect(() => parseMeasure(`lines:${dir}`, tmp)).toThrow(/is a folder/);
    expect(() => parseMeasure(`log:${dir}:(\\d+)`, tmp)).toThrow(/is a folder/);
    expect(() => parseMeasure(`files:${path.join(dir, '..', 'notes.txt')}`, tmp)).not.toThrow();
    writeFileSync(path.join(tmp, 'plain.txt'), 'x');
    expect(() => parseMeasure(`files:${path.join(tmp, 'plain.txt')}`, tmp)).toThrow(/not a folder/);
    // A job recorded with a folder as its file (an older version, or the path swapped since): meter, the overview and job list still run.
    const spec = { name: 'bad', measure: { kind: 'lines', file: dir } as Measure, total: 10, alive: null, stall_min: 15, ref: null, file: null, kind: null, item: null, root, from: root };
    appendEvent([log()], { ev: 'job_start', session: 's', job: 'bad1', spec });
    const scope = openBrain(root);
    expect(renderMeter(meter(scope, 'plan:001'), OPTS)).toMatch(/⧗ bad/);
    expect(renderOverview(meterOverview(scope), OPTS)).toMatch(/⧗ bad/);
    expect(() => jobCommand(['list'], {}, tmp, null)).not.toThrow();
    // A FIFO: refused at start, and a read neither blocks nor counts (a writer holds it open, so a blocking open would return).
    const fifo = path.join(tmp, 'pipe');
    execFileSync('mkfifo', [fifo]);
    expect(() => parseMeasure(`lines:${fifo}`, tmp)).toThrow(/not a regular file/);
    const writer = spawn('/bin/sh', ['-c', `exec 3>"${fifo}"; sleep 3`], { stdio: 'ignore' });
    try {
      const t0 = Date.now();
      expect(readMeasure({ kind: 'lines', file: fifo })).toBeNull();
      expect(readMeasure({ kind: 'log', file: fifo, regex: '(\\d+)' })).toBeNull();
      expect(Date.now() - t0).toBeLessThan(1000);
    } finally {
      writer.kill('SIGKILL');
    }
  });

  it('a --count-cmd timeout kills its whole process group', async () => {
    const pf = path.join(tmp, 'bg.pid');
    const t0 = Date.now();
    expect(await runCountCmd(`sleep 30 >/dev/null 2>&1 & echo $! > "${pf}"; wait`, tmp, 500)).toBeNull();
    expect(Date.now() - t0).toBeLessThan(5000);
    const pid = Number(readFileSync(pf, 'utf8'));
    await new Promise((r) => setTimeout(r, 100));
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (alive) process.kill(pid, 'SIGKILL');
    expect(alive).toBe(false);
  });

  it('counts: the last number on the last line, and grep -c finding none is 0', async () => {
    expect(parseCount('2026-12-14 rows 500\n', 0)).toBe(500);
    expect(parseCount('progress 10\nprogress 1,250\n\n', 0)).toBe(1250);
    expect(parseCount('0\n', 1)).toBe(0);
    expect(parseCount('error\n', 1)).toBeNull();
    expect(await sampleMeasure({ kind: 'cmd', cmd: 'echo "2026-12-14 rows 500"', cwd: tmp })).toBe(500);
    expect(await sampleMeasure({ kind: 'cmd', cmd: 'printf "a\\n" | grep -c zzz', cwd: tmp })).toBe(0);
  });

  it('log: and files: take a path with a colon before `::`', () => {
    const m = parseMeasure('log:/srv/a:b/run.log::done: (\\d+)', '/w');
    expect(m).toEqual({ kind: 'log', file: '/srv/a:b/run.log', regex: 'done: (\\d+)' });
    expect(parseMeasure(measureText(m), '/w')).toEqual(m);
    expect(parseMeasure('log:run.log:done: (\\d+)', '/w')).toEqual({ kind: 'log', file: '/w/run.log', regex: 'done: (\\d+)' });
    expect(parseMeasure('files:/srv/a:b::*.png', '/w')).toEqual({ kind: 'files', dir: '/srv/a:b', glob: '*.png' });
  });

  it('--alive: a bad pattern is refused at start; pgrep errors are unknown, not gone; gone only after it was seen or the grace', async () => {
    expect(() => jobCommand(['start', 'x'], { count: 'lines:x', alive: '[' }, root, null)).toThrow(/not a pattern pgrep takes/);
    expect(() => jobCommand(['start', 'x'], { count: 'lines:x', alive: '-x-no-such' }, root, null)).not.toThrow();
    const f = path.join(tmp, 'a.txt');
    writeFileSync(f, 'a\n');
    // pgrep refuses the pattern on every sample: the watch goes on until job stop.
    const { id } = start({ name: 'unknown', measure: { kind: 'lines', file: f }, total: 10, alive: '[' });
    const c = clock((i) => { if (i === 5) stopJob(id, 'stopped'); });
    expect(await runMonitor(id, log(), c)).toBe('stopped');
    // Never seen: not gone before the grace, gone after it.
    const { id: id2 } = start({ name: 'slow start', measure: { kind: 'lines', file: f }, total: 10, alive: `[n]o-such-${process.pid}` });
    const c2 = clock(() => 10_000);
    const t0 = c2.now();
    expect(await runMonitor(id2, log(), c2)).toBe('ended');
    expect(c2.now() - t0).toBeGreaterThanOrEqual(ALIVE_GRACE_MS - 10_000);
  });

  it('the monitor exits, writing nothing, when its brain folder is gone', async () => {
    const f = path.join(tmp, 'g.txt');
    writeFileSync(f, 'a\n');
    const { id } = start({ name: 'gone', measure: { kind: 'lines', file: f }, total: 10 });
    const c = clock((i) => { if (i === 2) rmSync(path.join(root, 'brain'), { recursive: true, force: true }); return 3600_000; });
    expect(await runMonitor(id, log(), c)).toBe('gone');
    expect(existsSync(path.join(root, 'brain'))).toBe(false);
  });

  it('without --alive a long stall ends the watch as ended; a sleep gap is not a stall', async () => {
    const f = path.join(tmp, 's.txt');
    writeFileSync(f, 'a\n');
    const { id } = start({ name: 'still', measure: { kind: 'lines', file: f }, total: 10 });
    const c = clock(() => 5 * 60_000);
    const t0 = c.now();
    // Samples 5 minutes apart would read as sleep gaps: sample every 2 minutes here.
    expect(await runMonitor(id, log(), { ...c, sampleMs: 120_000 })).toBe('ended');
    expect(c.now() - t0).toBeLessThan(2 * 3600_000);
    expect(evs(id).filter((e) => e.ev === 'job_stall')).toHaveLength(1);
    expect(notes().some((n) => /Job ended: still/.test(n))).toBe(true);

    const { id: id2 } = start({ name: 'lid', measure: { kind: 'lines', file: f }, total: 10, alive: `[n]ode` });
    const c2 = clock((i) => { if (i === 8) stopJob(id2, 'stopped'); return i === 3 ? 30 * 60_000 : 10_000; });
    expect(await runMonitor(id2, log(), { ...c2, alive: () => 'alive' })).toBe('stopped');
    expect(evs(id2).filter((e) => e.ev === 'job_stall')).toEqual([]);
  });

  it('refuses a second watch of the same name and measure in the same brain', () => {
    const f = path.join(tmp, 'd.txt');
    const { id } = start({ name: 'twice', measure: { kind: 'lines', file: f } });
    expect(() => start({ name: 'twice', measure: { kind: 'lines', file: f } })).toThrow(new RegExp(`job ${id} already watches`));
    expect(() => start({ name: 'twice', measure: { kind: 'bytes', file: f } })).not.toThrow();
    stopJob(id, 'stopped');
    expect(() => start({ name: 'twice', measure: { kind: 'lines', file: f } })).not.toThrow();
  });

  it('a job line fits the width: the age goes first, then the time, then the rate, then the name is cut', () => {
    const now = Date.now();
    const j = {
      id: 'a', name: 'import of the very long customer table with a long name', measure: { kind: 'lines', file: '/x' }, total: 1234567, alive: null, stall_min: 15,
      ref: 'plan:001', file: '/f', kind: 'plan', item: 'U1', root, from: root, session: 's', started: new Date(now - 3 * 3600e3).toISOString(), pid: 1,
      state: 'stalled', count: 456789, count_at: new Date(now - 125e3).toISOString(), last_at: new Date(now).toISOString(), ended_at: null, rate: 1234.5, eta_min: 1500, elapsed_min: 180,
    } as Job;
    const plain = (_c: string, s: string) => s;
    for (let w = 20; w <= 140; w++) expect(jobLine(j, 4, w, plain, 'plan:001 U1', now).length, `width ${w}`).toBeLessThanOrEqual(w);
    const at = (w: number) => jobLine(j, 2, w, plain, '', now);
    expect(at(140)).toMatch(/⧗ import of the very long customer… {2}█+░+ {2}456,789\/1,234,567 36% · 1,234\.5\/min · 25h00 left · stalled · 2m ago$/);
    expect(at(110)).toMatch(/customer… .* 36% · 1,234\.5\/min · 25h00 left · stalled$/);
    expect(at(100)).toMatch(/customer… .* 36% · 1,234\.5\/min · stalled$/);
    expect(at(90)).toMatch(/customer… .* 36% · stalled$/);
    expect(at(80)).toMatch(/⧗ import of the very long… .* 36% · stalled$/);
    // The navigator at 80 columns: one line per job, none wider.
    const tree = buildMachine([], [root]);
    appendEvent([log()], { ev: 'job_start', session: 's', job: 'nav1', spec: { ...j, measure: { kind: 'lines', file: '/x' } } as never });
    const t2 = buildMachine([], [root]);
    const state: NavState = { path: [t2.loose[0].id], sel: {}, expanded: [], detail: false };
    const frame = renderFrame(frameFor(t2, state, null), { width: 80, height: 30, color: false });
    expect(frame.some((l) => /⧗ import of the/.test(l))).toBe(true);
    for (const l of frame) expect(l.length, l).toBeLessThanOrEqual(80);
    expect(tree).toBeTruthy();
  });

  it('notify-send gets -- before its arguments', () => {
    const was = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      notify('-title', '-message');
    } finally {
      Object.defineProperty(process, 'platform', { value: was });
    }
    expect(notes()).toEqual(['-- -title -message']);
  });
});
