// The ordering commands, written once for any brain (parity): `reinstall-brain` runs them on the brain
// you are in, with bare ids; `reinstall-hub` runs them on a hub across its spokes, with `<brain>/<id>`
// keys. Same flags, same JSON.

import type { Brain } from '../core/brain.js';
import type { Db } from '../core/sqlite.js';
import type { Args } from './args.js';
import { feedback, loop } from '../core/continuation.js';
import {sessionId} from '../core/progress.js';
import { next, acknowledgeDeadline, type Candidate } from '../core/next.js';
import {
  priorities, inbox, inboxByPlan, place, unrank, placeGoal, unrankGoal, pace, qualifyKey, type Position,
} from '../core/hub.js';

export const ORDER_COMMANDS = ['next','loop','response','explain','presented', 'priorities', 'inbox', 'place', 'unrank', 'place-goal', 'unrank-goal', 'pace'] as const;

/** The help lines for the ordering commands, as a hub (`<brain/id>`) or a single brain (`<id>`) names records. */
export function orderHelp(hub: boolean): string {
  const key = hub ? '<brain/id>' : '<id>';
  const plan = hub ? '<brain>/plan:<id|path>' : 'plan:<id|path>';
  return `  explain [words] [--within SCOPE]   show ranking and exclusion reasons
  response [KEY OUTCOME]             log actual reply or show recent acceptance
  presented KEY                      acknowledge a displayed deadline
  loop start SCOPE --stop TEXT       persist the agreed loop
  loop next|status|resume|done|fail|pause|stop [--item TOKEN] [--note TEXT]
  next [words] [--explain] [--alternatives N] [--within SCOPE]   what to work on now, and why: the thread you were on,
                                   else the top of the order (a plan's next batch, or a task); words pick the
                                   best match; --within plan:<id>|goal:<id>|epic:<NNN or id>|pins keeps to a
                                   loop's scope (epic: the tasks tagged epic-NNN and their plans) and says
                                   when nothing open is left in it
  priorities [--pins] [--limit N]  every open task in order, pins first (--pins: only the pins)
  inbox [--brain NAME] [--unserved] [--limit N] [--flat]   what is not pinned, in order: each plan is one row
                                   (its next open phase); --flat lists every task; --unserved: serving no goal
  place ${key} --top|--bottom|--at N|--above KEY|--below KEY   pin a task ahead of the derived order
  ${`place ${plan} …`.padEnd(33)}pin a whole plan (its open phases, in order)
  ${`unrank ${key}`.padEnd(33)}unpin a task
  place-goal ${key} --top|--bottom|--at N|--above KEY|--below KEY   rank a goal
  ${`unrank-goal ${key}`.padEnd(33)}unrank a goal
  pace [--run] [--author WHO]      each goal's latest Pace line; --run runs each goal's measure_cmd and
                                   appends today's reading to its Pace
`;
}

export function position(a: Args): Position {
  return a.flag('top') ? { top: true }
    : a.value('at') ? { at: Number(a.value('at')) }
    : a.value('above') ? { above: a.value('above')! }
    : a.value('below') ? { below: a.value('below')! }
    : { bottom: true };
}

/**
 * How keys read and print in this scope. In a hub they are `<brain>/<id>` as given. In a brain on its
 * own they are bare ids: what the user types is qualified with the brain's name, and what is printed
 * (text and JSON) drops it again.
 */
export function keyStyle(scope: Brain): { qualify: (k: string) => string; show: (k: string) => string; showAll: <T>(v: T) => T } {
  if (scope.config.hub) return { qualify: (k) => k, show: (k) => k, showAll: (v) => v };
  const own = `${scope.config.name}/`;
  const show = (k: string) => (k.startsWith(own) ? k.slice(own.length) : k);
  const KEYED = new Set(['key', 'goal', 'hub_goal', 'from', 'to']);
  const walk = (v: unknown, field?: string): unknown => {
    if (typeof v === 'string') return field && KEYED.has(field) ? show(v) : v;
    if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' && field && ['dropped', 'unknown', 'pins'].includes(field) ? show(x) : walk(x, field)));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    return v;
  };
  return { qualify: (k) => qualifyKey(scope.config.name, k), show, showAll: <T>(v: T) => walk(v) as T };
}

