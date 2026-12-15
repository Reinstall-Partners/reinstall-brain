// @ts-nocheck: exercises plain .mjs modules (Node standard library only)
// sub-switcher (tools/sub-switcher): accounts, the registry, VS Code profiles, the shell hook and ChatGPT usage,
// all against a fake home. No real sign-in: the claude and codex commands are stand-in scripts.
import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, lstatSync, chmodSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import * as core from '../tools/sub-switcher/core.mjs';
import * as sub from '../tools/sub-switcher/sub.mjs';
import * as usage from '../hooks/usage.mjs';

const ROOT = path.resolve(__dirname, '..');
let base: string;
let env: Record<string, string>;

const jwt = (claims: object) => `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.y`;

beforeEach(() => {
  base = mkdtempSync(path.join(os.tmpdir(), 'rb-subs-'));
  const home = path.join(base, 'home');
  mkdirSync(path.join(home, '.claude'), { recursive: true });
  writeFileSync(path.join(home, '.claude', 'settings.json'), '{"theme":"dark"}\n');
  mkdirSync(path.join(home, '.codex', 'skills'), { recursive: true });
  writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "m"\n');
  writeFileSync(path.join(home, '.codex', 'AGENTS.md'), '# shared\n');
  mkdirSync(path.join(base, 'vscode', 'globalStorage'), { recursive: true });
  writeFileSync(path.join(base, 'vscode', 'globalStorage', 'storage.json'), JSON.stringify({
    userDataProfiles: [{ name: 'Acme', location: 'p1' }],
    profileAssociations: { workspaces: { 'file:///work/acme': 'p1' } },
  }));
  mkdirSync(path.join(base, 'chrome'), { recursive: true });
  writeFileSync(path.join(base, 'chrome', 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Me', user_name: 'me@example.com' }, 'Profile 1': { name: 'Acme', user_name: 'me@acme.test' } } } }));
  const bin = path.join(base, 'bin');
  mkdirSync(bin);
  // claude: signed in only for the default folder (CLAUDE_CONFIG_DIR unset).
  writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nif [ -z "$CLAUDE_CONFIG_DIR" ]; then echo \'{"loggedIn":true,"email":"me@example.com","subscriptionType":"max"}\'; else echo \'{"loggedIn":false}\'; fi\n');
  writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nif [ -f "${CODEX_HOME:-$HOME/.codex}/auth.json" ]; then echo "Logged in using ChatGPT"; else echo "Not logged in"; fi\n');
  chmodSync(path.join(bin, 'claude'), 0o755);
  chmodSync(path.join(bin, 'codex'), 0o755);
  writeFileSync(path.join(home, '.codex', 'auth.json'), JSON.stringify({ tokens: { id_token: jwt({ email: 'me@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } }), access_token: 'secret-never-read' } }));
  env = {
    HOME: home, PATH: process.env.PATH!, REINSTALL_BRAIN_CONFIG_DIR: path.join(base, 'config'), VSCODE_USER_DIR: path.join(base, 'vscode'),
    SUB_SWITCHER_CHROME_DIR: path.join(base, 'chrome'), CLAUDE_BIN: path.join(bin, 'claude'), CODEX_BIN: path.join(bin, 'codex'),
    AGY_BIN: path.join(bin, 'agy-missing'),
    REINSTALL_BRAIN_USAGE_OFFLINE: '1',
  };
});

describe('accounts', () => {
  it('finds the default folders of both brands and named ones on disk', () => {
    mkdirSync(path.join(env.HOME, '.claude-work'));
    writeFileSync(path.join(env.HOME, '.claude-work', 'settings.json'), '{}');
    mkdirSync(path.join(env.HOME, '.claude-chrome')); // shares the prefix, holds neither file
    const list = core.accounts(env).map((a) => `${a.brand}:${a.name}`);
    expect(list).toEqual(['claude:default', 'chatgpt:default', 'claude:work']);
  });

  it('runs the default account with the variable unset, others with their folder', () => {
    expect(core.envVarsFor('claude', 'default', env)).toEqual({ CLAUDE_CONFIG_DIR: null });
    expect(core.envVarsFor('chatgpt', 'work', env)).toEqual({ CODEX_HOME: path.join(env.HOME, '.codex-work') });
    const e = core.envFor('claude', 'default', { ...env, CLAUDE_CONFIG_DIR: '/x' });
    expect('CLAUDE_CONFIG_DIR' in e).toBe(false);
  });

  it('reads who is signed in: claude from its CLI, chatgpt from the id token email claim only', async () => {
    const [c, g] = core.accounts(env);
    expect(await core.signedIn(c, env)).toMatchObject({ signedIn: true, email: 'me@example.com', plan: 'max' });
    expect(await core.signedIn(g, env)).toEqual({ signedIn: true, email: 'me@example.com', plan: 'plus' });
  });
});

describe('add', () => {
  it('a claude account: folder, settings copied once, shared history, registry, VS Code profile', () => {
    const lines = sub.addAccount('acme', 'claude', { profile: 'Acme', browser: 'Profile 1', shareHistory: 'default', label: 'Acme work' }, env);
    const dir = path.join(env.HOME, '.claude-acme');
    expect(readFileSync(path.join(dir, 'settings.json'), 'utf8')).toContain('dark');
    expect(lstatSync(path.join(dir, 'projects')).isSymbolicLink()).toBe(true);
    const reg = JSON.parse(readFileSync(path.join(base, 'config', 'subs.json'), 'utf8'));
    expect(reg.accounts[0]).toMatchObject({ brand: 'claude', name: 'acme', label: 'Acme work', browser: { profile: 'Profile 1' }, vscodeProfile: 'Acme' });
    const s = JSON.parse(readFileSync(path.join(base, 'vscode', 'profiles', 'p1', 'settings.json'), 'utf8'));
    expect(s['claudeCode.environmentVariables']).toEqual([{ name: 'CLAUDE_CONFIG_DIR', value: dir }]);
    expect(Object.values(s).some((v: any) => v?.CLAUDE_CONFIG_DIR === dir)).toBe(true);
    expect(lines.map((l) => l[0])).toContain('add');
    // Again: nothing changes.
    expect(sub.addAccount('acme', 'claude', { profile: 'Acme' }, env).filter((l) => l[0] === 'add')).toEqual([]);
  });

  it('a chatgpt account links config, AGENTS.md and skills to the default; its sign-in stays its own', () => {
    sub.addAccount('acme', 'chatgpt', {}, env);
    const dir = path.join(env.HOME, '.codex-acme');
    for (const f of ['config.toml', 'AGENTS.md', 'skills']) expect(lstatSync(path.join(dir, f)).isSymbolicLink()).toBe(true);
    expect(existsSync(path.join(dir, 'auth.json'))).toBe(false);
    expect(core.findAccount('chatgpt', 'acme', env)).toBeTruthy();
  });

  it('a separate chatgpt account copies the config files once', () => {
    sub.addAccount('solo', 'chatgpt', { separateConfig: true }, env);
    const f = path.join(env.HOME, '.codex-solo', 'config.toml');
    expect(lstatSync(f).isSymbolicLink()).toBe(false);
    expect(readFileSync(f, 'utf8')).toContain('model');
  });

  it('pointing a profile at the default account removes the variable rather than setting it', () => {
    sub.addAccount('acme', 'claude', { profile: 'Acme' }, env);
    core.pointProfile('Acme', 'claude', 'default', env);
    const s = JSON.parse(readFileSync(path.join(base, 'vscode', 'profiles', 'p1', 'settings.json'), 'utf8'));
    expect(JSON.stringify(s)).not.toContain('CLAUDE_CONFIG_DIR');
  });

  it('leaves a settings file with comments alone and says what to add', () => {
    mkdirSync(path.join(base, 'vscode', 'profiles', 'p1'), { recursive: true });
    writeFileSync(path.join(base, 'vscode', 'profiles', 'p1', 'settings.json'), '{ // mine\n}');
    expect(core.pointProfile('Acme', 'claude', 'x', env).status).toBe('manual');
    expect(core.pointProfile('Nope', 'claude', 'x', env).status).toBe('todo');
  });

  it('refuses a bad name, and a folder that is something else', () => {
    expect(() => sub.addAccount('Bad Name', 'claude', {}, env)).toThrow(/lowercase/);
    mkdirSync(path.join(env.HOME, '.claude-taken'));
    writeFileSync(path.join(env.HOME, '.claude-taken', 'notes.txt'), 'x');
    expect(() => sub.addAccount('taken', 'claude', {}, env)).toThrow(/not a Claude account folder/);
  });

  it('forget keeps the folder', () => {
    sub.addAccount('acme', 'chatgpt', {}, env);
    sub.forget('acme', 'chatgpt', env);
    expect(existsSync(path.join(env.HOME, '.codex-acme'))).toBe(true);
    expect(JSON.parse(readFileSync(path.join(base, 'config', 'subs.json'), 'utf8')).accounts).toEqual([]);
  });
});

describe('check', () => {
  it('reports both brands and flags an account nobody is signed in to', async () => {
    sub.addAccount('acme', 'claude', { profile: 'Acme' }, env);
    const s = await sub.survey(env);
    expect(s.accounts.map((a) => `${a.brand}:${a.name}:${a.signedIn}`)).toEqual(['claude:default:true', 'claude:acme:false', 'chatgpt:default:true']);
    expect(s.problems.join('\n')).toMatch(/Claude acme: nobody is signed in/);
    expect(s.accounts.find((a) => a.name === 'acme').vscodeProfiles[0]).toMatchObject({ name: 'Acme', folders: ['/work/acme'] });
  });

  it('flags a shared Codex file that became its own copy', async () => {
    sub.addAccount('acme', 'chatgpt', {}, env);
    const f = path.join(env.HOME, '.codex-acme', 'config.toml');
    spawnSync('rm', [f]);
    writeFileSync(f, 'model = "m"\n[projects."/x"]\n');
    const s = await sub.survey(env);
    expect(s.problems.join('\n')).toMatch(/config.toml was shared/);
    core.relink(core.findAccount('chatgpt', 'acme', env), 'config.toml', env);
    expect(lstatSync(f).isSymbolicLink()).toBe(true);
  });
});

describe('the shell hook', () => {
  const zsh = (script: string) => spawnSync('zsh', ['-f', '-c', script], { env: { ...env, PATH: `${path.join(base, 'bin-sub')}:${env.PATH}` }, encoding: 'utf8' });

  beforeEach(() => {
    // `reinstall-brain sub` in the hook, served by this checkout's tools.
    const dir = path.join(base, 'bin-sub');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'reinstall-brain'), `#!/bin/sh\n[ "$1" = sub ] && shift && exec node "${path.join(ROOT, 'tools', 'sub-switcher', 'sub.mjs')}" "$@"\nexit 2\n`);
    chmodSync(path.join(dir, 'reinstall-brain'), 0o755);
  });

  it('sub use switches the shell; a pinned folder switches on cd; new shells start on the machine default', () => {
    if (spawnSync('zsh', ['-c', 'true']).status !== 0) return; // no zsh here
    sub.addAccount('acme', 'claude', {}, env);
    const proj = path.join(base, 'proj');
    mkdirSync(path.join(proj, 'deep'), { recursive: true });
    const r = zsh(`
      eval "$(reinstall-brain sub shell-init zsh)"
      echo "start:\${CLAUDE_CONFIG_DIR:-unset}"
      sub use acme; echo "use:\${CLAUDE_CONFIG_DIR##*/}:$SUB_PROMPT"
      sub here; echo "here:\${CLAUDE_CONFIG_DIR:-unset}"
      cd ${proj} && reinstall-brain sub pin acme >/dev/null
      cd ~; _sub_hook; echo "home:\${CLAUDE_CONFIG_DIR:-unset}"
      cd ${proj}/deep; _sub_hook; echo "pinned:\${CLAUDE_CONFIG_DIR##*/}"
      cd ~; _sub_hook; echo "out:\${CLAUDE_CONFIG_DIR:-unset}"
      reinstall-brain sub default acme >/dev/null
      zsh -f -c 'eval "$(reinstall-brain sub shell-init zsh)"; echo "new:\${CLAUDE_CONFIG_DIR##*/}"'
    `);
    expect(r.stderr).toBe('');
    expect(r.stdout.trim().split('\n')).toEqual([
      'start:unset', 'use:.claude-acme:[claude:acme] ', 'here:unset', 'home:unset', 'pinned:.claude-acme', 'out:unset', 'new:.claude-acme',
    ]);
  });

  it("a VS Code profile's own variable stands in a new shell", () => {
    if (spawnSync('zsh', ['-c', 'true']).status !== 0) return;
    sub.addAccount('acme', 'claude', {}, env);
    const dir = path.join(env.HOME, '.claude-acme');
    const r = zsh(`export CLAUDE_CONFIG_DIR=${dir}; eval "$(reinstall-brain sub shell-init zsh)"; echo "\${CLAUDE_CONFIG_DIR##*/}:$SUB_PROMPT"`);
    expect(r.stdout.trim()).toBe('.claude-acme:[claude:acme]');
  });

  it('the menu asks its shell to switch through a one-shot file', () => {
    expect(sub.requestSwitch(['export X=1'], { ...env, SUB_SHELL_PID: '42' })).toBe(true);
    expect(readFileSync(path.join(base, 'config', 'sub-switch.42'), 'utf8')).toBe('export X=1\n');
    expect(sub.requestSwitch(['export X=1'], env)).toBe(false);
  });
});

describe('ChatGPT usage', () => {
  it('reads the newest rollout: primary is the 5-hour window, secondary the weekly; a reset window reads 0', () => {
    const now = Date.parse('2026-12-08T12:00:00Z');
    const day = path.join(env.HOME, '.codex', 'sessions', '2026', '12', '08');
    mkdirSync(day, { recursive: true });
    const rl = { primary: { used_percent: 97, window_minutes: 300, resets_at: now / 1000 - 60 }, secondary: { used_percent: 17, window_minutes: 10080, resets_at: now / 1000 + 86400 }, plan_type: 'plus' };
    writeFileSync(path.join(day, 'rollout-a.jsonl'), [
      JSON.stringify({ timestamp: '2026-12-08T11:00:00Z', type: 'event_msg', payload: { type: 'token_count', rate_limits: rl } }), '',
    ].join('\n'));
    const f = usage.codexFigures({ name: 'default', dir: path.join(env.HOME, '.codex') }, { now });
    expect(f).toMatchObject({ five_hour: { used: 0 }, weekly: { used: 17 }, plan: 'plus', age: '1h ago' });
  });

  it('room: unknown usage never counts as verified room', async () => {
    sub.addAccount('acme', 'chatgpt', {}, env);
    expect(await usage.roomFor('chatgpt', { env })).toBeNull();
    expect(await usage.roomFor('chatgpt', { env, unknownHasRoom: true })).toBeNull();
  });
});

describe('the ladder', () => {
  it('lists every account: the stored order first, then Claude before ChatGPT; move and set reorder it', () => {
    sub.addAccount('acme', 'claude', {}, env);
    sub.addAccount('acme', 'chatgpt', {}, env);
    const keys = () => core.ladder(env).map(core.keyOf);
    expect(keys()).toEqual(['claude/default', 'claude/acme', 'chatgpt/default', 'chatgpt/acme']);
    const reg = core.loadRegistry(env);
    core.moveOnLadder(reg, 'chatgpt/default', 'top', env);
    core.saveRegistry(reg, env);
    expect(keys()).toEqual(['chatgpt/default', 'claude/default', 'claude/acme', 'chatgpt/acme']);
    core.setLadder(reg, ['claude/acme'], env);
    core.saveRegistry(reg, env);
    expect(keys()[0]).toBe('claude/acme');
    expect(() => core.setLadder(reg, ['claude/nope'], env)).toThrow(/no such account/);
  });

  it('next: only accounts with measured room qualify, respecting ladder exclusions', async () => {
    sub.addAccount('acme', 'chatgpt', {}, env);
    expect(await sub.nextWithRoom(env)).toBeNull();
    const deps = { codexLimits: async () => ({ rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300 } } }) };
    await usage.accountFigures(core.findAccount('chatgpt', 'default', env), {
      env: { ...env, REINSTALL_BRAIN_USAGE_OFFLINE: '0' }, deps,
    });
    expect(await sub.nextWithRoom(env)).toMatchObject({ key: 'chatgpt/default' });
    expect(await sub.nextWithRoom(env, { after: 'chatgpt/default' })).toBeNull();
    expect((await sub.usageLines(env)).join('\n')).toContain('5-hour 10%');
    expect(await sub.nextWithRoom(env, { brand: 'claude' })).toBeNull();
  });
});

describe('remove', () => {
  it('points VS Code profiles back at the default, forgets it everywhere and moves the folder to the Trash', async () => {
    sub.addAccount('acme', 'claude', { profile: 'Acme' }, env);
    const reg = core.loadRegistry(env);
    reg.pins['/work/acme'] = 'acme';
    reg.default.claude = 'acme';
    core.moveOnLadder(reg, 'claude/acme', 'top', env);
    core.saveRegistry(reg, env);
    const lines = await sub.removeAccount('acme', 'claude', {}, env);
    expect(existsSync(path.join(env.HOME, '.claude-acme'))).toBe(false);
    expect(lines.map((l) => l[1]).join('\n')).toMatch(/Trash/);
    const after = core.loadRegistry(env);
    expect([after.accounts, after.pins, after.default, after.ladder.includes('claude/acme')]).toEqual([[], {}, {}, false]);
    const s = JSON.parse(readFileSync(path.join(base, 'vscode', 'profiles', 'p1', 'settings.json'), 'utf8'));
    expect(JSON.stringify(s)).not.toContain('CLAUDE_CONFIG_DIR');
    await expect(sub.removeAccount('default', 'claude', {}, env)).rejects.toThrow(/cannot be removed/);
  });

  it('--keep-folder forgets it only', async () => {
    sub.addAccount('acme', 'chatgpt', {}, env);
    await sub.removeAccount('acme', 'chatgpt', { keepFolder: true }, env);
    expect(existsSync(path.join(env.HOME, '.codex-acme'))).toBe(true);
  });

  it('without a terminal, rm needs --yes', () => {
    sub.addAccount('acme', 'claude', {}, env);
    const r = spawnSync(process.execPath, [path.join(ROOT, 'tools/sub-switcher/sub.mjs'), 'rm', 'acme', '--brand', 'claude'], { env, encoding: 'utf8', input: '' });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--yes/);
    expect(existsSync(path.join(env.HOME, '.claude-acme'))).toBe(true);
  });
});

describe('VS Code profiles', () => {
  // A stand-in `code`: --profile adds the profile to storage.json and ties the folder to it, as VS Code does;
  // --list-extensions lists two; --install-extension records what it was asked.
  const fakeCode = () => {
    const bin = path.join(base, 'bin', 'code');
    writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const a = process.argv.slice(2), store = path.join(process.env.VSCODE_USER_DIR, 'globalStorage', 'storage.json');
if (a[0] === '--list-extensions') { console.log('anthropic.claude-code\\nacme.widgets'); process.exit(0); }
if (a.includes('--install-extension')) { fs.appendFileSync(path.join(process.env.HOME, 'installs.log'), a.join(' ') + '\\n'); process.exit(0); }
const i = a.indexOf('--profile'); const name = a[i + 1]; const folder = a[i + 2];
const s = JSON.parse(fs.readFileSync(store, 'utf8'));
let p = s.userDataProfiles.find((x) => x.name === name);
if (!p) { p = { name, location: 'loc-' + name.toLowerCase() }; s.userDataProfiles.push(p); }
if (folder && folder !== '--new-window') s.profileAssociations.workspaces['file://' + folder] = p.location;
fs.writeFileSync(store, JSON.stringify(s));
`);
    chmodSync(bin, 0o755);
    env.CODE_BIN = bin;
    mkdirSync(path.join(base, 'vscode', 'snippets'), { recursive: true });
    writeFileSync(path.join(base, 'vscode', 'settings.json'), '{"editor.fontSize": 14}\n');
    writeFileSync(path.join(base, 'vscode', 'keybindings.json'), '[{"key":"cmd+k"}]\n');
    writeFileSync(path.join(base, 'vscode', 'snippets', 'js.json'), '{}');
  };

  it('vscode new: makes the profile, fills it from Default, opens the folder in it, points it at the accounts', async () => {
    fakeCode();
    sub.addAccount('acme', 'claude', {}, env);
    sub.addAccount('acme', 'chatgpt', {}, env);
    const proj = path.join(base, 'proj');
    mkdirSync(proj);
    const lines = await core.makeProfile('Acme Work', { folder: proj, accounts: { claude: 'acme', chatgpt: 'acme' }, waitMs: 2000 }, env);
    const dir = path.join(base, 'vscode', 'profiles', 'loc-acme work');
    const s = JSON.parse(readFileSync(path.join(dir, 'settings.json'), 'utf8'));
    expect(s['editor.fontSize']).toBe(14);
    expect(s['claudeCode.environmentVariables']).toEqual([{ name: 'CLAUDE_CONFIG_DIR', value: path.join(env.HOME, '.claude-acme') }]);
    expect(Object.values(s).some((v: any) => v?.CODEX_HOME === path.join(env.HOME, '.codex-acme'))).toBe(true);
    expect(existsSync(path.join(dir, 'keybindings.json')) && existsSync(path.join(dir, 'snippets', 'js.json'))).toBe(true);
    expect(readFileSync(path.join(env.HOME, 'installs.log'), 'utf8')).toMatch(/--install-extension anthropic\.claude-code --install-extension acme\.widgets --profile Acme Work/);
    const map = core.profileMap(env).find((p) => p.name === 'Acme Work');
    expect(map).toMatchObject({ claude: 'acme', chatgpt: 'acme', folders: [core.realFolder(proj)] });
    expect(lines[0][0]).toBe('add');
    // Again: the profile exists, so nothing is refilled.
    const again = await core.makeProfile('Acme Work', { waitMs: 500 }, env);
    expect(again.map((l) => l[0])).toEqual(['ok']);
  });

  it('the map names each profile’s accounts; map points one back at the default', () => {
    sub.addAccount('acme', 'claude', { profile: 'Acme' }, env);
    expect(core.profileMap(env).map((p) => [p.name, p.claude, p.chatgpt])).toEqual([['Default', 'default', 'default'], ['Acme', 'acme', 'default']]);
    core.pointProfile('Acme', 'claude', 'default', env);
    expect(core.profileMap(env)[1].claude).toBe('default');
  });

  it('add --create-profile makes a missing profile through the CLI', () => {
    fakeCode();
    const r = spawnSync(process.execPath, [path.join(ROOT, 'tools/sub-switcher/sub.mjs'), 'add', 'beta', '--brand', 'claude', '--profile', 'Beta', '--create-profile'], { env, encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/\[add\]\s+VS Code profile "Beta"/);
    expect(core.profileMap(env).find((p) => p.name === 'Beta')?.claude).toBe('beta');
  });
});

describe('meter subscriptions', () => {
  it('keeps connected accounts visible before their first usage sample', async () => {
    const rows = await usage.meterSubscriptions({
      env: { ...env, REINSTALL_BRAIN_USAGE_OFFLINE: '0' }, deps: { platform: 'linux' },
    });
    expect(rows).toEqual([
      { provider: 'Claude', plan: 'max', nickname: '', five: null, week: null },
      { provider: 'Codex', plan: 'plus', nickname: '', five: null, week: null },
    ]);
  });

  it('shows a weekly-only primary, provider tier and nickname without identity fields', async () => {
    const dir = path.join(env.HOME, '.codex', 'sessions', '2026', '01', '01');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'rollout-a.jsonl'), JSON.stringify({
      payload: { rate_limits: { primary: { used_percent: 42, window_minutes: 10080 }, plan_type: 'prolite' } },
    }));
    const reg = core.loadRegistry(env);
    reg.accounts.push({ brand: 'chatgpt', name: 'default', label: 'Work' });
    core.saveRegistry(reg, env);
    const rows = await usage.meterSubscriptions({ env });
    expect(rows).toEqual([{ provider: 'Codex', nickname: 'Work', plan: 'prolite', five: null, week: 42 }]);
    const { renderSubs } = await import('../src/core/meter-subs.js');
    const lines = renderSubs([...rows, { provider: 'Claude', plan: 'max', nickname: '', five: 0, week: 100 }], 80);
    expect(lines[2]).toMatch(/Codex Pro Lite Work +5h — +week .*42%/);
    expect(lines[3]).toMatch(/Claude Max +5h .*0% +week .*100%/);
    expect(renderSubs([])).toEqual([]);
  });
});

describe('antigravity / gemini', () => {
  const sampleAgyJson = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.875, reset_time: '2026-12-16T19:34:47Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.97, reset_time: '2026-12-15T15:45:34Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.6 },
              { id: '3p-5h', window: '5h', remaining_fraction: 0.9 },
            ],
          },
        ],
      },
    },
  });

  it('parses agy usage --json into used percentages per group', () => {
    const parsed = usage.parseAntigravity(JSON.parse(sampleAgyJson));
    expect(parsed).toEqual({
      groups: [
        {
          name: 'Gemini Models',
          plan: 'Gemini',
          five_hour: { used: 3, resets_at: '2026-12-15T15:45:34.000Z' },
          weekly: { used: 13, resets_at: '2026-12-16T19:34:47.000Z' },
        },
        {
          name: 'Claude and GPT models',
          plan: 'Claude/GPT',
          five_hour: { used: 10, resets_at: null },
          weekly: { used: 40, resets_at: null },
        },
      ],
      five_hour: { used: 3, resets_at: '2026-12-15T15:45:34.000Z' },
      weekly: { used: 13, resets_at: '2026-12-16T19:34:47.000Z' },
    });
    expect(usage.parseAntigravity({})).toBeNull();
  });

  it('reads Antigravity usage from agy, caches it, and includes it in meterSubscriptions', async () => {
    const agyBin = path.join(base, 'bin', 'agy');
    writeFileSync(agyBin, `#!/bin/sh\necho '${sampleAgyJson}'\n`);
    chmodSync(agyBin, 0o755);
    const liveEnv = { ...env, AGY_BIN: agyBin, REINSTALL_BRAIN_USAGE_OFFLINE: '0' };
    const f = await usage.antigravityFigures({ env: liveEnv });
    expect(f).toMatchObject({ account: 'antigravity', five_hour: { used: 3 }, weekly: { used: 13 } });

    // Cached read works even in offline mode.
    const cached = await usage.antigravityFigures({ env: { ...env, AGY_BIN: agyBin, REINSTALL_BRAIN_USAGE_OFFLINE: '1' } });
    expect(cached).toMatchObject({ account: 'antigravity', five_hour: { used: 3 }, weekly: { used: 13 } });

    const rows = await usage.meterSubscriptions({ env: liveEnv, deps: { platform: 'linux' } });
    expect(rows).toContainEqual({ provider: 'Antigravity', nickname: '', plan: 'Gemini', five: 3, week: 13 });
    expect(rows).toContainEqual({ provider: 'Antigravity', nickname: '', plan: 'Claude/GPT', five: 10, week: 40 });
  });

  it('Antigravity output that cannot be read keeps the last good figures', async () => {
    const agyBin = path.join(base, 'bin', 'agy');
    writeFileSync(agyBin, `#!/bin/sh\necho '${sampleAgyJson}'\n`);
    chmodSync(agyBin, 0o755);
    const liveEnv = { ...env, AGY_BIN: agyBin, REINSTALL_BRAIN_USAGE_OFFLINE: '0' };
    await usage.antigravityFigures({ env: liveEnv });
    writeFileSync(agyBin, `#!/bin/sh\necho 'not json'\n`);
    const f = await usage.antigravityFigures({ env: liveEnv, fresh: true, staleMs: 300000 });
    expect(f).toMatchObject({ five_hour: { used: 3 }, weekly: { used: 13 } });
  });

  it('session-start --agent antigravity emits injectSteps JSON using workspacePaths', () => {
    const agyBin = path.join(base, 'bin', 'agy');
    writeFileSync(agyBin, `#!/bin/sh\necho '${sampleAgyJson}'\n`);
    chmodSync(agyBin, 0o755);
    const repo = path.join(base, 'proj');
    mkdirSync(path.join(repo, 'brain'), { recursive: true });
    writeFileSync(path.join(repo, 'brain', 'brain.yaml'), 'format: 1\nname: proj\ntitle: Proj\n');
    const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/session-start.mjs'), '--agent', 'antigravity'], {
      env: { ...env, AGY_BIN: agyBin, REINSTALL_BRAIN_USAGE_OFFLINE: '0' },
      input: JSON.stringify({ workspacePaths: [repo] }),
      encoding: 'utf8',
    });
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    const msg = out.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    expect(msg).toContain('Plan usage (account antigravity): 5-hour 3%');
    expect(msg).toContain('weekly 13%');
  });

  it('shared project memory loads for antigravity, gemini, and plain --text context', () => {
    const repo = path.join(base, 'memproj');
    mkdirSync(path.join(repo, 'brain', 'memory'), { recursive: true });
    writeFileSync(path.join(repo, 'brain', 'brain.yaml'), 'format: 1\nname: memproj\ntitle: MemProj\nmemory:\n  inRepo: true\n');
    writeFileSync(path.join(repo, 'brain', 'memory', 'MEMORY.md'), '- [note](feedback_example.md) — Remember this shared rule\n');

    const hook = spawnSync(process.execPath, [path.join(ROOT, 'hooks/session-start.mjs'), '--agent', 'antigravity'], {
      env: { ...env, REINSTALL_BRAIN_USAGE_OFFLINE: '1' },
      input: JSON.stringify({ workspacePaths: [repo], modelName: 'gemini-4-neon' }),
      encoding: 'utf8',
    });
    expect(hook.status).toBe(0);
    const msg = JSON.parse(hook.stdout).injectSteps?.[0]?.systemMessage?.systemMessage || '';
    expect(msg).toContain('## Shared project memory (Claude, Codex, Gemini)');
    expect(msg).toContain('Remember this shared rule');
    expect(msg).toContain('model gemini-4-neon');

    const text = spawnSync(process.execPath, [path.join(ROOT, 'hooks/session-start.mjs'), '--text', '--agent', 'agent'], {
      cwd: repo,
      env: { ...env, CLAUDE_PROJECT_DIR: '', REINSTALL_BRAIN_USAGE_OFFLINE: '1' },
      encoding: 'utf8',
    });
    expect(text.status).toBe(0);
    expect(text.stdout).toContain('## Shared project memory (Claude, Codex, Gemini)');
    expect(text.stdout).toContain('Remember this shared rule');
  });
});
