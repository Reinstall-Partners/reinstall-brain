// Optional workflow evidence for a local trace store owned by another tool. When a `vibe` executable is on PATH
// and its trace store exists, events are handed to `vibe trace emit` on stdin, labeled `cli: reinstall-brain`.
// The store decides what to keep (capture level and per-project grant). Nothing here depends on that tool's
// code, waits for it, or reports failure: without it, or on any error, this does nothing. Only closed labels
// are sent: never command arguments, prompts, file contents or outputs.
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type RelayType =
  | 'skill.start' | 'skill.stop' | 'skill.failure' | 'rule.delivered'
  | 'plan.claim' | 'plan.state' | 'plan.clear' | 'task.claim' | 'task.state' | 'task.clear'
  | 'council.consult' | 'council.decide' | 'council.seat'
  | 'handoff.start' | 'handoff.stop' | 'handoff.failure'
  | 'command' | 'hook.error' | 'hook.timeout' | 'feedback' | 'improve';

export interface RelayEvent {
  type: RelayType;
  session?: string;
  id?: string;
  at?: number;
  startedAt?: number;
  name?: string;
  ref?: string;
  item?: string;
  exitCode?: number;
  record?: string;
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

/** The command class: the first word only, never an argument. */
export function commandClass(argv: string[]): string {
  const first = argv.find((a) => !a.startsWith('-'));
  if (!first) return 'help';
  return /^[a-z][a-z0-9-]{0,31}$/.test(first) ? first : 'other';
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
      const payload = JSON.stringify(events.slice(0, 32).map((e) => ({ at: now, ...e, cli: 'reinstall-brain' })));
      const child = spawn(bin, ['trace', 'emit'], { cwd, env, detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
      const done = () => resolve();
      const timer = setTimeout(done, 1000);
      timer.unref();
      child.on('error', done);
      child.stdin.on('error', done);
      child.stdin.end(payload, () => {
        clearTimeout(timer);
        done();
      });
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
