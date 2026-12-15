// One local ledger per machine user. No briefs, transcripts or provider responses.
import { mkdirSync, existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { randomUUID, createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { assignment, providerName } from './delegate.mjs';
import { normalizePreferences, learnPreferences, undoPreferences, t3Catalog } from './preferences.mjs';
import { ladder, keyOf } from './sub-switcher/core.mjs';
import * as usage from '../hooks/usage.mjs';

const require = createRequire(import.meta.url);
const directory = () => join(process.env.REINSTALL_BRAIN_CONFIG_DIR || join(homedir(), '.config', 'reinstall-brain'), 'workers');
const bounded = value => typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0,180) : undefined;
const digest = value => createHash('sha256').update(value).digest('hex');
const empty = () => ({ active: [], recent: [], suspended: [], preferences: {} });

// All network work happens before BEGIN IMMEDIATE. A process crash rolls back the transaction.
function ledger(update) {
  const file = join(directory(), 'state.db');
  if (!update && !existsSync(file)) return empty();
  mkdirSync(directory(), {recursive:true, mode:0o700});
  const DB = process.versions.bun ? require('bun:sqlite').Database : require('node:sqlite').DatabaseSync;
  const db = new DB(file);
  try {
    db.exec('PRAGMA busy_timeout=2500');
    if (update) db.exec('BEGIN IMMEDIATE');
    db.exec('CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY, data TEXT NOT NULL)');
    const data = db.prepare('SELECT data FROM ledger WHERE id=1').get()?.data;
    const state = data ? JSON.parse(data) : empty();
    for (const row of state.active) {
      if (Date.now() - row.updated > 30 * 60_000) row.state = 'uncertain';
    }
    if (!update) return state;
    const result = update(state);
    db.prepare('INSERT OR REPLACE INTO ledger VALUES(1,?)').run(JSON.stringify(state));
    db.exec('COMMIT');
    return result;
  } finally { db.close(); }
}

export function workerState() {
  const {active,recent,suspended} = ledger();
  return {active,recent,suspended};
}

export function preferences(change) {
  const current = s => normalizePreferences(s.preferences);
  if (!change) return current(ledger());
  return ledger(s => s.preferences = normalizePreferences(change(current(s))));
}

function snapshot({five,week,fiveReset,weekReset,observedAt} = {}) {
  return {five,week,fiveReset,weekReset,observedAt};
}

function enrich(input, rows, state) {
  const catalog = input.capabilities ? t3Catalog(input.capabilities) : input.catalog;
  if (!Array.isArray(catalog)) throw Error('supply the host catalog or capabilities');
  return catalog.map(c => {
    const provider = providerName(c.provider);
    // A host instance and a local subscription are different identities.
    const binding = input.host === 't3' && c.instanceId && input.verifiedAccounts?.[c.instanceId];
    const account = input.host !== 't3' || c.accountVerified === true ? c.account :
      typeof binding === 'string' ? binding : undefined;
    const group = c.group ?? (provider === 'antigravity' ?
      (/^gemini/i.test(c.model) ? 'Gemini' : /^(claude|gpt)/i.test(c.model) ? 'Claude/GPT' : undefined)
      : undefined);
    const matches = rows.filter(r => r.provider.toLowerCase() === provider &&
      (account === r.account || r.aliases?.includes(account)) && (!group || group === r.group));
    const row = account && matches.length === 1 ? matches[0] : null;
    const pool = row?.pool || 'unknown/' + provider + '/' + (c.instanceId || account || 'default');
    const active = state.active.filter(a => a.pool === pool);
    // A fresh usage delta can cover part of a running estimate. Attribute it only
    // once per pool and never credit a reset, stale snapshot or unstarted worker.
    if (row && !row.stale && active.length) {
      const anchor = active[0];
      if (anchor.observedAt !== row.observedAt) {
        const increases = ['five','week'].flatMap(k => Number.isFinite(row[k]) &&
          Number.isFinite(anchor[k]) && anchor[k+'Reset'] === row[k+'Reset'] ?
          [Math.max(0,row[k]-anchor[k])] : []);
        let credit = increases.length ? Math.min(...increases) : 0;
        for (const a of active) {
          if (a.state === 'running' && a.started <= Date.parse(row.observedAt)) {
            const applied = Math.min(credit,a.reserved);
            a.reserved -= applied;
            credit -= applied;
          }
          Object.assign(a,snapshot(row));
        }
      }
    }
    const reserved = active.reduce((n,a) => n + a.reserved,0);
    const blocked = state.suspended.includes(pool) || active.some(a => a.state === 'uncertain');
    return {...c, provider, account, pool, active:active.length, reserved,
      five:row?.five ?? null, week:row?.week ?? null, fiveReset:row?.fiveReset, weekReset:row?.weekReset,
      stale:!row || row.stale, observedAt:row?.observedAt,
      authenticated:c.authenticated !== false && row?.availability !== 'unauthenticated',
      capacity:!blocked && c.capacity !== false && !['expired','blocked'].includes(row?.availability)};
  });
}

export function choose(input, rows, reserve=false) {
  const order = ladder().map(keyOf);
  const threshold = usage.settings().threshold;
  const run = state => {
    const catalog = enrich(input,rows,state);
    const prefs = learnPreferences(state.preferences, state.recent.filter(r => r.served?.provider && r.served.model && r.served.effort && r.failure !== 'mismatch')
      .map(r => ({...r, ...r.served})));
    if (reserve) state.preferences = prefs;
    const estimate = input.work === 'mechanical' ? 1 : input.work === 'design' ? 4 : 2;
    const result = assignment({...input, catalog, threshold, estimate, preferences:{...prefs,ladder:order}});
    if (!reserve || ['inline','blocked'].includes(result.adapter)) return result;
    const {provider,model,effort,pool,account,instanceId,adapter,reason} = result;
    if (!pool) throw Error('missing worker pool');
    const id = randomUUID();
    const now = Date.now();
    state.active.push({...snapshot(rows.find(r => r.pool === pool)),id,provider,model,effort,pool,account,instanceId,adapter,reason:bounded(reason),
      alternatives:result.alternatives?.slice(0,8).map(a=>({provider:bounded(a.provider),reason:bounded(a.reason)})),
      role:bounded(input.role),work:bounded(input.work) || 'standard',brain:bounded(input.brain),
      ref:bounded(input.ref),owner:bounded(input.owner),state:'reserved',reserved:estimate,
      started:now,updated:now,deliberate:input.deliberate === true,override:input.override === true});
    return {...result,id};
  };
  return reserve ? ledger(run) : run(ledger());
}

export function transition(id, action, data={}) {
  return ledger(s => {
    const row = s.active.find(a => a.id === id);
    if (!row) {
      const done = s.recent.find(a => a.id === id);
      if (done && action === 'finish') return done;
      throw Error('unknown or closed reservation');
    }
    const now = Date.now();
    if (action === 'start' || action === 'renew') {
      if (action === 'start' && !data.handle) throw Error('supply worker handle');
      if (data.handle) {
        const handle = digest(data.handle);
        if (row.handle && row.handle !== handle) throw Error('different worker handle');
        row.handle = handle;
      }
      row.updated = now;
      row.state = row.handle ? 'running' : 'reserved';
      return row;
    }
    if (action !== 'finish' || !['completed','cancelled','failed','unstarted'].includes(data.state))
      throw Error('confirm completed, cancelled, failed or unstarted');
    if (data.state === 'unstarted' && row.handle) throw Error('already dispatched');
    const served = Object.fromEntries(['provider','model','effort','account'].map(k=>[k,bounded(data.served?.[k])]));
    if (served.provider) served.provider = providerName(served.provider);
    // Claude aliases and Gemini effort suffixes are resolved by the host.
    if (served.model && row.provider === 'claude' && ['sonnet','haiku','opus'].includes(row.model) &&
        served.model.startsWith('claude-'+row.model+'-')) served.model = row.model;
    if (row.provider === 'antigravity' && served.model === row.model+'-'+row.effort) served.model = row.model;
    const mismatch = Object.keys(served).some(k => served[k] && row[k] && served[k] !== row[k]);
    if (mismatch && !s.suspended.includes(row.pool)) s.suspended.push(row.pool);
    const failure = mismatch ? 'mismatch' : ['infrastructure','auth','quota','quality'].includes(data.failure) ?
      data.failure : data.state === 'completed' ? undefined : 'infrastructure';
    const counts = {};
    for (const k of ['interventions','rework','usage'])
      if (Number.isFinite(data[k]) && data[k]>=0) counts[k]=data[k];
    Object.assign(row,{state:data.state,served,at:new Date(now).toISOString(),elapsedMs:now-row.started,
      failure,verified:typeof data.verified === 'boolean' ? !failure && data.verified : undefined,...counts});
    s.active = s.active.filter(a => a.id !== id);
    s.recent = [row,...s.recent].slice(0,500);
    return row;
  });
}

export async function workersCommand(argv) {
  const [cmd,arg,extra] = argv.filter(a => !a.startsWith('--'));
  const parse = value => JSON.parse(value === '-' ? readFileSync(0,'utf8') : value || '{}');
  const print = value => console.log(JSON.stringify(value,null,2));
  if (cmd === 'preferences') {
    if (!arg) return print(preferences());
    if (arg === 'reset') return print(preferences(()=>({})));
    if (arg === 'undo') return print(preferences(undoPreferences));
    if (arg !== 'set') throw Error('use preferences [set JSON|undo|reset]');
    const {mode,stacks,learning} = parse(extra);
    if (!mode && !stacks && learning === undefined) throw Error('supply mode, stacks or learning');
    return print(preferences(p => ({...p,...(mode && {mode}),...(stacks && {stacks}),
      ...(learning !== undefined && {learning})})));
  }
  if (cmd === 'resume' && arg) return print(ledger(s => s.suspended=s.suspended.filter(k=>k!==arg)));
  if (['start','renew','finish'].includes(cmd)) {
    const result = transition(arg,cmd,parse(extra));
    if (result.failure === 'quota') await usage.workerSubscriptions({fresh:true});
    return print(result);
  }
  if (cmd && !['explain','reserve','status'].includes(cmd)) throw Error('use workers [status|preferences|explain|reserve|start|renew|finish|resume]');
  const rows = await usage.workerSubscriptions({fresh:argv.includes('--fresh')});
  if (cmd === 'reserve' || cmd === 'explain') return print(choose(parse(arg),rows,cmd==='reserve'));
  const state = workerState();
  if (argv.includes('--json')) return print({subscriptions:rows,...state});
  console.log('Workers · '+preferences().mode);
  for (const r of rows) console.log([r.provider,r.nickname,r.group, r.five==null?'':r.five+'% 5h',
    r.week==null?'':r.week+'% week',r.availability].filter(Boolean).join(' · '));
  for (const a of state.active) console.log([a.id,a.state,a.provider,a.model,a.effort,a.reason].join(' · '));
  for (const pool of state.suspended) console.log('Suspended after mismatch · '+pool);
}
