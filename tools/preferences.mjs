// Personal choices and outcome summaries. The caller owns local storage and supplies
// the clock so replaying a decision never needs provider credentials or a network.
import { createHash } from 'node:crypto';

const aliases = new Map([
  ['openai', 'codex'], ['codex', 'codex'], ['chatgpt', 'codex'],
  ['claude', 'claude'], ['anthropic', 'claude'], ['claudeAgent', 'claude'],
  ['gemini', 'antigravity'], ['antigravity', 'antigravity'],
]);
export function providerName(name) {
  if (!aliases.has(name)) throw Error('unsupported provider');
  return aliases.get(name);
}

export const efforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'ultrathink'];
export const modes = ['balanced', 'quality', 'conserve', 'use-up'];
const valid = value => typeof value === 'string' && value.trim() && !/[\x00-\x1F\x7F]/.test(value);
const tuple = row => JSON.stringify([row.provider, row.model, row.effort]);

export function normalizePreferences(raw = {}) {
  const { mode = 'balanced', learning = true, stacks = {}, ladder = [] } = raw;
  if (!modes.includes(mode) || typeof learning !== 'boolean' || !Array.isArray(ladder) ||
      !ladder.every(valid) || !stacks || typeof stacks !== 'object' || Array.isArray(stacks))
    throw Error('invalid worker preferences');
  const normalized = Object.entries(stacks).map(([key, entries]) => {
    if (!valid(key) || !Array.isArray(entries)) throw Error('invalid preference stack');
    const seen = new Set();
    let pinned = false;
    return [key, entries.map(row => {
      if (!valid(row?.model) || !efforts.includes(row.effort) ||
          [row.account, row.instanceId].some(v => v !== undefined && !valid(v)) ||
          [row.pin, row.disabled].some(v => v !== undefined && typeof v !== 'boolean') ||
          (row.pin && (row.disabled || pinned))) throw Error('invalid or conflicting worker preference');
      const entry = {...row, provider: providerName(row.provider)};
      const id = JSON.stringify([tuple(entry), entry.account, entry.instanceId]);
      if (seen.has(id)) throw Error('duplicate worker preference');
      seen.add(id);
      pinned ||= !!row.pin;
      return entry;
    })];
  });
  return {...raw, mode, learning, stacks:Object.fromEntries(normalized), ladder, learned:raw.learned ?? {}};
}

export function t3Catalog(capabilities) {
  return capabilities.providers.flatMap(instance => {
    let provider;
    try { provider = providerName(instance.driverKind); } catch { return []; }
    const instanceId = instance.providerInstanceId;
    return instance.models.flatMap((model,modelRank) => {
      const option = model.options?.find(o => ['reasoningEffort','effort','thought_level'].includes(o.id));
      if (!option || !instanceId) return [];
      return [{provider, instanceId, modelRank, model:model.id, effortOption:option.id,
        efforts:option.values.filter(v => efforts.includes(v)),
        enabled:instance.canRunChildTask === true,
        crossProvider:instance.canRunCrossProviderChildTask === true,
        native:instanceId === capabilities.inheritedProviderInstanceId}];
    });
  });
}

export const contextKey = ({role, work = 'standard'}) => role ? role + ':' + work : work;
const dayMs = 86_400_000;

// A repeated automatic choice carries no preference weight. Compare complete
// observations only, reject contradictory duplicates, and retain no raw events.
export function learnPreferences(raw, evidence, now = Date.now()) {
  const prefs = normalizePreferences(raw);
  const day = new Date(now).toISOString().slice(0,10);
  if (!prefs.learning || prefs.learnedOn === day) return prefs;
  const unique = new Map();
  for (const r of evidence ?? []) {
    if (!valid(r?.id)) continue;
    const facts = JSON.stringify([r.role,r.work,r.provider,r.model,r.effort,r.verified,
      r.interventions,r.rework,r.at,r.elapsedMs,r.usage,r.deliberate,r.override,r.failure,r.attributed]);
    const prior = unique.get(r.id);
    unique.set(r.id, prior === undefined || prior?.facts === facts ? {facts, row:r} : null);
  }
  const digest = createHash('sha256').update(JSON.stringify(
    [...unique].map(([id,item]) => [id,item?.facts]).sort())).digest('hex');
  if (!unique.size || prefs.evidenceDigest === digest) return prefs;
  const groups = new Map();
  for (const item of unique.values()) {
    const r = item?.row;
    if (!r || !aliases.has(r.provider) || !valid(r.model) || !valid(r.work) ||
        !efforts.includes(r.effort) || r.attributed === false ||
        ['infrastructure','auth','quota','timeout','capacity','cancelled','mismatch'].includes(r.failure)) continue;
    const complete = typeof r.verified === 'boolean' &&
      [r.rework,r.interventions].every(n => Number.isSafeInteger(n) && n >= 0);
    const manual = r.deliberate === true || r.override === true;
    if (!complete && !manual) continue;
    const age = r.at ? (now - Date.parse(r.at)) / dayMs : 0;
    if (!Number.isFinite(age) || age < 0 || age > 180) continue;
    const weight = 2 ** (-age / 30);
    const key = contextKey(r);
    if (!groups.has(key)) groups.set(key, new Map());
    const group = groups.get(key);
    const choice = {provider:providerName(r.provider),model:r.model,effort:r.effort};
    const id = tuple(choice);
    const s = group.get(id) ?? {...choice, samples:0, total:0, clean:0, manual:0,
      elapsedMs:0, elapsedMsWeight:0, usage:0, usageWeight:0};
    if (manual) s.manual += weight;
    if (complete) {
      s.samples++;
      s.total += weight;
      if (r.verified && !r.rework && !r.interventions) s.clean += weight;
      for (const metric of ['elapsedMs','usage']) if (Number.isFinite(r[metric]) && r[metric] >= 0) {
        s[metric] += weight * r[metric];
        s[metric+'Weight'] += weight;
      }
    }
    group.set(id,s);
  }
  const learned = {...prefs.learned};
  for (const [key,group] of groups) {
    const peers = [...group.values()].filter(s => s.samples >= 3 && s.total >= 1.5);
    const manual = [...group.values()].filter(s => s.manual >= 2.5);
    if (peers.length < 2 && !manual.length) continue;
    const rankings = [...new Set([...(peers.length >= 2 ? peers : []), ...manual])].map(s => {
      // Efficiency only breaks close calls with comparable telemetry.
      let score = s.total ? s.clean / s.total : 0.5;
      for (const metric of ['elapsedMs','usage']) {
        if (!peers.includes(s) || !peers.every(p => p[metric+'Weight'] >= 1.5)) continue;
        const mean = p => p[metric] / p[metric+'Weight'];
        score -= 0.04 * mean(s) / Math.max(1,...peers.map(mean));
      }
      return {provider:s.provider,model:s.model,effort:s.effort,
        score:score + Math.min(0.25,0.05*s.manual),
        reason:s.samples + ' outcomes, ' + Math.round(s.manual*10)/10 + ' weighted deliberate choices'};
    }).sort((a,b) => b.score-a.score || tuple(a).localeCompare(tuple(b)));
    const [first,second] = rankings;
    if (second && first.score-second.score < 0.05) continue;
    learned[key] = rankings;
  }
  const next = {...prefs, evidenceDigest:digest, learnedOn:day};
  return JSON.stringify(learned) === JSON.stringify(prefs.learned) ? next :
    {...next, learned, previousLearned:prefs.learned};
}

export function undoPreferences(raw) {
  const {previousLearned, ...prefs} = normalizePreferences(raw);
  return previousLearned ? {...prefs, learned:previousLearned} : prefs;
}
