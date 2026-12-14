// Jobs: long background work (an import, a render, a batch) registered with `reinstall-brain job start`, watched
// by a small detached monitor, and shown by `meter` under the item it serves or in a Jobs block.
//
//   job_start   the job: its name, what to count (`measure`), total, liveness pattern, stall minutes, the item
//               it serves (ref, file, item) and the monitor's pid
//   job_sample  a count (and whether the job's process was seen), throttled: when the count moved and a minute
//               has passed or it moved by 1% of the total, and every 5 minutes as a heartbeat
//   job_stall   the count has not moved for the stall minutes while the job is alive (the monitor keeps watching)
//   job_end     done, failed, ended (its process is gone short of the total), stopped (`job stop` without a
//               state), expired (watched 48 hours)
//
// The events go to the same progress.jsonl as claims (src/core/progress.ts): the log of the brain the job was
// started in and, with --for, the log of the brain that holds the item. A job's start and end are kept for
// calibration later; no figure uses them yet.
//
// The monitor is the only place a `--count-cmd` runs. `meter` reads the samples, and re-reads a file-based
// measure itself for a fresher count; it never runs a command. Nothing here kills anything: liveness is
// `pgrep -f`, and stopping a job's watch is an event the monitor reads.
//
// Node standard library only.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendEvent, elapsedText, progressLog, readEvents, sessionId, type ProgressEvent } from './progress.js';

// ---- measures ----

export type Measure =
  | { kind: 'lines' | 'bytes'; file: string }
  | { kind: 'files'; dir: string; glob: string | null }
  | { kind: 'log'; file: string; regex: string }
  | { kind: 'cmd'; cmd: string; cwd: string };

/** A measure as written on the command line: paths resolved against `cwd`. */
export function parseMeasure(text: string, cwd: string): Measure {
  const m = /^(lines|bytes|files|log):(.+)$/.exec(text.trim());
  if (!m) throw new Error(`--count takes lines:<file>, bytes:<file>, files:<dir>[:<glob>] or log:<file>:<regex>, not "${text}" (a command: --count-cmd)`);
  const [, kind, rest] = m;
  if (kind === 'lines' || kind === 'bytes') return { kind, file: path.resolve(cwd, rest) };
  if (kind === 'files') {
    const i = rest.indexOf(':');
    return i > 0 ? { kind, dir: path.resolve(cwd, rest.slice(0, i)), glob: rest.slice(i + 1) || null } : { kind, dir: path.resolve(cwd, rest), glob: null };
  }
  const i = rest.indexOf(':');
  if (i < 1) throw new Error(`log:<file>:<regex> needs a file and a pattern, not "${text}"`);
  const regex = rest.slice(i + 1);
  let re: RegExp;
  try {
    re = new RegExp(regex);
  } catch (e) {
    throw new Error(`log pattern "${regex}" is not a regular expression: ${(e as Error).message}`);
  }
  if (new RegExp(`${re.source}|`).exec('')!.length < 2) throw new Error(`log pattern "${regex}" needs one capture group around the number, as in "done (\\d+)"`);
  return { kind: 'log', file: path.resolve(cwd, rest.slice(0, i)), regex };
}

/** A measure as text, for the event and the display. */
export function measureText(m: Measure): string {
  switch (m.kind) {
    case 'lines':
    case 'bytes': return `${m.kind}:${m.file}`;
    case 'files': return `files:${m.dir}${m.glob ? `:${m.glob}` : ''}`;
    case 'log': return `log:${m.file}:${m.regex}`;
    case 'cmd': return `cmd:${m.cmd}`;
  }
}

/** Counts carried between readings of one file (a growing file is read only from where the last count stopped). */
const lineCache = new Map<string, { ino: number; size: number; count: number }>();

function countLines(file: string): number | null {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    const was = lineCache.get(file);
    let pos = 0;
    let count = 0;
    if (was && was.ino === st.ino && was.size <= st.size) { pos = was.size; count = was.count; }
    const buf = Buffer.allocUnsafe(1 << 20);
    while (pos < st.size) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, st.size - pos), pos);
      if (n <= 0) break;
      for (let i = 0; i < n; i++) if (buf[i] === 10) count++;
      pos += n;
    }
    lineCache.set(file, { ino: st.ino, size: pos, count });
    return count;
  } finally {
    closeSync(fd);
  }
}

