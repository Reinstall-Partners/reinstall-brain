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
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, constants as fsConstants, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { appendEvent, elapsedText, progressLog, readEvents, sessionId, type ProgressEvent } from './progress.js';

// ---- measures ----

export type Measure =
  | { kind: 'lines' | 'bytes'; file: string }
  | { kind: 'files'; dir: string; glob: string | null }
  | { kind: 'log'; file: string; regex: string }
  | { kind: 'cmd'; cmd: string; cwd: string };

/**
 * Split `<path>:<rest>` (files, log): at the first `::` when there is one (`log:C:\logs\run.log::done (\d+)`, a path
 * that holds a colon), else at the first `:`.
 */
function splitPath(rest: string): [string, string | null] {
  const dbl = rest.indexOf('::');
  if (dbl > 0) return [rest.slice(0, dbl), rest.slice(dbl + 2)];
  const i = rest.indexOf(':');
  return i > 0 ? [rest.slice(0, i), rest.slice(i + 1)] : [rest, null];
}

/** What is at a path: a regular file, a folder, something else (a FIFO, a socket, a device), or nothing yet. */
function kindAt(p: string): 'file' | 'dir' | 'other' | 'none' {
  try {
    const st = statSync(p);
    return st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other';
  } catch {
    return 'none';
  }
}

/**
 * A measure as written on the command line: paths resolved against `cwd`. A file measure refuses a path that is a
 * folder or not a regular file (a FIFO would block the read); `files:` refuses one that is not a folder. A path
 * that does not exist yet is fine: the job may create it.
 */
export function parseMeasure(text: string, cwd: string): Measure {
  const m = /^(lines|bytes|files|log):(.+)$/.exec(text.trim());
  if (!m) throw new Error(`--count takes lines:<file>, bytes:<file>, files:<dir>[:<glob>] or log:<file>:<regex>, not "${text}" (a command: --count-cmd)`);
  const [, kind, rest] = m;
  const fileOnly = (file: string) => {
    const k = kindAt(file);
    if (k === 'dir') throw new Error(`${kind}: ${file} is a folder (count the files in it with files:${file})`);
    if (k === 'other') throw new Error(`${kind}: ${file} is not a regular file (a pipe or a device cannot be counted)`);
    return file;
  };
  if (kind === 'lines' || kind === 'bytes') return { kind, file: fileOnly(path.resolve(cwd, rest)) };
  if (kind === 'files') {
    const [dirText, glob] = splitPath(rest);
    const dir = path.resolve(cwd, dirText);
    const k = kindAt(dir);
    if (k === 'file' || k === 'other') throw new Error(`files: ${dir} is not a folder`);
    return { kind, dir, glob: glob || null };
  }
  const [fileText, regex] = splitPath(rest);
  if (regex === null || !fileText) throw new Error(`log:<file>:<regex> needs a file and a pattern, not "${text}"`);
  let re: RegExp;
  try {
    re = new RegExp(regex);
  } catch (e) {
    throw new Error(`log pattern "${regex}" is not a regular expression: ${(e as Error).message}`);
  }
  if (new RegExp(`${re.source}|`).exec('')!.length < 2) throw new Error(`log pattern "${regex}" needs one capture group around the number, as in "done (\\d+)"`);
  return { kind: 'log', file: fileOnly(path.resolve(cwd, fileText)), regex };
}

/** A measure as text, for the event and the display (`::` after a path that holds a colon). */
export function measureText(m: Measure): string {
  const sep = (p: string) => (p.includes(':') ? '::' : ':');
  switch (m.kind) {
    case 'lines':
    case 'bytes': return `${m.kind}:${m.file}`;
    case 'files': return `files:${m.dir}${m.glob ? `${sep(m.dir)}${m.glob}` : ''}`;
    case 'log': return `log:${m.file}${sep(m.file)}${m.regex}`;
    case 'cmd': return `cmd:${m.cmd}`;
  }
}

/**
 * Open a path for reading only when it is a regular file: opened without blocking (a FIFO's open would wait for
 * a writer) and its type checked on the open descriptor, so a path swapped since the job started is refused too.
 */
