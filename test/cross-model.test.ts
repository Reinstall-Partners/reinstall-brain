// @ts-nocheck: exercises a plain .mjs module (Node standard library only)
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { parseArgs, buildCommand, buildPrompt, reportedModel } from '../skills/cross-model/scripts/peer.mjs';

const base = ['--model', 'm', '--effort', 'high', '--prompt', 'p', '--out', '/tmp/out'];

test('peer refuses a run without a model or a reasoning level', () => {
  assert.throws(() => parseArgs(['--provider', 'openai', '--model', 'm', '--prompt', 'p', '--out', '/tmp/o']), /--effort/);
  assert.throws(() => parseArgs(['--provider', 'anthropic', '--effort', 'high', '--prompt', 'p', '--out', '/tmp/o']), /--model/);
  assert.throws(() => parseArgs(['--provider', 'openai', ...base.slice(0, 2), '--effort', 'extreme', '--prompt', 'p', '--out', '/tmp/o']), /effort must be/);
});

test('openai: model and effort reach codex exec, images come last, the prompt goes on stdin', () => {
  const a = parseArgs(['--provider', 'openai', ...base, '--image', '/tmp/a.png', '--image', '/tmp/b.png', '--schema', '/tmp/s.json']);
  const { args } = buildCommand(a, { CODEX_BIN: 'codex' });
  assert.deepEqual(args.slice(0, 5), ['exec', '-m', 'm', '-c', 'model_reasoning_effort=high']);
  assert.ok(args.includes('read-only'));
  assert.deepEqual(args.slice(-3), ['-i', '/tmp/a.png', '/tmp/b.png']);
  assert.ok(!args.includes('p'), 'prompt is not an argument');
});

test('openai: write sandbox maps to workspace-write', () => {
  const { args } = buildCommand(parseArgs(['--provider', 'openai', ...base, '--sandbox', 'write']), { CODEX_BIN: 'codex' });
  assert.ok(args.includes('workspace-write'));
});

test('anthropic: model, effort and read-only tools; images listed in the prompt to be read first', () => {
  const a = parseArgs(['--provider', 'anthropic', ...base, '--image', '/tmp/shots/a.png']);
  const { bin, args } = buildCommand(a, {});
  assert.equal(bin, 'claude');
  assert.deepEqual(args.slice(0, 5), ['-p', '--model', 'm', '--effort', 'high']);
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.ok(args.includes('/tmp/shots'), 'image folder is readable');
  assert.match(buildPrompt(a, 'p'), /open every one of these with the Read tool[\s\S]*\/tmp\/shots\/a\.png/);
});

test('anthropic: bash only when asked', () => {
  const t = (extra) => { const { args } = buildCommand(parseArgs(['--provider', 'anthropic', ...base, ...extra]), {}); return args[args.indexOf('--tools') + 1]; };
  assert.ok(!t([]).includes('Bash'));
  assert.ok(t(['--allow-bash']).includes('Bash'));
  assert.ok(t(['--sandbox', 'write']).includes('Edit'));
});

test('peer runs when invoked through a symlink, as the kit installs it', async () => {
  const { spawnSync } = await import('node:child_process');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-xm-'));
  const link = path.join(dir, 'peer.mjs');
  fs.symlinkSync(path.resolve('skills/cross-model/scripts/peer.mjs'), link);
  const r = spawnSync('node', [link, '--provider', 'openai', ...base, '--dry-run'], { encoding: 'utf8', env: { ...process.env, CODEX_BIN: 'codex' } });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /"exec"/, 'main ran and printed the command');
});

test('--account: a name or auto; anything else is refused', () => {
  assert.equal(parseArgs(['--provider', 'openai', ...base, '--account', 'work']).account, 'work');
  assert.equal(parseArgs(['--provider', 'openai', ...base, '--account', 'auto']).account, 'auto');
  assert.throws(() => parseArgs(['--provider', 'openai', ...base, '--account', '../x']), /--account must be/);
});

import { assignment, receipt, route } from '../tools/delegate.mjs';
import { participants } from '../skills/cross-model/scripts/participants.mjs';
import { agyResult, resolveAccount } from '../skills/cross-model/scripts/peer.mjs';

const catalog = ['claude','codex','antigravity'].map(provider => ({
  provider, model: provider + '-demo', effortOption:'reasoning', instanceId:provider,
  efforts:['medium'], effort:'medium',
}));
const options = {host:'t3', lead:'codex', catalog, native:true};

test('route uses native capabilities and preserves every named T3 or standalone pair', () => {
  assert.equal(assignment(options).adapter, 'native');
  for (const lead of catalog) for (const member of catalog) {
    const spec = {...options, lead:lead.provider, pin:member};
    const t3 = assignment(spec);
    assert.equal(t3.adapter,'delegate_task');
    assert.deepEqual(t3.args.target,{providerInstanceId:member.provider,model:member.model,options:{reasoning:'medium'}});
    assert.equal(assignment({...spec,host:'standalone'}).adapter,'cli');
  }
  for (const fields of [{authenticated:false},{capacity:false},{enabled:false},{efforts:[]}]) {
    const blocked = assignment({...options, pin:catalog[1], catalog:catalog.map(c => ({...c,...fields}))});
    assert.equal(blocked.adapter,'blocked');
    assert.equal(receipt(blocked).failure,blocked.reason);
  }
  assert.equal(assignment({...options,host:'unknown'}).adapter,'blocked');
  assert.equal(assignment({...options,background:true,adapters:['native','cli']}).adapter,'blocked');
});

