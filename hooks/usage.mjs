#!/usr/bin/env node
// Plan usage: how much of the signed-in Claude account's 5-hour and weekly limits is used, and when each
// window resets. One module for the session hook's line (session-start.mjs), the reminder before a
// subagent spawn (usage-reminder.mjs) and the `tools/usage` command the skills read at wave boundaries.
//
// Where the figures come from: the endpoint behind Claude Code's /usage (GET /api/oauth/usage on
// api.anthropic.com), asked with the account's own sign-in, with an optional bounded fallback to
// @anthropic-ai/claude-agent-sdk's query() + usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET
// when installed. Everything here fails silent and secret-safe: no sign-in, no network, a rate limit,
// a changed answer, or a slow answer never throws or leaks credentials.
//
// The account is the Claude config folder the session runs under: $CLAUDE_CONFIG_DIR, else ~/.claude.
// Its sign-in is where Claude Code keeps it:
//   - macOS: the login Keychain, service "Claude Code-credentials", plus "-<first 8 hex of sha256(the
//     CLAUDE_CONFIG_DIR value)>" when that variable is set; account $USER.
//   - elsewhere: <config folder>/.credentials.json.
// The token is read into memory, sent only to https://api.anthropic.com, and never printed, logged, cached
// or put in a message. A token past its expiry is left alone (Claude Code refreshes it when it next runs);
// that read gives no figure.
//
// Only the figures are cached, per account, for about a minute: <config>/usage/<account>-<hash>.json, where
// <config> is $REINSTALL_BRAIN_CONFIG_DIR or ~/.config/reinstall-brain ($REINSTALL_BRAIN_USAGE_DIR names the
// folder itself).
//
// Other accounts (when the current one is past the threshold, which one has room): the folders listed in
// <config>/usage.json as { "accounts": [{ "name": "work", "dir": "~/.claude-work" }] }, else sub-switcher's
// accounts (tools/sub-switcher/core.mjs: its registry plus ~/.claude and every ~/.claude-<name> folder).
//
// Codex: account/rateLimits/read per CODEX_HOME, with dated rollouts as a stale fallback.
// Antigravity (Gemini) exposes quota via `agy usage --json` (5-hour and weekly remaining fractions per model
// group). Cached for a minute at <config>/usage/antigravity.json; fails silent when `agy` is absent or signed out.
//
// The threshold: $REINSTALL_BRAIN_USAGE_THRESHOLD, else "threshold" in <config>/usage.json, else 90 (percent).
// $REINSTALL_BRAIN_USAGE_OFFLINE=1 reads the cache only: no sign-in, no network (the tests set it).
//
//   node usage.mjs            one line for the current account (nothing when there is no figure)
//   node usage.mjs --json     the figures as JSON ({} when there are none)
//   node usage.mjs --all      one line per account found
//   node usage.mjs --fresh    skip the cache
//
// Node standard library only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { codexLimits, parseCodexLimits, poolKey } from './codex-limits.mjs';
import * as subs from '../tools/sub-switcher/core.mjs';

export const DEFAULT_THRESHOLD = 90;
export const FRESH_MS = 60_000;
const HOST = 'https://api.anthropic.com';
const ENDPOINT = `${HOST}/api/oauth/usage`;

// ---- settings and accounts ----

function configDir(env) {
  return env.REINSTALL_BRAIN_CONFIG_DIR || path.join(os.homedir(), '.config', 'reinstall-brain');
}
export function cacheDir(env = process.env) {
  return env.REINSTALL_BRAIN_USAGE_DIR || path.join(configDir(env), 'usage');
}
function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}
export function settings(env = process.env) {
  const file = readJson(path.join(configDir(env), 'usage.json')) || {};
  const n = Number(env.REINSTALL_BRAIN_USAGE_THRESHOLD ?? file.threshold);
  return {
    threshold: Number.isFinite(n) && n > 0 && n <= 100 ? n : DEFAULT_THRESHOLD,
    accounts: Array.isArray(file.accounts) ? file.accounts.filter((a) => a && typeof a.dir === 'string') : null,
  };
}
const tilde = (p) => (p.startsWith('~/') || p === '~' ? path.join(os.homedir(), p.slice(1)) : p);
const DEFAULT_DIR = () => path.join(os.homedir(), '.claude');
function same(a, b) {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}
export function accountName(dir) {
  const base = path.basename(dir.replace(/[\\/]+$/, ''));
  if (same(dir, DEFAULT_DIR()) || base === '.claude') return 'default';
  return base.startsWith('.claude-') ? base.slice('.claude-'.length) : base;
}

/**
 * An account: the config folder, its name, and the value of CLAUDE_CONFIG_DIR Claude Code runs it under
 * (null for the default folder run without the variable), which names its Keychain item.
 */
export function currentAccount(env = process.env) {
  const secure = env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  const raw = env.CLAUDE_CONFIG_DIR || '';
  const dir = raw || DEFAULT_DIR();
  return { dir, name: accountName(dir), configEnv: secure !== undefined ? secure || null : raw || null, current: true };
}
export function otherAccounts(env = process.env, current = currentAccount(env)) {
  const listed = settings(env).accounts;
  let found;
  if (listed) {
    found = listed.map((a) => {
      const dir = tilde(a.dir);
      return { dir, name: a.name || accountName(dir), configEnv: same(dir, DEFAULT_DIR()) && !a.env ? null : dir };
    });
  } else {
    found = subs.accounts(env).filter((a) => a.brand === 'claude').map((a) => ({ dir: a.dir, name: a.name, configEnv: a.name === 'default' ? null : a.dir }));
  }
  return found.filter((a) => !same(a.dir, current.dir)).slice(0, 8);
}

/** The Keychain service Claude Code keeps an account's sign-in under (macOS). */
export function keychainService(configEnv) {
  if (!configEnv) return 'Claude Code-credentials';
  return `Claude Code-credentials-${crypto.createHash('sha256').update(configEnv.normalize('NFC')).digest('hex').slice(0, 8)}`;
}
function keychainUser(env) {
  let u = env.USER;
  try {
    u ||= os.userInfo().username;
  } catch {}
  return u && /^[a-zA-Z0-9._-]+$/.test(u) ? u : 'claude-code-user';
}
export function cacheFile(account, env = process.env) {
  const h = crypto.createHash('sha256').update(path.resolve(account.dir)).digest('hex').slice(0, 10);
  return path.join(cacheDir(env), `${account.name.replace(/[^A-Za-z0-9._-]/g, '_')}-${h}.json`);
}

// ---- the sign-in (in memory only) ----

