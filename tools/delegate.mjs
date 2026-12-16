// Shared by both skill entry points. The lead supplies facts from the brief and diff.
// This pure decision never spawns agents or treats a suggested review as completed.


import { contextKey, efforts, normalizePreferences, providerName } from './preferences.mjs';
import { applyPolicy, normalizePolicy, tierScore, workClasses } from './model-policy.mjs';
export { providerName };
function canonical(name) {
  try { return providerName(name); } catch { return null; }
}

function policy(input) {
  const { work = 'standard', pin, previous, highReason, ownerEffort, risk, teamReview,
    requiredReview, shared, scopeMatches, proven, critical, failure } = input;
  if (!workClasses.includes(work)) throw Error('unknown work class');
  if (failure === 'infrastructure' && !previous) throw Error('provide previous pair to resume');
  const resume = failure === 'infrastructure';
  const mechanical = work === 'mechanical' || work === 'tiny';
  const model = pin?.model ?? (resume ? previous.model :
    ['design', 'strategy'].includes(work) ? 'opus' : work === 'tiny' ? 'haiku' : 'sonnet');
  const reason = highReason?.trim();
  const effort = pin?.effort ?? (resume ? previous.effort :
    ownerEffort ?? (reason ? 'high' : mechanical ? 'low' : 'medium'));
  if (!model || typeof model !== 'string' ||
      !efforts.includes(effort)) throw Error('unknown pair');
  if (effort === 'high' && !reason) throw Error('name the unresolved reasoning problem');
  if (efforts.indexOf(effort) >= 3 && ownerEffort !== effort) throw Error('explicit owner direction required');
  const dispatch = resume ? 'resume' : work === 'tiny' && !pin ? 'inline' :
    failure === 'fix' ? 'reuse' : 'worker';
  const review = critical ? 'park' : scopeMatches !== true || proven !== true ? 'get-evidence' :
    requiredReview ? 'independent' : teamReview ? 'team' : shared ? 'shared' :
    risk ? 'independent' : 'direct';
  return { dispatch, model, effort, review };
}

// Compare like work at the same effort and provider. Unverified metadata cannot
// change a default. A contradictory duplicate must not count for either route.
export function recommend(input, provider, effort, candidates) {
  const byId = new Map();
  for (const row of input.evidence ?? []) {
    if (!row?.id) continue;
    const facts = JSON.stringify([row.work, row.provider, row.model, row.effort,
      row.verified, row.interventions, row.rework]);
    const prior = byId.get(row.id);
    byId.set(row.id, prior === undefined || prior?.facts === facts ? {facts, row} : null);
  }
  const stats = new Map();
  for (const item of byId.values()) {
    const r = item?.row;
    if (!r || r.work !== (input.work ?? 'standard') || canonical(r.provider) !== provider ||
        r.effort !== effort || typeof r.verified !== 'boolean' ||
        ![r.interventions, r.rework].every(n => Number.isSafeInteger(n) && n >= 0) ||
        !candidates.some(c => c.model === r.model)) continue;
    const s = stats.get(r.model) ?? {model: r.model, samples: 0, clean: 0};
    s.samples++;
    if (r.verified && !r.interventions && !r.rework) s.clean++;
    stats.set(r.model, s);
  }
  const results = [...stats.values()].filter(s => s.samples >= 3)
    .sort((a,b) => b.clean / b.samples - a.clean / a.samples);
  const [best, second] = results;
  if (!second || best.clean / best.samples <= second.clean / second.samples) return null;
  return { model: best.model, results,
    reason: 'Highest verified share without interventions or rework: ' +
      results.map(s => s.model + ' ' + s.clean + '/' + s.samples).join(', ') };
}