test('three collaboration modes preserve roles and blind labels, with no roster substitution', () => {
  const members = catalog.map((c,i) => ({...c, role:'role-'+i}));
  assert.equal(participants({...options,mode:'send',members:[members[2]]}).private[0].request.provider,'antigravity');
  assert.deepEqual(participants({...options,mode:'team',members}).public,members.map(m => ({label:m.role})));
  const blind = participants({...options,mode:'compete',members}, () => 0);
  assert.deepEqual(blind.public,[{label:'entry-1'},{label:'entry-2'},{label:'entry-3'}]);
  assert.equal(blind.private[0].request.provider,'codex');
  assert.equal(participants({...options,catalog:catalog.slice(1),mode:'compete',members}).ready,false);
});

test('Antigravity supports streamed input, status and structured answers, with no alias fallback', async () => {
  const a = parseArgs(['--provider','gemini',...base]);
  const call = buildCommand(a,{});
  assert.equal(call.bin,'agy');
  assert.deepEqual(call.args.slice(0,8),['--input-format','stream-json','--output-format','stream-json','--model','m','--effort','high']);
  assert.equal(call.args[9],'plan');
  assert.ok(!call.args.includes('--disable-slash-commands'));
  assert.equal(buildCommand({...a,sandbox:'write'},{}).args[9],'accept-edits');
  assert.equal(buildPrompt(a,' /ci'), 'Assignment text:\n /ci');
  await assert.rejects(resolveAccount({...a,account:'other'}),/default account/);
  assert.throws(() => agyResult('{"event":"init"}'),/missing/);
  assert.equal(agyResult('{"event":"result","result":{"status":"ERROR"}}').is_error,true);
  assert.deepEqual(agyResult('{"event":"result","result":{"status":"SUCCESS","response":"ok","structured_output":{"x":1}}}').structured_output,{x:1});
});

test('recommendations use complete deduplicated evidence within provider, work and effort', () => {
  const candidates = ['a','b'].map(model=>({...catalog[1],model}));
  const evidence = candidates.flatMap(({model}) => [1,2,3].map(i=>({id:model+i,model,
    work:'standard',provider:'codex',effort:'medium',verified:true,rework:0,interventions:model==='a'?1:0})));
  const spec={...options,catalog:candidates,evidence:[...evidence,evidence[5],{...evidence[0],id:'other',verified:null}]};
  assert.equal(route(spec).model,'b');
  assert.match(route(spec).recommendation.reason,/b 3\/3/);
  assert.equal(route({...spec, evidence:evidence.slice(0,5)}).model,'a');
  assert.equal(route({...spec, pin:{model:'a'}}).model,'a');
  assert.equal(route({...spec, evidence:[...evidence,{...evidence[5],verified:false}]}).model,'a');
});

test('standalone peer reports timeout, missing binary and structured success with a local fixture', async () => {
  const {spawnSync} = await import('node:child_process');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'peer-fixture-'));
  try {
    const bin = path.join(root,'fake-worker');
    fs.writeFileSync(bin, '#!/usr/bin/env node\n' +
      'console.error("not logged in"); if(process.env.AUTH_FAIL)process.exit(1);' +
      'if(process.env.SLOW) setTimeout(()=>{},30000); else process.stdin.on("data", data=>{' +
      'const user=JSON.parse(data);console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",response:user.message.content}}))});',
      {mode:0o700});
    const run = (name, extra={}) => {
      const out = path.join(root,name);
      const result = spawnSync(process.execPath,['skills/cross-model/scripts/peer.mjs','--provider','antigravity',
        '--model','demo','--effort','medium','--prompt','hello','--out',out,'--timeout',name==='slow'?'0.1':'3'],
        {timeout:5000,env:{...process.env,T3CODE_THREAD_ID:'',AGY_BIN:bin,...extra}});
      const record = JSON.parse(fs.readFileSync(path.join(out,'run.json'),'utf8'));
      assert.equal(result.status,record.exit);
      return record;
    };
    assert.equal(run('slow',{SLOW:'1'}).receipt.failure,'timeout');
    assert.match(run('absent',{AGY_BIN:path.join(root,'missing')}).receipt.failure,/missing/);
    const success = run('success');
    assert.equal(success.exit,0);
    assert.equal(success.auth,undefined);
    assert.equal(success.receipt.failure,null);
    assert.equal(run('denied',{AUTH_FAIL:'1'}).receipt.failure,'sign-in required');
    assert.equal(fs.readFileSync(path.join(root,'success','output.md'),'utf8'),'hello');
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('usage by multiple models does not identify the primary model', () => {
  const modelUsage = {small:{},large:{}};
  assert.equal(reportedModel({modelUsage}), undefined);
  assert.equal(reportedModel({modelUsage,model:'large'}), 'large');
  assert.equal(reportedModel({modelUsage:{small:{}}}), 'small');
});