function run(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => resolve(err ? null : stdout));
    } catch {
      resolve(null);
    }
  });
}
function tokenStateFrom(text, now) {
  try {
    const o = JSON.parse(text)?.claudeAiOauth;
    if (!o || typeof o.accessToken !== 'string' || !o.accessToken) return { token: null, reason: 'missing_token' };
    if (typeof o.expiresAt === 'number' && o.expiresAt < now + 30_000) return { token: null, reason: 'expired_token' }; // expired: Claude Code refreshes it, not us
    return { token: o.accessToken, reason: 'ok' };
  } catch {
    return { token: null, reason: 'invalid_credentials' };
  }
}
async function readTokenState(account, deps = {}) {
  const env = deps.env || process.env;
  const now = deps.now ?? Date.now();
  if (account.current && env.CLAUDE_CODE_OAUTH_TOKEN) return { token: env.CLAUDE_CODE_OAUTH_TOKEN, reason: 'ok' };
  const platform = deps.platform || process.platform;
  let lastReason = 'missing_token';
  if (platform === 'darwin') {
    const exec = deps.exec || run;
    const out = await exec('security', ['find-generic-password', '-a', keychainUser(env), '-w', '-s', keychainService(account.configEnv)], Math.min(deps.timeoutMs ?? 2500, 2500));
    if (out) {
      const st = tokenStateFrom(out.trim(), now);
      if (st.token) return st;
      lastReason = st.reason;
    }
  }
  try {
    const st = tokenStateFrom(fs.readFileSync(path.join(account.dir, '.credentials.json'), 'utf8'), now);
    if (st.token) return st;
    if (st.reason !== 'missing_token') lastReason = st.reason;
  } catch {}
  return { token: null, reason: lastReason };
}
/** The account's access token, or null. `deps.exec` and `deps.platform` are for tests. */
export async function readToken(account, deps = {}) {
  return (await readTokenState(account, deps)).token;
}

// ---- the figures ----

const pct = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(100, Math.round(v))) : null);
const iso = (v) => {
  if (typeof v === 'string' && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString();
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  return null;
};
function window(w) {
  if (!w || typeof w !== 'object') return null;
  const used = pct(w.utilization ?? w.used_percentage ?? w.percent_precise ?? w.percent ?? w.used);
  return used === null ? null : { used, resets_at: iso(w.resets_at ?? w.reset_at ?? w.resetsAt) };
}
const SURFACE_SCOPE_KEYS = new Set(['oauth_apps', 'cowork', 'web', 'desktop', 'mobile', 'api', 'cli']);
function normalizeScopeKey(raw) {
  if (typeof raw !== 'string') return null;
  const slug = raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return slug && !SURFACE_SCOPE_KEYS.has(slug) ? slug : null;
}
const scopeLabel = (raw) => (typeof raw === 'string' && raw.trim() ? raw.trim() : null);
function addScoped(target, key, w, label) {
  if (!key || !w) return;
  const nextLabel = label || target[key]?.label || null;
  target[key] = { used: w.used, resets_at: w.resets_at, ...(nextLabel && { label: nextLabel }) };
}
function parseModelScoped(root, limits) {
  const scoped = {};
  for (const [k, v] of Object.entries(root)) {
    if (!k.startsWith('seven_day_') || !v || typeof v !== 'object') continue;
    addScoped(scoped, normalizeScopeKey(k.slice('seven_day_'.length)), window(v), scopeLabel(v.display_name ?? v.label));
  }
  for (const l of limits) {
    if (!l || l.kind !== 'weekly_scoped' || l.scope?.surface) continue;
    const model = l.scope?.model;
    const key = normalizeScopeKey(l.scope_key ?? model?.key ?? model?.id ?? model?.display_name);
    addScoped(scoped, key, window({ utilization: l.percent_precise ?? l.percent, resets_at: l.resets_at }), scopeLabel(model?.display_name ?? l.display_name));
  }
  const ms = root.model_scoped;
  if (Array.isArray(ms)) {
    for (const item of ms) {
      if (!item || typeof item !== 'object' || item.surface || item.scope?.surface) continue;
      const model = typeof item.model === 'object' ? item.model : item.scope?.model;
      const key = normalizeScopeKey(item.scope_key ?? item.key ?? item.model_key ??
        (typeof item.model === 'string' ? item.model : model?.key ?? model?.id ?? model?.display_name) ?? item.display_name);
      addScoped(scoped, key, window(item), scopeLabel(model?.display_name ?? item.display_name ?? item.label));
    }
  } else if (ms && typeof ms === 'object') {
    for (const [rawKey, item] of Object.entries(ms)) {
      if (!item || typeof item !== 'object' || item.surface || item.scope?.surface) continue;
      addScoped(scoped, normalizeScopeKey(rawKey), window(item), scopeLabel(item.scope?.model?.display_name ?? item.display_name ?? item.label));
    }
  }
  return scoped;
}
// Parse each window independently. Scoped allowances never replace account-wide limits.
export function parse(body) {
  if (!body || typeof body !== 'object') return null;
  let source = body;
  if (source.success && typeof source.success === 'object') {
    if (source.success.rate_limits_available === false) return null;
    source = source.success.rate_limits && typeof source.success.rate_limits === 'object'
      ? source.success.rate_limits
      : source.success;
  }
  if (source.rate_limits_available === false) return null;
  const root = source.rate_limits && typeof source.rate_limits === 'object'
    ? source.rate_limits
    : (source.usage?.rate_limits && typeof source.usage.rate_limits === 'object' ? source.usage.rate_limits : source);
  const limits = Array.isArray(root.limits) ? root.limits : (Array.isArray(source.limits) ? source.limits : []);
  const reading = l => l && window({ utilization: l.percent_precise ?? l.percent, resets_at: l.resets_at });
  const five_hour = window(root.five_hour) ?? window(root.session) ?? reading(limits.find(l => l?.kind === 'session')) ?? null;
  const weekly = window(root.seven_day) ?? window(root.weekly) ?? window(root.weekly_all) ?? reading(limits.find(l => l?.kind === 'weekly_all')) ?? null;
  const scoped = parseModelScoped(root, limits);
  const hasScoped = Object.keys(scoped).length > 0;
  const fable = scoped.fable ? { used: scoped.fable.used, resets_at: scoped.fable.resets_at } : null;
  if (!five_hour && !weekly && !fable && !hasScoped) return null;
  return { five_hour, weekly, ...(fable && { fable }), ...(hasScoped && { model_scoped: scoped }) };
}

function parseRetryAfterMs(header, now = Date.now()) {
  if (!header || typeof header !== 'string') return null;
  const trimmed = header.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.max(0, Math.round(Number(trimmed) * 1000));
  const at = Date.parse(trimmed);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

async function ask(token, deps) {
  const fetcher = deps.fetch || globalThis.fetch;
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), deps.timeoutMs ?? 4000);
  try {
    const r = await fetcher(ENDPOINT, {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'reinstall-brain-usage', Accept: 'application/json' },
      redirect: 'error',
      signal: ac.signal,
    });
    if (r.status === 401 || r.status === 403) {
      return { failed: true, noToken: r.status === 401, code: 'auth', detail: `http_${r.status}`, status: r.status };
    }
    if (r.status === 429) {
      const retryAfterMs = parseRetryAfterMs(r.headers?.get?.('retry-after'));
      return { failed: true, code: 'rate_limit', detail: 'http_429', status: 429, ...(retryAfterMs !== null && { retryAfterMs }) };
    }
    if (r.status !== 200) {
      return { failed: true, code: 'error', detail: r.status >= 500 ? 'http_5xx' : 'http_error', status: r.status }; // a refusal or outage is not "no figure": keep what we had
    }
    const figures = parse(await r.json());
    return figures ? { figures, source: 'oauth', code: 'ok', detail: 'oauth_ok' } : { none: true, code: 'missing', detail: 'empty_response' };
  } catch {
    return ac.signal.aborted
      ? { timeout: true, code: 'timeout', detail: 'oauth_timeout' }
      : { failed: true, code: 'error', detail: 'network_error' };
  } finally {
    clearTimeout(t);
  }
}

// ---- optional bounded Claude Agent SDK fallback ----

const SDK_MAX_BUDGET_MS = 2500;
const SAFE_SDK_ENV_KEYS = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
  'SYSTEMROOT', 'COMSPEC', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
];
let cachedDefaultSdkQuery;