// Percentages describe independent windows, never add them together.
function pressure(c, input, ceiling) {
  const now = input.now ?? Date.now();
  const threshold = input.threshold ?? 90;
  const pending = (c.reserved ?? 0) + (input.estimate ?? 0);
  if (c.family === 'fable' && (c.stale || !Number.isFinite(c.fable) || c.fable < 0 ||
      c.fable > 100 || !(Date.parse(c.fableReset) > now)))
    return {blocked:'fresh Fable weekly usage required'};
  const figures = [];
  // Fable has its own weekly allowance. The owner's policy may set a lower ceiling for it.
  const windows = [['five',5],['week',168],...(c.family === 'fable' ? [['fable',168]] : [])];
  for (const [key, hours] of windows) {
    const used = c[key], end = Date.parse(c[key+'Reset']);
    if (!Number.isFinite(used) || used < 0 || used > 100 || end <= now) continue;
    const projected = used + pending;
    if (projected >= (key === 'fable' && ceiling ? Math.min(ceiling,threshold) : threshold))
      return {blocked:key + ' window at configured ceiling'};
    if (c.stale) continue;
    const left = Number.isFinite(end) ? Math.min(1,(end-now)/(hours*3600000)) : null;
    figures.push({key, used, pressure:projected / threshold,
      ahead:left === null ? 0 : Math.max(0,projected/threshold + left - 1),
      expiry:left === null ? 0 : (1-left)*(1-projected/threshold)});
  }
  if (pending >= threshold) return {blocked:'capacity reserved'};
  if (!figures.length) return {cost:38 + pending/2, expiry:0, note:'capacity unknown'};
  const cost = Math.max(...figures.map(w => 12*w.pressure + 48*w.ahead));
  return {cost, expiry:Math.max(...figures.map(w => w.expiry)),
    note:figures.map(w => w.key + ' ' + w.used + '% used').join(', ')};
}

function matches(c, choice) {
  return ['provider','model','account','instanceId','effort','pool']
    .every(k => choice[k] == null || c[k] === choice[k]);
}

function adapterFor(input,c,pinned) {
  const allows = key => !input.adapters || input.adapters.includes(key);
  const same = canonical(input.lead) === c.provider;
  if (same && input.native === true && c.native !== false && !input.background &&
      !input.isolated && !input.userSettings && !pinned && !input.account &&
      (!c.account || (input.host === 't3' && c.native === true && c.mapping === 'verified')) &&
      !input.ownerEffort && !input.model && allows('native')) return 'native';
  if (input.host === 't3') {
    if (!same && c.crossProvider === false) return null;
    return allows('delegate_task') && c.instanceId && c.effortOption ? 'delegate_task' : null;
  }
  return allows('cli') && c.cli !== false ? 'cli' : null;
}

