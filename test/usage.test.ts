// Plan usage (hooks/usage.mjs, hooks/usage-reminder.mjs, the session hook's line). Never the network or a
// real sign-in: unit tests inject `exec` and `fetch`, and the hooks read a planted figures file (the test
// config sets REINSTALL_BRAIN_USAGE_OFFLINE, so a spawned hook reads its cache and nothing else).
import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { spawnSync, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
// @ts-ignore: a plain .mjs module, Node standard library only
import * as usage from '../hooks/usage.mjs';
import { initBrain } from '../src/core/ops.js';

const ROOT = path.resolve(__dirname, '..');
const REMINDER = path.join(ROOT, 'hooks', 'usage-reminder.mjs');
const SESSION = path.join(ROOT, 'hooks', 'session-start.mjs');
const TOKEN = 'sk-test-widgets-0123456789';
const HOUR = 3600_000;

let base: string;
let home: string;
let cache: string;
let env: Record<string, string>;

beforeEach(() => {
  base = mkdtempSync(path.join(os.tmpdir(), 'rb-usage-'));
  home = path.join(base, 'home');
  cache = path.join(base, 'cache');
  mkdirSync(path.join(home, '.claude'), { recursive: true });
  // Online for unit tests (fetch and exec are injected); the spawned hooks get the offline flag back.
  env = { HOME: home, USER: 'acme', REINSTALL_BRAIN_USAGE_DIR: cache, REINSTALL_BRAIN_CONFIG_DIR: path.join(base, 'config') };
});

const account = (dir = path.join(home, '.claude'), extra = {}) => ({ dir, name: path.basename(dir) === '.claude' ? 'default' : path.basename(dir).replace(/^\.claude-/, ''), configEnv: null, current: true, ...extra });
const creds = (expiresAt = Date.now() + HOUR) => JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, expiresAt, subscriptionType: 'max' } });
const body = (weekly: number, five: number | null = null) => ({
  five_hour: five === null ? null : { utilization: five, resets_at: new Date(Date.now() + 2 * HOUR).toISOString() },
  seven_day: { utilization: weekly, resets_at: new Date(Date.now() + 50 * HOUR).toISOString() },
  extra_usage: { is_enabled: false },
});
function fakeFetch(status: number, json: unknown, calls: any[] = [], delayMs = 0) {
  return async (url: string, init: any) => {
    calls.push({ url, init });
    if (delayMs) await new Promise((r, j) => { const t = setTimeout(r, delayMs); init.signal?.addEventListener('abort', () => { clearTimeout(t); j(new Error('aborted')); }); });
    return { status, json: async () => json } as any;
  };
}
/** Plant a figures file for an account, as the module itself writes it. */
function plant(dir: string, weekly: number, five: number | null = null, at = Date.now()) {
  const a = { dir, name: dir.endsWith('.claude') ? 'default' : path.basename(dir).replace(/^\.claude-/, '') };
  const f = usage.cacheFile(a, { REINSTALL_BRAIN_USAGE_DIR: cache });
  mkdirSync(path.dirname(f), { recursive: true });
  const b = body(weekly, five);
  writeFileSync(f, JSON.stringify({ account: a.name, at, five_hour: b.five_hour && { used: five, resets_at: b.five_hour.resets_at }, weekly: { used: weekly, resets_at: b.seven_day.resets_at } }));
}
function runHook(script: string, args: string[], input: unknown, extra: Record<string, string> = {}, cwd = base) {
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd,
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: { ...process.env, ...env, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), REINSTALL_BRAIN_USAGE_OFFLINE: '1', ...extra },
  });
  return r;
}

