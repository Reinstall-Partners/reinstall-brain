import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Windows runners are slow at git init and links.
vi.setConfig({ testTimeout: 30000 });
import { mkdtempSync, readFileSync, writeFileSync, lstatSync, existsSync, mkdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { initBrain, openFresh, createRecord } from '../src/core/ops.js';
import { openBrain } from '../src/core/brain.js';
import {
  initHub, connectRepo, disconnectRepo, syncHub, locateHub, listHubs, saveHub, openHubDb, indexHub, inbox, forgetHub, hubsConnecting,
} from '../src/core/hub.js';
import { wire, unwire, packageRoot, sourceRoot, isBrainHook } from '../src/core/wire.js';

let saved: Record<string, string | undefined>;
let base: string;

beforeEach(() => {
  saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, REINSTALL_HUB: process.env.REINSTALL_HUB };
  base = mkdtempSync(path.join(os.tmpdir(), 'rb-wire-'));
  const home = path.join(base, 'home');
  mkdirSync(home);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.REINSTALL_HUB;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function repo(name: string): string {
  const dir = path.join(base, name);
  execFileSync('git', ['init', '-q', dir]);
  return dir;
}

describe('wiring', () => {
  it('replaces only managed refresh links with sweep and respects preview', () => {
    const r = repo('migration');
    initBrain(r, 'migration');
    const old = path.join(r, '.agents/skills/refresh');
    const other = path.join(r, '.claude/skills/refresh');
    for (const file of [old, other]) mkdirSync(path.dirname(file), { recursive: true });
    symlinkSync(path.join(sourceRoot().abs, 'skills', 'refresh'), old, 'junction');
    symlinkSync(base, other, 'junction');
    wire(r, 'brain', { dryRun: true });
    expect(lstatSync(old).isSymbolicLink()).toBe(true);
    wire(r, 'brain');
    expect(lstatSync(old, { throwIfNoEntry: false })).toBeUndefined();
    expect(lstatSync(other).isSymbolicLink()).toBe(true);
    for (const dir of ['.agents', '.claude']) {
      expect(existsSync(path.join(r, dir, 'skills/sweep/SKILL.md'))).toBe(true);
    }
  });

  it('does not repair another installation during a context preview', () => {
    const r = repo('preview');
    initBrain(r, 'preview');
    wire(r, 'brain');
    const skills = path.join(r, '.agents', 'skills');
    unlinkSync(path.join(skills, 'brain'));
    symlinkSync(path.join(packageRoot(), 'skills', 'plan'), path.join(skills, 'brain'), 'junction');
    unlinkSync(path.join(skills, 'ci'));
    execFileSync(process.execPath, [path.join(packageRoot(), 'hooks', 'session-start.mjs'), '--text'],
      { cwd: r, env: { ...process.env, CLAUDE_PROJECT_DIR: r } });
    expect(existsSync(path.join(skills, 'ci'))).toBe(false);
  });
  it('the session hook links a skill and an agent the folder lacks, and says so once', () => {
    const r = repo('widgets');
    initBrain(r, 'widgets');
    wire(r, 'brain');
    // A folder wired by an older version: no /epic, /sub-switcher or swarm-agent.
    for (const d of ['.claude', '.agents']) {
      unlinkSync(path.join(r, d, 'skills', 'epic'));
      unlinkSync(path.join(r, d, 'skills', 'sub-switcher'));
    }
    unlinkSync(path.join(r, '.claude', 'agents', 'swarm-agent.md'));
    const hook = path.join(packageRoot(), 'hooks', 'session-start.mjs');
    const run = () => spawnSync(process.execPath, [hook, '--text'], { cwd: r, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: r } }).stdout;
    const first = run();
    expect(first).toMatch(/linked the \/epic skill, the \/sub-switcher skill, the swarm-agent agent/);
    expect(first).not.toMatch(/is missing/);
    for (const d of ['.claude', '.agents']) expect(existsSync(path.join(r, d, 'skills', 'epic', 'SKILL.md')), d).toBe(true);
    expect(existsSync(path.join(r, '.claude', 'agents', 'swarm-agent.md'))).toBe(true);
    for (const d of ['.claude', '.agents']) expect(existsSync(path.join(r, d, 'skills', 'sub-switcher', 'SKILL.md')), d).toBe(true);
    expect(run()).not.toMatch(/linked the|is missing/);
  });

  it('links the brain skill, adds the session hook and guide blocks, and is idempotent', () => {
    const r = repo('alpha');
    initBrain(r, 'alpha');
    writeFileSync(path.join(r, 'CLAUDE.md'), '# Alpha\n\nOwn notes.\n');
    const first = wire(r, 'brain');
    expect(first.some((l) => l.kind === 'link' && l.what === '.claude/skills/brain')).toBe(true);
    expect(lstatSync(path.join(r, '.claude', 'skills', 'brain')).isSymbolicLink()).toBe(true);
    expect(existsSync(path.join(r, '.claude', 'skills', 'brain', 'SKILL.md'))).toBe(true);
    expect(existsSync(path.join(r, '.agents', 'skills', 'brain', 'SKILL.md'))).toBe(true);
    expect(existsSync(path.join(r, '.claude', 'skills', 'next', 'SKILL.md'))).toBe(true);
    expect(existsSync(path.join(r, '.agents', 'skills', 'next', 'SKILL.md'))).toBe(true);
    expect(existsSync(path.join(r, '.claude', 'skills', 'hub'))).toBe(false);
    for (const skill of ['epic', 'plan', 'orchestrate', 'swarm', 'ci']) {
      expect(existsSync(path.join(r, '.claude', 'skills', skill, 'SKILL.md')), skill).toBe(true);
      expect(existsSync(path.join(r, '.agents', 'skills', skill, 'SKILL.md')), skill).toBe(true);
    }
    // The agent /swarm dispatches, and the guard its definition runs from the project's skill link.
    const agent = readFileSync(path.join(r, '.claude', 'agents', 'swarm-agent.md'), 'utf8');
    expect(agent).toMatch(/^name: swarm-agent$/m);
    const guardPath = /\$CLAUDE_PROJECT_DIR\\?"?\/(\.claude\/skills\/swarm\/bash-guard\.py)/.exec(agent)![1];
    expect(existsSync(path.join(r, guardPath))).toBe(true);
    expect(readFileSync(path.join(r, '.gitignore'), 'utf8')).toContain('/.claude/agents/swarm-agent.md');
    expect(readFileSync(path.join(r, 'AGENTS.md'), 'utf8')).toContain('reinstall-brain context');
    const settings = JSON.parse(readFileSync(path.join(r, '.claude', 'settings.json'), 'utf8'));
    const src = sourceRoot();
    const hookPath = (name: string) => src.viaPointer ? '~/.reinstall-brain/hooks/' + name : path.join(src.abs, 'hooks', name);
    expect(settings.hooks.SessionStart[0].hooks[0].command).toContain(hookPath('session-start.mjs'));
    // The plan-usage reminder, on subagent spawns only, with a short timeout.
    expect(settings.hooks.PreToolUse).toHaveLength(1);
    expect(settings.hooks.PreToolUse[0].matcher).toBe('Agent|Task');
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toContain(hookPath('usage-reminder.mjs'));
    expect(settings.hooks.PreToolUse[0].hooks[0].timeout).toBe(5);
    // The live-progress hooks: one script on four events, no matcher, a short timeout.
    for (const ev of ['SubagentStart', 'SubagentStop', 'Stop', 'SessionEnd']) {
      expect(settings.hooks[ev], ev).toHaveLength(1);
      expect(settings.hooks[ev][0].matcher, ev).toBeUndefined();
      expect(settings.hooks[ev][0].hooks[0].command, ev).toContain(hookPath('progress.mjs'));
      expect(settings.hooks[ev][0].hooks[0].timeout, ev).toBe(5);
    }
    const claude = readFileSync(path.join(r, 'CLAUDE.md'), 'utf8');
    expect(claude).toContain('Own notes.');
    expect(claude).toContain('brain/README.md');
    expect(readFileSync(path.join(r, 'AGENTS.md'), 'utf8')).toContain('brain/README.md');
    expect(readFileSync(path.join(r, '.gitignore'), 'utf8')).toContain('/.claude/skills/brain');

    const second = wire(r, 'brain');
    expect(second.filter((l) => l.kind !== 'ok')).toEqual([]);
    // One hook, not two.
    const again = JSON.parse(readFileSync(path.join(r, '.claude', 'settings.json'), 'utf8'));
    expect(JSON.stringify(again).match(/session-start\.mjs/g)!.length).toBe(2);
    expect(JSON.stringify(again).match(/usage-reminder\.mjs/g)!.length).toBe(2);
    // Each script name appears twice in its command (the guard and the run).
    expect(JSON.stringify(again).match(/progress\.mjs/g)!.length).toBe(8);
    // Every command runs its script only when it is there: a teammate without reinstall-brain gets silence.
    for (const groups of Object.values<any[]>(again.hooks)) {
      for (const g of groups) for (const h of g.hooks) expect(h.command).toMatch(/^if \[ -f ("[^"]+"|\S+) \]; then node \1; fi$/);
    }
  });

  it('keeps the owner\'s own PreToolUse hooks beside the reminder, and the session hook adds the reminder to a folder wired before it', () => {
    const r = repo('gadgets');
    initBrain(r, 'gadgets');
    mkdirSync(path.join(r, '.claude'), { recursive: true });
    const own = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo own' }] };
    writeFileSync(path.join(r, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [own] } }));
    wire(r, 'brain');
    const sp = path.join(r, '.claude', 'settings.json');
    let s = JSON.parse(readFileSync(sp, 'utf8'));
    expect(s.hooks.PreToolUse).toHaveLength(2);
    expect(s.hooks.PreToolUse[0]).toEqual(own);
    // A folder wired by an older version: our session hook, no reminder.
    s.hooks.PreToolUse = [own];
    delete s.hooks.Stop; // and a folder wired before the progress hooks
    writeFileSync(sp, JSON.stringify(s));
    const hook = path.join(packageRoot(), 'hooks', 'session-start.mjs');
    const out = spawnSync(process.execPath, [hook, '--text'], { cwd: r, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: r } }).stdout;
    expect(out).toMatch(/linked the plan-usage reminder hook, the progress hooks/);
    s = JSON.parse(readFileSync(sp, 'utf8'));
    expect(JSON.stringify(s.hooks.PreToolUse).match(/usage-reminder\.mjs/g)!.length).toBe(2);
    expect(JSON.stringify(s.hooks.Stop)).toMatch(/progress\.mjs/);
    unwire(r);
    expect(JSON.parse(readFileSync(sp, 'utf8'))).toEqual({ hooks: { PreToolUse: [own] } });
  });

  it('recognizes aliases and sibling worktrees without claiming unrelated scripts', () => {
    const script = 'progress.mjs';
    expect(isBrainHook('node ~/.reinstall-brain/hooks/progress.mjs', script)).toBe(true);
    expect(isBrainHook('node "/tmp/reinstall-brain/.claude/worktrees/other branch/hooks/progress.mjs"', script)).toBe(true);
    expect(isBrainHook('node "/tmp/project/hooks/progress.mjs"', script)).toBe(false);
    expect(isBrainHook('node "/tmp/my-reinstall-brain/hooks/progress.mjs"', script)).toBe(false);
    expect(isBrainHook('node "/tmp/reinstall-brain/hooks/progress.mjs.old"', script)).toBe(false);
  });

  it('replaces the plain `node <script>` commands an older version wrote with the guarded form, never duplicating them', () => {
    const r = repo('sprockets');
    initBrain(r, 'sprockets');
    mkdirSync(path.join(r, '.claude'), { recursive: true });
    const plain = (script: string) => ({ hooks: [{ type: 'command', command: `node ~/.reinstall-brain/hooks/${script}` }] });
    const own = { hooks: [{ type: 'command', command: 'echo own' }] };
    const sp = path.join(r, '.claude', 'settings.json');
    writeFileSync(sp, JSON.stringify({ hooks: { SessionStart: [plain('session-start.mjs')], Stop: [own, plain('progress.mjs')], SubagentStart: [plain('progress.mjs')] } }));
    wire(r, 'brain');
    const s = JSON.parse(readFileSync(sp, 'utf8'));
    expect(s.hooks.SessionStart).toHaveLength(1);
    expect(s.hooks.SessionStart[0].hooks).toHaveLength(1);
    expect(s.hooks.SessionStart[0].hooks[0].command).toMatch(/^if \[ -f ("[^"]+session-start\.mjs"|\S+session-start\.mjs) \]; then node \1; fi$/);
    expect(s.hooks.Stop).toHaveLength(2);
    expect(s.hooks.Stop[0]).toEqual(own);
    expect(s.hooks.Stop[1].hooks[0].command).toMatch(/^if \[ -f .+progress\.mjs"? \]; then node .+progress\.mjs"?; fi$/);
    expect(s.hooks.SubagentStart).toHaveLength(1);
    expect(s.hooks.SessionEnd[0].hooks[0].command).toMatch(/progress\.mjs/);
    expect(wire(r, 'brain').filter((l) => l.kind !== 'ok')).toEqual([]);
  });

  it('unwire removes only what wire added, and keeps brain/ and the owner\'s own lines', () => {
    const r = repo('delta');
    initBrain(r, 'delta');
    writeFileSync(path.join(r, 'CLAUDE.md'), '# Delta\n\nOwn notes.\n');
    mkdirSync(path.join(r, '.claude'), { recursive: true });
    writeFileSync(path.join(r, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }));
    wire(r, 'brain');
    const dry = unwire(r, { dryRun: true });
    expect(dry.length).toBeGreaterThan(3);
    expect(existsSync(path.join(r, '.claude', 'skills', 'brain'))).toBe(true);
    unwire(r);
    expect(existsSync(path.join(r, '.claude', 'skills', 'brain'))).toBe(false);
    expect(existsSync(path.join(r, '.agents', 'skills', 'brain'))).toBe(false);
    expect(existsSync(path.join(r, '.claude', 'skills', 'swarm'))).toBe(false);
    expect(existsSync(path.join(r, '.claude', 'agents', 'swarm-agent.md'))).toBe(false);
    expect(readFileSync(path.join(r, 'CLAUDE.md'), 'utf8')).toBe('# Delta\n\nOwn notes.\n');
    expect(existsSync(path.join(r, 'AGENTS.md'))).toBe(false);
    const settings = JSON.parse(readFileSync(path.join(r, '.claude', 'settings.json'), 'utf8'));
    expect(settings).toEqual({ permissions: { allow: ['Bash(ls)'] } });
    const gi = path.join(r, '.gitignore');
    if (existsSync(gi)) expect(readFileSync(gi, 'utf8')).not.toContain('reinstall-brain');
    expect(existsSync(path.join(r, 'brain', 'brain.yaml'))).toBe(true);
    expect(unwire(r)).toEqual([]);
  });

  it('repoints a link to an older skill, and leaves a real folder alone', () => {
    const r = repo('beta');
    initBrain(r, 'beta');
    const old = path.join(base, 'old-kit', 'skills', 'brain');
    mkdirSync(old, { recursive: true });
    mkdirSync(path.join(r, '.claude', 'skills'), { recursive: true });
    symlinkSync(old, path.join(r, '.claude', 'skills', 'brain'), process.platform === 'win32' ? 'junction' : 'dir');
    const lines = wire(r, 'hub');
    expect(lines.find((l) => l.what === '.claude/skills/brain')!.kind).toBe('relink');

    const r2 = repo('gamma');
    initBrain(r2, 'gamma');
    mkdirSync(path.join(r2, '.claude', 'skills', 'brain'), { recursive: true });
    expect(wire(r2, 'brain').find((l) => l.what === '.claude/skills/brain')!.kind).toBe('occupied');
  });

  it.skipIf(process.platform === 'win32')('points a skill reached through another tool\'s link (its old home) straight at ours', () => {
    const r = repo('epsilon');
    initBrain(r, 'epsilon');
    const shim = path.join(base, 'old-kit', 'skills', 'epic');
    mkdirSync(path.dirname(shim), { recursive: true });
    symlinkSync(path.join(packageRoot(), 'skills', 'epic'), shim, 'dir');
    mkdirSync(path.join(r, '.claude', 'skills'), { recursive: true });
    symlinkSync(shim, path.join(r, '.claude', 'skills', 'epic'), 'dir');
    expect(wire(r, 'brain').find((l) => l.what === '.claude/skills/epic')!.kind).toBe('relink');
    expect(wire(r, 'brain').find((l) => l.what === '.claude/skills/epic')!.kind).toBe('ok');
    expect(existsSync(path.join(r, '.claude', 'skills', 'epic', 'SKILL.md'))).toBe(true);
  });
});

describe('hubs', () => {
  it('creates a hub, connects repos (making a brain where needed), and indexes them', async () => {
    const hubDir = path.join(base, 'my-hub');
    const r = initHub(hubDir);
    expect(r.hub.config.hub).toBe(true);
    expect(existsSync(path.join(hubDir, 'brain', 'HUB.md'))).toBe(true);
    expect(existsSync(path.join(hubDir, 'brain', 'priorities.md'))).toBe(true);
    expect(existsSync(path.join(hubDir, '.claude', 'skills', 'hub', 'SKILL.md'))).toBe(true);
    expect(existsSync(path.join(hubDir, '.claude', 'skills', 'brain', 'SKILL.md'))).toBe(true);

    const a = repo('alpha');
    initBrain(a, 'alpha');
    const o = await openFresh(openBrain(a));
    createRecord(o, { type: 'task', title: 'Alpha task' });
    o.db.close();
    const b = repo('beta'); // no brain yet

    let hub = locateHub(undefined, hubDir);
    const ca = connectRepo(hub, a);
    expect(ca.name).toBe('alpha');
    hub = openBrain(hub.root);
    const cb = connectRepo(hub, b);
    expect(cb.createdBrain).toBe(true);
    expect(existsSync(path.join(b, '.claude', 'skills', 'brain', 'SKILL.md'))).toBe(true);
    expect(existsSync(path.join(b, '.claude', 'skills', 'hub'))).toBe(false);

    hub = openBrain(hub.root);
    expect(hub.config.spokes.map((c) => c.name)).toEqual(['alpha', 'beta']);
    expect(connectRepo(hub, a).already).toBe(true);

    const db = await openHubDb(hub);
    await indexHub(hub, db);
    expect(inbox(hub, db).map((i) => i.title)).toContain('Alpha task');
    // A hub item's file is the record's real path, so agents can link to it.
    for (const i of inbox(hub, db)) expect(existsSync(i.file)).toBe(true);
    db.close();

    expect(disconnectRepo(hub, 'beta')).toBe(true);
    expect(openBrain(hub.root).config.spokes.map((c) => c.name)).toEqual(['alpha']);
    expect(syncHub(openBrain(hub.root)).lines.every((l) => !l.error)).toBe(true);
  });

  it('forgets a hub, and finds the hubs that connect a repo', () => {
    const hubDir = path.join(base, 'h1');
    initHub(hubDir);
    const r = repo('epsilon');
    initBrain(r, 'epsilon');
    connectRepo(locateHub(undefined, hubDir), r);
    expect(hubsConnecting(r)).toEqual([openBrain(hubDir).config.name]);
    expect(forgetHub(openBrain(hubDir).config.name)?.name).toBe(openBrain(hubDir).config.name);
    expect(listHubs().some((h) => h.name === openBrain(hubDir).config.name)).toBe(false);
    expect(hubsConnecting(r)).toEqual([]);
    expect(existsSync(path.join(hubDir, 'brain', 'brain.yaml'))).toBe(true);
  });

  it('reads spokes: and the older connects: alike, and edits whichever the file has', async () => {
    const hubDir = path.join(base, 'spoke-keys');
    initHub(hubDir);
    const yml = path.join(hubDir, 'brain', 'brain.yaml');
    const a = repo('kappa');
    initBrain(a, 'kappa');
    const b = repo('lambda');
    initBrain(b, 'lambda');
    for (const key of ['spokes', 'connects']) {
      writeFileSync(yml, readFileSync(yml, 'utf8').replace(/^(spokes|connects):[\s\S]*$/m, `${key}:\n  - name: kappa\n    path: ${a}\n`));
      let hub = openBrain(hubDir);
      expect(hub.config.hub).toBe(true);
      expect(hub.config.spokes.map((c) => c.name)).toEqual(['kappa']);
      connectRepo(hub, b);
      hub = openBrain(hubDir);
      expect(hub.config.spokes.map((c) => c.name)).toEqual(['kappa', 'lambda']);
      expect(readFileSync(yml, 'utf8')).toMatch(new RegExp(`^${key}:`, 'm'));
      expect(disconnectRepo(hub, 'kappa')).toBe(true);
      expect(openBrain(hubDir).config.spokes.map((c) => c.name)).toEqual(['lambda']);
    }
    // sync folds an older hub's connects: into spokes:, keeping comments and order; lint names a file with both.
    writeFileSync(yml, `format: 1\nname: spoke-keys\nhub: true\n# my projects, most important first\nconnects:\n  - name: kappa # the first\n    path: ${a}\n  - name: lambda\n    path: ${b}\n`);
    syncHub(openBrain(hubDir));
    const synced = readFileSync(yml, 'utf8');
    expect(synced).toContain('# my projects, most important first\nspokes:\n  - name: kappa # the first');
    expect(synced).not.toMatch(/^connects:/m);
    expect(openBrain(hubDir).config.spokes.map((c) => c.name)).toEqual(['kappa', 'lambda']);
    writeFileSync(yml, `${synced}connects:\n  - name: kappa\n    path: ${a}\n`);
    const { lintBrain } = await import('../src/core/indexer.js');
    const o = await openFresh(openBrain(hubDir));
    expect(lintBrain(o.brain, o.db).some((i) => i.path === 'brain.yaml' && i.level === 'error')).toBe(true);
    o.db.close();
    // A new hub writes spokes:.
    const fresh = path.join(base, 'spoke-keys-new');
    initHub(fresh);
    expect(readFileSync(path.join(fresh, 'brain', 'brain.yaml'), 'utf8')).toMatch(/^spokes:/m);

    // A brain.yaml with no hub: line is still a hub when it lists spokes.
    writeFileSync(yml, `format: 1\nname: spoke-keys\nspokes:\n  - name: kappa\n    path: ${a}\n`);
    expect(openBrain(hubDir).config.hub).toBe(true);
  });

  it('resolves a relative connects path from the hub folder', async () => {
    const hubDir = path.join(base, 'demo', 'acme-hub');
    initHub(hubDir);
    const w = path.join(base, 'demo', 'widgets');
    execFileSync('git', ['init', '-q', w]);
    initBrain(w, 'widgets');
    const o = await openFresh(openBrain(w));
    createRecord(o, { type: 'task', title: 'Widget task' });
    o.db.close();
    const yml = path.join(hubDir, 'brain', 'brain.yaml');
    writeFileSync(yml, readFileSync(yml, 'utf8').replace(/^(?:spokes|connects):.*$/m, 'spokes:\n  - name: widgets\n    path: ../widgets'));
    expect(openBrain(hubDir).config.spokes.map((c) => c.path)).toEqual(['../widgets']);
    const db = await openHubDb(openBrain(hubDir));
    await indexHub(openBrain(hubDir), db);
    expect(inbox(openBrain(hubDir), db).map((i) => i.title)).toContain('Widget task');
    db.close();
  });

  it('supports many hubs on one machine, resolving by flag, folder, then default', () => {
    const one = initHub(path.join(base, 'hub-one')).hub;
    const two = initHub(path.join(base, 'hub-two')).hub;
    const hubs = listHubs();
    expect(hubs.map((h) => h.name).sort()).toEqual(['hub-one', 'hub-two']);
    expect(hubs.find((h) => h.default)!.name).toBe('hub-one');

    const shared = repo('shared');
    connectRepo(one, shared);
    connectRepo(two, shared); // a repo can belong to two hubs

    const elsewhere = repo('elsewhere');
    expect(locateHub(undefined, elsewhere).config.name).toBe('hub-one');
    expect(locateHub('hub-two', elsewhere).config.name).toBe('hub-two');
    expect(locateHub(undefined, two.root).config.name).toBe('hub-two');
    process.env.REINSTALL_HUB = 'hub-two';
    expect(locateHub(undefined, elsewhere).config.name).toBe('hub-two');
    delete process.env.REINSTALL_HUB;
    saveHub('hub-two');
    expect(locateHub(undefined, elsewhere).config.name).toBe('hub-two');
  });

  it('adopts an existing brain with connects as a hub', () => {
    const dir = repo('old-hub');
    initBrain(dir, 'old-hub');
    const a = repo('alpha');
    initBrain(a, 'alpha');
    writeFileSync(path.join(dir, 'brain', 'brain.yaml'), `format: 1\nname: old-hub\n# my note\nconnects:\n  - name: alpha\n    path: ${a}\n`);
    const r = initHub(dir);
    expect(r.adopted).toBe(true);
    const yaml = readFileSync(path.join(dir, 'brain', 'brain.yaml'), 'utf8');
    expect(yaml).toContain('# my note');
    expect(yaml).toMatch(/^hub: true$/m);
    expect(r.hub.config.spokes.map((c) => c.name)).toEqual(['alpha']);
  });

  it('ships the skills it wires', () => {
    for (const s of ['brain', 'next', 'hub']) expect(existsSync(path.join(packageRoot(), 'skills', s, 'SKILL.md'))).toBe(true);
  });
});

describe('goals', () => {
  it('ties tasks to project goals and hub goals, ranks goals, and finds unserved tasks', async () => {
    const { goalsReport } = await import('../src/core/ops.js');
    const { goals, placeGoal, cover, place, priorities, readPrioritiesFile } = await import('../src/core/hub.js');
    const hubDir = path.join(base, 'goal-hub');
    let hub = initHub(hubDir).hub;
    const a = repo('alpha');
    initBrain(a, 'alpha');
    let o = await openFresh(openBrain(a));
    const pg = createRecord(o, { type: 'goal', title: 'Importer live', extra: { done_when: 'three customers import', measure: 'count imports' } });
    const t1 = createRecord(o, { type: 'task', title: 'Build importer', extra: { serves: pg.id } });
    const t2 = createRecord(o, { type: 'task', title: 'Loose end' });
    expect(goalsReport(o).goals[0].open_tasks).toBe(1);
    expect(goalsReport(o).unserved.map((t) => t.title)).toEqual(['Loose end']);
    o.db.close();
    connectRepo(hub, a);
    hub = openBrain(hub.root);
    o = await openFresh(hub);
    const hg = createRecord(o, { type: 'goal', title: 'First paying client', extra: { done_when: 'invoice paid' } });
    o.db.close();

    let db = await openHubDb(hub);
    await indexHub(hub, db);
    await cover(hub, db, `goal-hub/${hg.id}`, `alpha/${pg.id}`);
    await indexHub(hub, db);
    const items = inbox(hub, db);
    const built = items.find((i) => i.title === 'Build importer')!;
    expect(built.goal).toBe(`alpha/${pg.id}`);
    expect(built.hub_goal).toBe(`goal-hub/${hg.id}`);
    expect(built.hub_goal_title).toBe('First paying client');
    expect(items.find((i) => i.title === 'Loose end')!.goal).toBeNull();

    placeGoal(hub, db, `goal-hub/${hg.id}`, { top: true });
    place(hub, db, `alpha/${t1.id}`, { top: true });
    const file = readPrioritiesFile(hub);
    expect(file.goals).toEqual([`goal-hub/${hg.id}`]);
    expect(file.tasks).toEqual([`alpha/${t1.id}`]);
    const g = goals(hub, db);
    expect(g.ranked[0].open_tasks).toBe(1); // the hub goal, through its project goal
    expect(g.unranked.map((x) => x.title)).toEqual(['Importer live']);
    expect(priorities(hub, db).ranked[0].goal_title).toBe('Importer live');
    db.close();
    void t2;
  });

  it('lints serves and covers', async () => {
    const { lintBrain } = await import('../src/core/indexer.js');
    const r = repo('lint-goals');
    initBrain(r, 'lint-goals');
    const o = await openFresh(openBrain(r));
    const note = createRecord(o, { type: 'note', title: 'Not a goal' });
    // The CLI now rejects invalid links before writing. Hand-edited files still need lint.
    const { writeRecordFile } = await import('../src/core/record.js');
    const { refresh } = await import('../src/core/indexer.js');
    const fields = { created: '2026-01-01', status: 'active' };
    writeRecordFile(path.join(o.brain.dir, 'records/tasks/aaaa-bad.md'), { ...fields, id: 'aaaa', type: 'task', title: 'Bad serves', serves: note.id }, '');
    writeRecordFile(path.join(o.brain.dir, 'records/goals/bbbb-bad.md'), { ...fields, id: 'bbbb', type: 'goal', title: 'Bad covers', covers: ['not a key'] }, '');
    refresh(o.brain, o.db);
    const issues = lintBrain(o.brain, o.db).map((i) => i.message);
    o.db.close();
    expect(issues.some((m) => /serves ".*" is a note, not a goal/.test(m))).toBe(true);
    expect(issues.some((m) => /covers entry "not a key"/.test(m))).toBe(true);
    expect(issues.some((m) => /done_when/.test(m))).toBe(true);
  });
});

describe('shared memory without Kit', () => {
  it('sets up brain/memory, leaves any other folder alone and supplies the index to Codex', () => {
    const root = repo('memory');
    initBrain(root, 'memory');
    const memory = path.join(root, 'brain/memory');
    const other = path.join(root, '.claude/memory');
    mkdirSync(other, { recursive: true });
    mkdirSync(memory, { recursive: true });
    writeFileSync(path.join(other, 'feedback_style.md'), 'old');
    writeFileSync(path.join(memory, 'feedback_style.md'), 'current');
    writeFileSync(path.join(memory, 'MEMORY.md'), '- [Style](feedback_style.md)');
    wire(root, 'brain');
    expect(readFileSync(path.join(memory, 'feedback_style.md'), 'utf8')).toBe('current');
    expect(readFileSync(path.join(other, 'feedback_style.md'), 'utf8')).toBe('old');
    expect(openBrain(root).looseTypes.has('memory')).toBe(true);
    const settings = '.claude/settings.local.json';
    expect(JSON.parse(readFileSync(path.join(root, settings), 'utf8')).autoMemoryDirectory).toBe(memory);
    execFileSync('git', ['check-ignore', settings], { cwd: root });
    const context = execFileSync(process.execPath, [path.join(packageRoot(), 'hooks/session-start.mjs'), '--text', '--agent', 'codex'],
      { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: root } });
    expect(context).toContain('feedback_style.md');
    expect(context).toContain('commit your own note');
  });

  it.each(['brain', 'custom'])('respects %s memory exclusions', mode => {
    const root = repo(mode);
    initBrain(root, mode);
    mkdirSync(path.join(root, '.claude'), { recursive: true });
    const yaml = path.join(root, 'brain/brain.yaml');
    if (mode === 'brain') writeFileSync(yaml, readFileSync(yaml, 'utf8') + '\nmemory: {inRepo: false}\n');
    if (mode === 'custom') writeFileSync(path.join(root, '.claude/settings.local.json'), '{"autoMemoryDirectory":"custom"}');
    wire(root, 'brain');
    expect(existsSync(path.join(root, 'brain/memory'))).toBe(false);
  });
});
