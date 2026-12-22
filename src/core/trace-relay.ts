// Optional workflow evidence for a local trace store owned by another tool. When a `vibe` executable is on PATH
// and its trace store exists, events are handed to `vibe trace emit` on stdin, labeled `cli: reinstall-brain`.
// The store decides what to keep (capture level and per-project grant). Nothing here depends on that tool's
// code, waits for it, or reports failure: without it, or on any error, this does nothing. Only closed labels
// are sent: never command arguments, prompts, file contents or outputs.
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from '../cli/args.js';

export type RelayType =
  | 'skill.start' | 'skill.stop' | 'skill.failure' | 'rule.delivered'
  | 'plan.claim' | 'plan.state' | 'plan.clear' | 'task.claim' | 'task.state' | 'task.clear'
  | 'council.consult' | 'council.decide' | 'council.seat'
  | 'handoff.start' | 'handoff.stop' | 'handoff.failure'
  | 'command' | 'hook.error' | 'hook.timeout' | 'feedback' | 'improve';

export interface RelayEvent {
  type: RelayType;
  /** The effective session, as the progress log records it. */
  session?: string;
  id?: string;
  /** Epoch milliseconds; for a progress transition, its line's timestamp. */
  at?: number;
  /** A progress transition's line timestamp, exactly as written (ISO 8601). */
  t?: string;
  startedAt?: number;
  name?: string;
  ref?: string;
  item?: string;
  /** The normalized state word of a `*.state` transition. */
  state?: string;
  exitCode?: number;
  record?: string;
}

const TYPES = new Set<string>(['skill.start', 'skill.stop', 'skill.failure', 'rule.delivered',
  'plan.claim', 'plan.state', 'plan.clear', 'task.claim', 'task.state', 'task.clear',
  'council.consult', 'council.decide', 'council.seat', 'handoff.start', 'handoff.stop', 'handoff.failure',
  'command', 'hook.error', 'hook.timeout', 'feedback', 'improve']);
const LABEL = /^[a-zA-Z0-9_.@+-][a-zA-Z0-9_.@+:-]{0,127}$/;
const NATIVE = /^[a-zA-Z0-9_.@+:-]{1,256}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const MAX_PAYLOAD = 65536;

/** Keep only bounded, closed fields; anything else is dropped. An event without a known type is dropped. */
export function boundEvent(e: RelayEvent): RelayEvent | undefined {
  if (!e || typeof e !== 'object' || !TYPES.has(e.type)) return;
  const out: Record<string, unknown> = { type: e.type };
  for (const k of ['name', 'ref', 'item', 'state', 'record'] as const) if (typeof e[k] === 'string' && LABEL.test(e[k]!)) out[k] = e[k];
  // The session goes exactly as the progress line records it (an override may hold any characters); the
  // receiving store normalizes it, so live, relayed and backfilled identities match.
  if (typeof e.session === 'string' && e.session.length > 0 && e.session.length <= 256 && !/[\u0000-\u001f\u007f-\u009f]/.test(e.session))
    out.session = e.session;
  if (typeof e.id === 'string' && NATIVE.test(e.id)) out.id = e.id;
  for (const k of ['at', 'startedAt', 'exitCode'] as const) if (Number.isSafeInteger(e[k])) out[k] = e[k];
  if (typeof e.t === 'string' && ISO.test(e.t)) out.t = e.t;
  return out as unknown as RelayEvent;
}

/** The `vibe` executable on PATH whose trace store exists, else undefined. Cheap: a few stat calls. */
export function relayTarget(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.REINSTALL_BRAIN_TRACE === 'off') return;
  const config = env.VIBE_CONFIG_DIR || path.join(os.homedir(), '.config', 'vibe');
  if (!existsSync(path.join(config, 'traces', 'local.sqlite'))) return;
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const bin = path.join(dir, 'vibe');
    try {
      accessSync(bin, constants.X_OK);
      return bin;
    } catch { /* next */ }
  }
}

// The commands reinstall-brain knows. Anything else is reported as `other`, so no argument can pass as a class.
const COMMANDS = new Set(['check', 'ci', 'claim', 'cleanup', 'context', 'doctor', 'done', 'epic', 'feedback', 'goals',
  'health', 'help', 'index', 'init', 'job', 'lint', 'list', 'localdb', 'meter', 'new', 'plan', 'refresh', 'search', 'set',
  'settings', 'show', 'sql', 'supersede', 'unwire', 'update', 'version', 'where', 'wire', 'workflow', 'working',
  'next', 'loop', 'response', 'explain', 'presented', 'priorities', 'inbox', 'place', 'unrank', 'place-goal',
  'unrank-goal', 'pace', 'sub', 'sub-switcher', 'subs', 'workers']);

/** The command class: the parsed command name if it is a known command, else `other`. Never an argument. */
export function commandClass(argv: string[]): string {
  try {
    // These parse their own flags; the CLI dispatches them on the first word.
    if (['sub', 'sub-switcher', 'subs', 'workers'].includes(argv[0])) return argv[0];
    const a = parseArgs(argv);
    const cmd = a.positional[0];
    if (cmd === undefined) return a.wantsHelp || !argv.length ? 'help' : argv.includes('--version') ? 'version' : 'other';
    return COMMANDS.has(cmd) ? cmd : 'other';
  } catch {
    return 'other';
  }
}

/**
 * Hand events to the trace store in the background. Resolves once the events are handed over (or skipped),
 * so the caller can exit right after; never rejects. `cwd` selects the project.
 */
export function relay(events: RelayEvent[], cwd: string = process.cwd(), env: NodeJS.ProcessEnv = process.env): Promise<void> {
  return new Promise((resolve) => {
    try {
      const bin = relayTarget(env);
      if (!bin || !events.length) return resolve();
      const now = Date.now();
      const bounded = events.slice(0, 32).map(boundEvent).filter((e): e is RelayEvent => !!e)
        .map((e) => ({ at: now, ...e, cli: 'reinstall-brain' }));
      const payload = JSON.stringify(bounded);
      if (!bounded.length || Buffer.byteLength(payload) > MAX_PAYLOAD) return resolve();
      const child = spawn(bin, ['trace', 'emit'], { cwd, env, detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      // A reader that never reads must not hold the caller: drop the pipe and let the process go.
      const timer = setTimeout(() => {
        child.stdin.destroy();
        done();
      }, 1000);
      timer.unref();
      child.on('error', done);
      child.stdin.on('error', done);
      child.stdin.end(payload, done);
      child.unref();
    } catch {
      resolve();
    }
  });
}

/**
 * Run a hook body and report its own failure or near-timeout as a hook event, so a broken hook shows as a
 * coverage gap. Never throws.
 */
export async function guardHook(o: { name: string; cwd: string; session?: string; budgetMs: number },
    body: () => Promise<void>): Promise<void> {
  const started = Date.now();
  let reported = false;
  const report = async (type: 'hook.error' | 'hook.timeout') => {
    if (reported) return;
    reported = true;
    await relay([{ type, name: o.name, session: o.session }], o.cwd);
  };
  // Fires only while the body awaits; a body stuck in synchronous work is caught after it returns.
  const timer = setTimeout(() => { void report('hook.timeout').finally(() => process.exit(0)); }, o.budgetMs);
  try {
    await body();
    if (Date.now() - started > o.budgetMs) await report('hook.timeout');
  } catch {
    await report('hook.error');
  } finally {
    clearTimeout(timer);
  }
}