function isolatedClaudeEnv(account, env) {
  const next = {};
  for (const key of SAFE_SDK_ENV_KEYS) {
    if (env[key] !== undefined) next[key] = env[key];
  }
  const defaultDir = path.join(env.HOME || os.homedir(), '.claude');
  if (account.configEnv) {
    next.CLAUDE_CONFIG_DIR = account.configEnv;
  } else if (account.dir && !same(account.dir, defaultDir) && !same(account.dir, DEFAULT_DIR())) {
    next.CLAUDE_CONFIG_DIR = account.dir;
  }
  if (account.current) {
    if (env.CLAUDE_CODE_OAUTH_TOKEN) next.CLAUDE_CODE_OAUTH_TOKEN = env.CLAUDE_CODE_OAUTH_TOKEN;
    if (env.CLAUDE_SECURESTORAGE_CONFIG_DIR !== undefined) next.CLAUDE_SECURESTORAGE_CONFIG_DIR = env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  }
  return next;
}

function pendingPrompt(signal) {
  return {
    [Symbol.asyncIterator]() {
      let onAbort = null;
      return {
        next() {
          if (signal.aborted) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => {
            onAbort = () => {
              onAbort = null;
              resolve({ value: undefined, done: true });
            };
            signal.addEventListener('abort', onAbort, { once: true });
          });
        },
        return() {
          if (onAbort) {
            signal.removeEventListener('abort', onAbort);
            onAbort = null;
          }
          return Promise.resolve({ value: undefined, done: true });
        },
      };
    },
  };
}

function sdkOptions(account, env, abortController) {
  return {
    env: isolatedClaudeEnv(account, env),
    abortController,
    cwd: os.tmpdir(),
    settingSources: [],
    tools: [],
    mcpServers: {},
    strictMcpConfig: true,
    hooks: {},
    plugins: [],
    persistSession: false,
    permissionMode: 'dontAsk',
  };
}

async function loadClaudeSdkQuery(deps = {}) {
  if (deps.claudeSdk) {
    return typeof deps.claudeSdk.query === 'function' ? deps.claudeSdk.query : null;
  }
  if (typeof deps.loadClaudeSdk === 'function') {
    const mod = await deps.loadClaudeSdk();
    const fn = mod?.query ?? mod?.default?.query;
    return typeof fn === 'function' ? fn : null;
  }
  // Never import the real external SDK during unit tests or when mocked fetch/exec is injected.
  if (deps.fetch || deps.exec || process.env.VITEST) return null;
  if (cachedDefaultSdkQuery !== undefined) return cachedDefaultSdkQuery;
  try {
    const mod = await import('@anthropic-ai/claude-agent-sdk');
    const fn = mod?.query ?? mod?.default?.query;
    cachedDefaultSdkQuery = typeof fn === 'function' ? fn : null;
  } catch {
    cachedDefaultSdkQuery = null;
  }
  return cachedDefaultSdkQuery;
}

function classifySdkError(err) {
  const status = typeof err?.status === 'number' ? err.status
    : typeof err?.statusCode === 'number' ? err.statusCode
    : null;
  if (status === 401 || status === 403) return { noToken: status === 401, code: 'auth', detail: `http_${status}`, status };
  if (status === 429) return { code: 'rate_limit', detail: 'sdk_rate_limit', status };
  const rawCode = typeof err?.code === 'string' ? err.code.toLowerCase() : '';
  const rawName = typeof err?.name === 'string' ? err.name.toLowerCase() : '';
  const msg = typeof err?.message === 'string' ? err.message.toLowerCase() : '';
  if (rawName === 'aborterror' || rawCode === 'abort_err' || rawCode === 'etimedout' || /\b(timeout|timed out|aborted)\b/.test(msg)) {
    return { timeout: true, code: 'timeout', detail: 'sdk_timeout' };
  }
  if (/\b(429|rate[_ -]?limit|too many requests)\b/.test(msg) || rawCode.includes('rate_limit')) {
    return { code: 'rate_limit', detail: 'sdk_rate_limit' };
  }
  if (/\b(401|403|unauth(?:orized|enticated)?|not logged in|expired token|invalid token|credentials)\b/.test(msg) || rawCode.includes('auth')) {
    return { noToken: true, code: 'auth', detail: 'sdk_auth' };
  }
  return { code: 'error', detail: 'sdk_error', ...(Number.isInteger(status) ? { status } : {}) };
}

async function askClaudeSdk(account, env, deps, budgetMs) {
  if (env.REINSTALL_BRAIN_USAGE_CLAUDE_SDK === '0') {
    return { attempted: false, available: false, code: 'missing', detail: 'sdk_disabled' };
  }
  const remaining = Math.min(Math.max(0, Math.floor(budgetMs)), deps?.sdkBudgetMs ?? SDK_MAX_BUDGET_MS);
  if (remaining < 20) {
    return { attempted: false, available: false, code: 'timeout', detail: 'budget_exhausted' };
  }
  const ac = new AbortController();
  let timedOut = false;
  let sdkLoaded = false;
  let activeQuery = null;
  let timer;
  const cleanup = () => {
    try { ac.abort(); } catch {}
    const q = activeQuery;
    activeQuery = null;
    if (q) {
      try {
        const closed = q.close?.();
        if (closed && typeof closed.catch === 'function') closed.catch(() => {});
      } catch {}
      try {
        const returned = q.return?.();
        if (returned && typeof returned.catch === 'function') returned.catch(() => {});
      } catch {}
    }
  };
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      cleanup();
      resolve({ attempted: true, available: sdkLoaded, timeout: true, code: 'timeout', detail: 'sdk_timeout' });
    }, remaining);
    timer.unref?.();
  });
  const workPromise = (async () => {
    try {
      let queryFn;
      try {
        queryFn = await loadClaudeSdkQuery(deps);
      } catch {
        return timedOut || ac.signal.aborted
          ? { attempted: true, available: false, timeout: true, code: 'timeout', detail: 'sdk_timeout' }
          : { attempted: false, available: false, code: 'missing', detail: 'sdk_unavailable' };
      }
      if (timedOut || ac.signal.aborted) {
        return { attempted: true, available: Boolean(queryFn), timeout: true, code: 'timeout', detail: 'sdk_timeout' };
      }
      if (!queryFn) {
        return { attempted: false, available: false, code: 'missing', detail: 'sdk_unavailable' };
      }
      sdkLoaded = true;
      const q = queryFn({ prompt: pendingPrompt(ac.signal), options: sdkOptions(account, env, ac) });
      activeQuery = q;
      if (timedOut || ac.signal.aborted) {
        return { attempted: true, available: true, timeout: true, code: 'timeout', detail: 'sdk_timeout' };
      }
      if (typeof q?.initializationResult === 'function') {
        await q.initializationResult();
      }
      if (timedOut || ac.signal.aborted) {
        return { attempted: true, available: true, timeout: true, code: 'timeout', detail: 'sdk_timeout' };
      }
      if (typeof q?.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET !== 'function') {
        return { attempted: true, available: false, code: 'missing', detail: 'sdk_usage_unsupported' };
      }
      const res = await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
      if (timedOut || ac.signal.aborted) {
        return { attempted: true, available: true, timeout: true, code: 'timeout', detail: 'sdk_timeout' };
      }
      if (res?.error) {
        const err = typeof res.error === 'string' ? { message: res.error } : res.error;
        return { attempted: true, available: true, failed: true, ...classifySdkError(err) };
      }
      if (res?.success && typeof res.success === 'object') {
        if (res.success.rate_limits_available === false) {
          return { attempted: true, available: true, none: true, code: 'missing', detail: 'sdk_rate_limits_unavailable' };
        }
        const figures = parse(res.success.rate_limits);
        return figures
          ? { attempted: true, available: true, figures, source: 'claude-agent-sdk', code: 'ok', detail: 'sdk_ok' }
          : { attempted: true, available: true, none: true, code: 'missing', detail: 'empty_response' };
      }
      return { attempted: true, available: true, none: true, code: 'missing', detail: 'empty_response' };
    } catch (err) {
      if (timedOut || ac.signal.aborted) {
        return { attempted: true, available: sdkLoaded, timeout: true, code: 'timeout', detail: 'sdk_timeout' };
      }
      return { attempted: true, available: sdkLoaded, failed: true, ...classifySdkError(err) };
    } finally {
      cleanup();
    }
  })();
  workPromise.catch(() => {});
  try {
    return await Promise.race([workPromise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
    cleanup();
  }
}

export function claudeDiagnostic(account, env = process.env) {
  return readCache(account, env)?.diagnostic ?? null;
}

function writeCache(account, data, env) {
  try {
    const p = cacheFile(account, env);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ account: account.name, ...data }) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, p);
  } catch {}
}
export function readCache(account, env = process.env) {
  const c = readJson(cacheFile(account, env));
  return c && typeof c.at === 'number' ? c : null;
}

