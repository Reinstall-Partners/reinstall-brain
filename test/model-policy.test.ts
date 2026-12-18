import { describe, it, expect } from 'vitest';
// @ts-ignore
import { planBudget, beginBatch, endBatch } from '../tools/plan-budget.mjs';
// @ts-ignore
import { route } from '../tools/delegate.mjs';
// @ts-ignore
import { normalizePolicy, applyPolicy, loadPolicy } from '../tools/model-policy.mjs';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const example = JSON.parse(readFileSync(new URL('../examples/workers.json', import.meta.url), 'utf8'));
const policy = normalizePolicy(example);
const reset = '2099-01-01T00:00:00Z';
const row = (provider: string, instanceId: string, model: string, extra = {}) => ({
  provider, instanceId, model, efforts: ['low', 'medium', 'high'], effortOption: 'effort',
  week: 30, weekReset: reset, five: 30, fiveReset: reset, authenticated: true, ...extra,
});
const catalog = (extra = {}) => [
  row('codex', 'codex', 'gpt-6.3-astra'), row('codex', 'codex', 'gpt-6.2-astra'),
  row('codex', 'codex', 'gpt-6.1-terra'),
  row('claude', 'claudeAgent', 'claude-fable-5-2', {fable:28, fableReset:reset, ...extra}), row('claude', 'claudeAgent', 'claude-opus-5-5'),
  row('claude', 'claudeAgent', 'claude-sonnet-5-5'), row('claude', 'claudeAgent', 'claude-haiku-5-5'),
  row('antigravity', 'antigravity', 'gemini-4-neon'), row('antigravity', 'antigravity', 'gemini-4-hydrogen'),
  row('antigravity', 'antigravity', 'claude-opus-5-5'), row('antigravity', 'antigravity', 'claude-sonnet-5-5'),
];
const pick = (work: string, extra = {}, input = {}) =>
  route({host: 't3', lead: 'claude', role: 'builder', work, catalog: catalog(extra), policy, ...input});

