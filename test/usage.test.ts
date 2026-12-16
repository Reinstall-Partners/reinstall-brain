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
// @ts-ignore: plain .mjs worker selector
import { choose } from '../tools/workers.mjs';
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
      { kind: 'weekly_scoped', scope_key: 'cowork', scope: { surface: 'cowork' }, percent: 75, resets_at },
    ];
    const response = { ...body(61), limits };
    const deps = { platform: 'darwin', exec: async () => creds(), fetch: fakeFetch(200, response) };
    await usage.figures(account(), { env, deps });
    const rows = await usage.workerSubscriptions({ env: { ...env, REINSTALL_BRAIN_USAGE_OFFLINE: '1' } });
    expect(rows.find(r => r.provider === 'Claude')).toMatchObject({
      five: 0,
      week: 61,
      fable: 28,
      fableReset: resets_at,
      modelScoped: {
        sonnet: { used: 90, reset: resets_at, label: 'Sonnet' },
        fable: { used: 28, reset: resets_at, label: 'Fable' },
      },
    });
    expect(rows.find(r => r.provider === 'Claude').modelScoped.cowork).toBeUndefined();
    expect(usage.parse({ limits: limits.slice(1, 2) })).toEqual({
      five_hour: null,
      weekly: null,
      model_scoped: { sonnet: { used: 90, resets_at, label: 'Sonnet' } },
    });
    expect(usage.parse({ limits: limits.slice(3, 4) })).toBeNull();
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

