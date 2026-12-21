// `reinstall-brain claim` and the live `meter` view: the two commands that read and write progress.jsonl.
import readline from 'node:readline';
import { keyAction } from '../core/meter-nav.js';
import { Pager, paintScreen } from './pager.js';
import { existsSync, mkdirSync, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { listMarkdown, readRecordFile } from '../core/record.js';
import { withBrainLock } from '../core/write.js';
import { requireBrain, type Brain } from '../core/brain.js';
import {
  checkAlivePattern, ENDED_STATES, jobFigures, machineJobs, measureText, parseMeasure, readMeasure, refreshCount, selfCommand, startJob, stopJob,
  type Measure, type StartOptions,
} from '../core/jobs.js';
import { meter, meterFile, resolveMeterRef, findItem, itemMark, type MeterNode } from '../core/meter.js';
import { watchSubs } from '../core/meter-subs.js';
import { renderMeter, renderOptions, renderOverview } from '../core/meter-render.js';
import { meterOverview } from '../core/meter-hub.js';
import { brainsFor } from '../core/meter.js';
import { activity, appendEvent, elapsedText, progressLog, readEvents, readStateWord, sessionId, taskMark, type Claim, type ProgressEvent } from '../core/progress.js';

const short = (s: string) => (s.length > 12 ? s.slice(0, 8) : s);
const brainDirOf = (root: string) => path.join(root, 'brain');

/** The item a claim names, compared loosely: `u4` matches `U4` and `8/U4`. */
function sameItem(claimed: string, given: string): boolean {
  const a = claimed.toLowerCase();
  const b = given.toLowerCase();
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

function claimTarget(scope: Brain, ref: string) {
  const m = /^(?:([^/]+)\/)?task:([a-z0-9]{3,8})$/.exec(ref);
  if (!m) return resolveMeterRef(scope, ref);
  const hits = brainsFor(scope, m[1] ?? null).flatMap((brain) =>
    listMarkdown(brain.typeDirs.get('task')!).filter((file) => path.basename(file).startsWith(m[2] + '-'))
      .map((file) => ({ brain, file, kind: 'task' as const, id: m[2] })));
  if (hits.length !== 1) throw new Error(hits.length ? 'ambiguous task, use <brain>/task:<id>' : 'no task ' + ref);
  const fields = readRecordFile(hits[0].file).fields;
  if (fields.id !== m[2] || fields.type !== 'task') throw new Error('invalid task file ' + hits[0].file);
  return hits[0];
}

function location() {
  const host = process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID ? 'claude'
    : process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID ? 'codex'
    : process.env.ANTIGRAVITY_SESSION_ID || process.env.GEMINI_SESSION_ID ? 'antigravity' : 'terminal';
  try {
    const [worktree, revision] = execFileSync('git', ['rev-parse', '--show-toplevel', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n');
    return { host, worktree, revision };
  } catch {
    return { host, worktree: process.cwd() };
  }
}

export interface ClaimOptions {
  clear: boolean;
  state?: string;
  /** Called with each progress event as written: only real transitions, never a refused or repeated claim. */
  observed?: (event: ProgressEvent) => void;
}

/** `claim`, `claim <ref> <id> [--state <word>]`, `claim --clear [<ref>] [<id>]`. Returns the lines to print. */
export function claimCommand(scope: Brain, pos: string[], opts: ClaimOptions, now = Date.now()): { lines: string[]; json: unknown } {
  const session = sessionId();
  const own = progressLog(scope.dir);
  const append: typeof appendEvent = (logs, e, o) => {
    const ev = appendEvent(logs, e, o);
    try { opts.observed?.(ev); } catch { /* an observer never changes the claim */ }
    return ev;
  };
  const mine = (): Claim[] => activity(readEvents(own, session), now).claims.filter((c) => c.session === session);

  if (opts.clear) {
    let claims = mine();
    const [a, b] = pos;
    const id = b ?? (a && !/:/.test(a) ? a : undefined);
    const ref = b ? a : a && /:/.test(a) ? a : undefined;
    const file = ref ? claimTarget(scope, ref).file : undefined;
    if (file) claims = claims.filter((c) => path.resolve(c.file) === path.resolve(file));
    if (id) claims = claims.filter((c) => sameItem(c.item, id));
    if (!claims.length) return { lines: [`no claim${id ? ` on ${id}` : ''} to clear in this session (${short(session)})`], json: { cleared: [] } };
    if (!id && !ref) {
      append([own, ...claims.map((c) => progressLog(brainDirOf(c.root)))], { ev: 'clear', session });
    } else {
      for (const c of claims) append([own, progressLog(brainDirOf(c.root))], { ev: 'clear', session, ref: c.ref, file: c.file, item: c.item });
    }
    const names = claims.map((c) => `${c.ref} ${c.item}`);
    return { lines: [`cleared ${claims.length === 1 ? names[0] : `${claims.length} claims (${names.join(', ')})`}`], json: { cleared: claims } };
  }

  if (!pos.length) {
    const claims = mine();
    if (!claims.length) return { lines: [`no claims in this session (${short(session)})`], json: { session, claims: [] } };
    return {
      lines: claims.map((c) => `${c.ref} ${c.item} · claimed ${elapsedText(Math.max(0, Math.floor((now - Date.parse(c.since)) / 60_000)))} ago${c.word ? ` · last word ${c.word}` : ''}`),
      json: { session, claims },
    };
  }

  const [ref, id] = pos;
  const t = claimTarget(scope, ref);
  let item: string;
  let mark: string;
  let phase: string | undefined;
  if (t.kind === 'task') {
    if (id && id !== t.id) throw new Error('use claim task:<id> without an additional item');
    item = t.id;
    mark = taskMark(t.file);
  } else {
    if (!id) throw new Error('usage: reinstall-brain claim <plan|epic>:<ref> <item id> [--state <word>]');
    const report = meterFile(t.file, t.kind, { root: t.brain.root });
    const found = findItem(report.root, t.kind, id);
    if ('error' in found) throw new Error(`${ref}: ${found.error}`);
    item = found.item;
    mark = itemMark(found.node as MeterNode);
    if (found.node.kind === 'unit') phase = report.root.children.find((p) => p.children.includes(found.node))?.id;
  }
  const logs = [progressLog(t.brain.dir), own];
  const base = { session, ref, thread: process.env.T3CODE_THREAD_ID || undefined,
    worker: process.env.REINSTALL_BRAIN_WORKER_ID || undefined, file: t.file, kind: t.kind, root: t.brain.root, item, mark, phase, ...location() };

  // Serialize check and append against the file's owning brain, even for a hub dispatch.
  return withBrainLock(t.brain.dir, () => {
    const active = activity(readEvents(logs[0]), now).claims.filter((c) => path.resolve(c.file) === path.resolve(t.file));
    const have = active.find((c) => c.session === session && c.item === item);
    const other = active.find((c) => c.session !== session && (c.item === item || c.phase === item || c.item === phase));
    if (other) throw new Error(`${ref} ${item} already claimed by session ${short(other.session)}`);
    if (opts.state !== undefined) {
      const word = readStateWord(opts.state);
      if (!word) throw new Error(`"${opts.state}" is not a state word: done, running, blocked, waiting:<who>, parked`);
      // A word without a claim would change nothing (the fold drops it): refuse, and say how to claim.
      if (!have) throw new Error(`no claim on ${ref} ${item} in this session (${short(session)}); claim it first with \`reinstall-brain claim ${ref} ${item}\`, then give the word`);
      append(logs, { ev: 'state', ...base, word });
      if (word === 'done') append(logs, { ev: 'clear', session, ref, file: t.file, item });
      return { lines: [`${ref} ${item}: ${word}${word === 'done' ? ', claim cleared' : ' (recorded)'}`], json: { ref, item, word } };
    }

    if (have) {
      return { lines: [`already claimed: ${ref} ${item} (${elapsedText(Math.max(0, Math.floor((now - Date.parse(have.since)) / 60_000)))} ago)`], json: { claim: have } };
    }
    // A linked phase already has a claim key in its owning plan. Never create
    // a second key through the task, including when the plan lives in a hub.
    if (t.kind === 'task') {
      const fields = readRecordFile(t.file).fields;
      const meta = fields.meta as Record<string, unknown> | undefined;
      if (meta?.plan_path || meta?.plan_id || fields.plan_path || fields.plan_id) {
        throw new Error('task: is for standalone tasks. Claim the linked plan:<ref> <phase> in its owning brain');
      }
    }
    append(logs, { ev: 'claim', ...base });
    return { lines: [`claimed ${ref} ${item} for session ${short(session)}`], json: { ref, item, session } };
  });
}

/** Linked plan files under a report's tree (absolute). */
function linkedFiles(n: MeterNode, root: string, out: Set<string>): void {
  if (n.link?.file) out.add(path.resolve(root, n.link.file));
  for (const c of n.children) linkedFiles(c, root, out);
}

/**
 * `meter <ref>` live: draw, then redraw when the plan or epic file, a plan it links, or progress.jsonl
 * changes (directories are watched, so an editor's replace-on-save counts), and every 5 seconds for elapsed
 * times; a draw that reads the same as the last is skipped. On a TTY it draws on the alternate screen
 * (cleared between draws, left on exit, so the scrollback keeps no frames); otherwise each draw is printed after
 * the last. Ctrl-C (or SIGTERM) ends it with exit 0.
 */
export function meterLive(scope: Brain, ref: string | null, detail: boolean, opts: { tickMs?: number; debounceMs?: number } = {}): Promise<number> {
  const tty = !!process.stdout.isTTY;
  const interactive = tty && process.stdin.isTTY;
  const pager = new Pager();
  const usagePage = new Pager();
  let showUsage = false;
  const target = ref ? resolveMeterRef(scope, ref) : null;
  // No ref: the overview of every open epic and plan; it watches each brain's progress log and the folders of the files it lists.
  const logs = (target ? [target.brain] : brainsFor(scope, null)).map((b) => progressLog(b.dir));
  for (const l of logs) mkdirSync(path.dirname(l), { recursive: true });
  let last = '';
  let content = '';
  let watchers: FSWatcher[] = [];
  let watched = '';
  let timer: NodeJS.Timeout | null = null;

  const rewatch = (files: Set<string>) => {
    const dirs = new Map<string, Set<string>>();
    for (const f of files) {
      const d = path.dirname(f);
      if (!dirs.has(d)) dirs.set(d, new Set());
      dirs.get(d)!.add(path.basename(f));
    }
    const sig = [...dirs].map(([d, n]) => `${d}:${[...n].sort().join(',')}`).sort().join(';');
    if (sig === watched) return;
    watched = sig;
    for (const w of watchers) w.close();
    watchers = [];
    for (const [d, names] of dirs) {
      if (!existsSync(d)) continue;
      try {
        watchers.push(watch(d, (_ev, name) => { if (!name || names.has(String(name))) schedule(); }));
      } catch {
        /* the tick still redraws */
      }
    }
  };

  const draw = () => {
    let text: string;
    const files = new Set<string>(logs);
    try {
      if (target && ref) {
        files.add(target.file);
        const r = meter(scope, ref);
        linkedFiles(r.root, target.brain.root, files);
        text = renderMeter(r, renderOptions(detail), machineJobs());
      } else {
        const o = meterOverview(scope);
        for (const r of o.rows) files.add(r.file);
        text = renderOverview(o, renderOptions(false));
      }
      content = text;
    } catch (e) {
      text = `${content}\n\n(redraw failed: ${String((e as Error)?.message ?? e).split('\n')[0]})`;
    }
    rewatch(files);
    const rows = process.stdout.rows || 30;
    if (showUsage) {
      const usage = usagePage.page(subs.details(ref ?? undefined, target?.brain.config.name), rows - 1);
      paintScreen(['Subs · s/Esc back · q quit' + usagePage.hint, ...usage]);
      last = '';
      return;
    }
    const footer = subs.lines().slice(0, Math.max(0, rows - 4));
    const page = interactive ? pager.page(text.split('\n'), rows - footer.length - 1) : text.split('\n');
    const hint = interactive ? 'q quit · s subs' + (ref ? (detail ? ' · d summary' : ' · d detail') : '') + pager.hint : 'Ctrl-C to stop';
    const key = [...page, ...footer, hint].join('\n');
    if (key === last) return;
    last = key;
    const stamp = new Date().toLocaleTimeString([], { hour12: false });
    const foot = `live · ${stamp} · ${hint}`;
    if (interactive) paintScreen([...page, ...footer, foot]);
    else if (tty) process.stdout.write('\x1b[H\x1b[2J' + [...page, ...footer, foot].join('\n'));
    else process.stdout.write(`${text}\n${foot}\n\n`);
  };

  const subs = watchSubs(draw);
  const schedule = () => {
    if (timer) return;
    timer = setTimeout(() => { timer = null; draw(); }, opts.debounceMs ?? 150);
  };

  // On a terminal the view draws on the alternate screen, so its frames never fill the scrollback; it leaves
  // that screen on Ctrl-C, SIGTERM, an error, or any exit.
  let alt = false;
  const leave = () => {
    if (!alt) return;
    alt = false;
    try {
      process.stdout.write('\x1b[?1049l');
    } catch {
      /* the terminal is gone */
    }
  };
  if (tty) {
    process.stdout.write('\x1b[?1049h');
    alt = true;
    process.once('exit', leave);
  }

  return new Promise((resolve, reject) => {
    let tick: NodeJS.Timeout | null = null;
    const resize = () => { last = ''; draw(); };
    const onKey = (str: string, k: { name?: string; ctrl?: boolean }) => {
      const action = keyAction(str, k);
      if (str === 's' || (showUsage && action === 'back')) {
        showUsage = !showUsage;
        usagePage.offset = 0;
        return draw();
      }
      if (!action) return;
      if (action === 'quit' || action === 'back') return end();
      if (showUsage) { usagePage.move(action); return draw(); }
      if (action === 'detail' && ref) { detail = !detail; pager.offset = 0; }
      else pager.move(action);
      draw();
    };
    const stop = () => {
      if (interactive) {
        process.stdin.off('keypress', onKey);
        process.stdin.setRawMode(false);
        process.stdin.pause();
      }
      subs.stop();
      if (tick) clearInterval(tick);
      if (timer) clearTimeout(timer);
      for (const w of watchers) w.close();
      if (tty) process.stdout.off('resize', resize);
      process.off('SIGINT', end);
      process.off('SIGTERM', end);
      process.off('exit', leave);
      leave();
    };
    const end = () => { stop(); resolve(0); };
    if (interactive) {
      readline.emitKeypressEvents(process.stdin);
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.on('keypress', onKey);
    }
    process.on('SIGINT', end);
    process.on('SIGTERM', end);
    try {
      draw();
      tick = setInterval(() => {
        try {
          draw();
        } catch (e) {
          stop();
          reject(e);
        }
      }, opts.tickMs ?? 5000);
      if (tty) process.stdout.on('resize', resize);
    } catch (e) {
      stop();
      reject(e);
    }
  });
}

// ---- jobs ----

export interface JobArgs {
  for?: string;
  count?: string;
  countCmd?: string;
  total?: string;
  alive?: string;
  stall?: string;
  state?: string;
}

/** `job start|stop|list`. Returns the lines to print and the JSON. (`job monitor` is run by `job start` itself.) */
export function jobCommand(pos: string[], o: JobArgs, cwd = process.cwd(), monitor: { cmd: string; args: string[] } | null = selfCommand()): { lines: string[]; json: unknown } {
  const [sub, ...rest] = pos;
  if (sub === 'start') {
    const [name, ...more] = rest;
    if (!name) throw new Error('usage: reinstall-brain job start "<name>" [--for <plan|epic>:<ref> <item>] --count <measure> | --count-cmd "<command>" [--total N] [--alive <pattern>] [--stall <minutes>]');
    if (!!o.count === !!o.countCmd) throw new Error('job start takes one of --count <measure> (lines:<file>, bytes:<file>, files:<dir>[:<glob>], log:<file>:<regex>) or --count-cmd "<command printing a number>"');
    const scope = requireBrain(cwd);
    const measure: Measure = o.countCmd ? { kind: 'cmd', cmd: o.countCmd, cwd: path.resolve(cwd) } : parseMeasure(o.count!, cwd);
    const total = o.total === undefined ? null : Number(String(o.total).replace(/[,_]/g, ''));
    if (total !== null && !(Number.isFinite(total) && total > 0)) throw new Error(`--total takes a positive number, not "${o.total}"`);
    const stall = o.stall === undefined ? 15 : Number(o.stall);
    if (!(Number.isFinite(stall) && stall > 0)) throw new Error(`--stall takes minutes, not "${o.stall}"`);
    let target: StartOptions['target'] = null;
    if (o.for !== undefined) {
      const words = o.for.trim().split(/\s+/);
      const ref = words[0];
      const id = words[1] ?? more[0];
      if (!id) throw new Error('--for takes a ref and an item: --for plan:012 8, --for epic:001 S12');
      const t = resolveMeterRef(scope, ref);
      const found = findItem(meterFile(t.file, t.kind, { root: t.brain.root }).root, t.kind, id);
      if ('error' in found) throw new Error(`${ref}: ${found.error}`);
      target = { ref, file: t.file, kind: t.kind, item: found.item, root: t.brain.root };
    } else if (more.length) throw new Error(`unexpected "${more.join(' ')}": quote the job's name`);
    if (o.alive !== undefined) {
      if (!String(o.alive).trim()) throw new Error('--alive takes a pgrep -f pattern, as in \'[i]mport.py\'');
      checkAlivePattern(String(o.alive));
    }
    const r = startJob({ name, measure, total, alive: o.alive ?? null, stall_min: stall, target, from: scope.root, monitor });
    const first = readMeasure(measure);
    const now = measure.kind === 'cmd' ? '' : first === null ? ' (nothing to count yet)' : ` (${first}${total !== null ? `/${total}` : ''} now)`;
    return {
      lines: [r.id, `job ${r.id} started: ${name}${target ? ` for ${target.ref} ${target.item}` : ''}, counting ${measureText(measure)}${now}; monitor pid ${r.pid ?? 'none'}, log brain/.local/jobs/${r.id}.log`],
      json: { id: r.id, monitor_pid: r.pid, name, measure, total, alive: o.alive ?? null, stall_min: stall, for: target },
    };
  }
  if (sub === 'stop') {
    const [id] = rest;
    if (!id) throw new Error('usage: reinstall-brain job stop <id> [--state done|failed]');
    const st = o.state ?? 'stopped';
    if (!['done', 'failed', 'stopped'].includes(st)) throw new Error(`--state takes done or failed, not "${st}"`);
    const j = stopJob(id, st as 'done' | 'failed' | 'stopped');
    return { lines: [`job ${id} (${j.name}): ${st}; its monitor exits at its next sample`], json: { id, state: st } };
  }
  if (sub === 'list') {
    const jobs = machineJobs().filter((j) => !ENDED_STATES.has(j.state));
    for (const j of jobs) refreshCount(j);
    if (!jobs.length) return { lines: ['no running jobs on this machine'], json: [] };
    return {
      lines: jobs.map((j) => `${j.id}  ${j.name}${j.ref ? ` (${j.ref} ${j.item})` : ''} · ${jobFigures(j)} · ${path.basename(j.root)}`),
      json: jobs,
    };
  }
  throw new Error('usage: reinstall-brain job start|stop|list (reinstall-brain job --help)');
}