/**
 * The figures for an account: { account, at, five_hour, weekly } or null.
 *   - a cache younger than a minute answers (a cached "none" answers null);
 *   - else the endpoint is asked, within opts.budgetMs; the answer (or a "none") is cached;
 *   - when that is too slow, a cache younger than opts.staleMs answers, and opts.background starts a
 *     refresh that outlives this process, for the next read.
 */
const SIGNIN_STALE_MS = 12 * 3600_000;
/** A cached window that has reset since it was read starts again from nothing. */
function rolled(w, now) {
  return w && w.resets_at && Date.parse(w.resets_at) <= now ? { used: 0, resets_at: null, ...(w.label && { label: w.label }) } : w;
}
function rolledScoped(scoped, now) {
  if (!scoped || typeof scoped !== 'object') return null;
  const out = {};
  for (const [k, w] of Object.entries(scoped)) out[k] = rolled(w, now);
  return Object.keys(out).length ? out : null;
}
function expired(f, now) {
  return (f?.groups || [f]).some(g => [g?.five_hour, g?.weekly].some(w => w?.resets_at && Date.parse(w.resets_at) <= now));
}
function needsFable(opts, sample, now) {
  return opts.requireFable && !(Number.isFinite(sample?.fable?.used) && Date.parse(sample.fable.resets_at) > now);
}
function expiredAny(f, now) {
  return (f?.groups || [f]).some(g => [
    g?.five_hour,
    g?.weekly,
    g?.fable,
    ...Object.values(g?.model_scoped || {}),
  ].some(w => w?.resets_at && Date.parse(w.resets_at) <= now));
}

// Each provider writes its reduced snapshot atomically. A second process waits only
// within its own budget and then reads that snapshot, never launching a duplicate.
async function coordinated(file, opts, read) {
  const env = opts.env || process.env;
  const now = opts.now ?? Date.now();
  const cached = readJson(file);
  if (env.REINSTALL_BRAIN_USAGE_OFFLINE === '1' ||
      (!opts.fresh && cached && !cached.stale && now >= cached.at && now - cached.at < FRESH_MS && (!expiredAny(cached, now) && !(opts.requireFable && cached.account && needsFable(opts, cached, now)))))
    return read(opts);
  const lock = file + '.lock';
  const deadline = Date.now() + (opts.budgetMs ?? 4000);
  let waited = false;
  for (;;) {
    try {
      fs.mkdirSync(path.dirname(lock), { recursive: true });
      fs.mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') return read(opts);
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 30000) { fs.rmdirSync(lock); continue; }
      } catch {}
      waited = true;
      if (Date.now() >= deadline) return read({ ...opts, env: { ...env, REINSTALL_BRAIN_USAGE_OFFLINE: '1' } });
      await new Promise(resolve => setTimeout(resolve, 40));
    }
  }
  try {
    // A rejected dispatch invalidates the old snapshot even if the forced probe fails.
    // Retain its timestamp and figures for stale display and offline recovery.
    if (opts.fresh && !waited && cached && !cached.stale) {
      const tmp = file + '.' + process.pid + '.invalid';
      try {
        fs.writeFileSync(tmp, JSON.stringify({ ...cached, stale: true }), { mode: 0o600 });
        fs.renameSync(tmp, file);
      } catch {}
    }
    return await read(waited ? { ...opts, fresh: false, env: { ...env, REINSTALL_BRAIN_USAGE_OFFLINE: '1' },
      now: opts.now ?? Date.now() } : opts);
  } finally {
    try { fs.rmdirSync(lock); } catch {}
  }
}

