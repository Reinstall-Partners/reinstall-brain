import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initBrain } from '../src/core/ops.js';
import { wire } from '../src/core/wire.js';

describe('delegation policy', () => {
  for (const host of ['.claude', '.agents']) it(`routes a fresh and repaired ${host} installation`, () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), 'rb-routing-'));
    try {
      initBrain(repo, 'widgets');
      const skills = path.join(repo, host, 'skills');
      const script = path.join(skills, 'swarm', 'route.mjs');
      const choose = (facts: object) => JSON.parse(execFileSync(process.execPath, [script,
        JSON.stringify({ scopeMatches: true, proven: true, ...facts })], { encoding: 'utf8' }));
      wire(repo, 'brain');
      for (const skill of ['orchestrate', 'swarm']) {
        const source = readFileSync(path.join(skills, skill, 'SKILL.md'), 'utf8');
        expect(source).toContain('route.mjs');
        expect(source).toContain('Host support');
        for (const term of ['rb workers reserve', 'strategy', 'backend'])
          expect(source).toContain(term);
        expect(source).not.toMatch(/never a fable (worker|subagent)/i);
      }
      const orchestrateSource = readFileSync(path.join(skills, 'orchestrate', 'SKILL.md'), 'utf8');
      for (const term of ['15-minute parallel work-ahead loop', '*/15 * * * *', 'isolation: "worktree"'])
        expect(orchestrateSource).toContain(term);
      expect(choose({work: 'tiny'})).toMatchObject({ dispatch: 'inline', review: 'direct' });
      rmSync(path.join(skills, 'swarm'), { recursive: true });
      wire(repo, 'brain');
      // Run from this skill root with the other host absent.
      rmSync(path.join(repo, host === '.agents' ? '.claude' : '.agents'), { recursive: true });
      expect(choose({work: 'mechanical'})).toMatchObject({ effort: 'low', review: 'direct' });
      expect(choose({})).toMatchObject({ effort: 'medium', review: 'direct' });
      expect(choose({risk: 'permissions'})).toMatchObject({ effort: 'medium', review: 'independent' });
      expect(choose({shared: 'interface'}).review).toBe('shared');
      expect(choose({work: 'mechanical', failure: 'fix', cycle: 2})).toMatchObject({ dispatch: 'reuse', effort: 'low' });
      const previous = {model: 'opus', effort: 'medium'};
      expect(choose({failure: 'infrastructure', previous})).toMatchObject({ ...previous, dispatch: 'resume' });
      expect(choose({highReason: 'race under reordered writes', risk: 'concurrency'}))
        .toMatchObject({ effort: 'high', review: 'independent' });
      expect(choose({teamReview: true, risk: 'contract'}).review).toBe('team');
      expect(choose({requiredReview: true, teamReview: true}).review).toBe('independent');
      expect(choose({proven: false}).review).toBe('get-evidence');
      expect(choose({critical: true}).review).toBe('park');
      for (const effort of ['high', 'xhigh', 'max']) {
        expect(spawnSync(process.execPath, [script, JSON.stringify({pin: {effort}})]).status).toBe(2);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it.skipIf(spawnSync('python3', ['--version']).status !== 0)('accounts for direct and shared review timing', () => {
    execFileSync('python3', ['-B', '-c', `
import runpy
eta = runpy.run_path('skills/swarm/eta.py')
units = {k: dict(kind='', lane='', deps=[], route='direct' if k=='a' else 'shared:api') for k in 'abc'}
state = {k: ('pending', 0) for k in units}
finish, blocked = eta['simulate'](units, eta['Model']({}), state, 1, False)
assert finish == {'a': 1, 'b': 3.75, 'c': 3.75} and not blocked, finish
rows = [dict(unit_key=k, run_id=1, **v) for k, v in units.items()]
events = [dict(run_id=1, unit_key=k, to_status=status, at=f"2026-02-02T0{h}:00:00Z")
          for k,h,status in [('b',1,'review'),('c',2,'review'),('c',3,'merged'),('b',3,'merged')]]
assert eta['samples'](rows, events, 2) == {('land','shared'): [1]}
`]);
  });
});

import { assignment } from '../tools/delegate.mjs';
import { learnPreferences, normalizePreferences, t3Catalog, undoPreferences } from '../tools/preferences.mjs';