describe('model policy', () => {
  it('sends each kind of work to its family at medium or low effort', () => {
    expect(pick('strategy').model).toBe('claude-fable-5-2');
    expect(pick('design').model).toBe('gpt-6.3-astra');
    expect(pick('standard').model).toBe('gpt-6.3-astra');
    expect(pick('standard', {}, {catalog: catalog().filter(r => r.provider !== 'codex')}).model).toBe('gemini-4-neon');
    expect(pick('backend').model).toBe('gpt-6.3-astra');
    expect(pick('narrow-backend').model).toBe('claude-opus-5-5');
    expect(pick('narrow-backend').provider).toBe('claude');
    expect(['claude-sonnet-5-5', 'gemini-4-hydrogen']).toContain(pick('mechanical').model);
    for (const work of ['strategy', 'design', 'standard', 'backend', 'mechanical'])
      expect(['low', 'medium']).toContain(pick(work).effort);
    expect(pick('mechanical').effort).toBe('low');
  });

  it('reports the requested model rejection regardless of unrelated catalog entries', () => {
    const model = 'claude-opus-5-5';
    for (const rows of [catalog(), catalog().reverse()]) {
      for (const input of [{model}, {pin:{model,provider:'claude'}}]) {
        expect(pick('design', {}, {...input, catalog:rows})).toMatchObject({
          adapter:'blocked', reason:'model policy: not for design work',
        });
      }
    }
    expect(pick('backend', {}, {model})).toMatchObject({adapter:'blocked', reason:'model policy: not for backend work'});
    expect(pick('standard', {}, {model:'gpt-6.1-terra'}).reason).toBe('not in model policy');
    expect(pick('standard', {}, {model:'missing'}).reason).toBe('provider, model or account unavailable');
  });

  it('uses existing backend rules until a policy opts into narrow assignments', () => {
    const legacy = {models:{astra:{tier:'best',work:['backend']}},efforts:{backend:['low']}};
    expect(pick('narrow-backend', {}, {policy:legacy})).toMatchObject({model:'gpt-6.3-astra',effort:'low'});
    expect(pick('narrow-backend', {}, {provider:'codex'}).adapter).toBe('blocked');
  });

  it('never offers old versions, unlisted models or non-Google Antigravity models', () => {
    const {rows, dropped} = applyPolicy(policy, catalog().map(r => ({...r})));
    const ids = rows.map((r: any) => r.provider + '/' + r.model);
    expect(ids).not.toContain('codex/gpt-6.2-astra');
    expect(ids).not.toContain('codex/gpt-6.1-terra');
    expect(ids).not.toContain('antigravity/claude-opus-5-5');
    expect(ids).not.toContain('antigravity/claude-sonnet-5-5');
    expect(dropped.some((d: any) => /older version/.test(d.reason))).toBe(true);
  });

  it('keeps Fable under its own ceiling and falls back', () => {
    const hot = pick('strategy', {fable: 61, fableReset: reset});
    expect(hot.model).toBe('gpt-6.3-astra');
    expect(hot.alternatives.some((a: any) => /fable/.test(a.model ?? '') || /ceiling/.test(a.reason))).toBe(true);
    expect(pick('strategy', {fable: 20, fableReset: reset}).model).toBe('claude-fable-5-2');
  });

  it('still needs a named reason before high effort', () => {
    expect(() => pick('standard', {}, {highReason: ' '})).not.toThrow();
    expect(pick('standard', {}, {highReason: 'proof of a race'}).effort).toBe('high');
  });

  it('weighs overall account usage for strategy and fails closed on unknown or projected limits', () => {
    expect(pick('strategy', {week:30, five:30}).model).toBe('claude-fable-5-2');
    for (const data of [{week:61, five:65}, {stale:true}, {fable:null}, {fableReset:null}, {fableReset:'2000-01-01'},
                         {fable:56}, {week:86}, {five:86}, {reserved:29}])
      expect(pick('strategy', data, {estimate:4}).model).toBe('gpt-6.3-astra');
  });

  it('excludes older versions across accounts even when cheaper', () => {
    const rows = [row('codex','one','gpt-6.9-astra',{account:'a',week:0}),
                  row('codex','two','gpt-6.10-astra',{account:'b',week:80})];
    expect(pick('standard', {}, {catalog:rows}).model).toBe('gpt-6.10-astra');
  });

  it('does not authorize escalation through automatic efforts', () => {
    for (const level of ['high','xhigh','max','ultra','ultrathink'])
      expect(() => normalizePolicy({...example, efforts:{default:[level]}})).toThrow(/low or medium/);
  });

  it('follows changes in reported plans and respects hard limits', () => {
    const claude = (n:number) => planBudget({provider:'Claude',plan:'max',rateTier:'default_claude_max_'+n+'x'});
    const codex = (plan:string) => planBudget({provider:'Codex',plan});
    expect([claude(20).weight,claude(5).weight,codex('prolite').weight,codex('pro').weight,codex('plus').weight])
      .toEqual([20,5,10,20,2]);
    expect(codex('unknown')).toBeNull();
    const select = (plan:string, week=30) => pick('standard', {}, {catalog:[
      row('codex','one','gpt-6.3-astra',{budget:codex(plan),week}),
      row('codex','two','gpt-6.3-astra',{budget:codex('prolite')})]});
    expect(select('pro').instanceId).toBe('one');
    expect(select('plus').instanceId).toBe('two');
    expect(select('pro',91).instanceId).toBe('two');
  });

  it('counts shared Gemini usage once and adjusts after comparable batches', () => {
    const g = {provider:'Antigravity',group:'Gemini',pool:'g',weekReset:reset,week:20};
    const state:any = {active:[], budgets:{}};
    const job = {pool:'g',state:'completed'};
    const batch = (delta:number, weekReset=reset) => {
      beginBatch(state,g,2);
      state.active.push(job);
      beginBatch(state,g,2);
      endBatch(state,job,undefined);
      state.active.pop();
      endBatch(state,job,{week:20+delta,weekReset});
    };
    batch(2,'2100-01-01');
    expect(state.budgets.g.rates).toEqual([]);
    for (const delta of [4,4,4,2,2]) batch(delta);
    expect(planBudget(g,state.budgets).weight).toBe(4);
    batch(2);
    expect(planBudget(g,state.budgets).weight).toBe(8);
    for (const delta of [8,8,8]) batch(delta);
    expect(planBudget(g,state.budgets).weight).toBe(2);
  });

  it('rejects typos and bad values with the field name', () => {
    expect(() => normalizePolicy({models: {opus: {tier: 'great', work: ['design']}}})).toThrow(/models.opus.tier/);
    expect(() => normalizePolicy({models: {opus: {tier: 'best', work: ['coding']}}})).toThrow(/models.opus.work/);
    expect(() => normalizePolicy({modles: {}, models: {opus: {tier: 'best', work: ['design']}}})).toThrow(/unknown key/);
  });

  it('is off without a file, and names the file when it is broken', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wp-'));
    try {
      const env = {REINSTALL_BRAIN_CONFIG_DIR: dir};
      expect(loadPolicy(env)).toBeNull();
      writeFileSync(join(dir, 'workers.json'), '{nope');
      expect(() => loadPolicy(env)).toThrow(/workers\.json/);
    } finally { rmSync(dir, {recursive: true, force: true}); }
  });
});