export function figures(account, opts = {}) {
  return coordinated(cacheFile(account, opts.env), opts, config => readClaude(account, config));
}
async function readClaude(account, opts) {
  const env = opts.env || process.env;
  const now = opts.now ?? Date.now();
  const cached = readCache(account, env);
  const emitDiagnostic = (code, detail, extra = {}) => {
    const diag = {
      code,
      detail,
      source: extra.source || 'none',
      at: now,
      stale: Boolean(extra.stale),
      ...(Number.isInteger(extra.status) && { status: extra.status }),
      ...(typeof extra.retryAfterMs === 'number' && Number.isFinite(extra.retryAfterMs) && { retryAfterMs: extra.retryAfterMs }),
      ...(Array.isArray(extra.missing) && extra.missing.length && { missing: extra.missing }),
      ...(extra.fallback && { fallback: extra.fallback }),
    };
    try { opts.onDiagnostic?.(diag); } catch {}
    return diag;
  };
  const figuresDiagnostic = (figs, source, extra = {}) => {
    const hasAccountWide = Boolean(figs.five_hour || figs.weekly);
    const hasFable = Boolean(figs.fable);
    if (!hasAccountWide) {
      return emitDiagnostic('partial', 'scoped_only', {
        source,
        stale: false,
        missing: hasFable ? ['account_wide'] : ['account_wide', 'fable'],
        ...extra,
      });
    }
    if (!hasFable) {
      return emitDiagnostic('partial', source === 'claude-agent-sdk' ? 'sdk_missing_fable' : 'oauth_missing_fable', {
        source,
        stale: false,
        missing: ['fable'],
        ...extra,
      });
    }
    return emitDiagnostic('ok', source === 'claude-agent-sdk' ? 'sdk_fallback_ok' : 'oauth_ok', {
      source,
      stale: false,
      ...extra,
    });
  };
  if (cached && !cached.stale && !opts.fresh && now - cached.at < FRESH_MS && now >= cached.at && ((!expiredAny(cached, now) && !needsFable(opts, cached, now)) || env.REINSTALL_BRAIN_USAGE_OFFLINE === '1')) {
    if (cached.diagnostic) try { opts.onDiagnostic?.(cached.diagnostic); } catch {}
    return cached.none ? null : cached;
  }
  const stale = (diagnostic) => (cached && !cached.none && now - cached.at < (opts.staleMs ?? 0)
    ? { ...cached, stale: true, ...(diagnostic && { diagnostic }) }
    : null);
  if (env.REINSTALL_BRAIN_USAGE_OFFLINE === '1') {
    if (cached && !cached.none && now - cached.at < (opts.staleMs ?? 0)) {
      const diag = emitDiagnostic('stale', expiredAny(cached, now) ? 'expired_window' : 'offline_stale', {
        source: cached.source || 'cache',
        stale: true,
      });
      return stale(diag);
    }
    emitDiagnostic('missing', 'offline_miss', { source: 'cache', stale: false });
    return null;
  }
  const budget = opts.budgetMs ?? 4000;
  const startedAt = Date.now();
  let timer;
  const live = (async () => {
    const tokenState = await readTokenState(account, { ...opts.deps, env, now, timeoutMs: budget });
    if (!tokenState.token) return { noToken: true, code: 'auth', detail: tokenState.reason };
    const left = Math.max(1, budget - (Date.now() - startedAt));
    return ask(tokenState.token, { ...opts.deps, timeoutMs: left });
  })();
  const timerPromise = new Promise((r) => {
    timer = setTimeout(() => r({ timeout: true, code: 'timeout', detail: 'oauth_timeout' }), budget);
    timer.unref?.();
  });
  let got;
  try {
    got = await Promise.race([live, timerPromise]).catch(() => ({ none: true, code: 'missing', detail: 'empty_response' }));
  } finally {
    clearTimeout(timer);
  }
  // A pinned Fable request needs both quotas from one account snapshot.
  const partial = got.figures && needsFable(opts, got.figures, now);
  const sdkGot = !got.figures || partial
    ? await askClaudeSdk(account, env, opts.deps, budget - (Date.now() - startedAt))
    : null;
  if (got.figures && (!sdkGot?.figures || needsFable(opts, sdkGot.figures, now) ||
      !(sdkGot.figures.weekly || sdkGot.figures.five_hour))) {
    const diagnostic = figuresDiagnostic(got.figures, 'oauth');
    const data = { at: now, ...got.figures, source: 'oauth', diagnostic };
    writeCache(account, data, env);
    return { account: account.name, ...data };
  }

  if (partial) got = { code: 'partial', detail: 'oauth_missing_fable' };
  if (sdkGot.figures) {
    const diagnostic = figuresDiagnostic(sdkGot.figures, 'claude-agent-sdk', {
      fallback: {
        attempted: true,
        available: true,
        code: 'ok',
        detail: 'sdk_ok',
        primaryCode: got.code || 'error',
        primaryDetail: got.detail || 'oauth_error',
      },
    });
    const data = { at: now, ...sdkGot.figures, source: 'claude-agent-sdk', diagnostic };
    writeCache(account, data, env);
    return { account: account.name, ...data };
  }
  const fallback = {
    attempted: Boolean(sdkGot.attempted),
    available: Boolean(sdkGot.available),
    code: sdkGot.code || 'missing',
    detail: sdkGot.detail || 'sdk_unavailable',
  };
  const code = got.code || (got.timeout ? 'timeout' : got.noToken ? 'auth' : got.none ? 'missing' : 'error');
  const detail = got.detail || (got.timeout ? 'oauth_timeout' : got.noToken ? 'missing_token' : got.none ? 'empty_response' : 'oauth_error');
  const preserveCacheWithDiagnostic = (diagnostic) => {
    if (cached && !cached.none) {
      writeCache(account, { ...cached, ...(opts.fresh && { stale: true }), diagnostic }, env);
    }
  };

  if (got.noToken) {
    // No usable sign-in (an account Claude Code hasn't run lately has an expired token it alone refreshes):
    // keep answering from the last good figures for hours, with any window that reset since shown as empty.
    if (cached && !cached.none && now >= cached.at && now - cached.at < Math.max(opts.staleMs ?? 0, SIGNIN_STALE_MS)) {
      const diagnostic = emitDiagnostic('auth', detail, {
        source: cached.source || 'cache',
        stale: true,
        status: got.status,
        fallback,
      });
      preserveCacheWithDiagnostic(diagnostic);
      const rolledModelScoped = rolledScoped(cached.model_scoped, now);
      return {
        account: account.name,
        at: cached.at,
        unauthenticated: true,
        five_hour: rolled(cached.five_hour, now),
        weekly: rolled(cached.weekly, now),
        ...(cached.fable && { fable: rolled(cached.fable, now) }),
        ...(rolledModelScoped && { model_scoped: rolledModelScoped }),
        diagnostic,
      };
    }
    const diagnostic = emitDiagnostic('auth', detail, { source: 'none', stale: false, status: got.status, fallback });
    if (!cached || cached.none) writeCache(account, { at: now, none: true, diagnostic }, env);
    else preserveCacheWithDiagnostic(diagnostic);
    return null;
  }
  if (got.none) {
    // Never let a "none" replace the last good figures: a missing or just-expired sign-in is often brief.
    if (!cached || cached.none) {
      const diagnostic = emitDiagnostic('missing', detail, { source: 'none', stale: false, fallback });
      writeCache(account, { at: now, none: true, diagnostic }, env);
      return null;
    }
    const hasStale = now - cached.at < (opts.staleMs ?? 0);
    const diagnostic = emitDiagnostic('missing', detail, { source: cached.source || 'cache', stale: hasStale, fallback });
    preserveCacheWithDiagnostic(diagnostic);
    return stale(diagnostic);
  }
  const hasStale = Boolean(cached && !cached.none && now - cached.at < (opts.staleMs ?? 0));
  const diagnostic = emitDiagnostic(code, detail, {
    source: hasStale ? (cached.source || 'cache') : 'none',
    stale: hasStale,
    status: got.status,
    retryAfterMs: got.retryAfterMs,
    fallback,
  });
  preserveCacheWithDiagnostic(diagnostic);
  if (opts.background) refreshInBackground(env);
  return stale(diagnostic);
}

// Warm all connected subscriptions without adding a network wait to session start.
// A machine-wide stamp avoids spawning one probe per concurrently starting agent.
export function warmSubscriptions(env = process.env) {
  if (env.REINSTALL_BRAIN_USAGE_OFFLINE === '1') return;
  const stamp = path.join(cacheDir(env), '.inventory-warm');
  try {
    fs.mkdirSync(cacheDir(env), { recursive: true });
    if (fs.existsSync(stamp)) {
      if (Date.now() - fs.statSync(stamp).mtimeMs < FRESH_MS) return;
      fs.unlinkSync(stamp);
    }
    fs.writeFileSync(stamp, '', { flag: 'wx', mode: 0o600 });
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--warm-workers'], {
      env, detached: true, stdio: 'ignore',
    });
    child.on('error', () => {});
    child.unref();
  } catch {}
}

/** Start `node usage.mjs --refresh` detached, so a slow answer still lands in the cache for the next read. */
export function refreshInBackground(env = process.env) {
  try {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--refresh'], { env, detached: true, stdio: 'ignore' });
    child.unref();
  } catch {}
}

// ---- ChatGPT accounts (Codex rollouts) ----