/** `*` and `?` over a file name. */
export function globRegex(glob: string): RegExp {
  const src = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${src}$`);
}

function countFiles(dir: string, glob: string | null): number | null {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  const re = glob ? globRegex(glob) : null;
  let n = 0;
  for (const name of names) {
    // As a shell glob: a hidden file (a job's `.part`) counts only when the glob itself starts with a dot.
    if (name.startsWith('.') && !glob?.startsWith('.')) continue;
    if (re && !re.test(name)) continue;
    try {
      if (statSync(path.join(dir, name)).isFile()) n++;
    } catch {
      /* gone meanwhile */
    }
  }
  return n;
}

/** A number as a job prints it: `1,234`, `1234`, `12.5`. */
const toNumber = (s: string | undefined): number | null => {
  if (s === undefined) return null;
  const n = Number(s.replace(/[,_\s]/g, ''));
  return Number.isFinite(n) ? n : null;
};

/** The last match's number in a log: its tail first, the whole file only when the tail has none. */
function lastInLog(file: string, regex: string): number | null {
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    return null;
  }
  const re = new RegExp(regex, 'g');
  const scan = (text: string) => {
    let last: string | undefined;
    for (const m of text.matchAll(re)) last = m[1];
    return toNumber(last);
  };
  const read = (from: number) => {
    const fd = openSync(file, 'r');
    try {
      const buf = Buffer.alloc(size - from);
      readSync(fd, buf, 0, buf.length, from);
      return buf.toString('utf8');
    } finally {
      closeSync(fd);
    }
  };
  const TAIL = 256 * 1024;
  try {
    const tail = scan(read(Math.max(0, size - TAIL)));
    if (tail !== null || size <= TAIL || size > 64 * 1024 * 1024) return tail;
    return scan(read(0));
  } catch {
    return null;
  }
}

/** A command's printed number: the first number in its output, or null (failed, timed out, printed none). */
export function runCountCmd(cmd: string, cwd: string, timeoutMs = 10_000): number | null {
  const r = spawnSync('/bin/sh', ['-c', cmd], { cwd: existsSync(cwd) ? cwd : undefined, encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'ignore'] });
  if (r.status !== 0 || typeof r.stdout !== 'string') return null;
  return toNumber(/-?\d[\d,]*(?:\.\d+)?/.exec(r.stdout)?.[0]);
}

/**
 * Read a measure now. A `cmd` measure runs only when `allowCmd` (the monitor); otherwise it is null and the
 * caller keeps the last sample.
 */
export function readMeasure(m: Measure, allowCmd = false): number | null {
  switch (m.kind) {
    case 'lines': return countLines(m.file);
    case 'bytes':
      try { return statSync(m.file).size; } catch { return null; }
    case 'files': return countFiles(m.dir, m.glob);
    case 'log': return lastInLog(m.file, m.regex);
    case 'cmd': return allowCmd ? runCountCmd(m.cmd, m.cwd) : null;
  }
}

// ---- the job as recorded ----

export interface JobSpec {
  name: string;
  measure: Measure;
  total: number | null;
  /** A `pgrep -f` pattern: the job is alive while it matches a process. */
  alive: string | null;
  stall_min: number;
  /** The item it serves (`--for`). */
  ref: string | null;
  file: string | null;
  kind: 'epic' | 'plan' | null;
  item: string | null;
  /** Repository root of the brain it shows in (the item's, else the one it was started in). */
  root: string;
  /** Repository root of the brain it was started in. */
  from: string;
}

export type JobState = 'running' | 'stalled' | 'done' | 'failed' | 'ended' | 'stopped' | 'expired' | 'lost';
export const ENDED_STATES = new Set<JobState>(['done', 'failed', 'ended', 'stopped', 'expired']);

export interface Job extends JobSpec {
  id: string;
  session: string;
  started: string;
  pid: number | null;
  state: JobState;
  /** The last count (a sample, or meter's fresher reading of a file), and when it was taken. */
  count: number | null;
  count_at: string | null;
  /** When the last event of the job was written (a sample, a stall, its end). */
  last_at: string;
  ended_at: string | null;
  /** Units per minute, over the last 10 minutes of samples (or all of them when they span less), else null. */
  rate: number | null;
  /** Minutes to the total at that rate, else null. */
  eta_min: number | null;
  /** Minutes since the start (to the end once it ended). */
  elapsed_min: number;
}

/** A monitor writes at least this often while it runs; a running job silent for 3 heartbeats has lost its monitor. */
export const HEARTBEAT_MS = 5 * 60_000;
export const LOST_AFTER_MS = 3 * HEARTBEAT_MS;
/** The longest a monitor watches. */
export const MAX_WATCH_MS = 48 * 3600_000;
/** An ended job stays in meter this long. */
export const SHOW_ENDED_MS = 3600_000;

const JOB_EVENTS = new Set(['job_start', 'job_sample', 'job_stall', 'job_end']);
export const isJobEvent = (e: Pick<ProgressEvent, 'ev'>) => JOB_EVENTS.has(e.ev);

/** Fold the job events of a log into jobs, oldest first. */
export function jobsFrom(events: ProgressEvent[], now = Date.now()): Job[] {
  const jobs = new Map<string, Job & { _samples: { t: number; n: number }[] }>();
  for (const e of events) {
    if (!isJobEvent(e) || !e.job) continue;
    if (e.ev === 'job_start') {
      if (jobs.has(e.job) || !e.spec) continue;
      jobs.set(e.job, {
        ...e.spec, id: e.job, session: e.session, started: e.t, pid: e.pid ?? null, state: 'running', count: null, count_at: null,
        last_at: e.t, ended_at: null, rate: null, eta_min: null, elapsed_min: 0, _samples: [],
      });
      continue;
    }
    const j = jobs.get(e.job);
    if (!j) continue;
    j.last_at = e.t;
    if (typeof e.pid === 'number') j.pid = e.pid;
    if (typeof e.count === 'number') {
      j.count = e.count;
      j.count_at = e.t;
      j._samples.push({ t: Date.parse(e.t), n: e.count });
    }
    if (ENDED_STATES.has(j.state)) continue;
    if (e.ev === 'job_sample' && j.state === 'stalled' && e.moved) j.state = 'running';
    else if (e.ev === 'job_stall') j.state = 'stalled';
    else if (e.ev === 'job_end') {
      j.state = (e.state && ENDED_STATES.has(e.state as JobState) ? e.state : 'stopped') as JobState;
      j.ended_at = e.t;
    }
  }
  return [...jobs.values()].map(({ _samples, ...j }) => {
    if (!ENDED_STATES.has(j.state) && now - Date.parse(j.last_at) > LOST_AFTER_MS) j.state = 'lost';
    const end = j.ended_at ? Date.parse(j.ended_at) : now;
    j.elapsed_min = Math.max(0, Math.floor((end - Date.parse(j.started)) / 60_000));
    j.rate = rateOf(_samples);
    j.eta_min = etaOf(j);
    return j;
  });
}

/** Units per minute over the last 10 minutes of samples; null while they span under 20 seconds. */
export function rateOf(samples: { t: number; n: number }[]): number | null {
  if (samples.length < 2) return null;
  const last = samples[samples.length - 1];
  let first = samples[0];
  for (const s of samples) if (last.t - s.t <= 10 * 60_000) { first = s; break; }
  if (first === last) first = samples[samples.length - 2];
  const span = last.t - first.t;
  if (span < 20_000) return null;
  return ((last.n - first.n) / span) * 60_000;
}

function etaOf(j: Pick<Job, 'total' | 'count' | 'rate' | 'state'>): number | null {
  if (j.total === null || j.count === null || !j.rate || j.rate <= 0 || ENDED_STATES.has(j.state)) return null;
  return Math.max(0, (j.total - j.count) / j.rate);
}

/** The jobs worth showing from a log: running, stalled or lost ones, and ones that ended in the last hour. */
export function shownJobs(log: string, now = Date.now(), fresh = true): Job[] {
  const jobs = jobsFrom(readEvents(log), now).filter((j) => !ENDED_STATES.has(j.state) || now - Date.parse(j.ended_at ?? j.last_at) < SHOW_ENDED_MS);
  if (fresh) for (const j of jobs) refreshCount(j, now);
  return jobs;
}

/** A running job's count read again from its file (never a command), when that file is on this machine and not huge. */
export function refreshCount(j: Job, now = Date.now()): void {
  if (ENDED_STATES.has(j.state) || j.measure.kind === 'cmd') return;
  const file = j.measure.kind === 'files' ? null : j.measure.file;
  try {
    if (file && j.measure.kind === 'log' && statSync(file).size > 64 * 1024 * 1024) return;
  } catch {
    return;
  }
  const n = readMeasure(j.measure);
  if (n === null || n === j.count) return;
  // The rate stays the samples'; the count and the time left move with the fresher reading.
  j.count = n;
  j.count_at = new Date(now).toISOString();
  j.eta_min = etaOf(j);
}

// ---- display ----

export const fmtCount = (n: number) => (Number.isInteger(n) ? n.toLocaleString('en-US') : n.toLocaleString('en-US', { maximumFractionDigits: 1 }));

/** `42s` under a minute, else `14m`, `1h20`. */
export const durationText = (ms: number) => (ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))}s` : elapsedText(Math.floor(ms / 60_000)));

