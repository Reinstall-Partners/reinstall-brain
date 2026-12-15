// Shared by both skill entry points. The lead supplies facts from the brief and diff.
// This pure decision never spawns agents or treats a suggested review as completed.


function policy(input) {
  const { work = 'standard', pin, previous, highReason, ownerEffort, risk, teamReview,
    requiredReview, shared, scopeMatches, proven, critical, failure } = input;
  if (!['tiny', 'mechanical', 'standard', 'design'].includes(work)) throw Error('unknown work class');
  if (failure === 'infrastructure' && !previous) throw Error('provide previous pair to resume');
  const resume = failure === 'infrastructure';
  const mechanical = work === 'mechanical' || work === 'tiny';
  const model = pin?.model ?? (resume ? previous.model :
    work === 'design' ? 'opus' : work === 'tiny' ? 'haiku' : 'sonnet');
  const reason = highReason?.trim();
  const effort = pin?.effort ?? (resume ? previous.effort :
    ownerEffort ?? (reason ? 'high' : mechanical ? 'low' : 'medium'));
  if (!model || typeof model !== 'string' ||
      !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) throw Error('unknown pair');
  if (effort === 'high' && !reason) throw Error('name the unresolved reasoning problem');
  if (['xhigh', 'max'].includes(effort) && ownerEffort !== effort) throw Error('explicit owner direction required');
  const dispatch = resume ? 'resume' : work === 'tiny' && !pin ? 'inline' :
    failure === 'fix' ? 'reuse' : 'worker';
  const review = critical ? 'park' : scopeMatches !== true || proven !== true ? 'get-evidence' :
    requiredReview ? 'independent' : teamReview ? 'team' : shared ? 'shared' :
    risk ? 'independent' : 'direct';
  return { dispatch, model, effort, review };
}

const aliases = new Map([
  ['openai', 'codex'], ['codex', 'codex'], ['claude', 'claude'], ['anthropic', 'claude'],
  ['gemini', 'antigravity'], ['antigravity', 'antigravity'],
]);
export function providerName(name) {
  if (!aliases.has(name)) throw Error('unsupported provider');
  return aliases.get(name);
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
    if (!r || r.work !== (input.work ?? 'standard') || aliases.get(r.provider) !== provider ||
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

export function route(input) {
  const base = policy(input);
  const {host, pin, previous, catalog} = input;
  // Legacy callers only request a work class and review policy.
  if (!host && !input.provider && !input.lead && !pin?.provider && !catalog) {
    if (!['haiku','sonnet','opus'].includes(base.model)) throw Error('unknown pair');
    return base;
  }
  const resume = base.dispatch === 'resume';
  const provider = providerName(pin?.provider ?? (resume && previous.provider || input.provider || input.lead));
  const account = pin?.account ?? (resume ? previous.account : undefined) ?? input.account;
  const model = pin?.model ?? (resume ? previous.model : undefined) ?? input.model;
  const result = {...base, host, provider, model: model ?? null, account: account ?? null};
  const block = reason => ({...result, adapter: 'blocked', reason});
  if (base.review === 'park') return block('owner decision required');
  if (base.dispatch === 'inline' && !model && !account && !input.provider &&
      !input.background && !input.isolated && !input.userSettings) return {...result, adapter:'inline'};
  if (!['standalone','t3'].includes(host)) return block('unknown host');
  if (input.allowed === false) return block('delegation unavailable');
  if (!Array.isArray(catalog)) return block('missing provider catalog');
  const available = catalog.filter(c => aliases.get(c.provider) === provider &&
    (!account || c.account === account) && (!model || c.model === model) && c.model);
  if (!available.length) return block('provider, model or account unavailable');
  const supported = available.filter(c => c.efforts?.includes(base.effort));
  if (!supported.length) return block('effort unavailable');
  const signedIn = supported.filter(c => c.authenticated !== false);
  if (!signedIn.length) return block('sign-in required');
  const ready = signedIn.filter(c => c.capacity !== false && c.enabled !== false);
  if (!ready.length) return block('disabled or no remaining capacity');
  const learned = !model && !pin && !resume && recommend(input, provider, base.effort, ready);
  const selected = ready.find(c => c.model === (learned?.model || base.model)) ?? ready[0];
  result.model = selected.model;
  result.account = selected.account ?? account ?? null;
  if (learned) result.recommendation = learned;
  const native = input.native === true && aliases.get(input.lead) === provider &&
    !input.background && !input.isolated && !input.userSettings && !result.account &&
    !pin && !input.ownerEffort && !input.model && selected.native !== false;
  const adapter = native ? 'native' : host === 't3' ? 'delegate_task' : 'cli';
  if (input.adapters && !input.adapters.includes(adapter)) return block(adapter + ' unavailable');
  return {...result, dispatch: base.dispatch === 'inline' ? 'worker' : base.dispatch, adapter};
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
  const target = input.catalog.find(c => aliases.get(c.provider) === choice.provider &&
    c.model === choice.model && (c.account ?? null) === choice.account &&
    c.efforts?.includes(choice.effort) && c.enabled !== false && c.capacity !== false && c.authenticated !== false);
  if (!target?.instanceId || !target.effortOption)
    return {...choice, adapter:'blocked', reason:'missing T3 provider instance or effort option'};
  return {...choice, args: {
    target: {providerInstanceId:target.instanceId, model:choice.model,
      options:{[target.effortOption]:choice.effort}},
    isolation:input.isolated ? 'worktree' : 'shared', mode:input.background ? 'async' : 'wait',
  }};
}