export function route(input) {
  const base = policy(input);
  const {host, pin, previous, catalog} = input;
  if (!host && !input.provider && !input.lead && !pin?.provider && !catalog) {
    if (!['haiku','sonnet','opus'].includes(base.model)) throw Error('unknown pair');
    return base;
  }
  const prefs = normalizePreferences(input.preferences);
  const rules = input.policy ? normalizePolicy(input.policy) : null;
  // Older policies keep their backend eligibility, efforts and preference stacks.
  const legacyBackend = input.work === 'narrow-backend' && rules &&
    !Object.values(rules.models).some(m => m.work.includes('narrow-backend'));
  const work = legacyBackend ? 'backend' : input.work ?? 'standard';
  const key = contextKey({...input, work});
  const stack = [key,input.role,work,'default'].filter(Boolean)
    .find(k => Object.hasOwn(prefs.stacks,k));
  const entries = stack ? prefs.stacks[stack] : [];
  const resume = base.dispatch === 'resume';
  const saved = !resume && !pin && !input.provider && !input.model && !input.account &&
    !input.instanceId && !input.ownerEffort && entries.find(e => e.pin);
  const binding = resume ? previous : saved || pin || {};
  const requested = {
    provider:binding.provider ?? input.provider, account:binding.account ?? input.account,
    model:binding.model ?? input.model, instanceId:binding.instanceId ?? input.instanceId,
    pool:binding.pool ?? input.pool,
  };
  if (requested.provider) requested.provider = providerName(requested.provider);
  const result = {...base,host,provider:requested.provider ?? null,model:requested.model ?? null,
    account:requested.account ?? null, instanceId:requested.instanceId ?? null, pool:requested.pool ?? null};
  const alternatives = [];
  const block = reason => ({...result, adapter:'blocked', reason, alternatives});
  if (base.review === 'park') return block('owner decision required');
  if (base.dispatch === 'inline' && !requested.model && !requested.account && !requested.provider &&
      !requested.instanceId && !input.background && !input.isolated && !input.userSettings)
    return {...result, adapter:'inline'};
  if (!['standalone','t3'].includes(host)) return block('unknown host');
  if (input.allowed === false) return block('delegation unavailable');
  if (!Array.isArray(catalog)) return block('missing provider catalog');
  if (resume && !matches({...requested, effort:previous.effort}, {
    provider:(pin?.provider || input.provider) && providerName(pin?.provider ?? input.provider),
    model:pin?.model ?? input.model, effort:pin?.effort ?? input.ownerEffort,
    account:pin?.account ?? input.account, instanceId:pin?.instanceId ?? input.instanceId,
    pool:pin?.pool ?? input.pool,
  })) return block('pin conflicts with previous assignment');
  const learned = prefs.learning && Object.hasOwn(prefs.learned,key) ? prefs.learned[key] : [];
  const allowedEfforts = [base.effort];
  const owned = rules && !resume && !pin?.effort && !input.ownerEffort && base.effort !== 'high';
  if (owned) {
    const list = rules.efforts[work] ?? (['tiny','mechanical'].includes(work) ? ['low'] :
      rules.efforts.default ?? ['medium','low']);
    allowedEfforts.splice(0,1,...list);
  }
  if (!rules && !resume && !pin?.effort && !input.ownerEffort && base.effort === 'medium' &&
      !input.risk && !input.critical && work === 'standard') {
    if (prefs.mode === 'conserve' || [...entries,...learned].some(e => e.effort === 'low'))
      allowedEfforts.push('low');
  }
  if (saved && !allowedEfforts.includes(saved.effort)) return block('pinned effort conflicts with work policy');
  const candidates = [];
  const dropped = rules ? applyPolicy(rules, catalog.map(row => ({...row, provider:canonical(row.provider)}))) : null;

  const concise = c => ({provider:c.provider,model:c.model,effort:c.effort,
    account:c.account ?? null,instanceId:c.instanceId ?? null,pool:c.pool ?? null});
  for (const row of dropped ? dropped.rows : catalog) {
    const provider = canonical(row.provider);
    if (!provider || !row.model) continue;
    for (const effort of saved ? [saved.effort] : allowedEfforts) {
      const c = {...row,provider,effort};
      if (!matches(c,requested)) continue;
      const skip = reason => alternatives.push({...concise(c),reason});
      const own = rules?.models[c.family];
      if (/(^|-)fable(-|$)/i.test(c.model) && !own) { skip('Fable workers disabled'); continue; }
      if (own && !own.work.includes(work)) { skip('model policy: not for ' + work + ' work'); continue; }
      if (own?.efforts && !own.efforts.includes(effort)) { skip('model policy: effort not allowed'); continue; }
      if (c.allowed === false || input.allowedProviders && !input.allowedProviders.some(p => canonical(p) === provider))
        { skip('project restriction'); continue; }
      if (entries.some(e => e.disabled && matches(c,e))) { skip('disabled in preferences'); continue; }
      if (!c.efforts?.includes(effort)) { skip('effort unavailable'); continue; }
      if (c.authenticated === false) { skip('sign-in required'); continue; }
      if (c.capacity === false || c.enabled === false) { skip('disabled or no remaining capacity'); continue; }
      if (input.requiredTools?.some(t => !c.tools?.includes(t)) || input.isolated && c.isolation === false)
        { skip('required tools or isolation unavailable'); continue; }
      const adapter = adapterFor(input,c,!!(pin || saved || resume || requested.instanceId));
      if (!adapter) { skip(host === 't3' ? 'T3 adapter, instance or effort option unavailable' : 'adapter unavailable'); continue; }
      const capacity = pressure(c,input,own?.ceiling);
      if (capacity.blocked) { skip(capacity.blocked); continue; }
      candidates.push({c,adapter,capacity});
    }
  }
  // Prefer a matching version that reached eligibility checks over filtered
  // aliases, older versions and the same model on a restricted provider.
  for (const {row,reason} of dropped?.dropped ?? []) {
    if (matches(row,requested)) alternatives.push({provider:row.provider,model:row.model,reason});
  }
  if (!candidates.length) return block(alternatives[0]?.reason ?? 'provider, model or account unavailable');

  // Model order is local to an instance. Never prefer the lead or the first
  // provider in the discovery response. Explicit host rank survives filtering.
  for (const candidate of candidates) {
    const {c,capacity} = candidate;
    const idx = entries.findIndex(e => matches(c,e));
    const preference = idx < 0 ? 0 : 28 / (idx + 1);
    const rank = learned.findIndex(e => matches(c,e));
    const recommendation = prefs.learning && !learned.length && !requested.model && !pin && !resume &&
      recommend(input,c.provider,c.effort,candidates.map(x=>x.c).filter(v =>
        v.provider === c.provider && v.effort === c.effort));
    const proven = rank >= 0 ? 1/(rank+1) : recommendation?.model === c.model ? 1 : 0;
    if (recommendation?.model === c.model) candidate.recommendation = recommendation;
    const accountKey = (c.provider === 'codex' ? 'chatgpt' : c.provider) + '/' + (c.account ?? 'default');
    const ladder = prefs.ladder.indexOf(accountKey);
    const mode = prefs.mode;
    const family = c.model.toLowerCase().split('-');
    const preferred = work === 'design' || base.effort === 'high' ? ['opus','astra','neon'] :
      ['mechanical','tiny'].includes(work) || mode === 'conserve' ? ['haiku','sol','hydrogen'] :
      ['sonnet','astra','neon'];
    const own = rules?.models[c.family];
    // Listing order in the policy file breaks ties between models of the same tier.
    const order = rules ? Object.keys(rules.models) : [];
    const fit = own ? tierScore(own.tier, work) + 2*(allowedEfforts.length - allowedEfforts.indexOf(c.effort)) +
      (order.length - order.indexOf(c.family))*2
      : preferred.some(name => family.includes(name)) ? 3 : 0;
    // A doubling of estimated plan capacity is worth four points. Usage
    // pressure still wins near a limit. Never relax a hard window ceiling.
    const budget = rules && c.budget;
    const size = budget ? 4*Math.log2(budget.weight/10) : 0;
    candidate.score = size + preference + fit + proven*(mode === 'quality' ? 45 : 20)
      - capacity.cost*(mode === 'quality' ? 0.2 : 1) - Math.min(10,c.active ?? 0)
      + (mode === 'conserve' && c.effort === 'low' ? 35 : 0)
      + (mode === 'use-up' ? 45*capacity.expiry : 0);
    candidate.tie = JSON.stringify([['codex','claude','antigravity'].indexOf(c.provider),
      String(c.modelRank ?? 999999).padStart(6,'0'),c.model,c.effort,String(ladder < 0 ? 999999 : ladder).padStart(6,'0'),c.account,c.instanceId,c.pool]);
    candidate.reason = [mode, saved || pin ? 'pinned' : resume ? 'resume' : idx >= 0 ? 'preference '+(idx+1) : '',
      rank >= 0 ? learned[rank].reason : candidate.recommendation?.reason,
      budget && 'plan weight '+budget.weight+' ('+budget.source+')',capacity.note].filter(Boolean).join(' · ');
  }
  // Strategy reserves first choice for the first listed best-tier family
  // while both its scoped allowance and its shared windows have room.
  const primary = work === 'strategy' && rules && !entries.length &&
    Object.keys(rules.models).find(f => rules.models[f].tier==='best' && rules.models[f].work.includes(work));
  const priority = x => Number(!!primary && x.c.family===primary && !x.c.stale);
  candidates.sort((a,b) => priority(b)-priority(a) || b.score-a.score || a.tie.localeCompare(b.tie));
  const [winner,...others] = candidates;
  for (const other of others) alternatives.push({...concise(other.c),reason:other.reason});
  return {...result,...concise(winner.c),adapter:winner.adapter,reason:winner.reason,alternatives,
    ...(winner.c.effortOption ? {effortOption:winner.c.effortOption} : {}),
    ...(winner.recommendation ? {recommendation:winner.recommendation} : {}),
    dispatch:base.dispatch === 'inline' ? 'worker' : base.dispatch};
}

// Only explicit, bounded fields enter a receipt. Keep tool output, prompts and
// credentials out of it. Successful execution alone does not prove acceptance.
export function receipt(request, outcome = {}) {
  const {host, adapter, provider, model, effort, account} = request;
  return {host, adapter, requested: {provider, model, effort, account},
    served: {model: outcome.model ?? null, effort: outcome.effort ?? null, account: outcome.account ?? null},
    owner: outcome.owner ?? null, checkout: outcome.checkout ?? null,
    evidence: outcome.evidence ?? null, verified: outcome.verified ?? null,
    failure: outcome.failure ?? (adapter === 'blocked' ? request.reason : null)};
}

// Build an assignment for the calling host. Tools run in the agent, never in
// this module. Keep the brief separate from the routing metadata.
export function assignment(input) {
  const choice = route(input);
  if (choice.adapter !== 'delegate_task') return choice;
  return {...choice, args: {
    target: {providerInstanceId:choice.instanceId, model:choice.model,
      options:{[choice.effortOption]:choice.effort}},
    isolation:input.isolated ? 'worktree' : 'shared', mode:input.background ? 'async' : 'wait',
  }};
}
