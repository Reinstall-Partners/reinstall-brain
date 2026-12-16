// Read-only discovery. Never execute a binary or apply arbitrary environment
// values from host settings. Only opaque identity keys leave the probes.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { poolKey } from '../hooks/codex-limits.mjs';
import { accounts, home, claudeBin, codexBin, envFor, jwtIdentity } from './sub-switcher/core.mjs';

const drivers = new Map([['codex','codex'],['claudeAgent','claude'],['antigravity','antigravity']]);
const read = file => { try { return JSON.parse(readFileSync(file,'utf8')); } catch { return null; } };
const real = file => { try { return realpathSync(file); } catch { return null; } };
const emailKey = email => typeof email === 'string' && email.includes('@') ?
  poolKey('login',email.trim().toLowerCase()) : null;
const probe = (bin,args,env) => new Promise(resolve => {
  if (!bin) return resolve('');
  execFile(bin,args,{env,cwd:home(env),timeout:2500,maxBuffer:65536,windowsHide:true},
    (err,stdout,stderr) => resolve(err ? '' : stdout || stderr));
});

export function discover(env = process.env) {
  const root = env.REINSTALL_BRAIN_T3_DIR || join(home(env),'.t3','userdata');
  const settings = read(join(root,'settings.json'));
  const shell = read(join(root,'shell-environment-cache.json'))?.environment || {};
  const instances = [];
  for (const [instanceId,item] of Object.entries(settings?.providerInstances ?? {})) {
    const provider = drivers.get(item?.driver);
    if (!provider || item.enabled === false || !/^[\w.:-]+$/.test(instanceId)) continue;
    const entry = {instanceId,provider};
    instances.push(entry);
    if (item.usageAccess !== 'allowed') { entry.reason='usage access unavailable'; continue; }
    const config = item.config || {};
    const variables = Array.isArray(item.environment) ? item.environment : [];
    const key = provider === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME';
    const override = variables.find(v=>v?.name===key);
    const overrides = variables.map(v=>v?.name).concat(Object.keys(shell));
    if ((item.environment != null && !Array.isArray(item.environment)) ||
        config.shadowHomePath || config.binaryPath || config.executablePath ||
        variables.filter(v=>v?.name===key).length > 1 ||
        (provider==='claude' && overrides.includes('CLAUDE_SECURESTORAGE_CONFIG_DIR')) ||
        variables.some(v=>v?.sensitive || v?.secret || v?.valueRedacted) ||
        overrides.some(k=>/^(HOME|USERPROFILE|GEMINI_HOME|.*(?:API_KEY|AUTH_TOKEN|OAUTH_TOKEN|BASE_URL))$/.test(k)) ||
        (override && config.homePath && override.value !== config.homePath)) {
      entry.reason='custom credentials or runtime'; continue;
    }
    if (provider === 'antigravity') {
      const dir = join(root,'providers','antigravity');
      let profiles = [];
      try { profiles = readdirSync(dir).filter(n=>/^[a-f0-9]{64}$/.test(n)); } catch {}
      const profile = profiles.length === 1 ? join(dir,profiles[0]) : null;
      const foreignGemini = Boolean(env.GEMINI_HOME && (!profile || real(env.GEMINI_HOME) !== real(profile)));
      if (foreignGemini || !profile || instanceId !== 'antigravity' || config.homePath ||
          (config.authMethod && config.authMethod !== 'oauth-personal')) {
        entry.reason='unknown profile'; continue;
      }
      const acp = join(profile,'antigravity-acp');
      if (read(join(acp,'settings.json'))?.auth?.type !== 'oauth-personal' ||
          existsSync(join(acp,'antigravity-oauth-token'))) {
        entry.reason='separate profile login'; continue;
      }
      entry.profile=profile;
    } else {
      const path = override?.value || config.homePath || shell[key];
      if (path && (typeof path !== 'string' || (!isAbsolute(path) && !path.startsWith('~/')))) {
        entry.reason='unresolved home'; continue;
      }
      entry.explicit=Boolean(path);
      entry.dir=real(path ? path.replace(/^~\//,home(env)+'/') : join(home(env),'.'+provider));
      if (!entry.dir) entry.reason='missing account directory';
    }
    entry.signature=poolKey('instance',root,instanceId,item.driver,entry.dir,entry.profile,entry.explicit);
  }
  return instances;
}

async function identity(provider,dir,explicit,env,run) {
  if (provider === 'antigravity') {
    const context = dir ? {...env,GEMINI_HOME:dir,AGY_ACP_FORCE_FILE_STORAGE:'1',
      SSH_CONNECTION:env.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0',AGY_CLI_DISABLE_AUTO_UPDATE:'true'} : env;
    const status = await run(env.AGY_BIN || 'agy',['login','--status'],context);
    const key = emailKey(/Signed in as\s+(\S+@\S+)/i.exec(status)?.[1]);
    return key && {key};
  }
  const context = envFor(provider === 'claude'?'claude':'chatgpt','default',env);
  // The invoking agent may be on a different subscription from the T3 host.
  delete context.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  if (provider === 'codex') {
    context.CODEX_HOME=dir;
    const auth = read(join(dir,'auth.json'));
    const id = auth?.tokens?.account_id;
    if (!id || !auth.tokens.id_token || auth.OPENAI_API_KEY) return null;
    const status = await run(codexBin(env),['login','status'],context);
    if (!/logged in using chatgpt/i.test(status)) return null;
    return {key:poolKey(provider,id,emailKey(jwtIdentity(auth.tokens.id_token).email)),id};
  }
  if (explicit) context.CLAUDE_CONFIG_DIR=dir;
  const status = JSON.parse(await run(claudeBin(env),['auth','status','--json'],context) || '{}');
  const key = emailKey(status.email);
  if (!status.loggedIn || status.authMethod !== 'claude.ai' || !key ||
      (status.configDirectory && real(status.configDirectory) !== dir)) return null;
  const metadata = read(explicit ? join(dir,'.claude.json') : join(home(env),'.claude.json'))?.oauthAccount;
  if (metadata && (emailKey(metadata.emailAddress) !== key ||
      (status.orgId && metadata.organizationUuid !== status.orgId))) return null;
  return {key:poolKey(provider,key,status.orgId),id:metadata?.accountUuid};
}

export async function inspectAccounts(rows, {env=process.env,run=probe}={}) {
  const entries = discover(env);
  const local = accounts(env);
  const probes = new Map();
  const check = (provider,dir,explicit) => {
    const k = JSON.stringify([provider,dir,explicit]);
    if (!probes.has(k)) probes.set(k,identity(provider,dir,explicit,env,run).catch(()=>null));
    return probes.get(k);
  };
  return Promise.all(entries.map(async entry => {
    const {provider,instanceId,dir,profile,explicit,signature} = entry;
    const result = {provider,instanceId,candidates:[]};
    if (entry.reason || env.REINSTALL_BRAIN_USAGE_OFFLINE === '1')
      return {...result,reason:entry.reason || 'offline'};
    const target = await check(provider,dir || profile,explicit);
    if (!target) return {...result,reason:'host login unavailable'};
    const options = provider === 'antigravity' ? [{name:'default'}] :
      local.filter(a=>a.brand===(provider==='codex'?'chatgpt':'claude'));
    await Promise.all(options.map(async a => {
      const matches = rows.filter(r=>r.provider.toLowerCase()===provider &&
        (r.account===a.name || r.aliases?.includes(a.name)) && r.availability!=='unauthenticated');
      if (!matches.length) return;
      const path = a.dir && real(a.dir);
      if (a.dir && !path) return;
      const current = await check(provider,path,provider==='antigravity'?undefined:a.name!=='default');
      if (!current || current.key!==target.key || (target.id && current.id && target.id!==current.id)) return;
      if (provider!=='antigravity' && (!current.id ||
          matches.some(r=>r.pool!==poolKey(provider,current.id,r.group)))) return;
      const exact = provider==='antigravity' || (dir===path && (provider==='codex' || explicit===(a.name!=='default')));
      result.candidates.push({account:a.name,exact,stamp:poolKey(signature,target.key,current.id,path,a.name)});
    }));
    result.candidates.sort((a,b)=>a.account.localeCompare(b.account));
    return {...result,reason:result.candidates.length?'confirm account alias':'no matching local login'};
  }));
}

// Recompute before every reservation. A previously confirmed alias must still
// match the same login, host configuration and local account.
export function reconcile(entries, prior=[], confirmation) {
  const mappings = entries.map(({instanceId,provider,candidates,reason})=>{
    const previous = prior.find(m=>m.instanceId===instanceId && m.provider===provider);
    const requested = confirmation?.instanceId===instanceId;
    const exact = candidates.filter(c=>c.exact);
    const manual = candidates.find(c=>requested ? c.account===confirmation.account :
      previous?.status==='manual' && c.stamp===previous.stamp);
    if (requested && !manual) throw Error('account does not match the current login');
    const choice = exact.length===1 ? exact[0] : manual;
    if (!choice) return {instanceId,provider,status:'unmapped',reason,choices:candidates.map(c=>c.account)};
    if (requested && choice!==manual) throw Error('a different account is verified');
    return {instanceId,provider,status:choice.exact?'verified':'manual',account:choice.account,stamp:choice.stamp};
  });
  if (confirmation && !mappings.some(m=>m.instanceId===confirmation.instanceId)) throw Error('unknown T3 instance');
  return mappings;
}