function openRegular(file: string): number | null {
  let fd: number;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  } catch {
    return null;
  }
  try {
    if (fstatSync(fd).isFile()) return fd;
  } catch {
    /* fall through */
  }
  closeSync(fd);
  return null;
}

/** Counts carried between readings of one file (a growing file is read only from where the last count stopped). */
const lineCache = new Map<string, { ino: number; size: number; count: number }>();

function countLines(file: string): number | null {
  const fd = openRegular(file);
  if (fd === null) return null;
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
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function countBytes(file: string): number | null {
  try {
    const st = statSync(file);
    return st.isFile() ? st.size : null;
  } catch {
    return null;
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
  const fd = openRegular(file);
  if (fd === null) return null;
  try {
    const size = fstatSync(fd).size;
    const re = new RegExp(regex, 'g');
    const scan = (text: string) => {
      let last: string | undefined;
      for (const m of text.matchAll(re)) last = m[1];
      return toNumber(last);
    };
    const read = (from: number) => {
      const buf = Buffer.alloc(size - from);
      readSync(fd, buf, 0, buf.length, from);
      return buf.toString('utf8');
    };
    const TAIL = 256 * 1024;
    const tail = scan(read(Math.max(0, size - TAIL)));
    if (tail !== null || size <= TAIL || size > 64 * 1024 * 1024) return tail;
    return scan(read(0));
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * A command's count from its output: the last number on its last non-empty line (`rows 2026-12-14: 500` is 500;
 * a progress dump's final figure wins). Exit 0 only, except exit 1 with `0` as that line (`grep -c` finding none).
 */
export function parseCount(stdout: string, status: number | null): number | null {
  const line = stdout.split('\n').map((l) => l.trim()).filter(Boolean).at(-1) ?? '';
  if (status === 1 && line === '0') return 0;
  if (status !== 0) return null;
  return toNumber(line.match(/-?\d[\d,]*(?:\.\d+)?/g)?.at(-1));
}

/**
 * Run a `--count-cmd` through /bin/sh in its own process group, and read its count (parseCount). On the timeout
 * the whole group is killed (the shell and everything it started), and it is no count; once the shell is done,
 * anything it left running in the background is killed too. Output past 64 KB keeps its tail.
 */
export function runCountCmd(cmd: string, cwd: string, timeoutMs = 10_000): Promise<number | null> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('/bin/sh', ['-c', cmd], { cwd: existsSync(cwd) ? cwd : undefined, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve(null);
      return;
    }
    const killGroup = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    };
    let out = '';
    let settled = false;
    const done = (n: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killGroup();
      resolve(n);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (s: string) => {
      out += s;
      if (out.length > 128 * 1024) out = out.slice(-64 * 1024);
    });
    child.on('error', () => done(null));
    child.on('close', (status) => done(parseCount(out, status)));
  });
}

/**
 * Read a file-based measure now; a `cmd` measure is null here (only the monitor runs it, with sampleMeasure).
 * A path that cannot be read (gone, a folder, a FIFO, no permission) is null, never an error.
 */
export function readMeasure(m: Measure): number | null {
  try {
    switch (m.kind) {
      case 'lines': return countLines(m.file);
      case 'bytes': return countBytes(m.file);
      case 'files': return countFiles(m.dir, m.glob);
      case 'log': return lastInLog(m.file, m.regex);
      case 'cmd': return null;
    }
  } catch {
    return null;
  }
}

/** The monitor's reading: a file-based measure as readMeasure, a command run with its timeout. */
export async function sampleMeasure(m: Measure, timeoutMs = 10_000): Promise<number | null> {
  return m.kind === 'cmd' ? runCountCmd(m.cmd, m.cwd, timeoutMs) : readMeasure(m);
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
/**
 * A job with no end this long after its start ended unseen (its monitor was killed, the machine was off): it
 * reads as `expired`, ended at this mark, and leaves meter an hour later like any ended job.
 */
export const EXPIRE_AFTER_MS = MAX_WATCH_MS + 3600_000;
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
    const startedAt = Date.parse(j.started);
    if (!ENDED_STATES.has(j.state) && now - startedAt > EXPIRE_AFTER_MS) {
      j.state = 'expired';
      j.ended_at = new Date(startedAt + EXPIRE_AFTER_MS).toISOString();
    } else if (!ENDED_STATES.has(j.state) && now - Date.parse(j.last_at) > LOST_AFTER_MS) j.state = 'lost';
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

/**
 * The figures after a job's bar, as parts: `1,234/5,000 24%`, `120/min`, `34m left` (or `12m elapsed`, `took 1h`),
 * the state, `8s ago`. No total: count, rate, elapsed. `rate`, `time` and `ago` are absent when they do not apply.
 */
export function jobFigureParts(j: Job, now = Date.now()): { count: string; rate?: string; time?: string; state: string; ago?: string } {
  const count = j.count === null ? '–' : fmtCount(j.count);
  let countText = count;
  if (j.total !== null) {
    const pct = j.count === null ? '' : ` ${Math.min(100, Math.floor((j.count / j.total) * 100))}%`;
    countText = `${count}/${fmtCount(j.total)}${pct}`;
  }
  const ended = ENDED_STATES.has(j.state);
  const took = durationText((j.ended_at ? Date.parse(j.ended_at) : now) - Date.parse(j.started));
  return {
    count: countText,
    ...(j.rate !== null && !ended ? { rate: `${fmtCount(Math.round(j.rate * 10) / 10)}/min` } : {}),
    time: ended ? `took ${took}` : j.eta_min !== null ? `${j.eta_min < 1 ? '<1m' : elapsedText(Math.ceil(j.eta_min))} left` : `${took} elapsed`,
    state: j.state === 'lost' ? 'monitor gone' : j.state,
    ...(!ended ? { ago: ago(j.count_at ?? null, now) } : {}),
  };
}

/** The text after a job's bar: `1,234/5,000 24% · 120/min · 34m left · running · 8s ago`. No total: count, rate, elapsed. */
export function jobFigures(j: Job, now = Date.now()): string {
  const p = jobFigureParts(j, now);
  return [p.count, p.rate, p.time, p.state, p.ago].filter(Boolean).join(' · ');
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

/**
 * The command that runs this CLI again: node and the script, or the compiled binary alone. The script is the
 * real path of argv[1]: a bin link (`rb`, `reinstall-brain`, npm's shims) has no `.js` and is not a module
 * node can load by that name. When argv[1] does not lead to a script, this package's own dist/cli/brain.js.
 */
export function selfCommand(script: string | undefined = process.argv[1]): { cmd: string; args: string[] } {
  const isScript = (p: string) => /\.(c|m)?[jt]s$/.test(p);
  if (script) {
    let real = script;
    try {
      real = realpathSync(script);
    } catch {
      /* keep it as given */
    }
    if (isScript(real)) return { cmd: process.execPath, args: [real] };
  }
  // dist/core/jobs.js -> dist/cli/brain.js (a source checkout run by vitest has no runnable script there).
  const own = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli', 'brain.js');
  if (script && existsSync(own)) return { cmd: process.execPath, args: [own] };
  return { cmd: process.execPath, args: [] };
}

export const jobsDir = (brainDir: string) => path.join(brainDir, '.local', 'jobs');

/**
 * A `--alive` pattern pgrep accepts: checked once at `job start`, so a typo is an error now and not a job that
 * reads as gone. Throws with pgrep's own words.
 */
export function checkAlivePattern(pattern: string): void {
  const r = spawnSync('pgrep', ['-f', '--', pattern], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'ignore', 'pipe'] });
  if (r.error) throw new Error(`--alive needs pgrep, which did not run: ${r.error.message}`);
  if (r.status !== 0 && r.status !== 1) throw new Error(`--alive "${pattern}" is not a pattern pgrep takes${r.stderr?.trim() ? `: ${r.stderr.trim()}` : ''}`);
}

/** Record a job and launch its monitor. Returns the job id and the monitor's pid. */
export function startJob(o: StartOptions): { id: string; pid: number | null; logs: string[] } {
  const own = progressLog(path.join(o.from, 'brain'));
  // One watch per job: the same name and measure already running in this brain is that job.
  const twin = jobsFrom(readEvents(own)).find((j) => (j.state === 'running' || j.state === 'stalled') && j.name === o.name && measureText(j.measure) === measureText(o.measure));
  if (twin) throw new Error(`job ${twin.id} already watches "${o.name}" (${measureText(o.measure)}); reinstall-brain job stop ${twin.id} first to start it again`);
  const id = randomBytes(3).toString('hex');
  const spec: JobSpec = {
    name: o.name, measure: o.measure, total: o.total, alive: o.alive, stall_min: o.stall_min,
    ref: o.target?.ref ?? null, file: o.target?.file ?? null, kind: o.target?.kind ?? null, item: o.target?.item ?? null,
    root: o.target?.root ?? o.from, from: o.from,
  };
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

/**
 * Jobs registered on this machine, each from its log: those registered in the last 48 hours plus a day (`job
 * list`), or with `all` every one in the list (`job stop` finds any job, however old).
 */
export function machineJobs(now = Date.now(), all = false): (Job & { log: string })[] {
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
      if (r?.id && r?.log && (all || now - Date.parse(r.t) < MAX_WATCH_MS + 24 * 3600_000)) {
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

/**
 * Write a job's end; its monitor reads it at its next sample and exits. Any job in this machine's list, however
 * old; one that only reads as expired (no end was ever written) gets its end written now.
 */
export function stopJob(id: string, state: 'done' | 'failed' | 'stopped', now = Date.now()): Job & { log: string } {
  const j = machineJobs(now, true).find((x) => x.id === id);
  if (!j) throw new Error(`no job ${id} on this machine (reinstall-brain job list shows the running ones)`);
  const ended = readEvents(j.log).some((e) => e.job === id && e.ev === 'job_end');
  if (ended) throw new Error(`job ${id} already ended: ${j.state}`);
  appendEvent(jobLogs(j), { ev: 'job_end', session: sessionId(), job: id, state, count: j.count ?? undefined }, { create: false });
  return { ...j, state };
}

const jobLogs = (j: Pick<JobSpec, 'from' | 'root'>) => [...new Set([progressLog(path.join(j.from, 'brain')), progressLog(path.join(j.root, 'brain'))])];

// ---- the monitor ----

/**
 * Whether a process matches the pattern (`pgrep -f -- <pattern>`; pgrep never matches itself): `alive` (exit 0),
 * `gone` (exit 1), or `unknown` (a bad pattern, pgrep missing, a timeout: exit 2 or 3, an error, a signal).
 */
export function processAlive(pattern: string): 'alive' | 'gone' | 'unknown' {
  const r = spawnSync('pgrep', ['-f', '--', pattern], { stdio: 'ignore', timeout: 5000 });
  if (r.error || r.signal) return 'unknown';
  return r.status === 0 ? 'alive' : r.status === 1 ? 'gone' : 'unknown';
}

/** A desktop notification: osascript on macOS, notify-send elsewhere when present; nothing otherwise. Off with REINSTALL_BRAIN_NOTIFY=off. */
export function notify(title: string, message: string): boolean {
  if (/^(off|0|false|no)$/i.test(process.env.REINSTALL_BRAIN_NOTIFY ?? '')) return false;
  const q = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const r = process.platform === 'darwin'
    ? spawnSync('osascript', ['-e', `display notification ${q(message)} with title ${q(title)}`], { stdio: 'ignore', timeout: 10_000 })
    : spawnSync('notify-send', ['--', title, message], { stdio: 'ignore', timeout: 10_000 });
  return !r.error && r.status === 0;
}

/** A process matching `--alive` must have been seen once, or the job be this old, before "no match" reads as gone. */
export const ALIVE_GRACE_MS = 60_000;
/** Without `--alive`, a count still this long (4 × the stall minutes, at least an hour) ends the watch as `ended`. */
export const stillEndMs = (stallMin: number) => Math.max(3600_000, 4 * stallMin * 60_000);

export interface MonitorOptions {
  sampleMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  say?: (line: string) => void;
  /** pgrep, replaceable in tests. */
  alive?: (pattern: string) => 'alive' | 'gone' | 'unknown';
}

/**
 * Watch one job until it ends: sample its count every `sampleMs` (10 s; REINSTALL_BRAIN_JOB_SAMPLE_MS), write
 * throttled samples, a stall once per still stretch, and its end, with one notification for each. Ends when
 * the job ends, when `job stop` wrote its end, after a long stall when there is no `--alive`, when its brain's
 * folder is gone (deleted or moved: nothing is written, no folder is made again), or after 48 hours. Returns
 * the end state.
 */
export async function runMonitor(id: string, ownLog: string, o: MonitorOptions = {}): Promise<string> {
  const sampleMs = o.sampleMs ?? (Number(process.env.REINSTALL_BRAIN_JOB_SAMPLE_MS) || 10_000);
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const say = o.say ?? ((l: string) => process.stdout.write(`${new Date(now()).toISOString()} ${l}\n`));
  const aliveOf = o.alive ?? processAlive;
  const start = jobsFrom(readEvents(ownLog), now()).find((j) => j.id === id);
  if (!start) { say(`no job ${id} in ${ownLog}`); return 'missing'; }
  const logs = jobLogs(start);
  const session = start.session;
  // Never make a folder again: a brain deleted or moved away stays gone, and its monitor exits below.
  const write = (e: Omit<ProgressEvent, 't' | 'session' | 'job'>) => appendEvent(logs, { ...e, session, job: id } as ProgressEvent, { create: false });
  const label = start.ref ? `${start.name} (${start.ref} ${start.item})` : start.name;
  const began = Date.parse(start.started);
  const ownDir = path.dirname(ownLog);

  let lastWritten: { t: number; n: number | null } = { t: 0, n: null };
  let lastMove = now();
  let lastN: number | null = null;
  let lastT: number | null = null;
  let stalled = false;
  let seen = false;
  say(`watching ${label}: ${measureText(start.measure)}${start.total !== null ? ` to ${start.total}` : ''}${start.alive ? `, alive while pgrep -f ${JSON.stringify(start.alive)}` : ''}, stall after ${start.stall_min} min`);

  const finish = (state: string, n: number | null, message: string) => {
    write({ ev: 'job_end', state, count: n ?? undefined });
    const sent = state === 'expired' ? false : notify(`Job ${state}: ${start.name}`, message);
    say(`${state}: ${message}${sent ? ' (notified)' : ''}`);
    return state;
  };

  for (;;) {
    const t = now();
    // The brain was deleted or moved: nothing to write to, nobody to show it to.
    if (!existsSync(ownDir)) { say(`its brain's folder is gone (${ownDir}): stopped watching`); return 'gone'; }
    // `job stop` (or anything else) ended it: nothing more to watch.
    const cur = jobsFrom(readEvents(ownLog), t).find((j) => j.id === id);
    if (cur && ENDED_STATES.has(cur.state)) { say(`ended by its log: ${cur.state}`); return cur.state; }
    // Asleep (a laptop lid, a suspended process): the gap is not the job standing still.
    if (lastT !== null && t - lastT > 3 * sampleMs) {
      say(`woke after ${durationText(t - lastT)}: the stall clock starts again`);
      lastMove = t;
    }
    lastT = t;
    const n = await sampleMeasure(start.measure);
    const probe = start.alive ? aliveOf(start.alive) : null;
    if (probe === 'alive') seen = true;
    // "No match" means gone only once the process was seen, or after the grace: a job slow to start is not over.
    const alive = probe === null || probe === 'unknown' ? null : probe === 'alive' ? true : seen || t - began >= ALIVE_GRACE_MS ? false : null;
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
    if (atTotal && !start.alive) {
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
    // No --alive: nothing says the job is still there, so a long stall ends the watch.
    if (!start.alive && t - lastMove >= stillEndMs(start.stall_min)) {
      return finish('ended', n, `${label}: no change in ${durationText(t - lastMove)} at ${countText}; stopped watching (no --alive to tell it is still running)`);
    }
    if (t - began >= MAX_WATCH_MS) return finish('expired', n, `${label}: watched for 48 hours; stopped watching at ${countText}`);
    await sleep(sampleMs);
  }
}
