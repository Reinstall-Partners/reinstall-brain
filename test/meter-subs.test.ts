import { describe, expect, it } from 'vitest';
import { renderSubs, subscriptionDetails, subsSuffix } from '../src/core/meter-subs.js';

const row = {
  provider: 'Codex', plan: 'pro', nickname: 'Work', pool: 'pool-a', group: 'codex',
  five: 20, week: 88, source: 'app-server', observedAt: '2026-10-01T12:00:00Z',
  weekReset: '2026-10-04T12:00:00Z',
};
const worker = {
  id: 'one', pool: 'pool-a', provider: 'codex', model: 'model-a', effort: 'low', reserved: 2,
  role: 'review', ref: 'plan:001', brain: 'widgets', state: 'reserved', reason: 'Preferred for reviews',
  alternatives: [{provider: 'claude', reason: 'At weekly limit'}],
};
const other = { ...worker, id: 'two', pool: 'unknown/claude', provider: 'claude', brain: 'parts', reason: 'Private reason' };
const workers = { active: [worker, other], recent: [worker] };

describe('worker capacity in meter', () => {
  it('marks absent session usage and keeps Fable separate from shared reservations', () => {
    const claude = {...row, provider:'Claude', plan:'max', group:'Claude', five:null, fable:28, fableReset:row.weekReset};
    const lines = renderSubs([claude, {...row, pool:'other', five:null}], 100, workers);
    expect(lines.filter(line => line.includes('5h —'))).toHaveLength(2);
    expect(lines.find(line => line.includes('Fable'))).toMatch(/week .*28%$/);
    const details = subscriptionDetails([claude], workers).join('\n');
    expect(details).toContain('5h · not reported');
    expect(details).toContain('Fable week · 28% used · resets Oct');
    expect(renderSubs([{...claude, five:0, fable:0}], 80).join(' ')).toMatch(/5h .*0%.*Fable .*0%/);
  });
  it('shows mappings independently from stale readings and historical workers',()=>{
    const mappings = [{instanceId:'one',provider:'codex',account:'default',status:'verified'},
      {instanceId:'two',provider:'claude',status:'unmapped',reason:'offline'}];
    const rows = [{...row,mappings,stale:true}];
    expect(renderSubs(rows,100,workers).join(' ')).toContain('T3 · 1 verified · 1 unmapped');
    expect(subscriptionDetails(rows,workers).join(' ')).toContain('T3 one · verified · codex/default');
    expect(subscriptionDetails([{...row,mappings,mappingOnly:true}],workers).join(' ')).toContain('T3 two · unmapped · offline');
  });
  it('distinguishes pre-sync workers from current unmapped reservations without charging a new account', () => {
    const mappings = [{instanceId:'codex', provider:'codex', status:'verified', account:'default'}];
    const rows = [{...row, mappings}];
    const old = {...worker, adapter:'delegate_task', instanceId:'codex', pool:'unknown/codex/codex'};
    const state = {active:[old, worker], recent:[]};
    const view = renderSubs(rows, 100, state).join('\n');
    expect(view).toContain('Earlier T3 workers · 1 codex · launch account unrecorded');
    expect(view).not.toContain('Unmapped quota');
    expect(view).toContain('1 active · ~2% reserved');
    expect(subscriptionDetails(rows, state).join(' ')).toContain('codex · review · launch account unrecorded');
    const mixed = [old, {...old, mapping:'unmapped'}, {...old, instanceId:'another'}];
    expect(renderSubs(rows, 100, {active:mixed, recent:[]}).join(' ')).toContain('Unmapped quota · 2 active');
  });
  it('separates assignments from measured use, including unverified accounts', () => {
    const lines = renderSubs([row], 100, workers);
    expect(lines[1]).toContain('2 active');
    expect(lines[2]).toContain('88%');
    expect(lines[2]).toContain('1 active · ~2% reserved');
    expect(lines[3]).toContain('Unmapped quota · 1 active');
    expect(lines.join(' ')).not.toContain('90%');
    expect(renderSubs([], 80, workers).join(' ')).toContain('Unmapped quota · 2 active');
  });
  it('keeps account-wide details anonymous and project-specific reasons scoped', () => {
    const global = subscriptionDetails([row], workers).join('\n');
    expect(global).toContain('codex · review');
    expect(global).toContain('claude · review · unmapped quota');
    expect(global).not.toMatch(/widgets|Private reason|Preferred|model-a/);
    const detail = subscriptionDetails([row], workers, 'plan:001', 'widgets').join('\n');
    expect(detail).toContain('week · 88% used · at routing limit');
    expect(detail).toContain('Observed unknown · unknown');
    expect(detail).toContain('claude · At weekly limit');
    expect(detail.match(/Preferred for reviews/g)).toHaveLength(1);
    expect(detail).not.toContain('Private reason');
    expect(subscriptionDetails([row], workers, 'parts/plan:001', 'widgets').join('\n')).toContain('Private reason');
  });
  it('shows observed results separately and keeps stale readings distinct from verified limits', () => {
    const recent = [{...worker, state: 'completed', served: {provider: 'codex', model: 'model-b', effort: 'medium'}}];
    const detail = subscriptionDetails([{...row, stale: true, week: 98}], {active: [], recent}, 'plan:001', 'widgets').join('\n');
    expect(detail).toContain('stale · app-server · observed');
    expect(detail).not.toContain('at routing limit');
    expect(detail).toContain('Requested model-a · low');
    expect(detail).toContain('Observed codex · model-b · medium');
  });
  it('fits narrow terminals, strips controls, and leaves legacy JSON untouched', async () => {
    const rows = [{...row, nickname: 'a\nb\x1b[2J', group: 'g'.repeat(64), stale: true}];
    const lines = [...renderSubs(rows, 32, workers), ...subscriptionDetails(rows, workers, 'plan:001', 'widgets', 32)];
    expect(lines.every(line => line.length <= 32 && !/[\x1b\n]/.test(line))).toBe(true);
    expect(await subsSuffix(true, true)).toBe('');
  });
});
