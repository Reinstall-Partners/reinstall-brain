import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
// @ts-ignore External JS module shared by Node CLI and hooks.
import { choose, quotaStatus, transition, workerState, preferences } from '../tools/workers.mjs';

const root = () => mkdtempSync(join(tmpdir(),'brain-workers-'));
const catalog = [{provider:'codex',model:'sample',account:'default',efforts:['medium']}];
const input = {lead:'claude',host:'standalone',catalog};
const rows = [{provider:'Codex',account:'default',pool:'shared',five:87,week:20}];
let dir = '';
function setup() {
  dir = root();
  vi.stubEnv('REINSTALL_BRAIN_CONFIG_DIR',dir);
  vi.stubEnv('REINSTALL_BRAIN_USAGE_THRESHOLD','90');
}
afterEach(()=>{
  vi.unstubAllEnvs();
  if (dir) rmSync(dir,{recursive:true,force:true});
});
describe('local worker registry',()=>{
  it('serializes a race for the final slot across projects and releases once',async()=>{
    setup();
    const attempt = async (brain:string) => {
      const code = 'import {choose} from "./tools/workers.mjs"; console.log(JSON.stringify(choose('+
        JSON.stringify({...input,brain})+','+JSON.stringify(rows)+',true)))';
      const {stdout} = await promisify(execFile)(process.execPath,['--input-type=module','-e',code]);
      return JSON.parse(stdout);
    };
    const both = await Promise.all(['one','two'].map(attempt));
    expect(both.map(x=>x.adapter).sort()).toEqual(['blocked','cli']);
    const {id} = both.find(x=>x.id);
    transition(id,'start',{handle:'private'});
    expect(JSON.stringify(workerState())).not.toContain('private');
    expect(()=>transition(id,'renew',{handle:'other'})).toThrow();
    expect(()=>transition(id,'finish',{state:'unstarted'})).toThrow();
    transition(id,'finish',{state:'cancelled'});
    transition(id,'finish',{state:'cancelled'});
    expect(workerState().recent).toHaveLength(1);
    expect(choose(input,rows).adapter).toBe('cli');
  });
  it('keeps unverifiable host mappings unknown and blocks on an observed mismatch',()=>{
    setup();
    const t3 = {...input,host:'t3',catalog:[{...catalog[0],instanceId:'x',effortOption:'effort'}]};
    expect(choose(t3,rows).account).toBeNull();
    expect(choose({...t3,pin:{account:'default'}},rows).adapter).toBe('blocked');
    const r = choose(input,rows,true);
    transition(r.id,'finish',{state:'completed',served:{account:'other'}});
    expect(choose(input,rows).adapter).toBe('blocked');
    expect(workerState().suspended).toEqual(['shared']);
  });
  it('distinguishes provider availability, shared quota and family eligibility',()=>{
    setup();
    const policy = {models:{sonnet:{work:['standard'],tier:'good',ceiling:60}}};
    const spec = {...input,policy,work:'standard',catalog:[{...catalog[0],provider:'claude',model:'sonnet'}]};
    const row = {provider:'Claude',account:'default',pool:'pool',week:20,availability:'available',
      scoped:{sonnet:{used:58,reset:'2099-01-01'}}};
    const state = {active:[{pool:'pool',reserved:2}],suspended:[]};
    expect(quotaStatus(row,state,90,policy)).toMatchObject({status:'eligible',scoped:{sonnet:'sonnet window at configured ceiling'}});
    expect(quotaStatus({...row,week:88},state,90,policy)).toMatchObject({status:'blocked',reason:'week window at configured ceiling'});
    expect(choose(spec,[row]).adapter).toBe('blocked');
    expect(choose(spec,[{...row,scoped:{sonnet:{used:10,reset:'2099-01-01'}}}]).adapter).not.toBe('blocked');
  });
  it('rechecks plan metadata for each reservation and retains the Fable alias',()=>{
    setup();
    const policy = {models:{fable:{work:['strategy'],tier:'best',ceiling:60}}};
    const spec = {...input,policy,work:'strategy',catalog:[
      {...catalog[0],provider:'claude',model:'fable'}]};
    const account = {provider:'Claude',account:'default',pool:'claude',week:61,plan:'max',
      rateTier:'default_claude_max_20x',fable:28,fableReset:'2099-01-01'};
    const choice = choose(spec,[account],true);
    expect(choice.reason).toContain('plan weight 20');
    transition(choice.id,'start',{handle:'sample'});
    transition(choice.id,'finish',{state:'completed',served:{model:'claude-fable-5-2'}});
    expect(workerState().suspended).toEqual([]);
    expect(choose(spec,[{...account,rateTier:'default_claude_max_5x'}]).reason).toContain('plan weight 5');
    expect(choose(spec,[{...account,fable:56}]).adapter).toBe('blocked');
  });
  it('persists valid choices, rolls back invalid settings and keeps uncertain work',()=>{
    setup();
    preferences((p:object)=>({...p,mode:'conserve'}));
    expect(()=>preferences(()=>({mode:'bogus'}))).toThrow();
    expect(preferences().mode).toBe('conserve');
    const {id}=choose(input,rows,true);
    const now = Date.now();
    const clock=vi.spyOn(Date,'now').mockReturnValue(now+31*60_000);
    try {
      expect(workerState().active[0].state).toBe('uncertain');
      expect(choose(input,rows).adapter).toBe('blocked');
      transition(id,'finish',{state:'unstarted'});
    } finally {clock.mockRestore();}
  });
});

it('counts a new reading once, preserves the remaining estimate and recognizes host aliases',()=>{
  setup();
  const request = {host:'t3',lead:'codex',verifiedAccounts:{instance:'default'},
    catalog:[{provider:'claude',instanceId:'instance',model:'sonnet',efforts:['medium'],effortOption:'effort'}]};
  const before = [{provider:'Claude',account:'default',pool:'one',five:20,observedAt:new Date().toISOString()}];
  const a=choose(request,before,true);
  expect(a.pool).toBe('one');
  transition(a.id,'start',{handle:'h'});
  const after = [{...before[0],five:21,observedAt:new Date(Date.now()+500).toISOString()}];
  choose(request,after,true);
  choose(request,after,true);
  expect(workerState().active.map((r:any)=>r.reserved)).toEqual([1,2,2]);
  transition(a.id,'finish',{state:'completed',served:{model:'claude-sonnet-5-5',provider:'anthropic'}});
  expect(workerState().suspended).toEqual([]);
});
