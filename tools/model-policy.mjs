// The owner's model policy: which model families may serve which kinds of work, at
// which efforts, and where one provider is restricted. A plain JSON file, read on every
// decision. Pure functions plus a loader; nothing here touches a provider or the ledger.
import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { efforts, providerName } from './preferences.mjs';

export const tiers = ['best', 'better', 'good', 'utility'];
export const workClasses = ['tiny', 'mechanical', 'standard', 'backend', 'design', 'strategy'];
const topKeys = ['$schema', 'description', 'latest', 'efforts', 'providers', 'models'];
const modelKeys = ['description', 'tier', 'work', 'efforts', 'ceiling'];

export function configPath(env = process.env) {
  return env.REINSTALL_BRAIN_WORKERS_CONFIG ||
    join(env.REINSTALL_BRAIN_CONFIG_DIR || join(homedir(), '.config', 'reinstall-brain'), 'workers.json');
}

const fail = (path, message) => { throw Error('invalid ' + path + ': ' + message); };
const isObject = v => v && typeof v === 'object' && !Array.isArray(v);
const effortList = (path, v) => {
  if (!Array.isArray(v) || !v.length || !v.every(e => efforts.includes(e)) || new Set(v).size !== v.length)
    fail(path, 'use a non-empty list of efforts: ' + efforts.join(', '));
  return v;
};
function onlyKeys(path, value, allowed) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(path, 'unknown key "' + key + '"');
}

export function normalizePolicy(raw) {
  if (!isObject(raw)) fail('workers.json', 'expected an object');
  onlyKeys('workers.json', raw, topKeys);
  if (raw.latest !== undefined && typeof raw.latest !== 'boolean') fail('latest', 'expected true or false');
  if (!isObject(raw.models) || !Object.keys(raw.models).length) fail('models', 'list at least one model family');
  const models = {};
  for (const [family, m] of Object.entries(raw.models)) {
    const path = 'models.' + family;
    if (!/^[a-z0-9]+$/.test(family)) fail(path, 'use a lowercase family word such as "opus"');
    if (!isObject(m)) fail(path, 'expected an object');
    onlyKeys(path, m, modelKeys);
    if (!tiers.includes(m.tier)) fail(path + '.tier', 'use one of ' + tiers.join(', '));
    if (!Array.isArray(m.work) || !m.work.length || !m.work.every(w => workClasses.includes(w)))
      fail(path + '.work', 'use a non-empty list of: ' + workClasses.join(', '));
    if (m.ceiling !== undefined && !(Number.isFinite(m.ceiling) && m.ceiling > 0 && m.ceiling <= 100))
      fail(path + '.ceiling', 'use a percentage from 1 to 100');
    models[family] = {tier: m.tier, work: [...m.work],
      ...(m.efforts && {efforts: effortList(path + '.efforts', m.efforts)}),
      ...(m.ceiling !== undefined && {ceiling: m.ceiling})};
  }
  const effortMap = {};
  for (const [work, list] of Object.entries(raw.efforts ?? {})) {
    if (!workClasses.includes(work) && work !== 'default') fail('efforts.' + work, 'unknown work class');
    effortMap[work] = effortList('efforts.' + work, list);
  }
  const providers = {};
  for (const [name, p] of Object.entries(raw.providers ?? {})) {
    let provider;
    try { provider = providerName(name); } catch { fail('providers.' + name, 'unsupported provider'); }
    if (!isObject(p)) fail('providers.' + name, 'expected an object');
    onlyKeys('providers.' + name, p, ['onlyModelPrefixes']);
    const prefixes = p.onlyModelPrefixes;
    if (prefixes !== undefined && (!Array.isArray(prefixes) || !prefixes.length ||
        !prefixes.every(x => typeof x === 'string' && x.trim())))
      fail('providers.' + name + '.onlyModelPrefixes', 'use a non-empty list of model id prefixes');
    providers[provider] = {...(prefixes && {onlyModelPrefixes: prefixes.map(x => x.toLowerCase())})};
  }
  return {latest: raw.latest ?? true, efforts: effortMap, providers, models};
}

// Missing file: no policy, so routing behaves exactly as before.
export function loadPolicy(env = process.env) {
  const file = configPath(env);
  if (!existsSync(file)) return null;
  let raw;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { throw Error(file + ': ' + error.message); }
  try { return normalizePolicy(raw); }
  catch (error) { throw Error(file + ': ' + error.message); }
}

export function initPolicy(source, env = process.env) {
  const file = configPath(env);
  if (existsSync(file)) throw Error(file + ' already exists; edit it instead');
  mkdirSync(dirname(file), {recursive: true});
  writeFileSync(file, readFileSync(source, 'utf8'));
  return file;
}

// "gpt-6.3-astra" -> [6,3]; "claude-opus-5-5" -> [5,5]; no number sorts lowest.
export const modelVersion = id => (String(id).match(/\d+/g) ?? []).map(Number);
export function newer(a, b) {
  const x = modelVersion(a), y = modelVersion(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d > 0;
  }
  return false;
}

export function modelFamily(policy, id) {
  const words = String(id).toLowerCase().split('-');
  return Object.keys(policy.models).find(f => words.includes(f)) ?? null;
}

// Keep only the rows the owner allows: right provider models, a listed family, and the
// highest version of each family on each host instance. Returns the survivors with
// their family and the reason each other row was dropped.
export function applyPolicy(policy, catalog) {
  const dropped = [];
  const kept = [];
  for (const row of catalog) {
    const id = String(row.model).toLowerCase();
    const prefixes = policy.providers[row.provider]?.onlyModelPrefixes;
    if (prefixes && !prefixes.some(p => id.startsWith(p))) { dropped.push({row, reason: 'provider rule excludes this model'}); continue; }
    const family = modelFamily(policy, id);
    if (!family) { dropped.push({row, reason: 'not in model policy'}); continue; }
    kept.push({...row, family});
  }
  if (!policy.latest) return {rows: kept, dropped};
  const best = new Map();
  const group = r => JSON.stringify([r.provider, r.instanceId ?? null, r.account ?? null, r.family]);
  for (const r of kept) {
    const prior = best.get(group(r));
    if (!prior || newer(r.model, prior.model)) best.set(group(r), r);
  }
  const rows = [];
  for (const r of kept) {
    if (best.get(group(r)).model === r.model) rows.push(r);
    else dropped.push({row: r, reason: 'older version than ' + best.get(group(r)).model});
  }
  return {rows, dropped};
}

// Higher is better. Hard work leans to the best tier; simple work to the plainest.
export function tierScore(tier, work) {
  const order = ['mechanical', 'tiny'].includes(work) ? [...tiers].reverse() : tiers;
  return (tiers.length - 1 - order.indexOf(tier)) * 3;
}