const ago = (iso: string | null, now: number) => {
  if (!iso) return 'no sample yet';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  return s < 90 ? `${s}s ago` : `${elapsedText(Math.round(s / 60))} ago`;
};

/** The text after a job's bar: `1,234/5,000 24% · 120/min · 34m left · running · 8s ago`. No total: count, rate, elapsed. */
export function jobFigures(j: Job, now = Date.now()): string {
  const parts: string[] = [];
  const count = j.count === null ? '–' : fmtCount(j.count);
  if (j.total !== null) {
    const pct = j.count === null ? '' : ` ${Math.min(100, Math.floor((j.count / j.total) * 100))}%`;
    parts.push(`${count}/${fmtCount(j.total)}${pct}`);
  } else parts.push(count);
  const ended = ENDED_STATES.has(j.state);
  if (j.rate !== null && !ended) parts.push(`${fmtCount(Math.round(j.rate * 10) / 10)}/min`);
  const took = durationText((j.ended_at ? Date.parse(j.ended_at) : now) - Date.parse(j.started));
  if (ended) parts.push(`took ${took}`);
  else if (j.eta_min !== null) parts.push(`${j.eta_min < 1 ? '<1m' : elapsedText(Math.ceil(j.eta_min))} left`);
  else parts.push(`${took} elapsed`);
  parts.push(j.state === 'lost' ? 'monitor gone' : j.state);
  if (!ended) parts.push(ago(j.count_at ?? null, now));
  return parts.join(' · ');
}

