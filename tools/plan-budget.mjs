// Relative scheduling weights, never billing amounts. A tier is looked up on
// each decision so a subscription switch needs no saved account preference.
export function planBudget(row, history = {}) {
  if (!row) return null;
  const provider = row.provider.toLowerCase();
  const plan = String(row.plan || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const tier = String(row.rateTier || '').toLowerCase();
  const max = tier.match(/max_(\d+)x$/) ?? plan.match(/^max(\d+)x$/);
  let known;
  if (provider === 'claude') {
    if (plan === 'pro') known = 1;
    else if (max && (!plan || plan.startsWith('max') || plan === 'ultra')) known = Number(max[1]);
  } else if (provider === 'codex') {
    known = new Map([['plus',2],['prolite',10],['pro',20]]).get(plan);
  }
  if (known) return {weight:known, source:'tier'};
  if (provider !== 'antigravity' || row.group !== 'Gemini') return null;

  const rates = history[row.pool]?.rates ?? [];
  if (rates.length<6) return {weight:4, source:'estimate'};
  const median = values => values.sort((a,b)=>a-b)[1];
  const change = median(rates.slice(-3))/median(rates.slice(0,3));
  return {weight:Math.round(Math.min(20,Math.max(1,4*change))*10)/10, source:'observed estimate'};
}

// agy reports percentages, not a tier. Keep the initial three samples and
// the latest three. Concurrent jobs share a single before/after measurement.
export function beginBatch(state, row, units) {
  if (row?.group !== 'Gemini' || row.provider !== 'Antigravity') return;
  const history = state.budgets ??= {};
  const entry = history[row.pool] ??= {rates:[]};
  const batch = entry.batch ??= {week:row.week, reset:row.weekReset, units:0,
    valid:!row.stale && Number.isFinite(row.week) && !!row.weekReset &&
      !state.active.some(a=>a.pool===row.pool)};
  batch.units += units;
}

export function endBatch(state, job, reading) {
  const entry = state.budgets?.[job.pool];
  const batch = entry?.batch;
  if (!batch) return;
  if (job.state !== 'completed' || job.failure) batch.valid = false;
  if (state.active.some(a=>a.pool===job.pool)) return;
  delete entry.batch;
  if (!batch.valid || !reading || reading.stale || reading.weekReset!==batch.reset ||
      !Number.isFinite(reading.week) || reading.week<=batch.week ||
      !(Date.parse(batch.reset)>Date.now())) return;
  entry.rates.push(batch.units/(reading.week-batch.week));
  if (entry.rates.length>6) entry.rates.splice(3,1);
}
