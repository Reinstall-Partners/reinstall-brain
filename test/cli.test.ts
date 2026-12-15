// The CLIs are safe to probe: -h/--help never runs a command, an unknown flag is refused, and every
// flag a command reads is one its help names. (GitHub issues #1 and #2.)
import { describe, it, expect, vi } from 'vitest';

// Windows runners are slow at spawning processes and git init.
vi.setConfig({ testTimeout: 30000 });
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { knownFlags, commandHelp, GLOBAL_FLAGS } from '../src/cli/args.js';
import { normalizeTags } from '../src/core/record.js';

const ROOT = path.resolve(__dirname, '..');
const help = (f: string) => /const HELP = `([\s\S]*?)`;/.exec(readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n'))![1];
const run = (tool: 'brain' | 'hub', args: string[], cwd: string) =>
  // The built CLI (CI and `npm test` after `npm run build`): it is what agents probe.
  spawnSync(process.execPath, [path.join(ROOT, 'dist', 'cli', `${tool}.js`), ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, HOME: cwd, USERPROFILE: cwd, REINSTALL_BRAIN_CONFIG_DIR: path.join(cwd, '.cfg') },
  });

describe('CLI safety', () => {
  for (const f of ['src/cli/brain.ts', 'src/cli/hub.ts']) {
    it(`${f}: every flag a command reads is named in its help`, () => {
      const src = readFileSync(path.join(ROOT, f), 'utf8');
      const read = [...src.matchAll(/a\.(?:flag|value|values)\('([a-z-]+)'\)/g)].map((m) => m[1]);
      const known = knownFlags(help(f));
      expect(read.filter((k) => !known.has(k))).toEqual([]);
    });
  }

  it('finds one command\'s help', () => {
    expect(commandHelp(help('src/cli/brain.ts'), 'init')).toMatch(/^ {2}init /);
    expect(commandHelp(help('src/cli/brain.ts'), 'nope')).toBeNull();
    expect(GLOBAL_FLAGS).toContain('json');
  });

  it('--help and -h on a command that writes never run it', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'rb-help-'));
    execFileSync('git', ['init', '-q', dir]);
    for (const args of [['init', '--help'], ['init', '-h'], ['wire', '--help'], ['unwire', '-h']]) {
      const r = run('brain', args, dir);
      expect(r.status, args.join(' ')).toBe(0);
      expect(r.stdout).toMatch(/Usage: reinstall-brain/);
    }
    for (const args of [['init', '--help'], ['connect', '.', '--help']]) expect(run('hub', args, dir).status).toBe(0);
    expect(readdirSync(dir).sort()).toEqual(['.git']);
  });

  it('refuses an unknown flag instead of running without it', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'rb-flag-'));
    execFileSync('git', ['init', '-q', dir]);
    const r = run('brain', ['init', '--dryrun'], dir);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/unknown flag --dryrun/);
    expect(readdirSync(dir).sort()).toEqual(['.git']);
  });
});

describe('feedback', () => {
  it('shows the issue and files nothing without --yes; a title may start with --', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'rb-fb-'));
    const r = run('brain', ['feedback', '--tag does not split commas', '--kind', 'nit', '--body', 'Seen while seeding.'], dir);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/# NIT: --tag does not split commas/);
    expect(r.stdout).toMatch(/reinstall-brain \d+\.\d+\.\d+/);
    expect(r.stdout).not.toContain(dir);
  });

  it('refuses an issue that names a private word', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'rb-fb-'));
    writeFileSync(path.join(dir, 'words.txt'), '# private\nAcmeSecretClient\n');
    const r = spawnSync(process.execPath, [path.join(ROOT, 'dist', 'cli', 'brain.js'), 'feedback', 'Broke for acmesecretclient'], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, REINSTALL_BRAIN_PRIVATE_WORDS: path.join(dir, 'words.txt') },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/private-words/);
  });
});

describe('tags', () => {
  it('splits commas, in a string or in a list', () => {
    expect(normalizeTags('research,pipeline')).toEqual(['pipeline', 'research']);
    expect(normalizeTags(['research,pipeline', 'Ops'])).toEqual(['ops', 'pipeline', 'research']);
  });
});

describe('command-specific options', () => {
  it('rejects misapplied flags before writing and preserves boolean option order', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'rb-options-'));
    execFileSync('git', ['init','-q',dir]);
    expect(run('brain',['init','--no-wire'],dir).status).toBe(0);
    const record = JSON.parse(run('brain',['new','task','Example','--json'],dir).stdout);
    const file = path.join(dir,record.path);
    const before = readFileSync(file,'utf8');
    for (const args of [['--dry-run'],['--log'],['--fix'],['--yes'],['extra']]) {
      expect(run('brain',['done',record.id,...args],dir).status).toBe(2);
      expect(readFileSync(file,'utf8')).toBe(before);
    }
    for (const args of [['--detail','plan:missing'],['plan:missing','--detail']]) {
      const r = run('brain',['meter',...args,'--once'],dir);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('missing');
    }
  });
});