/** The newest session rollout under a CODEX_HOME, or null. Walks sessions/YYYY/MM/DD newest first. */
export function newestRollout(codexHome) {
  const root = path.join(codexHome, 'sessions');
  const down = (dir, depth) => {
    let names;
    try {
      names = fs.readdirSync(dir).sort().reverse();
    } catch {
      return null;
    }
    if (depth === 3) {
      const files = names.filter((n) => n.startsWith('rollout-') && n.endsWith('.jsonl'));
      if (!files.length) return null;
      return files.map((n) => path.join(dir, n)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
    }
    for (const n of names) {
      const hit = down(path.join(dir, n), depth + 1);
      if (hit) return hit;
    }
    return null;
  };
  return down(root, 0);
}
function codexWindow(w, now, preserveExpired) {
  if (!w || typeof w !== 'object') return null;
  const used = pct(w.used_percent);
  if (used === null) return null;
  const at = typeof w.resets_at === 'number' ? new Date(w.resets_at * 1000).toISOString() : iso(w.resets_at);
  // A window that has reset since the run that wrote it starts again from nothing.
  return !preserveExpired && at && Date.parse(at) <= now ? { used: 0, resets_at: null } : { used, resets_at: at };
}
/** A ChatGPT account's figures from its newest rollout: { account, at, five_hour, weekly, plan, age } or null. */
export function codexFigures(account, opts = {}) {
  const now = opts.now ?? Date.now();
  const file = newestRollout(account.dir);
  if (!file) return null;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"rate_limits"')) continue;
    try {
      const o = JSON.parse(lines[i]);
      const rl = o.payload?.rate_limits || o.payload?.info?.rate_limits || o.rate_limits;
      if (!rl || (rl.limit_id && rl.limit_id !== 'codex')) continue;
      // Weekly-only plans put the week in primary. Older logs omit durations.
      const windows = [rl.primary, rl.secondary];
      const pick = (minutes, index) => codexWindow(windows.find(w => w?.window_minutes === minutes)
        ?? (windows[index]?.window_minutes == null ? windows[index] : null), now, opts.preserveExpired);
      const at = Date.parse(o.timestamp) || fs.statSync(file).mtimeMs;
      const f = { account: account.name, at, five_hour: pick(300, 0), weekly: pick(10080, 1), plan: rl.plan_type || '' };
      if (!f.five_hour && !f.weekly) continue;
      const mins = Math.round((now - at) / 60000);
      f.age = mins < 60 ? `${mins} min ago` : mins < 48 * 60 ? `${Math.round(mins / 60)}h ago` : `${Math.round(mins / 1440)} days ago`;
      return f;
    } catch {}
  }
  return null;
}

// ---- Antigravity (Gemini) via `agy usage --json` ----

function agyWindow(bucket) {
  if (!bucket || typeof bucket !== 'object') return null;
  const rem = bucket.remaining_fraction;
  if (typeof rem !== 'number' || !Number.isFinite(rem)) return null;
  const used = pct((1 - rem) * 100);
  return used === null ? null : { used, resets_at: iso(bucket.reset_time) };
}

function agyGroupPlan(name) {
  if (/^gemini\b/i.test(name)) return 'Gemini';
  if (/claude.*gpt|gpt.*claude/i.test(name)) return 'Claude/GPT';
  return name;
}

/** Parse `agy usage --json` stdout into `{ groups, five_hour, weekly }` or null. */
export function parseAntigravity(body) {
  if (!body || typeof body !== 'object') return null;
  const rawGroups = body.command?.data?.groups;
  if (!Array.isArray(rawGroups) || !rawGroups.length) return null;
  const groups = [];
  for (const g of rawGroups) {
    if (!g || typeof g.name !== 'string' || !Array.isArray(g.buckets)) continue;
    const five_hour = agyWindow(g.buckets.find((b) => b?.window === '5h'));
    const weekly = agyWindow(g.buckets.find((b) => b?.window === 'weekly'));
    if (!five_hour && !weekly) continue;
    groups.push({ name: g.name, plan: agyGroupPlan(g.name), five_hour, weekly });
  }
  if (!groups.length) return null;
  const primary = groups.find((g) => g.plan === 'Gemini') || groups[0];
  return { groups, five_hour: primary.five_hour, weekly: primary.weekly };
}

function agyCacheFile(env = process.env) {
  return path.join(cacheDir(env), 'antigravity.json');
}

function writeAgyCache(data, env) {
  try {
    const p = agyCacheFile(env);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ account: 'antigravity', ...data }) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, p);
  } catch {}
}

/**
 * Antigravity (Gemini) quota figures from `agy usage --json`:
 * `{ account: 'antigravity', at, groups, five_hour, weekly }` or null.
 */
export function antigravityFigures(opts = {}) {
  return coordinated(agyCacheFile(opts.env), opts, readAntigravity);
}
async function readAntigravity(opts) {
  const env = opts.env || process.env;
  const now = opts.now ?? Date.now();
  const cached = (() => {
    const c = readJson(agyCacheFile(env));
    return c && typeof c.at === 'number' ? c : null;
  })();
  if (cached && !cached.stale && !opts.fresh && now - cached.at < FRESH_MS && now >= cached.at && (!expired(cached, now) || env.REINSTALL_BRAIN_USAGE_OFFLINE === '1')) return cached.none ? null : cached;
  const stale = () => (cached && !cached.none && now - cached.at < (opts.staleMs ?? 0) ? { ...cached, stale: true } : null);
  if (env.REINSTALL_BRAIN_USAGE_OFFLINE === '1') return stale();
  const budget = opts.budgetMs ?? 5000;
  const exec = opts.deps?.exec || run;
  const bin = env.AGY_BIN || 'agy';
  const out = await exec(bin, ['usage', '--json'], budget);
  if (!out) {
    return stale();
  }
  let parsed = null;
  try {
    parsed = parseAntigravity(JSON.parse(out));
  } catch {}
  if (parsed) {
    const data = { at: now, ...parsed };
    writeAgyCache(data, env);
    return { account: 'antigravity', ...data };
  }
  if (cached && !cached.none) return stale(); // unreadable output must not replace the last good figures
  writeAgyCache({ at: now, none: true }, env);
  return null;
}

function liveCodexFigures(a, opts) {
  const key = { ...a, name: 'codex-' + a.name };
  return coordinated(cacheFile(key, opts.env), opts, async config => {
    const env = config.env || process.env;
    const now = config.now ?? Date.now();
    const cached = readCache(key, env);
    const identity = readJson(path.join(a.dir, 'auth.json'))?.tokens?.account_id || a.dir;
    const binding = poolKey('home', identity);
    const valid = cached?.binding === binding && now >= cached.at;
    if (valid && !cached.stale && !config.fresh && now - cached.at < FRESH_MS && !expired(cached, now))
      return { ...cached, account: a.name };
    if (env.REINSTALL_BRAIN_USAGE_OFFLINE !== '1') {
      const query = config.deps?.codexLimits || codexLimits;
      const result = await query(subs.codexBin(env), a.dir, env, config.budgetMs ?? 4000).catch(() => null);
      const parsed = parseCodexLimits(result, identity);
      if (parsed) {
        const data = { ...parsed, at: now, binding, source: 'app-server' };
        writeCache(key, data, env);
        return { ...data, account: a.name };
      }
    }
    const log = codexFigures(a, { ...config, preserveExpired: true });
    if (valid && (!log || log.at <= cached.at))
      return { ...cached, account: a.name, stale: true, age: 'cached, stale' };
    return log ? { ...log, source: 'rollout', stale: true, pool: poolKey('codex', identity, 'codex') } : null;
  });
}

