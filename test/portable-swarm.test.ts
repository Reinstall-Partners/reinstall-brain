import { expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const swarm = path.resolve(__dirname, '../skills/swarm');
const havePython = spawnSync('python3',['--version']).status === 0;
it.skipIf(!havePython || process.platform === 'win32')('resumes a parallel pair and a serial dependency, rejects stale checkpoints', () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'rb-attempt-'));
  try {
    const env = { ...process.env, HOME: cwd, REINSTALL_BRAIN_CONFIG_DIR: cwd,
      PATH: cwd + path.delimiter + process.env.PATH, PYTHONDONTWRITEBYTECODE:'1' };
    const call = (bin:string,...args:string[]) => execFileSync(bin,args,{cwd, env, encoding:'utf8',stdio:'pipe'});
    const exe = path.join(cwd,'reinstall-brain');
    writeFileSync(exe, '#!/bin/sh\nexec "' + process.execPath + '" "' + path.resolve(__dirname,'../dist/cli/brain.js') + '" "$@"\n', {mode:0o755});
    call('git','init','-q');
    call(exe,'init');
    call('python3',path.join(swarm,'swarm_db.py'),'init');
    const db = (sql:string) => call(exe,'localdb','swarm',sql);
    const attempt = (...args:string[]) => JSON.parse(call('python3',path.join(swarm,'attempt.py'),...args));
    db("INSERT INTO swarm_runs(plan_id,plan_path,status) VALUES('001','plan.md','running');" +
       "INSERT INTO swarm_units(run_id,unit_key,title,depends_on,resources) VALUES (1,'A','A','','db'),(1,'B','B','','ui'),(1,'C','C','A,B','db'),(1,'D','D','','db')");
    const reserve = (key:string) => attempt('reserve','1',key,'standalone','lead','base').token;
    const a = reserve('A');
    reserve('B');
    expect(() => reserve('A')).toThrow();
    expect(() => reserve('D')).toThrow();
    expect(() => reserve('C')).toThrow();
    attempt('checkpoint',a,'built','--checkout',cwd,'--worker','worker1','--evidence','verified HEAD');
    expect(attempt('inspect','1')[0]).toMatchObject({checkout:cwd,worker:'worker1',evidence:'verified HEAD'});
    db("UPDATE swarm_units SET status='merged' WHERE unit_key='A'");
    expect(() => attempt('checkpoint',a,'late')).toThrow();
    expect(attempt('inspect','1')[2].waiting_on).toEqual(['B']);
    db("UPDATE swarm_units SET status='pending' WHERE unit_key='B'");
    const b = reserve('B');
    db("UPDATE swarm_units SET status='merged' WHERE unit_key='B'");
    expect(() => attempt('checkpoint',b,'late')).toThrow();
    const c = reserve('C');
    db("UPDATE swarm_runs SET status='aborted'");
    expect(() => attempt('checkpoint',c,'late')).toThrow();
    expect(attempt('inspect','1').some(u => u.ready)).toBe(false);
    expect(() => reserve('D')).toThrow();
  } finally {
    rmSync(cwd, {recursive:true, force:true});
  }
}, 30000);

it.skipIf(!havePython || process.platform === 'win32')('recovers a killed lead without abandoning a live worker or replaying a commit', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'rb-crash-'));
  try {
    const exe = path.join(home, 'reinstall-brain');
    writeFileSync(exe, '#!/bin/sh\nexec "' + process.execPath + '" "' + path.resolve(__dirname, '../dist/cli/brain.js') + '" "$@"\n', {mode: 0o755});
    execFileSync('python3', [path.resolve(__dirname, 'swarm-interruption.py')], {
      cwd: home, timeout: 45000, env: {...process.env, HOME: home, REINSTALL_BRAIN_CONFIG_DIR: home,
        PATH: home + path.delimiter + process.env.PATH, PYTHONDONTWRITEBYTECODE: '1'},
    });
  } finally {
    rmSync(home, {recursive: true, force: true});
  }
}, 50000);