describe('cross-host handoff',()=>{
  for(const [from,to] of [['claude','codex'],['codex','claude']]) it(from+' to '+to,()=>{
    const dir=mkdtempSync(path.join(os.tmpdir(),'rb-transfer-'));
    execFileSync('git',['init','-q',dir]);
    execFileSync('git',['config','user.name','Example'],{cwd:dir});
    const call=(host:string,...args:string[])=>{
      const env={...process.env, HOME:dir,REINSTALL_BRAIN_CONFIG_DIR:path.join(dir,'.cfg'),
        CLAUDE_CODE_SESSION_ID:host==='claude'?host:'',CODEX_THREAD_ID:host==='codex'?host:'',
        REINSTALL_BRAIN_SESSION:host};
      const r=spawnSync(process.execPath,[path.join(ROOT,'dist/cli/brain.js'),...args],{cwd:dir,encoding:'utf8',env});
      if(r.status!==0) throw Error(args+' '+r.stderr);
      return args.includes('--json')?JSON.parse(r.stdout):r.stdout;
    };
    call(from,'init');
    for(const host of ['.claude','.agents']) expect(readFileSync(path.join(dir,host,'skills/plan/SKILL.md'),'utf8')).toContain('plan resume');
    const make=['plan','new','Import','--phase','Read','--phase','Map','--json'];
    const plan=call(from,...make);
    expect(call(from,...make)).toEqual(plan);
    expect(call(to,...make)).toEqual(plan);
    expect(call(from,'show',plan.goal,'--json').fields.author).toBe(from+' (for Example)');
    call(from,'claim','plan:000','1');
    expect(call(to,'working','--json').claims[0].session).toBe(from);
    expect(call(to,'next','--within','plan:000','--json').state).toBe('waiting');
    const handoff=['plan','handoff','000','1','--note','Read verified. Review mapping next.'];
    call(from,...handoff);
    call(from,...handoff);
    call(from,'claim','--clear','plan:000','1');
    call(to,'claim','plan:000','1');
    const resumed=call(to,'plan','resume','000','--json');
    expect(resumed.handoff).toHaveLength(1);
    expect(resumed.handoff[0]).toContain('Read verified');
    expect(resumed.next.num).toBe('1');
    expect(call(to,'meter','--overview','--json').claims[0].session).toBe(to);
    for(let i=0;i<2;i++){
      call(to,'plan','tick','000','1','1');
      call(to,'plan','finish','000','1','--proof','Read verified');
    }
    call(to,'claim','plan:000','1','--state','done');
    expect(call(to,'show',plan.tasks[0],'--json').status).toBe('done');
    expect(call(from,'plan','resume','000','--json').next.num).toBe('2');
    expect(call(from,'meter','--overview','--json').finished.length).toBeGreaterThan(0);
    expect(call(to,'health','--json').issues).toEqual([]);
    call(from,'new','decision','Older indexing rule');
    for(let i=0;i<5;i++) call(to,'new','decision','New rule '+i);
    const context=(...args:string[])=>call(to,'context','--agent',to,...args);
    expect(context('--topic','indexing')).toContain('Older indexing rule');
    expect(context('--plan','000')).toContain('Phase 2');
    expect(context('--goal',plan.goal)).toContain('Phase 2');
    expect(context()).toContain(to+' (for Example)');
    expect(context().length).toBeLessThan(context('--full').length);
    call(to,'new','decision','New rule 0');
    expect(call(to,'health','--json').issues[0].group).toBe('inspect');
  });
});

it('syncs standalone epic slices once and reuses checks only on the same inputs',()=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'rb-epic-'));
  execFileSync('git',['init','-q',dir]);
  const cli=(...args:string[])=>{
    const r=run('brain',[...args,'--json'],dir);
    if(r.status!==0) throw Error(r.stderr);
    return JSON.parse(r.stdout);
  };
  cli('init','--no-wire');
  const t=cli('new','task','Import','--tag','epic-001');
  mkdirSync(path.join(dir,'brain/epics'),{recursive:true});
  writeFileSync(path.join(dir,'brain/epics/001_demo.md'),`---
id: ep01
type: epic
title: Epic 001
created: 2026-01-01T00:00:00Z
status: active
tags: [epic-001]
meta:
  epic_id: "001"
---
# Epic 001
## Tracks and slices
### Track A: import
| Slice | Covers | Size | Depends on | Owns | State | Task |
|---|---|---|---|---|---|---|
| S1 | Import | S | none | reader | done | ${t.id} |
`);
  expect(cli('epic','sync','001').changes[0].action).toBe('closed');
  expect(cli('epic','sync','001').changes[0].action).toBe('preserved');
  expect(cli('show',t.id).status).toBe('done');
  writeFileSync(path.join(dir,'package.json'),JSON.stringify({scripts:{check:'node --version'}}));
  expect(cli('check','--inputs','one').reused).toBe(false);
  expect(cli('check','--inputs','one').reused).toBe(true);
  expect(cli('check','--inputs','two').reused).toBe(false);
});