/** 0-1 share for the bar, or null without a total. */
export const jobShare = (j: Job): number | null => (j.total && j.count !== null ? Math.max(0, Math.min(1, j.count / j.total)) : null);

/** Tone for a job's state (ANSI code). */
export const jobTone = (j: Job) => (j.state === 'done' ? '32' : j.state === 'running' ? '33' : j.state === 'stopped' || j.state === 'expired' ? '2' : '31');

// ---- start, stop, list ----

export interface StartOptions {
  name: string;
  measure: Measure;
  total: number | null;
  alive: string | null;
  stall_min: number;
  /** The item it serves, resolved by the caller. */
  target: { ref: string; file: string; kind: 'epic' | 'plan'; item: string; root: string } | null;
  /** Brain root it is started in. */
  from: string;
  /** How to run the monitor: the command and its leading arguments (`job monitor <id> <log>` follow). Null: no monitor (tests). */
  monitor: { cmd: string; args: string[] } | null;
}

/** The command that runs this CLI again: node and the script, or the compiled binary alone. */
export function selfCommand(): { cmd: string; args: string[] } {
  const script = process.argv[1];
  return script && /\.(c|m)?[jt]s$/.test(script) ? { cmd: process.execPath, args: [script] } : { cmd: process.execPath, args: [] };
}

export const jobsDir = (brainDir: string) => path.join(brainDir, '.local', 'jobs');

/** Record a job and launch its monitor. Returns the job id and the monitor's pid. */
export function startJob(o: StartOptions): { id: string; pid: number | null; logs: string[] } {
  const id = randomBytes(3).toString('hex');
  const spec: JobSpec = {
    name: o.name, measure: o.measure, total: o.total, alive: o.alive, stall_min: o.stall_min,
    ref: o.target?.ref ?? null, file: o.target?.file ?? null, kind: o.target?.kind ?? null, item: o.target?.item ?? null,
    root: o.target?.root ?? o.from, from: o.from,
  };
  const own = progressLog(path.join(o.from, 'brain'));
  const logs = [...new Set([own, progressLog(path.join(spec.root, 'brain'))])];
  let pid: number | null = null;
  if (o.monitor) {
    const dir = jobsDir(path.join(o.from, 'brain'));
    mkdirSync(dir, { recursive: true });
    const out = openSync(path.join(dir, `${id}.log`), 'a');
    // The spec is written before the monitor starts, so its first read finds it; the pid follows in job_start.
    appendEvent(logs, { ev: 'job_start', session: sessionId(), job: id, spec });
    const child = spawn(o.monitor.cmd, [...o.monitor.args, 'job', 'monitor', id, own], { detached: true, stdio: ['ignore', out, out], cwd: o.from, env: process.env });
    child.unref();
    closeSync(out);
    pid = child.pid ?? null;
    appendFileSync(path.join(dir, `${id}.log`), `${new Date().toISOString()} started by ${process.pid}, monitor pid ${pid}\n`);
    if (pid) appendEvent(logs, { ev: 'job_sample', session: sessionId(), job: id, pid });
  } else {
    appendEvent(logs, { ev: 'job_start', session: sessionId(), job: id, spec });
  }
  registerJob(id, own);
  return { id, pid, logs };
}

