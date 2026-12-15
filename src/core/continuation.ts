import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import type { Brain } from './brain.js';
import type { Db } from './sqlite.js';
import { next, type Candidate } from './next.js';
import { withBrainLock, atomicWrite } from './write.js';
import { resolveMeterRef } from './meter.js';
import { activity, progressLog, readEvents, sessionId } from './progress.js';

const local = (b: Brain, name: string) => path.join(b.dir, '.local', name + '.json');
function read<T>(file: string, empty: T): T {
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : empty;
}
interface Feedback {
  key: string;
  outcome: string;
  at: string;
}
export function feedback(b: Brain, key?: string, outcome?: string) {
  return withBrainLock(b.dir, () => {
    const f = local(b, 'recommendations'),
      rows = read<Feedback[]>(f, []);
    if (key || outcome) {
      if (
        !key ||
        !outcome ||
        ![
          'accepted',
          'redirected',
          'rejected',
          'already-done',
          'wrong-continuation',
          'blocked',
          'unknown',
        ].includes(outcome)
      )
        throw Error('supply key and response');
      rows.push({ key, outcome, at: new Date().toISOString() });
      atomicWrite(f, JSON.stringify(rows.slice(-200)));
    }
    const known = rows.filter((r) => r.outcome !== 'unknown').slice(-20);
    return {
      accepted: known.filter((r) => r.outcome === 'accepted').length,
      sample: known.length,
      unknown: rows.filter((r) => r.outcome === 'unknown').length,
      recent: rows.slice(-20),
    };
  });
}
export interface Loop {
  scope: string;
  target?: string;
  stop: string;
  session: string;
  completed: string[];
  failures: number;
  state: string;
  current?: string;
  blocker?: string;
  updated: string;
}
const itemKey = (c: Candidate) => JSON.stringify([c.key, c.task, c.plan?.phase, c.plan?.item]);
export function loop(b: Brain, db: Db, [op, scope]: string[], stop?: string, blocker?: string, token?: string) {
  const file = local(b, 'loop');
  return withBrainLock(b.dir, () => {
    let s = read<Loop | null>(file, null);
    if (op === 'status') return s ?? { state: 'none' };
    if (op === 'start') {
      if (!scope || !stop) throw Error('loop start <scope> --stop "agreed stop rule"');
      if (s && !['complete', 'stopped'].includes(s.state)) throw Error('loop already open, resume or stop it');
      s = { scope, stop, completed: [], session: sessionId(), state: 'ready', failures: 0, updated: '' };
    }
    if (!s) throw Error('no loop started');
    if (['complete', 'stopped'].includes(s.state) && op !== 'start') return s;
    if (op === 'resume') {
      if (
        s.session !== sessionId() &&
        activity(readEvents(progressLog(b.dir))).claims.some((c) => c.session === s!.session)
      )
        throw Error('prior session has live claims, reconcile before transfer');
      s.session = sessionId();
    } else if (s.session !== sessionId()) throw Error('loop belongs to another session, reconcile before resume');
    const save = () => {
      s!.updated = new Date().toISOString();
      atomicWrite(file, JSON.stringify(s));
      return s!;
    };
    if (op === 'stop') {
      s.state = 'stopped';
      s.blocker = blocker;
      return save();
    }
    if (['done', 'fail', 'pause'].includes(op)) {
      if (!token || token !== s.current) {
        if (op === 'done' && token && s.completed.includes(token)) return s;
        throw Error('provide the current item token with --item');
      }
      if (op === 'done') {
        s.completed.push(token);
        delete s.current;
        s.failures = 0;
        s.state = 'ready';
        delete s.blocker;
      } else {
        if (op === 'fail') s.failures++;
        s.state = op === 'pause' || s.failures >= 2 ? 'paused' : 'retry';
        s.blocker = blocker ?? op;
      }
      return save();
    }
    if (!['start', 'resume', 'next'].includes(op))
      throw Error('loop start|status|next|resume|pause|done|fail|stop');
    if (s.state === 'paused' && op === 'next') return s;
    const r = next(b, db, { within: s.scope, record: false, session: sessionId() });
    if (/(?:^|\/)(plan|epic):/.test(s.scope) && !['ambiguous', 'missing'].includes(r.state)) {
      const target = resolveMeterRef(b, s.scope).file;
      if (s.target && s.target !== target) {
        s.state = 'paused';
        s.blocker = 'scope target changed';
        return save();
      }
      s.target = target;
    }
    const c = r.pick,
      key = c && itemKey(c);
    if (r.within?.done) {
      s.state = 'complete';
      delete s.current;
      delete s.blocker;
    } else if (!c || !key || c.blocked || s.completed.includes(key) || (s.current && key !== s.current)) {
      s.state = 'paused';
      s.blocker = r.message ?? (c?.assignee ? 'owner action' : 'reconcile current item with plan or task');
    } else {
      s.current = key;
      s.state = 'running';
      delete s.blocker;
    }
    return { ...save(), pick: s.state === 'running' ? c : null };
  });
}