describe('Claude usage v2: SDK query lifecycle, stale invalidation, Fable diagnostics, and scoped-only safety', () => {
  function fakeFetchWithHeaders(status: number, json: unknown, headers: Record<string, string> = {}, calls: any[] = [], delayMs = 0) {
    return async (url: string, init: any) => {
      calls.push({ url, init });
      if (delayMs) await new Promise((r, j) => { const t = setTimeout(r, delayMs); init.signal?.addEventListener('abort', () => { clearTimeout(t); j(new Error('aborted')); }); });
      const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
      return {
        status,
        headers: { get: (k: string) => lower[k.toLowerCase()] ?? null },
        json: async () => json,
      } as any;
    };
  }

  function makeSdkFixture(opts: {
    result?: unknown;
    initDelayMs?: number;
    usageDelayMs?: number;
    initError?: Error;
    usageError?: Error;
    omitUsageMethod?: boolean;
  } = {}) {
    const events: string[] = [];
    const calls: any[] = [];
    let closed = 0;
    let returned = 0;
    let promptYielded = 0;
    let promptEnded = false;
    let aborted = false;

    const query = ({ prompt, options }: any) => {
      events.push('query');
      calls.push({ prompt, options });
      options.abortController?.signal?.addEventListener('abort', () => {
        aborted = true;
        events.push('abort');
      }, { once: true });

      // Consume the pending async iterable in the background like the real SDK: must yield nothing and end on abort.
      (async () => {
        try {
          for await (const _msg of prompt) promptYielded++;
        } finally {
          promptEnded = true;
        }
      })();

      const wait = (ms: number) => new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, ms);
        options.abortController?.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          reject(new Error(`aborted ${TOKEN}`));
        }, { once: true });
      });

      const instance: any = {
        async initializationResult() {
          events.push('init:start');
          if (opts.initDelayMs) await wait(opts.initDelayMs);
          if (opts.initError) throw opts.initError;
          events.push('init:done');
          return { ok: true };
        },
        close() {
          closed++;
          events.push('close');
        },
        return() {
          returned++;
          return Promise.resolve({ value: undefined, done: true });
        },
      };
      if (!opts.omitUsageMethod) {
        instance.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async (arg: any) => {
          events.push('usage:start');
          calls.at(-1).usageArg = arg;
          if (opts.usageDelayMs) await wait(opts.usageDelayMs);
          if (opts.usageError) throw opts.usageError;
          events.push('usage:done');
          return opts.result;
        };
      }
      return instance;
    };

    return {
      sdk: { query },
      state: () => ({ events, calls, closed, returned, promptYielded, promptEnded, aborted }),
    };
  }

  it('discovers dynamic model-scoped windows, keeps surface scopes out, and never lets scoped-only results authorize dispatch', async () => {
    const resets = new Date(Date.now() + 20 * HOUR).toISOString();
    const epochSec = Math.floor((Date.now() + 10 * HOUR) / 1000);
    const parsed = usage.parse({
      success: {
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 14, resets_at: epochSec },
          seven_day: { utilization: 52, resets_at: resets },
          model_scoped: [
            { scope_key: 'fable', percent_precise: 18.6, resets_at: resets, display_name: 'Fable' },
            { model: { display_name: 'Opus 4.5' }, utilization: 11, resets_at: resets },
            { scope_key: 'fable_web', surface: 'web', utilization: 50, resets_at: resets },
          ],
        },
      },
    });
    expect(parsed).toMatchObject({
      five_hour: { used: 14, resets_at: new Date(epochSec * 1000).toISOString() },
      weekly: { used: 52, resets_at: resets },
      fable: { used: 19, resets_at: resets },
      model_scoped: {
        fable: { used: 19, resets_at: resets, label: 'Fable' },
        opus_4_5: { used: 11, resets_at: resets, label: 'Opus 4.5' },
      },
    });
    expect(parsed.model_scoped.fable_web).toBeUndefined();
    expect(usage.parse({ success: { rate_limits_available: false, rate_limits: body(10, 5) } })).toBeNull();

    // Scoped-only result (fable only, no five_hour/weekly) must stay stale/unknown and fail closed in routing and room lookups.
    const otherDir = path.join(home, '.claude-scoped');
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(path.join(otherDir, 'settings.json'), '{}');
    const scopedAcct = account(otherDir, { configEnv: otherDir, current: false });
    const scopedFig = await usage.figures(scopedAcct, {
      env,
      deps: {
        platform: 'darwin',
        exec: async () => creds(),
        fetch: fakeFetch(200, { seven_day_fable: { utilization: 5, resets_at: resets } }),
      },
    });
    expect(scopedFig).toMatchObject({
      five_hour: null,
      weekly: null,
      fable: { used: 5, resets_at: resets },
      diagnostic: { code: 'partial', detail: 'scoped_only', missing: ['account_wide'] },
    });

    const offline = { ...env, REINSTALL_BRAIN_USAGE_OFFLINE: '1' };
    expect(await usage.roomElsewhere(account(), 90, { env: offline, others: [scopedAcct] })).toBeNull();
    expect(await usage.roomFor('claude', { env: offline })).toBeNull();

    const rows = await usage.workerSubscriptions({ env: offline });
    const scopedRow = rows.find(r => r.provider === 'Claude' && r.account === 'scoped');
    expect(scopedRow).toMatchObject({
      five: null,
      week: null,
      fable: 5,
      stale: true,
      availability: 'unknown',
    });

    const prevConfig = process.env.REINSTALL_BRAIN_CONFIG_DIR;
    process.env.REINSTALL_BRAIN_CONFIG_DIR = env.REINSTALL_BRAIN_CONFIG_DIR;
    try {
      const choice = choose({
        host: 'standalone',
        lead: 'codex',
        work: 'strategy',
        policy: { models: { fable: { work: ['strategy'], tier: 'best', ceiling: 60 } } },
        catalog: [{ provider: 'claude', model: 'claude-fable-5-2', account: 'scoped', efforts: ['medium'] }],
      }, [scopedRow]);
      expect(choice.adapter).toBe('blocked');
      expect(choice.reason).toContain('no remaining capacity');
      expect(choose({host:'standalone',lead:'codex',catalog:[
        {provider:'claude',model:'sample',account:'scoped',efforts:['medium']}
      ]}, [scopedRow]).adapter).toBe('blocked');
    } finally {
      if (prevConfig === undefined) delete process.env.REINSTALL_BRAIN_CONFIG_DIR;
      else process.env.REINSTALL_BRAIN_CONFIG_DIR = prevConfig;
    }
  });

  it('refreshes online when a model-scoped window resets and nulls expired scoped usage offline', async () => {
    const now = Date.now();
    const soon = new Date(now + 10_000).toISOString();
    const later = new Date(now + 40 * HOUR).toISOString();
    const calls: any[] = [];
    const deps = {
      platform: 'darwin',
      exec: async () => creds(now + 2 * HOUR),
      fetch: fakeFetch(200, {
        five_hour: { utilization: 10, resets_at: later },
        seven_day: { utilization: 30, resets_at: later },
        seven_day_fable: { utilization: 40, resets_at: soon },
      }, calls),
    };
    await usage.figures(account(), { env, now, deps });
    expect(calls).toHaveLength(1);
    const rows = await usage.workerSubscriptions({ env: { ...env, REINSTALL_BRAIN_USAGE_OFFLINE: '1' }, now: now + 15_000 });
    expect(rows.find(r => r.provider === 'Claude')).toMatchObject({
      five: 10,
      week: 30,
      fable: null,
      fableReset: soon,
      availability: 'available',
      modelScoped: { fable: { used: null, reset: soon } },
    });
    await usage.figures(account(), { env, now: now + 15_000, deps });
    expect(calls).toHaveLength(2);
  });

  it('retains stale invalidation after a failed Claude forced refresh on subsequent offline and normal reads', async () => {
    const calls: any[] = [];
    const okDeps = { platform: 'darwin', exec: async () => creds(), fetch: fakeFetch(200, body(25, 4), calls) };
    const first = await usage.figures(account(), { env, deps: okDeps });
    expect(first).toMatchObject({ weekly: { used: 25 }, five_hour: { used: 4 } });
    expect(first.stale).toBeUndefined();
    expect(calls).toHaveLength(1);

    // Forced refresh fails (429): cache must remain marked stale on disk.
    const failed = await usage.figures(account(), {
      env,
      fresh: true,
      staleMs: 300_000,
      deps: { platform: 'darwin', exec: async () => creds(), fetch: fakeFetchWithHeaders(429, {}, { 'Retry-After': '30' }) },
    });
    expect(failed).toMatchObject({
      weekly: { used: 25 },
      stale: true,
      diagnostic: { code: 'rate_limit', detail: 'http_429', retryAfterMs: 30_000, stale: true },
    });
    expect(usage.readCache(account(), env)).toMatchObject({ stale: true, weekly: { used: 25 } });

    // Subsequent offline reads never see the invalidated cache as fresh.
    const offline = { ...env, REINSTALL_BRAIN_USAGE_OFFLINE: '1' };
    expect(await usage.figures(account(), { env: offline })).toBeNull();
    expect(await usage.figures(account(), { env: offline, staleMs: 300_000 })).toMatchObject({ stale: true, weekly: { used: 25 } });
    const offlineRows = await usage.workerSubscriptions({ env: offline });
    expect(offlineRows.find(r => r.provider === 'Claude')).toMatchObject({ stale: true, availability: 'stale', week: 25 });

    // Subsequent normal (non-fresh) online read must re-probe rather than serving the invalidated cache.
    const recovered = await usage.figures(account(), { env, deps: okDeps });
    expect(calls).toHaveLength(2);
    expect(recovered).toMatchObject({ weekly: { used: 25 }, five_hour: { used: 4 } });
    expect(recovered.stale).toBeUndefined();
  });

  it('retries a partial cached OAuth sample for pinned Fable without mixing snapshots', async () => {
    const resets_at = new Date(Date.now() + HOUR).toISOString();
    const fixture = makeSdkFixture({result:{success:{rate_limits_available:true,rate_limits:{
      seven_day:{utilization:64,resets_at}, model_scoped:{fable:{utilization:25,resets_at}}
    }}}});
    const deps = {platform:'darwin',exec:async()=>creds(),fetch:fakeFetch(200,body(30,5)),claudeSdk:fixture.sdk};
    await usage.figures(account(), {env,deps});
    expect(fixture.state().calls).toHaveLength(0);
    const result = await usage.figures(account(), {env,deps,requireFable:true});
    expect(result).toMatchObject({weekly:{used:64},five_hour:null,fable:{used:25},source:'claude-agent-sdk'});
  });

  it('does not mask missing Fable on account-wide-only OAuth responses and keeps all diagnostics secret-safe', async () => {
    const diags: any[] = [];
    const onDiagnostic = (d: any) => diags.push(d);

    // Account-wide-only OAuth response reports partial/oauth_missing_fable rather than masking missing Fable as ok.
    const acctOnly = await usage.figures(account(), {
      env,
      fresh: true,
      onDiagnostic,
      deps: { platform: 'darwin', exec: async () => creds(), fetch: fakeFetch(200, body(30, 5)) },
    });
    expect(acctOnly).toMatchObject({
      source: 'oauth',
      five_hour: { used: 5 },
      weekly: { used: 30 },
      diagnostic: { code: 'partial', detail: 'oauth_missing_fable', missing: ['fable'], source: 'oauth', stale: false },
    });
    expect(usage.claudeDiagnostic(account(), env)).toMatchObject({ code: 'partial', detail: 'oauth_missing_fable', missing: ['fable'] });

    // OAuth response with Fable reports ok/oauth_ok.
    const resets = new Date(Date.now() + 12 * HOUR).toISOString();
    const withFable = await usage.figures(account(), {
      env,
      fresh: true,
      onDiagnostic,
      deps: {
        platform: 'darwin',
        exec: async () => creds(),
        fetch: fakeFetch(200, { ...body(30, 5), seven_day_fable: { utilization: 12, resets_at: resets } }),
      },
    });
    expect(withFable.diagnostic).toMatchObject({ code: 'ok', detail: 'oauth_ok', source: 'oauth', stale: false });

    // Auth / missing / rate_limit / timeout diagnostics never leak tokens.
    expect(await usage.figures(account(), {
      env,
      fresh: true,
      onDiagnostic,
      deps: { platform: 'darwin', exec: async () => creds(), fetch: fakeFetchWithHeaders(401, { error: TOKEN }) },
    })).toMatchObject({ unauthenticated: true, diagnostic: { code: 'auth', detail: 'http_401', status: 401, stale: true } });

    const uncached = account(path.join(home, '.claude-empty'), { configEnv: path.join(home, '.claude-empty'), current: false });
    expect(await usage.figures(uncached, {
      env,
      fresh: true,
      onDiagnostic,
      deps: { platform: 'darwin', exec: async () => creds(), fetch: fakeFetchWithHeaders(403, { error: TOKEN }) },
    })).toBeNull();
    expect(diags.at(-1)).toMatchObject({ code: 'auth', detail: 'http_403', status: 403, stale: false });

    expect(JSON.stringify(diags)).not.toContain(TOKEN);
    for (const file of readdirSync(cache)) {
      expect(readFileSync(path.join(cache, file), 'utf8')).not.toContain(TOKEN);
    }
  });

  it('runs the Claude Agent SDK query lifecycle with isolated env, disabled settings/hooks/tools/MCP, no sends, and cleanup', async () => {
    const resets = new Date(Date.now() + 12 * HOUR).toISOString();
    const fixture = makeSdkFixture({
      result: {
        success: {
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: 18, resets_at: resets },
            seven_day: { utilization: 44, resets_at: resets },
            model_scoped: {
              fable: { utilization: 21, resets_at: resets, display_name: 'Fable' },
              sonnet: { utilization: 39, resets_at: resets, display_name: 'Sonnet' },
            },
          },
        },
      },
    });

    const workDir = path.join(home, '.claude-work');
    mkdirSync(workDir, { recursive: true });
    const workAcct = account(workDir, { configEnv: workDir, current: false });
    const noisyEnv = {
      ...env,
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
      ANTHROPIC_API_KEY: 'sk-ant-unrelated-secret',
      OPENAI_API_KEY: 'sk-openai-unrelated-secret',
      AWS_SECRET_ACCESS_KEY: 'aws-unrelated-secret',
    };

    const res = await usage.figures(workAcct, {
      env: noisyEnv,
      fresh: true,
      deps: {
        platform: 'darwin',
        exec: async () => creds(),
        fetch: fakeFetchWithHeaders(429, {}),
        claudeSdk: fixture.sdk,
      },
    });

    const st = fixture.state();
    expect(st.events).toEqual(['query', 'init:start', 'init:done', 'usage:start', 'usage:done', 'abort', 'close']);
    expect(st.calls).toHaveLength(1);
    expect(st.calls[0].usageArg).toEqual({ skipBehaviors: true });
    expect(st.calls[0].options).toMatchObject({
      settingSources: [],
      tools: [],
      mcpServers: {},
      strictMcpConfig: true,
      hooks: {},
      plugins: [],
      persistSession: false,
      permissionMode: 'dontAsk',
    });
    expect(st.calls[0].options.env.CLAUDE_CONFIG_DIR).toBe(workDir);
    expect(st.calls[0].options.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(st.calls[0].options.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(st.calls[0].options.env.OPENAI_API_KEY).toBeUndefined();
    expect(st.calls[0].options.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(st.promptYielded).toBe(0);
    expect(st.aborted).toBe(true);
    expect(st.closed).toBe(1);
    await new Promise(r => setTimeout(r, 10));
    expect(st.promptEnded).toBe(true);

    expect(res).toMatchObject({
      account: 'work',
      source: 'claude-agent-sdk',
      five_hour: { used: 18 },
      weekly: { used: 44 },
      fable: { used: 21, resets_at: resets },
      model_scoped: {
        fable: { used: 21, resets_at: resets, label: 'Fable' },
        sonnet: { used: 39, resets_at: resets, label: 'Sonnet' },
      },
      diagnostic: {
        code: 'ok',
        detail: 'sdk_fallback_ok',
        source: 'claude-agent-sdk',
        fallback: { attempted: true, available: true, code: 'ok', primaryCode: 'rate_limit', primaryDetail: 'http_429' },
      },
    });
  });

  it('handles wrapped SDK unavailable, ignores module-level usage fns, and enforces strict timeout + cleanup including slow module load', async () => {
    const diags: any[] = [];
    const onDiagnostic = (d: any) => diags.push(d);

    // 1. Wrapped unavailable: rate_limits_available === false still cleans up and yields no figures.
    const unavailable = makeSdkFixture({
      result: { success: { rate_limits_available: false, rate_limits: body(10, 5) } },
    });
    expect(await usage.figures(account(), {
      env,
      fresh: true,
      onDiagnostic,
      deps: { platform: 'darwin', exec: async () => creds(), fetch: fakeFetchWithHeaders(503, {}), claudeSdk: unavailable.sdk },
    })).toBeNull();
    expect(unavailable.state().aborted).toBe(true);
    expect(unavailable.state().closed).toBe(1);
    expect(diags.at(-1).fallback).toMatchObject({ attempted: true, available: true, code: 'missing', detail: 'sdk_rate_limits_unavailable' });

    // 2. Module-level usage fn without query() is ignored (no module-level usage fn support).
    let moduleFnCalled = 0;
    expect(await usage.figures(account(), {
      env,
      fresh: true,
      onDiagnostic,
      deps: {
        platform: 'darwin',
        exec: async () => creds(),
        fetch: fakeFetchWithHeaders(503, {}),
        claudeSdk: { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => { moduleFnCalled++; return {}; } },
      },
    })).toBeNull();
    expect(moduleFnCalled).toBe(0);
    expect(diags.at(-1).fallback).toMatchObject({ attempted: false, available: false, detail: 'sdk_unavailable' });

    // 3. Strict timeout includes slow module loading; late load never starts a query.
    let lateQueryCalled = 0;
    const t0 = Date.now();
    expect(await usage.figures(account(), {
      env,
      fresh: true,
      budgetMs: 80,
      onDiagnostic,
      deps: {
        platform: 'darwin',
        exec: async () => null,
        fetch: fakeFetch(200, body(1)),
        loadClaudeSdk: () => new Promise(resolve => setTimeout(() => resolve({
          query: () => { lateQueryCalled++; return {}; },
        }), 200)),
      },
    })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(600);
    expect(diags.at(-1).fallback).toMatchObject({ attempted: true, code: 'timeout', detail: 'sdk_timeout' });
    await new Promise(r => setTimeout(r, 220));
    expect(lateQueryCalled).toBe(0);

    // 4. Timeout during initializationResult() aborts and closes the query instance.
    const slowInit = makeSdkFixture({ initDelayMs: 2000 });
    const t1 = Date.now();
    expect(await usage.figures(account(), {
      env,
      fresh: true,
      budgetMs: 90,
      onDiagnostic,
      deps: { platform: 'darwin', exec: async () => null, fetch: fakeFetch(200, body(1)), claudeSdk: slowInit.sdk },
    })).toBeNull();
    expect(Date.now() - t1).toBeLessThan(600);
    expect(slowInit.state().aborted).toBe(true);
    expect(slowInit.state().closed).toBe(1);
    expect(diags.at(-1).fallback).toMatchObject({ attempted: true, available: true, code: 'timeout', detail: 'sdk_timeout' });

    // 5. Error during usage call aborts, closes, and never leaks secrets.
    const failing = makeSdkFixture({ usageError: new Error(`unauthorized bearer ${TOKEN}`) });
    expect(await usage.figures(account(), {
      env,
      fresh: true,
      onDiagnostic,
      deps: { platform: 'darwin', exec: async () => null, fetch: fakeFetch(200, body(1)), claudeSdk: failing.sdk },
    })).toBeNull();
    expect(failing.state().aborted).toBe(true);
    expect(failing.state().closed).toBe(1);
    expect(diags.at(-1).fallback).toMatchObject({ attempted: true, available: true, code: 'auth', detail: 'sdk_auth' });
    expect(JSON.stringify(diags)).not.toContain(TOKEN);

    // 6. Disable flag skips SDK entirely.
    const disabled = makeSdkFixture({ result: { success: { rate_limits_available: true, rate_limits: body(10, 5) } } });
    expect(await usage.figures(account(), {
      env: { ...env, REINSTALL_BRAIN_USAGE_CLAUDE_SDK: '0' },
      fresh: true,
      onDiagnostic,
      deps: { platform: 'darwin', exec: async () => null, fetch: fakeFetch(200, body(1)), claudeSdk: disabled.sdk },
    })).toBeNull();
    expect(disabled.state().calls).toHaveLength(0);
    expect(diags.at(-1).fallback).toMatchObject({ attempted: false, available: false, detail: 'sdk_disabled' });
  });
});