describe('portable worker choices', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const row = (provider:string, model:string) => ({
    provider,model,instanceId:provider,efforts:['low','medium'],effortOption:'effort',
    five:20,week:20,account:'default',pool:provider,
  });
  const a = row('codex','a'), b = row('claude','b');
  const first = {provider:'claude',model:'b',effort:'medium'};
  const preferences = {stacks:{review:[first]}};
  const spec = {now,host:'t3',lead:'codex',role:'review',preferences,catalog:[a,b]};

  it('keeps instance-specific options and ignores catalog order and lead when ranking', () => {
    const catalog = t3Catalog({providers:['one','two'].map((providerInstanceId,i) => ({
      providerInstanceId,driverKind:'claudeAgent',canRunChildTask:true,canRunCrossProviderChildTask:true,
      models:[{id:'b',options:[{id:i ? 'effort' : 'reasoningEffort',values:['medium']}]}],
    }))});
    for (const lead of ['codex','claude','antigravity']) {
      expect(assignment({...spec,lead,catalog:[b,a]}).provider).toBe('claude');
      expect(assignment({...spec,lead,catalog,pin:{instanceId:'two'}}).args.target)
        .toEqual({providerInstanceId:'two',model:'b',options:{effort:'medium'}});
    }
    expect(assignment({...spec,allowedProviders:['codex']}).provider).toBe('codex');
    expect(assignment({...spec,requiredTools:['image']}).adapter).toBe('blocked');
    expect(assignment({...spec,catalog:[a,{...b,effortOption:null}]}).provider).toBe('codex');
  });

  it('honors pins and previous bindings, and accounts for reset pace and pending consumption', () => {
    const scarce = {...b,week:75,weekReset:'2026-01-07T00:00:00Z'};
    const expiring = {...a,week:85,weekReset:'2026-01-01T00:10:00Z'};
    expect(assignment({...spec,catalog:[scarce,expiring]}).provider).toBe('codex');
    expect(assignment({...spec,catalog:[{...b,stale:true},a]}).provider).toBe('codex');
    expect(assignment({...spec,catalog:[{...b,reserved:69},a],estimate:2,pin:{provider:'claude'}}).adapter)
      .toBe('blocked');
    expect(assignment({...spec,catalog:[{...b,week:95},{...a,five:99}]}).adapter).toBe('blocked');
    const previous = assignment(spec);
    expect(assignment({...spec,failure:'infrastructure',previous,catalog:[a,{...b,pool:'other'}]}).adapter)
      .toBe('blocked');
    expect(assignment({...spec,preferences:{stacks:{review:[{...first,pin:true}]}},catalog:[a]}).adapter)
      .toBe('blocked');
    expect(assignment({...spec,preferences:{mode:'conserve'}}).effort).toBe('low');
    expect(assignment({...spec,preferences:{mode:'conserve'},risk:'permissions'}).effort).toBe('medium');
    expect(() => normalizePreferences({stacks:{review:[{...first,effort:'unknown'}]}})).toThrow();
  });

  it('uses a stable account ladder and distinct role and work preferences', () => {
    const catalog = [a,{...a,account:'other'}];
    const prefs = {ladder:['chatgpt/other','chatgpt/default']};
    expect(assignment({...spec,preferences:prefs,catalog}).account).toBe('other');
    expect(assignment({...spec,preferences:prefs,catalog,pin:{account:'default'}}).account).toBe('default');
    expect(assignment({...spec,preferences:{stacks:{'review:standard':[{...first,disabled:true}]}}}).provider)
      .toBe('codex');
  });

  it('learns across providers only from comparable outcomes or manual choices and supports undo', () => {
    const samples = [a,b].flatMap(({provider,model}) => [1,2,3].map(i => ({
      id:model+i,provider,model,effort:'medium',role:'review',work:'standard',
      interventions:0,rework:0,verified:model==='b',
    })));
    const apply = (evidence:object[]) => learnPreferences({},evidence,now);
    expect(apply(samples.slice(0,5)).learned).toEqual({});
    expect(apply([...samples,{...samples[5],verified:false}]).learned).toEqual({});
    expect(apply(samples.map(r => ({...r,verified:undefined}))).learned).toEqual({});
    expect(apply(samples.map(r => ({...r,failure:'infrastructure'}))).learned).toEqual({});
    const learned = apply(samples);
    expect(assignment({...spec,preferences:learned}).model).toBe('b');
    expect(assignment({...spec,preferences:learned,pin:{model:'a'}}).model).toBe('a');
    expect(assignment({...spec,preferences:{...learned,learning:false}}).model).toBe('a');
    expect(learnPreferences(learned,samples.slice(0,3),now)).toEqual(learned);
    const undone = undoPreferences(learned);
    expect(learnPreferences(undone,samples,now+86400000).learned).toEqual({});
    const manual = apply(samples.slice(3).map(r => ({...r,deliberate:true,verified:undefined})));
    expect(assignment({...spec,preferences:manual}).model).toBe('b');
  });
});

it('uses the host model order within an equally suitable family and excludes Fable workers', () => {
  const catalog = t3Catalog({providers:[{
    providerInstanceId:'one',driverKind:'codex',canRunChildTask:true,canRunCrossProviderChildTask:true,
    models:['new-astra','early-astra'].map(id => ({id,options:[{id:'reasoningEffort',values:['medium']}]})),
  }]});
  const input = {host:'t3',lead:'claude',catalog:catalog.reverse()};
  expect(assignment(input).model).toBe('new-astra');
  expect(assignment({...input,catalog:[{...catalog[0],model:'claude-fable-5'}]}).adapter).toBe('blocked');
});