/** This machine's list of started jobs (id and log), for `job list` and `job stop` from anywhere. */
function machineJobsFile(): string {
  const dir = process.env.REINSTALL_BRAIN_CONFIG_DIR || path.join(os.homedir(), '.config', 'reinstall-brain');
  return path.join(dir, 'jobs.jsonl');
}

function registerJob(id: string, log: string): void {
  try {
    const f = machineJobsFile();
    mkdirSync(path.dirname(f), { recursive: true });
    appendFileSync(f, `${JSON.stringify({ id, log, t: new Date().toISOString() })}\n`);
  } catch {
    /* the job still runs and shows in meter */
  }
}

/** Jobs registered on this machine in the last 48 hours plus a day, each from its log. */
export function machineJobs(now = Date.now()): (Job & { log: string })[] {
  let text = '';
  try {
    text = readFileSync(machineJobsFile(), 'utf8');
  } catch {
    return [];
  }
  const logs = new Map<string, Set<string>>();
  for (const line of text.split('\n')) {
    try {
      const r = JSON.parse(line);
      if (r?.id && r?.log && now - Date.parse(r.t) < MAX_WATCH_MS + 24 * 3600_000) {
        if (!logs.has(r.log)) logs.set(r.log, new Set());
        logs.get(r.log)!.add(r.id);
      }
    } catch {
      /* blank or torn */
    }
  }
  const out: (Job & { log: string })[] = [];
  for (const [log, ids] of logs) for (const j of jobsFrom(readEvents(log), now)) if (ids.has(j.id)) out.push({ ...j, log });
  return out;
}

/** Write a job's end; its monitor reads it at its next sample and exits. */
export function stopJob(id: string, state: 'done' | 'failed' | 'stopped', now = Date.now()): Job & { log: string } {
  const j = machineJobs(now).find((x) => x.id === id);
  if (!j) throw new Error(`no job ${id} on this machine (reinstall-brain job list shows the running ones)`);
  if (ENDED_STATES.has(j.state)) throw new Error(`job ${id} already ended: ${j.state}`);
  appendEvent(jobLogs(j), { ev: 'job_end', session: sessionId(), job: id, state, count: j.count ?? undefined });
  return { ...j, state };
}

const jobLogs = (j: Pick<JobSpec, 'from' | 'root'>) => [...new Set([progressLog(path.join(j.from, 'brain')), progressLog(path.join(j.root, 'brain'))])];

// ---- the monitor ----