function subscriptionRow(info, f, g, now, legacy) {
  const hasAccountWide = Boolean(g?.five_hour || g?.weekly);
  const isExpired = expired(g, now);
  const at = Number.isFinite(f?.at) ? f.at : null;
  const stale = !at || !hasAccountWide || info.unauthenticated || f.stale || f.unauthenticated || now < at || now - at >= FRESH_MS || isExpired;
  const availability = info.unauthenticated || f?.unauthenticated ? 'unauthenticated' :
    !at || !hasAccountWide ? 'unknown' : isExpired ? 'expired' : stale ? 'stale' : g?.blocked ? 'blocked' : 'available';
  const reset = w => w?.resets_at ?? null;
  const used = w => !legacy && reset(w) && Date.parse(reset(w)) <= now ? null : w?.used ?? null;
  const five = used(g?.five_hour), week = used(g?.weekly);
  const modelScoped = g?.model_scoped && typeof g.model_scoped === 'object'
    ? Object.fromEntries(Object.entries(g.model_scoped).map(([k, w]) => [
      k,
      { used: used(w), reset: reset(w), ...(w?.label && { label: w.label }) },
    ]))
    : null;
  const diagnostic = f?.diagnostic || info.diagnostic || null;
  return {
    provider: info.provider, account: info.account, aliases: [], nickname: info.nickname,
    ...(info.rateTier && {rateTier:info.rateTier}),
    plan: g?.plan || info.plan || '', group: info.group, pool: g?.pool || info.pool,
    ...(g?.fable && { fable: used(g.fable), fableReset: reset(g.fable) }),
    ...(modelScoped && Object.keys(modelScoped).length && { modelScoped }),
    five, week, fiveReset: reset(g?.five_hour), weekReset: reset(g?.weekly),
    windows: [ [300, five, reset(g?.five_hour)], [10080, week, reset(g?.weekly)] ]
      .filter(([, value, reset]) => value !== null || reset !== null)
      .map(([minutes, value, reset]) => ({ minutes, used: value === null ? null : value / 100, reset })),
    observedAt: at ? new Date(at).toISOString() : null, source: f?.source || (at ? info.source : 'unknown'),
    stale: Boolean(stale), availability,
    ...(diagnostic && { diagnostic }),
  };
}

// This inventory is private to the machine. Only aliases and one-way pool keys
// cross the boundary. The same account under two names consumes one allowance.
export async function workerSubscriptions(opts = {}) {
  const env = opts.env || process.env;
  const accounts = subs.accounts(env);
  for (const a of [...(env.CLAUDE_CONFIG_DIR ? [currentAccount(env)] : []), ...otherAccounts(env)]) {
    if (!accounts.some(b => b.brand === 'claude' && same(b.dir, a.dir))) accounts.push({ ...a, brand: 'claude' });
  }
  if (env.CODEX_HOME && !accounts.some(a => a.brand === 'chatgpt' && same(a.dir, env.CODEX_HOME))) {
    accounts.push({ brand: 'chatgpt', name: accounts.some(a => a.brand === 'chatgpt' && a.name === 'default') ? 'current' : 'default', dir: env.CODEX_HOME });
  }
  const [subRows, agy] = await Promise.all([
    Promise.allSettled(accounts.map(async a => {
      const codex = a.brand === 'chatgpt';
      const tokens = codex && readJson(path.join(a.dir, 'auth.json'))?.tokens;
      const offline = env.REINSTALL_BRAIN_USAGE_OFFLINE === '1';
      const [status, f] = await Promise.all([
        offline || tokens ? null : subs.signedIn(a, env, { timeoutMs: opts.budgetMs ?? 2000, subscriptionOnly: true }),
        accountFigures(a, { staleMs: 300000, budgetMs: 4000, ...opts }),
      ]);
      if (!f && !status?.signedIn && !tokens && !a.registered) return [];
      const claudeConfig = a.name === 'default' ? path.join(env.HOME || os.homedir(), '.claude.json') : path.join(a.dir, '.claude.json');
      const profile = codex ? null : readJson(claudeConfig)?.oauthAccount;
      const identity = codex ? tokens?.account_id : profile?.accountUuid;
      const rateTier = profile?.userRateLimitTier || profile?.organizationRateLimitTier;
      const info = {
        provider: codex ? 'Codex' : 'Claude', account: a.name,
        ...(/^default_claude_max_\d+x$/.test(rateTier) && {rateTier}),
        nickname: a.label || (a.name === 'default' ? '' : a.name),
        plan: f?.plan || status?.plan || (tokens && subs.jwtIdentity(tokens.id_token).plan) || '',
        pool: poolKey(a.brand, identity || a.dir, codex ? 'codex' : 'Claude'),
        unauthenticated: status?.signedIn === false && !status.unsure && (!f || f.stale),
        source: codex ? 'app-server' : 'oauth',
      };
      // Legacy Claude output zeroes rolled windows. Keep the original reset for routing.
      const sample = f?.unauthenticated ? readCache(a, env) || f : f;
      const diag = f?.diagnostic || (!codex ? readCache(a, env)?.diagnostic : null);
      return (sample?.groups || [sample]).map(g => subscriptionRow({
        ...info, ...(diag && { diagnostic: diag }), group: codex ? g?.name || 'codex' : 'Claude',
      }, f, g, opts.now ?? Date.now(), opts.legacy));
    })),
    antigravityFigures({ staleMs: 300000, budgetMs: 4000, ...opts }).catch(() => null),
  ]);
  const rows = subRows.flatMap(r => r.status === 'fulfilled' ? r.value : []);
  for (const g of agy?.groups || []) {
    rows.push(subscriptionRow({
      provider: 'Antigravity', account: 'default', nickname: '', group: g.plan,
      pool: poolKey('antigravity', g.name), source: 'agy',
    }, agy, g, opts.now ?? Date.now(), opts.legacy));
  }
  const unique = new Map();
  for (const row of rows) {
    const prior = unique.get(row.pool);
    if (!prior) unique.set(row.pool, row);
    else if (prior.stale && !row.stale) {
      row.aliases = [prior.account, ...prior.aliases];
      unique.set(row.pool, row);
    } else prior.aliases.push(row.account);
  }
  return [...unique.values()];
}

// Retain the legacy display-only API for older consumers.
export async function meterSubscriptions(opts = {}) {
  const rows = await workerSubscriptions({ ...opts, legacy: !opts.details });
  return opts.details ? rows : rows.map(({ provider, nickname, plan, five, week }) => ({ provider, nickname, plan, five, week }));
}

/** Figures for a sub-switcher account of either brand ({ brand, name, dir }). */
export async function accountFigures(acct, opts = {}) {
  if (acct.brand === 'chatgpt') return liveCodexFigures(acct, opts);
  const env = opts.env || process.env;
  const current = currentAccount(env);
  const a = same(acct.dir, current.dir) ? current : { dir: acct.dir, name: acct.name, configEnv: acct.name === 'default' ? null : acct.dir };
  return figures(a, opts);
}

/**
 * The highest account on sub-switcher's priority ladder with room (every window under the threshold),
 * optionally of one brand, skipping `except` (keys like "claude/default" or bare names).
 * { brand, name, key, figures } or null. Missing or stale usage is not spare capacity.
 */
export async function roomFor(brand, opts = {}) {
  const env = opts.env || process.env;
  const { threshold } = settings(env);
  const except = new Set(opts.except || []);
  const eligible = subs.ladder(env).filter(a =>
    (!brand || a.brand === brand) && !except.has(subs.keyOf(a)) && !except.has(a.name));
  const samples = await Promise.all(eligible.map(a => accountFigures(a, { ...opts, background: false }).catch(() => null)));
  for (const [i, a] of eligible.entries()) {
    const f = samples[i];
    if (f && peak(f) && !f.stale && !f.blocked && !f.unauthenticated && !expired(f, opts.now ?? Date.now()) && !over(f, threshold)) {
      return { brand: a.brand, name: a.name, key: subs.keyOf(a), figures: f };
    }
  }
  return null;
}