/** Run one ordering command on `scope` (a hub or a single brain) whose index is in `db`. Returns null for any other command. */
export async function orderCommand(cmd: string, pos: string[], a: Args, scope: Brain, db: Db, prog: string): Promise<number | null> {
  const json = a.flag('json');
  const ks = keyStyle(scope);
  const out = (value: unknown, human: () => void) => (json ? console.log(JSON.stringify(ks.showAll(value), null, 2)) : human());
  const keyWord = scope.config.hub ? '<brain/id>' : '<id>';
  const pad = scope.config.hub ? 30 : 8;
  switch (cmd) {
    case 'response':
    case 'loop':
    case 'presented': {
      if(cmd==='presented'&&!pos[0]) throw Error('presented KEY');
      const value=cmd==='loop'?loop(scope,db,pos,a.value('stop'),a.value('note'),a.value('item')):
        cmd==='response'?feedback(scope,pos[0],pos[1]):(acknowledgeDeadline(scope,ks.qualify(pos[0])),{presented:pos[0]});
      out(value,()=>console.log(JSON.stringify(value,null,2)));
      return 0;
    }
    case 'explain':
    case 'next': {
      const n = Number(a.value('alternatives') ?? 0);
      const within = a.value('within');
      const r = next(scope, db, { words: pos, session:sessionId(), record:false, explain:cmd==='explain'||a.flag('explain'), alternatives: Number.isFinite(n) ? n : 0, within });
      const line = (c: Candidate) => {
        const where = c.plan?.item ? `, from "${c.plan.item}"` : '';
        const count = c.plan?.total ? ` (${c.plan.done} of ${c.plan.total} done)` : '';
        return `${c.title}${where}${count}: ${c.why}`;
      };
      out(r, () => {
        if(r.explanation) console.log(r.explanation.join('\n'));
        if (r.message && !r.pick) console.log(r.message);
        else if (r.within?.done) console.log(`nothing open left within ${r.within.scope}`);
        else if (!r.pick) console.log(pos.length ? `nothing open matches "${pos.join(' ')}"` : '(nothing open)');
        else {
          console.log(line(r.pick));
          if (r.pick.left_off) console.log(`  left off: ${r.pick.left_off}`);
          console.log(`  ${r.pick.file}`);
          for (const d of r.pick.differs) console.log(`  differs: ${d}`);
        }
        if (r.flag) console.log(`heads-up: ${r.flag.title} ${r.flag.overdue ? 'was due' : 'is due'} ${r.flag.due}`);
        if (!r.confident && !r.message) console.log('(no recent work and nothing ranked: ask what is top priority right now)');
        for (const c of r.alternatives) console.log(`  or: ${line(c)}`);
      });
      return 0;
    }
    case 'priorities': {
      const r = priorities(scope, db, { prune: true });
      if (a.flag('pins')) r.ranked = r.ranked.filter((i) => i.pinned);
      if (a.value('limit')) r.ranked = r.ranked.slice(0, Number(a.value('limit')));
      out(r, () => {
        for (const i of r.ranked) console.log(`${String(i.rank).padStart(3)}.${i.pinned ? '*' : ' '} ${ks.show(i.key).padEnd(pad)} ${i.status === 'blocked' ? '[blocked] ' : ''}${i.title}${i.due ? `  (due ${i.due})` : ''}${i.goal_title ? `  -> ${i.goal_title}` : ''}`);
        if (!r.ranked.length) console.log(a.flag('pins') ? `(nothing pinned: the order comes from ${scope.config.hub ? 'projects, ' : ''}goals and plans)` : '(no open tasks)');
        else if (r.ranked.some((i) => i.pinned)) console.log(`\n* pinned (${prog} unrank <key> to unpin)`);
        if (r.dropped.length) console.log(`\ndropped ${r.dropped.length} finished task(s) from priorities.md`);
        for (const u of r.unknown) console.log(`warning: ${ks.show(u)} is in priorities.md but not in ${scope.config.hub ? 'any spoke brain' : 'this brain'}`);
      });
      return 0;
    }
    case 'inbox': {
      if (a.flag('flat')) {
        let items = inbox(scope, db, { brain: a.value('brain') });
        if (a.flag('unserved')) items = items.filter((i) => !i.goal);
        if (a.value('limit')) items = items.slice(0, Number(a.value('limit')));
        out(items, () => {
          for (const i of items) console.log(`${ks.show(i.key).padEnd(pad)} ${i.status === 'blocked' ? '[blocked] ' : ''}${i.title}${i.goal_title ? `  -> ${i.goal_title}` : ''}`);
          console.log(`${items.length} open task(s), not pinned`);
        });
        return 0;
      }
      let rows = inboxByPlan(scope, db, { brain: a.value('brain') });
      if (a.flag('unserved')) rows = rows.filter((i) => !i.goal);
      if (a.value('limit')) rows = rows.slice(0, Number(a.value('limit')));
      out(rows, () => {
        for (const i of rows) {
          if (i.kind === 'plan') console.log(`${ks.show(i.key).padEnd(pad)} [plan, ${i.open_phases} open] ${i.title}\n${''.padEnd(pad + 2)}next: ${ks.show(i.next.key)} ${i.next.title}${i.goal_title ? `  -> ${i.goal_title}` : ''}`);
          else console.log(`${ks.show(i.key).padEnd(pad)} ${i.status === 'blocked' ? '[blocked] ' : ''}${i.title}${i.goal_title ? `  -> ${i.goal_title}` : ''}`);
        }
        console.log(`${rows.length} item(s) not pinned: ${rows.filter((r) => r.kind === 'plan').length} plan(s), ${rows.filter((r) => r.kind === 'task').length} task(s)`);
      });
      return 0;
    }
    case 'place':
    case 'place-goal': {
      if (!pos[0]) throw new Error(`usage: ${prog} ${cmd} ${keyWord} --top|--bottom|--at N|--above KEY|--below KEY`);
      const key = ks.qualify(pos[0]);
      const p = position(a);
      if ('above' in p) p.above = ks.qualify(p.above);
      if ('below' in p) p.below = ks.qualify(p.below);
      const rank = cmd === 'place' ? place(scope, db, key, p) : placeGoal(scope, db, key, p);
      out({ key, rank }, () => console.log(`${ks.show(key)} is ${cmd === 'place' ? '' : 'goal '}#${rank}`));
      return 0;
    }
    case 'unrank':
    case 'unrank-goal': {
      const ok = (cmd === 'unrank' ? unrank : unrankGoal)(scope, db, ks.qualify(pos[0] ?? ''));
      out({ removed: ok }, () => console.log(ok ? `removed ${pos[0]}` : `${pos[0]} was not ranked`));
      return 0;
    }
    case 'pace': {
      const r = await pace(scope, db, { run: a.flag('run'), author: a.value('author') });
      out(r, () => {
        for (const p of r) {
          console.log(`${ks.show(p.key).padEnd(pad)} ${p.title}`);
          if (p.reading !== undefined) console.log(`${''.padEnd(pad + 2)}now: ${p.reading}  (added to its Pace)`);
          else if (p.error) console.log(`${''.padEnd(pad + 2)}measure_cmd failed: ${p.error}`);
          console.log(`${''.padEnd(pad + 2)}last: ${p.last ?? '(no Pace line yet)'}`);
          if (p.measure_cmd && !a.flag('run')) console.log(`${''.padEnd(pad + 2)}measure_cmd: ${p.measure_cmd}  (pace --run runs it)`);
          else if (!p.measure_cmd) console.log(`${''.padEnd(pad + 2)}measure: ${p.measure ?? '(none)'}  (read by hand; add measure_cmd to compute it)`);
        }
      });
      return r.some((p) => p.error) ? 1 : 0;
    }
  }
  return null;
}