/** Whether a process matches the pattern (`pgrep -f`; pgrep never matches itself). */
export function processAlive(pattern: string): boolean {
  try {
    execFileSync('pgrep', ['-f', pattern], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/** A desktop notification: osascript on macOS, notify-send elsewhere when present; nothing otherwise. Off with REINSTALL_BRAIN_NOTIFY=off. */
export function notify(title: string, message: string): boolean {
  if (/^(off|0|false|no)$/i.test(process.env.REINSTALL_BRAIN_NOTIFY ?? '')) return false;
  const q = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const r = process.platform === 'darwin'
    ? spawnSync('osascript', ['-e', `display notification ${q(message)} with title ${q(title)}`], { stdio: 'ignore', timeout: 10_000 })
    : spawnSync('notify-send', [title, message], { stdio: 'ignore', timeout: 10_000 });
  return !r.error && r.status === 0;
}

export interface MonitorOptions {
  sampleMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  say?: (line: string) => void;
}

/**
 * Watch one job until it ends: sample its count every `sampleMs` (10 s; REINSTALL_BRAIN_JOB_SAMPLE_MS), write
 * throttled samples, a stall once per still stretch, and its end, with one notification for each. Ends when
 * the job ends, when `job stop` wrote its end, or after 48 hours. Returns the end state.
 */
export async function runMonitor(id: string, ownLog: string, o: MonitorOptions = {}): Promise<string> {
  const sampleMs = o.sampleMs ?? (Number(process.env.REINSTALL_BRAIN_JOB_SAMPLE_MS) || 10_000);
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const say = o.say ?? ((l: string) => process.stdout.write(`${new Date(now()).toISOString()} ${l}\n`));
  const start = jobsFrom(readEvents(ownLog), now()).find((j) => j.id === id);
  if (!start) { say(`no job ${id} in ${ownLog}`); return 'missing'; }
  const logs = jobLogs(start);
  const session = start.session;
  const write = (e: Omit<ProgressEvent, 't' | 'session' | 'job'>) => appendEvent(logs, { ...e, session, job: id } as ProgressEvent);
  const label = start.ref ? `${start.name} (${start.ref} ${start.item})` : start.name;
  const began = Date.parse(start.started);

  let lastWritten: { t: number; n: number | null } = { t: 0, n: null };
  let lastMove = now();
  let lastN: number | null = null;
  let stalled = false;
  say(`watching ${label}: ${measureText(start.measure)}${start.total !== null ? ` to ${start.total}` : ''}${start.alive ? `, alive while pgrep -f ${JSON.stringify(start.alive)}` : ''}, stall after ${start.stall_min} min`);

  const finish = (state: string, n: number | null, message: string) => {
    write({ ev: 'job_end', state, count: n ?? undefined });
    const sent = state === 'expired' ? false : notify(`Job ${state}: ${start.name}`, message);
    say(`${state}: ${message}${sent ? ' (notified)' : ''}`);
    return state;
  };

  for (;;) {
    const t = now();
    // `job stop` (or anything else) ended it: nothing more to watch.
    const cur = jobsFrom(readEvents(ownLog), t).find((j) => j.id === id);
    if (cur && ENDED_STATES.has(cur.state)) { say(`ended by its log: ${cur.state}`); return cur.state; }
    const n = readMeasure(start.measure, true);
    const alive = start.alive ? processAlive(start.alive) : null;
    const moved = n !== null && n !== lastN;
    if (moved) {
      lastMove = t;
      lastN = n;
    }
    const total = start.total;
    const pct = (a: number | null, b: number | null) => (total && a !== null && b !== null ? Math.abs(a - b) / total : 0);
    const changed = n !== null && n !== lastWritten.n;
    const due = changed && (lastWritten.n === null || t - lastWritten.t >= 60_000 || pct(n, lastWritten.n) >= 0.01);
    const atTotal = total !== null && n !== null && n >= total;
    const countText = n === null ? 'no count' : total !== null ? `${fmtCount(n)}/${fmtCount(total)}` : fmtCount(n);

    if (alive === false) {
      write({ ev: 'job_sample', count: n ?? undefined, alive: false, moved: changed || undefined });
      return finish(atTotal ? 'done' : 'ended', n, `${label}: ${atTotal ? 'finished' : 'its process is gone'} at ${countText} after ${durationText(t - began)}`);
    }
    if (atTotal && alive === null) {
      write({ ev: 'job_sample', count: n!, moved: true });
      return finish('done', n, `${label}: reached ${countText} after ${durationText(t - began)}`);
    }
    if (due || stalled && moved || t - lastWritten.t >= HEARTBEAT_MS) {
      write({ ev: 'job_sample', count: n ?? undefined, alive: alive ?? undefined, moved: (stalled && moved) || undefined });
      lastWritten = { t, n };
      if (stalled && moved) { stalled = false; say(`moving again: ${countText}`); }
    }
    if (!stalled && t - lastMove >= start.stall_min * 60_000) {
      stalled = true;
      const still = durationText(t - lastMove);
      write({ ev: 'job_stall', count: n ?? undefined, minutes: Math.round((t - lastMove) / 6000) / 10 });
      const sent = notify(`Job stalled: ${start.name}`, `${label}: no change in ${still} at ${countText}${alive ? ', process still running' : ''}`);
      say(`stalled at ${countText} for ${still}${sent ? ' (notified)' : ''}`);
    }
    if (t - began >= MAX_WATCH_MS) return finish('expired', n, `${label}: watched for 48 hours; stopped watching at ${countText}`);
    await sleep(sampleMs);
  }
}