// ---- words ----

/** The window nearer its limit: { key, label, used, resets_at }. */
export function peak(f) {
  const ws = [
    f.five_hour && { key: 'five_hour', label: '5-hour', ...f.five_hour },
    f.weekly && { key: 'weekly', label: 'weekly', ...f.weekly },
  ].filter(Boolean);
  return ws.sort((a, b) => b.used - a.used)[0] || null;
}
export function resetWords(at, now = Date.now()) {
  if (!at) return '';
  const ms = Date.parse(at) - now;
  if (ms <= 0) return 'resets now';
  const m = Math.round(ms / 60000);
  if (m < 60) return `resets in ${m} min`;
  if (ms < 24 * 3600_000) return `resets in ${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
  const d = new Date(at);
  const day = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  const time = d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
  return `resets ${day} ${time}`;
}
export function figureWords(f, now = Date.now()) {
  const part = (label, w) => (w ? `${label} ${w.used}%${w.resets_at ? ` (${resetWords(w.resets_at, now)})` : ''}` : `${label}: no window open`);
  return `${part('5-hour', f.five_hour)}, ${part('weekly', f.weekly)}`;
}
const over = (f, threshold) => (peak(f)?.used ?? 0) >= threshold;

/** The other account with the most room (every window under the threshold), or null. */
export async function roomElsewhere(current, threshold, opts = {}) {
  const env = opts.env || process.env;
  const others = opts.others || otherAccounts(env, current);
  const read = await Promise.all(others.map((a) => figures(a, { ...opts, background: false }).catch(() => null)));
  const ok = read.filter((f) => f && peak(f) && !f.stale && !f.unauthenticated && !expired(f, opts.now ?? Date.now()) && !over(f, threshold)).sort((a, b) => (peak(a)?.used ?? 0) - (peak(b)?.used ?? 0));
  return ok[0] || null;
}

/**
 * The session-start line: the figures, and past the threshold what to do and which account has room.
 * Empty when there is no figure.
 */
export function sessionLine(f, threshold, room, now = Date.now()) {
  if (!f) return '';
  let s = `Plan usage (account ${f.account}): ${figureWords(f, now)}.`;
  if (over(f, threshold)) {
    const p = peak(f);
    s += ` The ${p.label} window is past the ${threshold}% line: finish the unit in hand, write the handoff, start nothing new`;
    s += p.resets_at ? ` before it ${resetWords(p.resets_at, now)}.` : '.';
    if (room) s += ` Account ${room.account}, next on the ladder, has room (${room.five_hour || room.weekly ? figureWords(room, now) : 'no recent figure'}): /orchestrate and /swarm can hand new work to it (/swarm, Model tiers, Other accounts); moving this session is the owner's call.`;
  }
  return s;
}

/** The reminder before a subagent spawn: only at or past the threshold, else ''. */
export function reminderText(f, threshold, room, now = Date.now()) {
  if (!f || !over(f, threshold)) return '';
  const p = peak(f);
  const when = p.resets_at ? resetWords(p.resets_at, now) : 'resets later';
  let s;
  if (p.used >= 95) {
    s = `Plan usage: the ${p.label} window is at ${p.used}% (${when}) on account ${f.account}. The session can be cut off any moment. Spawn only what the unit in hand needs to finish; then write the handoff, start nothing new, and tell the owner the window ${when}.`;
  } else {
    s = `Plan usage: the ${p.label} window is at ${p.used}% (${when}) on account ${f.account}, past the ${threshold}% line. Finish the unit in hand at a clean boundary; do not start a new wave or unit on this account. Use rb workers for eligible alternatives. If none remain, write the handoff and tell the owner the window ${when}.`;
  }
  if (room) s += ` Account ${room.account}, next on the ladder, has room (${room.five_hour || room.weekly ? figureWords(room, now) : 'no recent figure'}): /orchestrate and /swarm can hand new work to it (/swarm, Model tiers, Other accounts); moving this session is the owner's call.`;
  return s;
}

/** Everything a hook needs, in one call: { figures, threshold, room }. Never throws. */
export async function look(opts = {}) {
  try {
    const env = opts.env || process.env;
    const { threshold } = settings(env);
    const current = currentAccount(env);
    let diagnostic = null;
    const f = await figures(current, { ...opts, onDiagnostic: (d) => { diagnostic = d; opts.onDiagnostic?.(d); } });
    let room = null;
    if (f && over(f, threshold)) {
      const hit = await roomFor(null, { ...opts, env, except: [`claude/${current.name}`], budgetMs: Math.min(opts.budgetMs ?? 4000, 2500) }).catch(() => null);
      if (hit) room = { account: hit.brand === 'claude' ? hit.name : `chatgpt/${hit.name}`, five_hour: hit.figures?.five_hour ?? null, weekly: hit.figures?.weekly ?? null, brand: hit.brand, name: hit.name };
    }
    return { figures: f, threshold, room, diagnostic: f?.diagnostic ?? diagnostic };
  } catch {
    return { figures: null, threshold: DEFAULT_THRESHOLD, room: null };
  }
}

// ---- command line ----

// Run as a command (also through a link to this install, which is how the skills reach it).
const isMain = (() => {
  if (!process.argv[1]) return false;
  const here = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(here);
  } catch {
    return path.resolve(process.argv[1]) === here;
  }
})();
if (isMain) {
  const args = process.argv.slice(2);
  try {
    if (args.includes('--warm-workers')) {
      const { workerInventory } = await import('../tools/workers.mjs');
      await workerInventory();
    } else if (args.includes('--refresh')) {
      await figures(currentAccount(), { fresh: true, budgetMs: 8000 });
    } else if (args.includes('--all')) {
      const { threshold } = settings();
      const options = { fresh: args.includes('--fresh'), budgetMs: 5000 };
      if (args.includes('--json')) {
        process.stdout.write(JSON.stringify(await workerSubscriptions(options)) + '\n');
      } else {
        const [figuresByAccount, agy] = await Promise.all([
          Promise.all(subs.accounts().map(async a => [a, await accountFigures(a, options).catch(() => null)])),
          antigravityFigures(options),
        ]);
        for (const [a, f] of figuresByAccount) {
          const mark = subs.activeName(a.brand) === a.name ? '* ' : '  ';
          const who = a.brand === 'claude' ? a.name : `chatgpt ${a.name}`;
          if (f) process.stdout.write(`${mark}${who}: ${figureWords(f)}${f.age ? ` (as of ${f.age})` : ''}${over(f, threshold) ? ` (past ${threshold}%)` : ''}\n`);
        }
        if (agy?.groups?.length) {
          for (const g of agy.groups) {
            process.stdout.write(`  antigravity ${g.plan}: ${figureWords(g)}${over(g, threshold) ? ` (past ${threshold}%)` : ''}\n`);
          }
        }
      }
    } else {
      const { figures: f, threshold, room } = await look({ fresh: args.includes('--fresh'), budgetMs: 5000 });
      if (args.includes('--json')) process.stdout.write(JSON.stringify(f ? { ...f, threshold, past_threshold: over(f, threshold), room: room ? { account: room.account, brand: room.brand, name: room.name, five_hour: room.five_hour, weekly: room.weekly } : null } : {}) + '\n');
      else {
        const line = sessionLine(f, threshold, room);
        if (line) process.stdout.write(`${line}\n`);
      }
    }
  } catch {}
}