describe('plan usage: reading the figures', () => {
  it('names the Keychain item the way Claude Code does, per config folder', () => {
    expect(usage.keychainService(null)).toBe('Claude Code-credentials');
    const dir = '/home/acme/.claude-widgets';
    const h = crypto.createHash('sha256').update(dir).digest('hex').slice(0, 8);
    expect(usage.keychainService(dir)).toBe(`Claude Code-credentials-${h}`);
    expect(usage.currentAccount({ CLAUDE_CONFIG_DIR: dir }).configEnv).toBe(dir);
    expect(usage.currentAccount({}).configEnv).toBe(null);
  });

  it('reads the endpoint\'s answer: both windows, a missing one, the newer limits list, and nonsense', () => {
    expect(usage.parse(body(92))).toEqual({ five_hour: null, weekly: { used: 92, resets_at: expect.any(String) } });
    expect(usage.parse(body(40, 12.6))!.five_hour!.used).toBe(13);
    expect(usage.parse({ limits: [{ kind: 'weekly_all', percent: 71, percent_precise: 71.4, resets_at: '2030-01-01T00:00:00Z' }] })!.weekly!.used).toBe(71);
    for (const bad of [null, 'html', {}, { five_hour: { utilization: 'x' } }]) expect(usage.parse(bad)).toBe(null);
  });

  it('reads a session alongside legacy weekly data and keeps scoped usage separate', async () => {
    const resets_at = new Date(Date.now() + HOUR).toISOString();
    const limits = [
      { kind: 'session', percent: 0, resets_at },
      { kind: 'weekly_scoped', scope_key: 'sonnet', scope: { model: { display_name: 'Sonnet' } }, percent: 90, resets_at },
      { kind: 'weekly_scoped', scope_key: 'fable', is_active: false, scope: { model: { display_name: 'Fable' }, surface: null }, percent: 28, resets_at },
    ];
    const response = { ...body(61), limits };
    const deps = { platform: 'darwin', exec: async () => creds(), fetch: fakeFetch(200, response) };
    await usage.figures(account(), { env, deps });
    const rows = await usage.workerSubscriptions({ env: { ...env, REINSTALL_BRAIN_USAGE_OFFLINE: '1' } });
    expect(rows.find(r => r.provider === 'Claude')).toMatchObject({ five: 0, week: 61, fable: 28, fableReset: resets_at });
    expect(usage.parse({ limits: limits.slice(1, 2) })).toMatchObject({
      weekly: null, scoped: { sonnet: { used: 90 } },
    });
    expect(usage.parse({ limits: [{ ...limits[1], scope: { surface: 'web' } }] })).toBeNull();
  });

  it('refreshes at a Fable reset even while the shared weekly cache is fresh', async () => {
    const now = Date.now();
    const read = (time: number, used: number, reset: number) => usage.figures(account(), {
      env, now: time, deps: { platform: 'darwin', exec: async () => creds(),
        fetch: fakeFetch(200, { ...body(61), seven_day_fable: {
          utilization: used, resets_at: new Date(reset).toISOString(),
        } }) },
    });
    await read(now, 97, now + 1000);
    expect((await read(now + 999, 0, now + HOUR)).fable.used).toBe(97);
    expect(await read(now + 1000, 2, now + HOUR)).toMatchObject({ weekly: { used: 61 }, fable: { used: 2 } });
  });

  it('reads the sign-in from the Keychain on macOS and from the credentials file elsewhere; an expired one is left alone', async () => {
    const asked: string[][] = [];
    const exec = async (_cmd: string, args: string[]) => (asked.push(args), creds());
    expect(await usage.readToken(account(), { env, platform: 'darwin', exec })).toBe(TOKEN);
    expect(asked[0]).toEqual(['find-generic-password', '-a', 'acme', '-w', '-s', 'Claude Code-credentials']);
    expect(await usage.readToken(account(), { env, platform: 'darwin', exec: async () => creds(Date.now() - 1000) })).toBe(null);
    const dir = path.join(home, '.claude');
    writeFileSync(path.join(dir, '.credentials.json'), creds());
    expect(await usage.readToken(account(dir), { env, platform: 'linux' })).toBe(TOKEN);
    expect(await usage.readToken(account(path.join(home, '.claude-none')), { env, platform: 'linux' })).toBe(null);
    expect(await usage.readToken(account(), { env: { ...env, CLAUDE_CODE_OAUTH_TOKEN: 'env-token' }, platform: 'linux' })).toBe('env-token');
  });

  it('asks only Anthropic over https, caches the figures and never the token, and answers from the cache for a minute', async () => {
    const calls: any[] = [];
    const deps = { platform: 'darwin', exec: async () => creds(), fetch: fakeFetch(200, body(42, 7), calls) };
    const f = await usage.figures(account(), { env, deps });
    expect(f).toMatchObject({ account: 'default', weekly: { used: 42 }, five_hour: { used: 7 } });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.anthropic.com/api/oauth/usage');
    expect(calls[0].init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    const files = readdirSync(cache);
    expect(files).toHaveLength(1);
    expect(readFileSync(path.join(cache, files[0]), 'utf8')).not.toContain(TOKEN);
    await usage.figures(account(), { env, deps });
    expect(calls).toHaveLength(1); // from the cache
    await usage.figures(account(), { env, deps, now: Date.now() + 61_000 });
    expect(calls).toHaveLength(2); // a minute later, asked again
  });

  it('fails silent: no sign-in, a refusal, a throw or a slow answer give no figure and no error', async () => {
    const calls: any[] = [];
    expect(await usage.figures(account(), { env, deps: { platform: 'darwin', exec: async () => null, fetch: fakeFetch(200, body(1), calls) } })).toBe(null);
    expect(calls).toHaveLength(0); // no sign-in: nothing is sent
    const fresh = { env, fresh: true };
    expect(await usage.figures(account(), { ...fresh, deps: { platform: 'darwin', exec: async () => creds(), fetch: fakeFetch(401, { error: 'x' }) } })).toBe(null);
    expect(await usage.figures(account(), { ...fresh, deps: { platform: 'darwin', exec: async () => creds(), fetch: async () => { throw new Error(`boom ${TOKEN}`); } } })).toBe(null);
    const t0 = Date.now();
    expect(await usage.figures(account(), { ...fresh, budgetMs: 200, deps: { platform: 'darwin', exec: async () => creds(), fetch: fakeFetch(200, body(5), [], 5000) } })).toBe(null);
    expect(Date.now() - t0).toBeLessThan(1500);
    // A slow answer falls back to a figure that is old but not too old.
    plant(path.join(home, '.claude'), 61, null, Date.now() - 5 * 60_000);
    const slow = await usage.figures(account(), { ...fresh, budgetMs: 200, staleMs: 30 * 60_000, deps: { platform: 'darwin', exec: async () => creds(), fetch: fakeFetch(200, body(5), [], 5000) } });
    expect(slow!.weekly!.used).toBe(61);
    // Offline: the cache only.
    expect(await usage.figures(account(), { env: { ...env, REINSTALL_BRAIN_USAGE_OFFLINE: '1' }, fresh: true, staleMs: HOUR })).toMatchObject({ weekly: { used: 61 } });
  });

  it('a failed lookup or a briefly missing sign-in keeps the last good figures instead of overwriting them', async () => {
    const dir = path.join(home, '.claude');
    const at = Date.now() - 5 * 60_000;
    plant(dir, 61, null, at);
    const base = { env, fresh: true, staleMs: 30 * 60_000 };
    const ok = { platform: 'darwin', exec: async () => creds() };
    for (const fetch of [fakeFetch(429, {}), fakeFetch(503, {}), async () => { throw new Error('offline'); }]) {
      expect((await usage.figures(account(), { ...base, deps: { ...ok, fetch } }))!.weekly!.used).toBe(61);
    }
    // No sign-in right now: still the old figure, and the cache is not turned into "none".
    expect((await usage.figures(account(), { ...base, deps: { platform: 'darwin', exec: async () => null, fetch: fakeFetch(200, body(1)) } }))!.weekly!.used).toBe(61);
    expect(usage.readCache(account(), env).none).toBeUndefined();
    // Recovery: the next good answer replaces it.
    expect((await usage.figures(account(), { ...base, deps: { ...ok, fetch: fakeFetch(200, body(70)) } }))!.weekly!.used).toBe(70);
  });

  it('an expired sign-in answers from the last figures for hours, with a reset window shown empty', async () => {
    const dir = path.join(home, '.claude');
    const f = usage.cacheFile(account(), { REINSTALL_BRAIN_USAGE_DIR: cache });
    mkdirSync(path.dirname(f), { recursive: true });
    const at = Date.now() - 6 * HOUR;
    writeFileSync(f, JSON.stringify({ account: 'default', at,
      five_hour: { used: 80, resets_at: new Date(at + HOUR).toISOString() },
      weekly: { used: 40, resets_at: new Date(Date.now() + 40 * HOUR).toISOString() } }));
    const expired = { platform: 'darwin', exec: async () => creds(Date.now() - 1000), fetch: fakeFetch(200, body(1)) };
    const r = await usage.figures(account(dir), { env, fresh: true, staleMs: 300000, deps: expired });
    expect(r).toMatchObject({ five_hour: { used: 0 }, weekly: { used: 40 } });
    // Past twelve hours it is not trusted any more.
    writeFileSync(f, JSON.stringify({ account: 'default', at: Date.now() - 13 * HOUR, five_hour: null, weekly: { used: 40, resets_at: null } }));
    expect(await usage.figures(account(dir), { env, fresh: true, staleMs: 300000, deps: expired })).toBe(null);
  });

  it('finds the other accounts: every ~/.claude-<name> folder with settings, or the list in usage.json', () => {
    for (const n of ['.claude-work', '.claude-chrome-cache']) mkdirSync(path.join(home, n));
    writeFileSync(path.join(home, '.claude-work', 'settings.json'), '{}');
    const prev = process.env.HOME;
    process.env.HOME = home;
    try {
      const cur = usage.currentAccount({ CLAUDE_CONFIG_DIR: path.join(home, '.claude-work') });
      expect(cur.name).toBe('work');
      expect(usage.otherAccounts(env, cur).map((a: any) => [a.name, a.configEnv])).toEqual([['default', null]]);
      const def = usage.currentAccount({});
      expect(usage.otherAccounts(env, def).map((a: any) => a.name)).toEqual(['work']);
      mkdirSync(path.join(base, 'config'), { recursive: true });
      writeFileSync(path.join(base, 'config', 'usage.json'), JSON.stringify({ threshold: 90, accounts: [{ name: 'acme', dir: '~/.claude-acme' }] }));
      expect(usage.otherAccounts(env, def).map((a: any) => a.name)).toEqual(['acme']);
      expect(usage.settings(env).threshold).toBe(90);
      expect(usage.settings({ ...env, REINSTALL_BRAIN_USAGE_THRESHOLD: '70' }).threshold).toBe(70);
    } finally {
      process.env.HOME = prev;
    }
  });
});

describe('plan usage: what the agent hears', () => {
  const f = (weekly: number, five: number | null = null) => ({ account: 'default', at: Date.now(), weekly: { used: weekly, resets_at: new Date(Date.now() + 50 * HOUR).toISOString() }, five_hour: five === null ? null : { used: five, resets_at: new Date(Date.now() + 2 * HOUR + 60_000).toISOString() } });

  it('one line at session start; past the threshold it says to stop at a boundary and when the window resets', () => {
    const low = usage.sessionLine(f(30, 12), 80, null);
    expect(low.split('\n')).toHaveLength(1);
    expect(low).toMatch(/^Plan usage \(account default\): 5-hour 12% \(resets in 2h 01m\), weekly 30% \(resets /);
    expect(low).not.toMatch(/finish/);
    const high = usage.sessionLine(f(30, 86), 80, { ...f(10), account: 'work' });
    expect(high.split('\n')).toHaveLength(1);
    expect(high).toMatch(/5-hour window is past the 80% line: finish the unit in hand, write the handoff, start nothing new before it resets in 2h/);
    expect(high).toMatch(/Account work, next on the ladder, has room/);
    expect(usage.sessionLine(null, 80, null)).toBe('');
  });

  it('the reminder says nothing below the threshold', () => {
    expect(usage.reminderText(f(79), 80, null)).toBe('');
    expect(usage.reminderText(null, 80, null)).toBe('');
  });

  it('the reminder hook, forced to 92%: finish the unit in hand, start nothing new, the reset time', () => {
    plant(path.join(home, '.claude'), 92);
    const r = runHook(REMINDER, [], { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: {} });
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.hookSpecificOutput.hookEventName).toBe('PreToolUse');
    expect(out.hookSpecificOutput.permissionDecision).toBeUndefined(); // never blocks
    expect(out.hookSpecificOutput.additionalContext).toMatch(/weekly window is at 92% \(resets .+\) on account default, past the 90% line\. Finish the unit in hand/);
    expect(out.hookSpecificOutput.additionalContext).toMatch(/do not start a new wave or unit/);
  });

  it('the reminder hook, forced to 99%: cut off any moment, spawn only what the unit in hand needs', () => {
    plant(path.join(home, '.claude'), 40, 99);
    const out = JSON.parse(runHook(REMINDER, [], { tool_name: 'Agent' }).stdout);
    expect(out.hookSpecificOutput.additionalContext).toMatch(/5-hour window is at 99% \(resets in 2h/);
    expect(out.hookSpecificOutput.additionalContext).toMatch(/cut off any moment\. Spawn only what the unit in hand needs/);
  });

  it('the reminder hook names an account with room, and is silent below the threshold, with no figure, or for other tools', () => {
    mkdirSync(path.join(home, '.claude-work'));
    writeFileSync(path.join(home, '.claude-work', 'settings.json'), '{}');
    plant(path.join(home, '.claude'), 90);
    plant(path.join(home, '.claude-work'), 12);
    const named = JSON.parse(runHook(REMINDER, [], { tool_name: 'Agent' }).stdout).hookSpecificOutput.additionalContext;
    expect(named).toMatch(/Account work, next on the ladder, has room \(5-hour: no window open, weekly 12%/);
    expect(runHook(REMINDER, [], { tool_name: 'Bash' }).stdout).toBe('');
    expect(runHook(REMINDER, [], { tool_name: 'Agent' }, { REINSTALL_BRAIN_USAGE_THRESHOLD: '95' }).stdout).toBe('');
    plant(path.join(home, '.claude'), 50);
    expect(runHook(REMINDER, [], { tool_name: 'Agent' }).stdout).toBe('');
    const empty = runHook(REMINDER, [], { tool_name: 'Agent' }, { REINSTALL_BRAIN_USAGE_DIR: path.join(base, 'nothing') });
    expect(empty.status).toBe(0);
    expect(empty.stdout + empty.stderr).toBe('');
    // Garbage on stdin, a broken figures file: still silent, still exit 0.
    writeFileSync(usage.cacheFile({ dir: path.join(home, '.claude'), name: 'default' }, { REINSTALL_BRAIN_USAGE_DIR: cache }), '{not json');
    const bad = spawnSync(process.execPath, [REMINDER], { input: 'nonsense', encoding: 'utf8', env: { ...process.env, ...env, CLAUDE_CONFIG_DIR: path.join(home, '.claude') } });
    expect(bad.status).toBe(0);
    expect(bad.stdout).toBe('');
  });

  it('the usage command answers when run through a link to the install, as the skills run it', () => {
    plant(path.join(home, '.claude'), 92);
    const link = path.join(base, 'install');
    symlinkSync(path.resolve('.'), link, process.platform === 'win32' ? 'junction' : 'dir');
    const r = runHook(path.join(link, 'hooks', 'usage.mjs'), [], {});
    expect(r.stdout).toMatch(/weekly 92%/);
  });

  it('the session hook adds the one line, and none for Codex or without a figure', () => {
    const r = path.join(base, 'widgets');
    execFileSync('git', ['init', '-q', r]);
    initBrain(r, 'widgets');
    plant(path.join(home, '.claude'), 33, 5);
    const run = (args: string[], extra = {}) => runHook(SESSION, args, {}, { CLAUDE_PROJECT_DIR: r, ...extra }, r).stdout;
    const text = run(['--text']);
    expect(text.match(/^Plan usage \(account default\): 5-hour 5% .*weekly 33% .*$/m)).not.toBe(null);
    expect(text.match(/Plan usage/g)).toHaveLength(1);
    expect(run(['--text', '--agent', 'codex'])).not.toMatch(/Plan usage/);
    expect(run(['--text'], { REINSTALL_BRAIN_USAGE_DIR: path.join(base, 'nothing') })).not.toMatch(/Plan usage/);
    const json = JSON.parse(run([]));
    expect(json.hookSpecificOutput.additionalContext).toMatch(/Plan usage \(account default\)/);
  }, 20000); // four session-hook runs: slow when the whole suite runs at once
});

describe('shared worker subscription inventory', () => {
  const limits = (reset: number) => ({
    accountId: 'private-account-identity',
    rateLimitsByLimitId: {
      codex: { primary: { windowDurationMins: 10080, usedPercent: 34, resetsAt: reset }, planType: 'plus' },
    },
  });
  function codexHome(name = 'default') {
    const dir = path.join(home, name === 'default' ? '.codex' : '.codex-' + name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ tokens: { account_id: 'private-account-identity' } }));
    return { dir, name, brand: 'chatgpt' };
  }
  it('coalesces simultaneous reads, preserves a weekly-only plan, and refreshes on reset', async () => {
    const a = codexHome();
    const now = Date.now();
    let calls = 0;
    const deps = { codexLimits: async (_bin: string, dir: string) => {
      expect(dir).toBe(a.dir);
      calls++;
      await new Promise(r => setTimeout(r, 60));
      return limits(Math.floor(now / 1000) + 10);
    } };
    const read = () => usage.accountFigures(a, { env, now, deps });
    const results = await Promise.all([read(), read(), read()]);
    expect(calls).toBe(1);
    for (const f of results) expect(f).toMatchObject({ five_hour: null, weekly: { used: 34 }, source: 'app-server' });
    expect(JSON.stringify(results)).not.toContain('private-account-identity');
    await usage.accountFigures(a, { env, now: now + 12000, deps });
    expect(calls).toBe(2);
    await usage.accountFigures(a, { env, now, deps, fresh: true });
    expect(calls).toBe(3);
    for (const file of readdirSync(cache)) expect(readFileSync(path.join(cache, file), 'utf8')).not.toContain('private-account-identity');
  });
  it('deduplicates aliases and distinguishes an expired offline reading from spare capacity', async () => {
    const now = Date.now();
    const a = codexHome(), b = codexHome('other');
    const deps = { codexLimits: async () => limits(Math.floor(now / 1000) + 10) };
    for (const acct of [a, b]) await usage.accountFigures(acct, { env, deps, now });
    const offline = { ...env, REINSTALL_BRAIN_USAGE_OFFLINE: '1' };
    const rows = await usage.workerSubscriptions({ env: offline, now });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ account: 'default', aliases: ['other'], week: 34, five: null,
      availability: 'available', windows: [{ minutes: 10080, used: 0.34 }] });
    expect(await usage.workerSubscriptions({ env: offline, now: now + 12000 }))
      .toMatchObject([{ week: null, stale: true, availability: 'expired' }]);
  });
  it('rechecks live limits once for a newer sparse Codex event and ignores future events', async () => {
    const a = codexHome(), now = Date.now();
    const dir = path.join(a.dir, 'sessions', '2026', '01', '01');
    mkdirSync(dir, { recursive: true });
    let calls = 0;
    const deps = { codexLimits: async () => {
      calls++;
      return limits(Math.floor(now / 1000) + 300);
    } };
    const read = (offset: number) => usage.accountFigures(a, { env, deps, now: now + offset });
    await read(0);
    writeFileSync(path.join(dir, 'rollout-event.jsonl'), [1, 50000].map(offset => JSON.stringify({
      timestamp: new Date(now + offset).toISOString(),
      payload: { type: 'token_count', rate_limits: { primary: { used_percent: 99 } } },
    })).join('\n'));
    expect(await read(2)).toMatchObject({ source:'app-server', weekly:{ used:34 } });
    await read(3);
    expect(calls).toBe(2);
  });
  it('keeps a rollout labeled stale even if the log is recent and the live lookup failed', async () => {
    const a = codexHome();
    const dir = path.join(a.dir, 'sessions', '2026', '01', '01');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'rollout-sample.jsonl'), JSON.stringify({
      payload: { rate_limits: { primary: { window_minutes: 300, used_percent: 7 } } },
    }));
    const f = await usage.accountFigures(a, { env, deps: { codexLimits: async () => null } });
    expect(f).toMatchObject({ source: 'rollout', stale: true, five_hour: { used: 7 } });
  });
});

it('does not reuse a fresh-looking sample after a rejected dispatch and a failed forced refresh', async () => {
  const a = { brand: 'chatgpt', name: 'default', dir: path.join(home, '.codex') };
  const snapshot = { rateLimits: { primary: { usedPercent: 3, windowDurationMins: 300 } } };
  const deps = { codexLimits: async () => snapshot };
  await usage.accountFigures(a, { env, deps });
  const offline = { ...env, REINSTALL_BRAIN_USAGE_OFFLINE: '1' };
  await usage.accountFigures(a, { env, fresh: true, deps: { codexLimits: async () => null } });
  expect(await usage.accountFigures(a, { env: offline })).toMatchObject({ stale: true, five_hour: { used: 3 } });
  expect(await usage.accountFigures(a, { env, deps })).not.toHaveProperty('stale');
});
