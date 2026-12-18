// One local ledger per machine user. No briefs, transcripts or provider responses.
import { mkdirSync, existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { inspectAccounts, reconcile } from './t3-accounts.mjs';
import { assignment, pressure, providerName } from './delegate.mjs';
import { normalizePreferences, learnPreferences, undoPreferences, t3Catalog } from './preferences.mjs';
import { loadPolicy, configPath, initPolicy, normalizePolicy } from './model-policy.mjs';
import { fileURLToPath } from 'node:url';
import { ladder, keyOf } from './sub-switcher/core.mjs';
import { planBudget, beginBatch, endBatch } from './plan-budget.mjs';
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

export async function workerInventory(options={},confirmation) {
  let subscriptions = await usage.workerSubscriptions(options);
  let entries = await inspectAccounts(subscriptions,options);
  const prior = ledger().mappings || [];
  // Never reuse pre-switch readings on a different login. The host and quota
  // are independent sources, so check identity again after a forced refresh.
  const changed = entries.some(e=>e.candidates.length && prior.some(m=>m.instanceId===e.instanceId &&
    m.stamp && !e.candidates.some(c=>m.stamp===c.stamp)));
  if (changed && !options.fresh) {
    subscriptions = await usage.workerSubscriptions({...options,fresh:true});
    entries = await inspectAccounts(subscriptions,options);
  }
  const persist = state => {
    const next = reconcile(entries,state.mappings || [],confirmation);
    state.mappings = next;
    return next.map(({stamp,...publicFields})=>publicFields);
  };
  const offline = (options.env || process.env).REINSTALL_BRAIN_USAGE_OFFLINE==='1';
  const unchanged = !confirmation && JSON.stringify(reconcile(entries,prior))===JSON.stringify(prior);
  const mappings = offline || unchanged ? persist({mappings:prior}) : ledger(persist);
  return {subscriptions,mappings};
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

function enrich(input, rows, state, mappings) {
  const catalog = input.capabilities ? t3Catalog(input.capabilities) : input.catalog;
  if (!Array.isArray(catalog)) throw Error('supply the host catalog or capabilities');
  return catalog.map(c => {
    const provider = providerName(c.provider);
    // A host instance and a local subscription are different identities.
    const mapped = input.host === 't3' && !input.remote && mappings.find(m=>m.instanceId===c.instanceId && m.provider===provider);
    const binding = input.host === 't3' && c.instanceId && input.verifiedAccounts?.[c.instanceId];
    let account = c.account;
    if (input.host === 't3') {
      if (input.remote) account = undefined;
      else if (mapped) account = mapped.account;
      else if (c.accountVerified !== true) account = typeof binding === 'string' ? binding : undefined;
    }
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
    return {...c, provider, account, pool, budget:planBudget(row,state.budgets), mapping:mapped?.status, active:active.length, reserved,
      five:row?.five ?? null, week:row?.week ?? null, fiveReset:row?.fiveReset, weekReset:row?.weekReset,
      scoped:row?.scoped, fable:row?.fable ?? null, fableReset:row?.fableReset,
      stale:!row || row.stale, observedAt:row?.observedAt,
      authenticated:c.authenticated !== false && row?.availability !== 'unauthenticated',
      capacity:!blocked && c.capacity !== false && !['expired','blocked'].includes(row?.availability)};
  });
}

// Pool-level headroom before the next assignment. Dispatch also checks work fit,
// host restrictions and the new job's estimate.
export function quotaStatus(row, state, threshold, policy) {
  const active = state.active.filter(a => a.pool === row.pool);
  const reserved = active.reduce((n,a) => n + a.reserved,0);
  const input = {threshold, now:Date.now()};
  const candidate = {...row, reserved};
  const reason = state.suspended.includes(row.pool) ? 'suspended' :
    active.some(a => a.state === 'uncertain') ? 'uncertain reservation' :
    ['blocked','unauthenticated','expired'].includes(row.availability) ? row.availability :
    pressure(candidate,input).blocked;
  const status = reason ? 'blocked' : row.stale || (row.five == null && row.week == null) ? 'unknown' : 'eligible';
  const families = new Set(Object.keys(row.scoped ?? {}));
  if (row.provider === 'Claude') {
    if (row.fable != null) families.add('fable');
    for (const [family, rule] of Object.entries(policy?.models ?? {}))
      if (family === 'fable' || rule.ceiling) families.add(family);
  }
  const scoped = Object.fromEntries([...families].map(family => {
    const block = reason || pressure({...candidate,family},input,policy?.models[family]?.ceiling).blocked;
    return [family, block || status];
  }));
  return {status, reason, threshold, reserved, scoped};
}

export function choose(input, rows, reserve=false, mappings=[]) {
  const order = ladder().map(keyOf);
  const threshold = usage.settings().threshold;
  const run = state => {
    const catalog = enrich(input,rows,state,mappings);
    const prefs = learnPreferences(state.preferences, state.recent.filter(r => r.served?.provider && r.served.model && r.served.effort && r.failure !== 'mismatch')
      .map(r => ({...r, ...r.served})));
    if (reserve) state.preferences = prefs;
    const estimate = input.work === 'mechanical' ? 1 : ['design','strategy'].includes(input.work) ? 4 : 2;
    const result = assignment({...input, catalog, threshold, estimate, preferences:{...prefs,ladder:order},
      ...(input.policy === undefined && {policy:loadPolicy()})});
    if (input.host==='t3' && result.instanceId) {
      result.mapping = mappings.find(m=>m.instanceId===result.instanceId && m.provider===result.provider)?.status
        ?? (result.account ? 'provided' : 'unmapped');
    }
    if (!reserve || ['inline','blocked'].includes(result.adapter)) return result;
    const {provider,model,effort,pool,account,instanceId,adapter,reason} = result;
    if (!pool) throw Error('missing worker pool');
    const id = randomUUID();
    const now = Date.now();
    const reading = rows.find(r => r.pool === pool);
    beginBatch(state,reading,estimate);
    state.active.push({...snapshot(reading), mapping:result.mapping,id,provider,model,effort,pool,account,instanceId,adapter,reason:bounded(reason),
      alternatives:result.alternatives?.slice(0,8).map(a=>({provider:bounded(a.provider),reason:bounded(a.reason)})),
      role:bounded(input.role),work:bounded(input.work) || 'standard',brain:bounded(input.brain),
      ref:bounded(input.ref),item:bounded(input.item),owner:bounded(input.owner),state:'reserved',reserved:estimate,
      started:now,updated:now,deliberate:input.deliberate === true,override:input.override === true});
    return {...result,id};
  };
  return reserve ? ledger(run) : run(ledger());
}

export function transition(id, action, data={}, reading) {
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
    if (served.model && row.provider === 'claude' && ['sonnet','haiku','opus','fable'].includes(row.model) &&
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
    endBatch(s,row,reading);
    s.recent = [row,...s.recent].slice(0,500);
    return row;
  });
}

function syncWorkerClaim(cmd, result, data = {}) {
  const ref = bounded(data.ref) || result?.ref;
  const item = bounded(data.item) || result?.item;
  if (!ref || !item || (cmd !== 'start' && cmd !== 'finish')) return;
  const brainCli = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli', 'brain.js');
  if (!existsSync(brainCli)) return;
  const workerTag = [result.provider, result.model, result.effort].filter(Boolean).join('/');
  const args = cmd === 'start'
    ? [brainCli, 'claim', ref, item]
    : [brainCli, 'claim', '--clear', ref, item];
  try {
    execFileSync(process.execPath, args, {
      env: { ...process.env, ...(workerTag ? { REINSTALL_BRAIN_WORKER_ID: workerTag } : {}) },
      stdio: 'ignore',
      timeout: 5000,
    });
  } catch {
    /* Best-effort sync: never fail a worker transition if outside a brain or already claimed. */
  }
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
  if (cmd === 'config') {
    const example = join(dirname(fileURLToPath(import.meta.url)),'..','examples','workers.json');
    if (arg === 'init') return console.log('Wrote '+initPolicy(example));
    if (arg === 'path') return console.log(configPath());
    if (arg && arg !== 'show' && arg !== 'validate') throw Error('use config [show|validate|path|init]');
    const policy = loadPolicy();
    if (!policy) return console.log('No policy at '+configPath()+'. Routing uses the built-in defaults. Run rb workers config init to start from the example.');
    return arg === 'validate' ? console.log('Valid · '+configPath()) : print({file:configPath(),...policy});
  }
  if (cmd === 'resume' && arg) return print(ledger(s => s.suspended=s.suspended.filter(k=>k!==arg)));
  if (['start','renew','finish'].includes(cmd)) {
    const data = parse(extra);
    let reading;
    if (cmd==='finish' && data.state==='completed') {
      const state = ledger();
      const job = state.active.find(a=>a.id===arg);
      if (job && state.budgets?.[job.pool]?.batch && !state.active.some(a=>a.pool===job.pool && a!==job)) {
        const figures = await usage.antigravityFigures({fresh:true}).catch(()=>null);
        const group = figures?.groups?.find(g=>g.plan==='Gemini');
        if (group && !figures.stale && process.env.REINSTALL_BRAIN_USAGE_OFFLINE!=='1')
          reading = {week:group.weekly?.used,weekReset:group.weekly?.resets_at};
      }
    }
    const result = transition(arg,cmd,data,reading);
    if (result.failure === 'quota') await usage.workerSubscriptions({fresh:true});
    syncWorkerClaim(cmd, result, data);
    return print(result);
  }
  if (cmd && !['explain','reserve','status','sync'].includes(cmd)) throw Error('use workers [status|sync|config|preferences|explain|reserve|start|renew|finish|resume]');
  if (cmd==='sync' && (!!arg !== !!extra)) throw Error('use workers sync [INSTANCE ACCOUNT]');
  const input = cmd==='reserve' || cmd==='explain' ? parse(arg) : null;
  if (input && Object.hasOwn(input,'policy')) throw Error('set the model policy in workers.json');
  const fresh = argv.includes('--fresh');
  const {subscriptions:rows,mappings} = input && (input.host!=='t3' || input.remote===true)
    ? {subscriptions:await usage.workerSubscriptions({fresh}),mappings:[]}
    : await workerInventory({fresh},cmd==='sync' && arg ? {instanceId:arg,account:extra} : undefined);
  if (input) return print(choose(input,rows,cmd==='reserve',mappings));
  if (cmd==='sync' && !arg && !argv.includes('--json') && process.stdin.isTTY && process.stdout.isTTY) {
    const {createInterface} = await import('node:readline/promises');
    for (const m of mappings.filter(m=>m.choices?.length)) {
      const rl = createInterface({input:process.stdin,output:process.stdout});
      let answer;
      try {
        answer = (await rl.question('Confirm '+m.instanceId+' account ('+m.choices.join(', ')+', Enter to skip): ')).trim();
      } finally { rl.close(); }
      if (answer) {
        const confirmed = await workerInventory({}, {instanceId:m.instanceId,account:answer});
        mappings.splice(0,mappings.length,...confirmed.mappings);
      }
    }
  }
  const {active,recent,suspended,budgets} = ledger();
  const state = {active,recent,suspended};
  const policy = loadPolicy();
  const {threshold} = usage.settings();
  for (const row of rows) {
    row.budget = planBudget(row,budgets);
    row.quota = quotaStatus(row,state,threshold,policy);
  }
  if (argv.includes('--json')) return print(cmd==='sync' ? {mappings} : {subscriptions:rows,mappings,...state});
  if (cmd==='sync' && !mappings.length) console.log('No local T3 instances found.');
  for (const m of mappings) {
    console.log(['T3 '+m.instanceId,m.status==='manual'?'manually confirmed':m.status,
      m.account ? m.provider+'/'+m.account : m.reason].join(' · '));
    if (m.choices?.length) console.log('  Confirm once with rb workers sync '+m.instanceId+' <account> · '+m.choices.join(', '));
  }
  if (cmd==='sync') return;
  console.log('Workers · '+preferences().mode);
  for (const r of rows) console.log([r.provider,r.nickname,r.group, r.five==null?'':r.five+'% 5h',
    r.week==null?'':r.week+'% week',r.budget ? 'weight '+r.budget.weight+' ('+r.budget.source+')' : '', 'provider '+r.availability,
    'quota '+(r.quota.reason || r.quota.status), ...Object.entries(r.quota.scoped).map(([family,status]) =>
      family+' '+(r.scoped?.[family]?.used == null ? '' : r.scoped[family].used+'% ')+status)].filter(Boolean).join(' · '));
  for (const a of state.active) console.log([a.id,a.state,a.provider,a.model,a.effort,a.reason].join(' · '));
  for (const pool of state.suspended) console.log('Suspended after mismatch · '+pool);
}
