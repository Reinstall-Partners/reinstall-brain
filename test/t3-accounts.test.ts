import { describe, expect, it, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
// @ts-ignore Shared runtime module
import { inspectAccounts, reconcile } from '../tools/t3-accounts.mjs';
// @ts-ignore Shared runtime module
import { poolKey } from '../hooks/codex-limits.mjs';
// @ts-ignore Shared runtime module
import { choose } from '../tools/workers.mjs';

let root = '';
afterEach(()=>{ if (root) rmSync(root,{recursive:true,force:true}); });
function fixture() {
  root = mkdtempSync(join(tmpdir(),'brain-t3-'));
  const env = {HOME:root, CODEX_BIN:'codex', CLAUDE_BIN:'claude', AGY_BIN:'agy'};
  const write = (name:string,data:unknown)=>{
    const file=join(root,name);
    mkdirSync(dirname(file),{recursive:true});
    writeFileSync(file,JSON.stringify(data));
  };
  const config = (extra:object={})=>write('.t3/userdata/settings.json',{providerInstances:{
    codex:{driver:'codex',usageAccess:'allowed'},
    claudeAgent:{driver:'claudeAgent',usageAccess:'allowed'},
    antigravity:{driver:'antigravity',usageAccess:'allowed'},...extra}});
  config();
  const profile = '.t3/userdata/providers/antigravity/'+'1'.repeat(64)+'/antigravity-acp/';
  write(profile+'settings.json',{auth:{type:'oauth-personal'}});
  const token = {tokens:{id_token:'dummy',account_id:'sample-id'}};
  write('.codex/auth.json',token);
  mkdirSync(join(root,'.claude'));
  write('.claude.json',{oauthAccount:{accountUuid:'sample-uuid',emailAddress:'a@example.com',organizationUuid:'org'}});
  const run=async (bin:string)=>bin==='codex'?'Logged in using ChatGPT':bin==='agy'?'Signed in as a@example.com (Google OAuth).':
    JSON.stringify({loggedIn:true,authMethod:'claude.ai',email:'a@example.com',orgId:'org'});
  const rows = [['Codex','codex','sample-id'],['Claude','Claude','sample-uuid'],['Antigravity','Gemini','g']]
    .map(([provider,group,id])=>({provider,group,pool:poolKey(provider.toLowerCase(),id,group),account:'default',five:15}));
  const scan = ()=>inspectAccounts(rows,{env,run});
  return {env,write,config,profile,run,rows,scan,token};
}

describe('T3 instance identities',()=>{
  it('matches real homes and scoped logins without leaking identity, and preserves native routing',async()=>{
    const {scan,rows} = fixture();
    const mappings = reconcile(await scan());
    expect(mappings.map((m:any)=>m.status)).toEqual(['verified','verified','verified']);
    expect(JSON.stringify(mappings)).not.toMatch(/example.com|sample-id|sample-uuid|dummy/);
    const spec={host:'t3',lead:'codex',native:true,catalog:[{provider:'codex',instanceId:'codex',
      native:true,effortOption:'reasoningEffort',model:'test',efforts:['medium']}]};
    expect(choose(spec,rows,false,mappings)).toMatchObject({adapter:'native',pool:rows[0].pool,mapping:'verified'});
    expect(choose({...spec,remote:true},rows,false,[]).account).toBeNull();
    expect(choose(spec,[{...rows[0],five:95}],false,mappings).adapter).toBe('blocked');
  });
  it('removes stale bindings on sign-out, denied usage, separate profiles and changed identity',async()=>{
    const {scan,rows,env,config,write,profile} = fixture();
    const prior = reconcile(await scan());
    config({codex:{driver:'codex',usageAccess:'denied'}});
    write(profile+'antigravity-oauth-token',{});
    write('.claude.json',{oauthAccount:{emailAddress:'other@example.com'}});
    expect(reconcile(await scan(),prior).every((m:any)=>m.status==='unmapped')).toBe(true);
    config();
    const signedOut = await inspectAccounts(rows,{env,run:async()=>''});
    expect(reconcile(signedOut,prior).every((m:any)=>m.status==='unmapped')).toBe(true);
    expect(()=>reconcile(signedOut,prior,{instanceId:'codex',account:'default'})).toThrow();
  });
  it('persists a confirmed alias only while both logins and the host setting match',async()=>{
    const {write,config,scan,token}=fixture();
    const custom=(path:string)=>config({codex:{driver:'codex',usageAccess:'allowed',config:{homePath:path}}});
    write('custom/auth.json',token);
    custom('~/custom');
    const entries=await scan();
    expect(reconcile(entries)[0]).toMatchObject({status:'unmapped',choices:['default']});
    const prior=reconcile(entries,[],{instanceId:'codex',account:'default'});
    expect(reconcile(await scan(),prior)[0].status).toBe('manual');
    write('other/auth.json',token);
    custom('~/other');
    expect(reconcile(await scan(),prior)[0].status).toBe('unmapped');
    custom('~/custom');
    write('custom/auth.json',{tokens:{account_id:'different',id_token:'other'}});
    expect(reconcile(await scan(),prior)[0].choices).toEqual([]);
  });
  it('rejects conflicting profiles, secrets, and offline guesses',async()=>{
    const {scan,config,env,rows,run} = fixture();
    config({codex:{driver:'codex',usageAccess:'allowed',environment:[{name:'OPENAI_API_KEY',sensitive:true}]}});
    expect(reconcile(await scan())[0].status).toBe('unmapped');
    expect(reconcile(await inspectAccounts(rows,{env:{...env,REINSTALL_BRAIN_USAGE_OFFLINE:'1'},run}))
      .every((m:any)=>m.status==='unmapped')).toBe(true);
  });
});
