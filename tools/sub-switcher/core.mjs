// sub-switcher core: several Claude and ChatGPT subscription accounts on one machine.
//
// An account is one subscription of one brand, kept in its own folder:
//   claude    ~/.claude (default) or ~/.claude-<name>, picked by CLAUDE_CONFIG_DIR
//   chatgpt   ~/.codex  (default) or ~/.codex-<name>,  picked by CODEX_HOME
// A name may exist for both brands; then switching to it switches both.
//
// The registry, <config>/subs.json (<config> is $REINSTALL_BRAIN_CONFIG_DIR or ~/.config/reinstall-brain),
// keeps what the folders can't say: a label, the browser profile its sign-in opens in, the email last seen,
// which account is the machine default per brand, folder pins, and the priority ladder (one order across
// every account of both brands: the one to use first, then the next when it is full). It never holds a token or anything
// from a sign-in file beyond the email and plan. Folders on disk that the registry doesn't list yet are
// picked up as they are found.
//
// Sign-ins are left where each CLI keeps them (the macOS Keychain for Claude, $CODEX_HOME/auth.json for
// Codex). This module reads only the signed-in email and plan: from `claude auth status`, and from the
// `email` and plan claims of the id token in auth.json (`codex login status` names no email).
//
// Node standard library only: the CLI, hooks/usage.mjs and cross-model's peer.mjs all import it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const HERE = path.dirname(fileURLToPath(import.meta.url));

export const BRANDS = {
  claude: { label: 'Claude', prefix: '.claude', envVar: 'CLAUDE_CONFIG_DIR', cli: 'claude', marks: ['.claude.json', 'settings.json'] },
  chatgpt: { label: 'ChatGPT', prefix: '.codex', envVar: 'CODEX_HOME', cli: 'codex', marks: ['auth.json', 'config.toml', '.sub-switcher'] },
};
export const BRAND_NAMES = Object.keys(BRANDS);

// D6: what a new ChatGPT account links to the default ~/.codex, and what stays its own.
export const CODEX_SHARED = ['config.toml', 'AGENTS.md', 'skills', 'rules', 'agents', 'hooks.json', 'keybindings.json', 'plugins'];

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

// ---- paths ----

export const home = (env = process.env) => env.HOME || os.homedir();
export function tilde(p, env = process.env) {
  const h = home(env);
  return p === h || p.startsWith(h + path.sep) ? '~' + p.slice(h.length) : p;
}
export function untilde(p, env = process.env) {
  return p === '~' || p.startsWith('~/') ? path.join(home(env), p.slice(1)) : p;
}
export function configDir(env = process.env) {
  return env.REINSTALL_BRAIN_CONFIG_DIR || path.join(home(env), '.config', 'reinstall-brain');
}
export const registryPath = (env = process.env) => path.join(configDir(env), 'subs.json');

export function accountDir(brand, name, env = process.env) {
  const b = BRANDS[brand];
  return path.join(home(env), name === 'default' ? b.prefix : `${b.prefix}-${name}`);
}
export function validName(name) {
  return typeof name === 'string' && NAME_RE.test(name);
}
function same(a, b) {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}
export function isAccountDir(brand, dir) {
  try {
    return fs.statSync(dir).isDirectory() && BRANDS[brand].marks.some((f) => fs.existsSync(path.join(dir, f)) || isLink(path.join(dir, f)));
  } catch {
    return false;
  }
}
function isLink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

// ---- the registry ----

function emptyRegistry() {
  return { version: 1, default: {}, accounts: [], pins: {}, ladder: [] };
}
export function loadRegistry(env = process.env) {
  try {
    const r = JSON.parse(fs.readFileSync(registryPath(env), 'utf8'));
    return { ...emptyRegistry(), ...r, accounts: Array.isArray(r.accounts) ? r.accounts : [], pins: r.pins || {}, default: r.default || {}, ladder: Array.isArray(r.ladder) ? r.ladder : [] };
  } catch {
    return emptyRegistry();
  }
}
export function saveRegistry(reg, env = process.env) {
  const p = registryPath(env);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  const clean = { version: 1, default: reg.default, ladder: reg.ladder || [], accounts: reg.accounts.map(stripRuntime), pins: reg.pins };
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, p);
  writePinsFile(reg, env);
}
// The stored fields only; anything computed at run time (signed-in state, profiles) is left out.
function stripRuntime(a) {
  const out = { brand: a.brand, name: a.name };
  for (const k of ['label', 'email', 'plan', 'browser', 'vscodeProfile', 'shareHistory', 'separateConfig', 'added']) if (a[k] !== undefined && a[k] !== null && a[k] !== '') out[k] = a[k];
  return out;
}

/** The pins as plain lines `<folder>\t<name>`, for the shell hook to match without starting node. */
function writePinsFile(reg, env) {
  const lines = Object.entries(reg.pins).sort(([a], [b]) => b.length - a.length).map(([f, n]) => `${f}\t${n}`);
  fs.writeFileSync(path.join(configDir(env), 'sub-pins.tsv'), lines.join('\n') + (lines.length ? '\n' : ''));
}

/**
 * Every account: the registry's, plus folders on disk it doesn't list yet. Each is
 * { brand, name, dir, label, email, plan, browser, vscodeProfile, shareHistory, separateConfig, registered }.
 */
export function accounts(env = process.env, reg = loadRegistry(env)) {
  const out = [];
  const seen = new Set();
  const add = (a) => {
    const key = `${a.brand}:${a.name}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(a);
  };
  for (const a of reg.accounts) {
    if (!BRANDS[a.brand] || !validName(a.name) && a.name !== 'default') continue;
    add({ ...a, dir: accountDir(a.brand, a.name, env), registered: true });
  }
  const h = home(env);
  let names = [];
  try {
    names = fs.readdirSync(h).sort();
  } catch {}
  for (const brand of BRAND_NAMES) {
    const b = BRANDS[brand];
    const def = path.join(h, b.prefix);
    if (fs.existsSync(def)) add({ brand, name: 'default', dir: def, registered: false });
    for (const n of names) {
      if (!n.startsWith(b.prefix + '-')) continue;
      const name = n.slice(b.prefix.length + 1);
      const dir = path.join(h, n);
      if (validName(name) && isAccountDir(brand, dir)) add({ brand, name, dir, registered: false });
    }
  }
  return out.sort((x, y) => ((y.name === 'default') - (x.name === 'default') || x.name.localeCompare(y.name)) || BRAND_NAMES.indexOf(x.brand) - BRAND_NAMES.indexOf(y.brand));
}
export function findAccount(brand, name, env = process.env, reg = loadRegistry(env)) {
  return accounts(env, reg).find((a) => a.brand === brand && a.name === name) || null;
}
/** Brands that have an account by this name. */
export function brandsFor(name, env = process.env, reg = loadRegistry(env)) {
  return accounts(env, reg).filter((a) => a.name === name).map((a) => a.brand);
}
export function upsert(reg, brand, name, fields) {
  let a = reg.accounts.find((x) => x.brand === brand && x.name === name);
  if (!a) {
    a = { brand, name, added: new Date().toISOString().slice(0, 10) };
    reg.accounts.push(a);
  }
  Object.assign(a, fields);
  return a;
}
export function machineDefault(reg, brand) {
  return reg.default?.[brand] || 'default';
}

// ---- environment ----

/** The variables that put a process on an account: { CLAUDE_CONFIG_DIR: dir } or, for the default, { CLAUDE_CONFIG_DIR: null } (unset). */
export function envVarsFor(brand, name, env = process.env) {
  const v = BRANDS[brand].envVar;
  // The default account runs with the variable unset: Claude Code keys its Keychain item on the variable's
  // value, so CLAUDE_CONFIG_DIR=~/.claude would look for a different sign-in than plain ~/.claude.
  return { [v]: name === 'default' ? null : accountDir(brand, name, env) };
}
/** A copy of env with the account's variables applied. */
export function envFor(brand, name, base = process.env) {
  const env = { ...base };
  for (const [k, v] of Object.entries(envVarsFor(brand, name, base))) {
    if (v === null) delete env[k];
    else env[k] = v;
  }
  return env;
}
/** The account a process with this env runs on, per brand: the name, or null when its folder isn't a known account. */
export function activeName(brand, env = process.env) {
  const val = env[BRANDS[brand].envVar];
  if (!val) return 'default';
  const dir = untilde(val, env);
  const def = path.join(home(env), BRANDS[brand].prefix);
  if (same(dir, def)) return 'default';
  const base = path.basename(dir.replace(/[\\/]+$/, ''));
  const p = BRANDS[brand].prefix + '-';
  return base.startsWith(p) ? base.slice(p.length) : null;
}

/** Shell lines that put the current shell on an account (both brands that have it, or one). */
export function shellExports(name, brands, env = process.env, opts = {}) {
  const lines = [];
  for (const brand of brands) {
    const v = BRANDS[brand].envVar;
    const val = envVarsFor(brand, name, env)[v];
    lines.push(val === null ? `unset ${v}` : `export ${v}=${shq(val)}`);
    lines.push(`export SUB_${brand.toUpperCase()}=${shq(name)}`);
  }
  if (opts.manual !== undefined) lines.push(opts.manual ? 'export SUB_MANUAL=1' : 'unset SUB_MANUAL');
  return lines;
}
export const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// ---- the CLIs ----

const CODEX_APP_BIN = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
function which(cmd) {
  const r = spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : '';
}
export function claudeBin(env = process.env) {
  if (env.CLAUDE_BIN) return env.CLAUDE_BIN;
  const found = which('claude');
  if (found) return found;
  // A machine with only the VS Code extension still has the binary inside it.
  try {
    const ext = path.join(home(env), '.vscode/extensions');
    const hit = fs.readdirSync(ext).filter((n) => n.startsWith('anthropic.claude-code-')).sort().pop();
    if (hit) {
      const bin = path.join(ext, hit, 'resources/native-binary/claude');
      if (fs.existsSync(bin)) return bin;
    }
  } catch {}
  return null;
}
// The ChatGPT desktop app bundles a Codex CLI that lags the npm release: CODEX_BIN, then PATH, then the app's.
export function codexBin(env = process.env) {
  if (env.CODEX_BIN) return env.CODEX_BIN;
  const found = which('codex');
  if (found) return found;
  return fs.existsSync(CODEX_APP_BIN) ? CODEX_APP_BIN : null;
}
export function brandBin(brand, env = process.env) {
  return brand === 'claude' ? claudeBin(env) : codexBin(env);
}

function run(bin, args, env, timeoutMs = 30000) {
  return new Promise((resolve) => {
    try {
      execFile(bin, args, { env, cwd: home(env), encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) =>
        resolve({ ok: !err, stdout: stdout || '', stderr: stderr || '' }));
    } catch {
      resolve({ ok: false, stdout: '', stderr: '' });
    }
  });
}

/** The email and plan claims of a JWT, decoded in memory; nothing else is kept. */
export function jwtIdentity(jwt) {
  try {
    const part = String(jwt).split('.')[1];
    const c = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    const auth = c['https://api.openai.com/auth'] || {};
    return { email: typeof c.email === 'string' ? c.email : '', plan: typeof auth.chatgpt_plan_type === 'string' ? auth.chatgpt_plan_type : '' };
  } catch {
    return { email: '', plan: '' };
  }
}

/** Who is signed in to an account: { signedIn, email, plan }. `deps.run` is for tests. */
export async function signedIn(acct, env = process.env, deps = {}) {
  const exec = deps.run || run;
  const aenv = envFor(acct.brand, acct.name, env);
  if (acct.dir && !same(acct.dir, accountDir(acct.brand, acct.name, env))) aenv[BRANDS[acct.brand].envVar] = acct.dir;
  if (acct.brand === 'claude') {
    const bin = claudeBin(env);
    if (bin) {
      const r = await exec(bin, ['auth', 'status'], aenv, deps.timeoutMs);
      try {
        const s = JSON.parse(r.stdout);
        return s.loggedIn ? { signedIn: true, email: s.email || '', plan: s.subscriptionType || '' } : { signedIn: false, email: '', plan: '' };
      } catch {}
    }
    // No CLI to ask: the email .claude.json names (it can outlive the sign-in).
    const conf = acct.name === 'default' ? path.join(home(env), '.claude.json') : path.join(acct.dir, '.claude.json');
    try {
      const email = JSON.parse(fs.readFileSync(conf, 'utf8')).oauthAccount?.emailAddress || '';
      return { signedIn: !!email, email, plan: '', unsure: true };
    } catch {
      return { signedIn: false, email: '', plan: '' };
    }
  }
  const bin = codexBin(env);
  let loggedIn = null;
  if (bin) {
    const r = await exec(bin, ['login', 'status'], aenv, deps.timeoutMs);
    const text = `${r.stdout}\n${r.stderr}`;
    if (deps.subscriptionOnly && /API key/i.test(text)) loggedIn = false;
    else if (/Not logged in/i.test(text)) loggedIn = false;
    else if (/Logged in/i.test(text)) loggedIn = true;
  }
  let id = { email: '', plan: '' };
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(acct.dir, 'auth.json'), 'utf8'));
    if (auth?.tokens?.id_token) id = jwtIdentity(auth.tokens.id_token);
    if (loggedIn === null) loggedIn = !!(auth?.tokens || (!deps.subscriptionOnly && auth?.OPENAI_API_KEY));
  } catch {
    if (loggedIn === null) loggedIn = false;
  }
  return loggedIn ? { signedIn: true, ...id } : { signedIn: false, email: '', plan: '' };
}

// ---- VS Code profiles ----

const DEFAULT_PROFILE = '__default__profile__';
const CLAUDE_PANEL_KEY = 'claudeCode.environmentVariables';
export function termKey(platform = process.platform) {
  return 'terminal.integrated.env.' + ({ darwin: 'osx', win32: 'windows' }[platform] || 'linux');
}
export function vscodeUserDir(env = process.env) {
  if (env.VSCODE_USER_DIR) return env.VSCODE_USER_DIR;
  if (process.platform === 'darwin') return path.join(home(env), 'Library/Application Support/Code/User');
  return path.join(env.APPDATA || path.join(home(env), '.config'), 'Code/User');
}
/** dict; {} when missing; null when it has comments or trailing commas and can't be edited safely. */
export function readSettingsFile(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    return e.code === 'ENOENT' ? {} : null;
  }
}
/** Every VS Code profile: { name, id, settings, unreadable, claudeDir, codexDir, termClaude, wrapper, folders }. */
export function vscodeProfiles(env = process.env) {
  const user = vscodeUserDir(env);
  let store = {};
  try {
    store = JSON.parse(fs.readFileSync(path.join(user, 'globalStorage/storage.json'), 'utf8'));
  } catch {}
  const folders = {};
  for (const [uri, pid] of Object.entries(store.profileAssociations?.workspaces || {})) {
    if (uri.startsWith('file://')) (folders[pid] ||= []).push(tilde(decodeURIComponent(uri.slice(7)), env));
  }
  const list = [{ name: 'Default', id: DEFAULT_PROFILE, settings: path.join(user, 'settings.json') }];
  for (const p of store.userDataProfiles || []) list.push({ name: p.name, id: p.location, settings: path.join(user, 'profiles', p.location, 'settings.json') });
  const tk = termKey();
  for (const p of list) {
    const s = readSettingsFile(p.settings);
    p.unreadable = s === null;
    const o = s || {};
    const panel = (o[CLAUDE_PANEL_KEY] || []).find?.((v) => v && v.name === 'CLAUDE_CONFIG_DIR')?.value;
    p.claudeDir = panel ? untilde(panel, env) : path.join(home(env), '.claude');
    p.termClaude = o[tk]?.CLAUDE_CONFIG_DIR ? untilde(o[tk].CLAUDE_CONFIG_DIR, env) : null;
    p.codexDir = o[tk]?.CODEX_HOME ? untilde(o[tk].CODEX_HOME, env) : path.join(home(env), '.codex');
    p.wrapper = o['claudeCode.claudeProcessWrapper'] || null;
    p.folders = (folders[p.id] || []).sort();
  }
  return list;
}

/**
 * Point a VS Code profile at an account: for Claude the panel's CLAUDE_CONFIG_DIR and the terminal's; for
 * ChatGPT the terminal's CODEX_HOME. The default account removes the variable instead. Returns
 * { status: 'ok'|'add'|'todo'|'manual', line }.
 */
export function pointProfile(profileName, brand, name, env = process.env) {
  const prof = vscodeProfiles(env).find((p) => p.name.toLowerCase() === String(profileName).toLowerCase());
  const dir = name === 'default' ? null : accountDir(brand, name, env);
  const v = BRANDS[brand].envVar;
  const tk = termKey();
  if (!prof) {
    return { status: 'todo', line: `VS Code has no profile named "${profileName}". In VS Code: 'Profiles: Create Profile', name it exactly "${profileName}", copy from the profile you normally use. Then set it again.` };
  }
  const s = readSettingsFile(prof.settings);
  if (s === null) {
    const want = dir === null ? `remove CLAUDE_CONFIG_DIR / CODEX_HOME` : brand === 'claude'
      ? `"${CLAUDE_PANEL_KEY}": [{"name": "CLAUDE_CONFIG_DIR", "value": "${dir}"}] and "${tk}": {"CLAUDE_CONFIG_DIR": "${dir}"}`
      : `"${tk}": {"CODEX_HOME": "${dir}"}`;
    return { status: 'manual', line: `${tilde(prof.settings, env)} has comments, so it was left alone. Add by hand: ${want}` };
  }
  const before = JSON.stringify(s);
  // Other variables in either setting belong to the user; only ours change.
  if (brand === 'claude') {
    const panel = (Array.isArray(s[CLAUDE_PANEL_KEY]) ? s[CLAUDE_PANEL_KEY] : []).filter((x) => x?.name !== 'CLAUDE_CONFIG_DIR');
    if (dir) panel.push({ name: 'CLAUDE_CONFIG_DIR', value: dir });
    if (panel.length) s[CLAUDE_PANEL_KEY] = panel;
    else delete s[CLAUDE_PANEL_KEY];
  }
  const term = { ...(s[tk] || {}) };
  if (dir) term[v] = dir;
  else delete term[v];
  if (Object.keys(term).length) s[tk] = term;
  else delete s[tk];
  if (JSON.stringify(s) === before) return { status: 'ok', line: `VS Code profile "${prof.name}" uses ${BRANDS[brand].label} account ${name}` };
  fs.mkdirSync(path.dirname(prof.settings), { recursive: true });
  fs.writeFileSync(prof.settings, JSON.stringify(s, null, 4) + '\n');
  return { status: 'add', line: `VS Code profile "${prof.name}" now uses ${BRANDS[brand].label} account ${name} (reload its windows)` };
}

// ---- browser profiles ----

export function chromeDir(env = process.env) {
  if (env.SUB_SWITCHER_CHROME_DIR) return env.SUB_SWITCHER_CHROME_DIR;
  if (process.platform === 'darwin') return path.join(home(env), 'Library/Application Support/Google/Chrome');
  return path.join(home(env), '.config/google-chrome');
}
/** Chrome's profiles: [{ dir: 'Profile 1', name, email }]. */
export function chromeProfiles(env = process.env) {
  try {
    const st = JSON.parse(fs.readFileSync(path.join(chromeDir(env), 'Local State'), 'utf8'));
    return Object.entries(st.profile?.info_cache || {})
      .map(([dir, v]) => ({ dir, name: v.name || dir, email: v.user_name || '' }))
      .sort((a, b) => (a.dir === 'Default' ? -1 : b.dir === 'Default' ? 1 : a.dir.localeCompare(b.dir, undefined, { numeric: true })));
  } catch {
    return [];
  }
}
/** The next free Chrome profile folder name ("Profile 3"). */
export function nextChromeProfileDir(env = process.env) {
  const used = new Set(chromeProfiles(env).map((p) => p.dir));
  try {
    for (const n of fs.readdirSync(chromeDir(env))) used.add(n);
  } catch {}
  let i = 1;
  while (used.has(`Profile ${i}`)) i++;
  return `Profile ${i}`;
}
/** The command that opens a URL in a browser profile (or the default browser). Pure, for tests. */
export function openCommand(url, browser, platform = process.platform) {
  if (browser?.profile) {
    if (platform === 'darwin') return ['open', ['-na', 'Google Chrome', '--args', `--profile-directory=${browser.profile}`, url]];
    return ['google-chrome', [`--profile-directory=${browser.profile}`, url]];
  }
  return platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
}
export function openUrl(url, browser) {
  const [bin, args] = openCommand(url, browser);
  return spawnSync(bin, args, { stdio: 'ignore' }).status === 0;
}

// ---- adding an account ----

/**
 * Create an account folder (idempotent). Returns result lines: [status, text].
 * opts: { shareHistory (claude: account whose sessions to share), copySettings, separateConfig (chatgpt) }
 */
export function createAccount(brand, name, opts = {}, env = process.env) {
  const lines = [];
  if (name === 'default' || !validName(name)) throw new Error('Pick a short lowercase name (letters, digits, dashes), e.g. work. `default` is the plain folder itself.');
  const dir = accountDir(brand, name, env);
  if (fs.existsSync(dir) && !isAccountDir(brand, dir) && fs.readdirSync(dir).length) {
    throw new Error(`${tilde(dir, env)} exists and is not a ${BRANDS[brand].label} account folder. Pick another name.`);
  }
  const existed = isAccountDir(brand, dir);
  fs.mkdirSync(dir, { recursive: true });
  if (brand === 'claude') {
    const src = accountDir('claude', opts.shareHistory || opts.copySettings || 'default', env);
    const settings = path.join(dir, 'settings.json');
    if (!fs.existsSync(settings)) {
      if (fs.existsSync(path.join(src, 'settings.json'))) fs.copyFileSync(path.join(src, 'settings.json'), settings);
      else fs.writeFileSync(settings, '{}\n');
    }
    lines.push([existed ? 'ok' : 'add', `account folder ${tilde(dir, env)}`]);
    if (opts.shareHistory) lines.push(shareLink(path.join(dir, 'projects'), path.join(src, 'projects'), `session history shared with ${opts.shareHistory}`, env));
  } else {
    fs.writeFileSync(path.join(dir, '.sub-switcher'), 'An account folder made by reinstall-brain sub-switcher.\n');
    lines.push([existed ? 'ok' : 'add', `account folder ${tilde(dir, env)}`]);
    const def = accountDir('chatgpt', 'default', env);
    for (const f of CODEX_SHARED) {
      const target = path.join(def, f);
      if (!fs.existsSync(target)) continue;
      const here = path.join(dir, f);
      if (opts.separateConfig) {
        if (!fs.existsSync(here) && fs.statSync(target).isFile()) {
          fs.copyFileSync(target, here);
          lines.push(['add', `${f} copied from the default account (kept separate from now on)`]);
        }
      } else {
        lines.push(shareLink(here, target, `${f} shared with the default account`, env));
      }
    }
  }
  return lines;
}
function shareLink(link, target, what, env) {
  if (isLink(link) && same(link, target)) return ['ok', what];
  if (fs.existsSync(link) || isLink(link)) {
    return ['manual', `${tilde(link, env)} already exists as its own copy. To share it: move anything you want to keep into ${tilde(target, env)}, delete ${tilde(link, env)}, then run this again.`];
  }
  if (!fs.existsSync(target)) fs.mkdirSync(target, { recursive: true });
  fs.symlinkSync(target, link);
  return ['add', what];
}
/** ChatGPT accounts' shared links that turned into plain files (Codex can rewrite config.toml in place of the link). */
export function brokenShares(acct, env = process.env) {
  if (acct.brand !== 'chatgpt' || acct.name === 'default') return [];
  if (!fs.existsSync(path.join(acct.dir, '.sub-switcher'))) return [];
  const reg = loadRegistry(env);
  const entry = reg.accounts.find((a) => a.brand === 'chatgpt' && a.name === acct.name);
  if (entry?.separateConfig) return [];
  const def = accountDir('chatgpt', 'default', env);
  return CODEX_SHARED.filter((f) => fs.existsSync(path.join(def, f)) && fs.existsSync(path.join(acct.dir, f)) && !isLink(path.join(acct.dir, f)));
}
export function relink(acct, file, env = process.env) {
  const here = path.join(acct.dir, file);
  const keep = `${here}.own-${new Date().toISOString().slice(0, 10)}`;
  fs.renameSync(here, keep);
  fs.symlinkSync(path.join(accountDir('chatgpt', 'default', env), file), here);
  return keep;
}

// ---- pins ----

export function pinFor(folder, reg) {
  let best = null;
  const f = path.resolve(folder);
  for (const [p, name] of Object.entries(reg.pins || {})) {
    if ((f === p || f.startsWith(p + path.sep)) && (!best || p.length > best[0].length)) best = [p, name];
  }
  return best ? { folder: best[0], name: best[1] } : null;
}
export function realFolder(folder) {
  try {
    return fs.realpathSync(folder);
  } catch {
    return path.resolve(folder);
  }
}

// ---- the priority ladder ----
//
// One order across every account of every brand: the account to use first, then the next when it is full.
// Spill-over (/swarm, /orchestrate) and `--account auto` walk it from the top. Stored as keys
// ("claude/default", "chatgpt/work"); accounts it doesn't list follow it, Claude before ChatGPT.

export const keyOf = (a) => `${a.brand}/${a.name}`;
export function parseKey(k) {
  const [brand, name] = String(k).split('/');
  return BRANDS[brand] && name ? { brand, name } : null;
}
/** Every account, in ladder order. */
export function ladder(env = process.env, reg = loadRegistry(env)) {
  const all = accounts(env, reg);
  const byKey = new Map(all.map((a) => [keyOf(a), a]));
  const out = [];
  for (const k of reg.ladder || []) {
    if (byKey.has(k)) {
      out.push(byKey.get(k));
      byKey.delete(k);
    }
  }
  const rest = [...byKey.values()].sort((x, y) => BRAND_NAMES.indexOf(x.brand) - BRAND_NAMES.indexOf(y.brand) || (y.name === 'default') - (x.name === 'default') || x.name.localeCompare(y.name));
  return [...out, ...rest];
}
/** Put the ladder in this order (keys); accounts left out keep their place after it. */
export function setLadder(reg, keys, env = process.env) {
  const known = new Set(accounts(env, reg).map(keyOf));
  const bad = keys.filter((k) => !known.has(k));
  if (bad.length) throw new Error(`no such account: ${bad.join(', ')} (brand/name, e.g. claude/default)`);
  reg.ladder = [...new Set(keys)];
  reg.ladder = ladder(env, reg).map(keyOf);
  return reg.ladder;
}
/** Move one account on the ladder: to a 1-based place, or by 'up' / 'down' / 'top' / 'bottom'. */
export function moveOnLadder(reg, key, where, env = process.env) {
  const keys = ladder(env, reg).map(keyOf);
  const i = keys.indexOf(key);
  if (i < 0) throw new Error(`no such account: ${key}`);
  keys.splice(i, 1);
  const to = where === 'top' ? 0 : where === 'bottom' ? keys.length : where === 'up' ? Math.max(0, i - 1) : where === 'down' ? Math.min(keys.length, i + 1) : Math.min(keys.length, Math.max(0, Number(where) - 1));
  if (!Number.isFinite(to)) throw new Error(`a place on the ladder: a number, up, down, top or bottom`);
  keys.splice(to, 0, key);
  reg.ladder = keys;
  return keys;
}

// ---- removing ----

/** Where a removed account folder goes: the user's Trash, so a slip can be undone. */
export function trashDir(env = process.env) {
  return process.platform === 'darwin' ? path.join(home(env), '.Trash') : path.join(home(env), '.local/share/Trash/files');
}
export function moveToTrash(dir, env = process.env) {
  const t = trashDir(env);
  fs.mkdirSync(t, { recursive: true });
  let dest = path.join(t, path.basename(dir));
  if (fs.existsSync(dest)) dest = `${dest} ${new Date().toISOString().replace(/[:.]/g, '-')}`;
  fs.renameSync(dir, dest);
  return dest;
}

// ---- making and mapping VS Code profiles ----
//
// `code --profile <name> <folder>` creates a profile when it doesn't exist (empty: no extensions, no
// settings), opens the folder in it and ties the folder to it. So a new profile is filled from the Default
// profile: its extensions installed into it, its settings, keybindings and snippets copied, then pointed at
// the accounts. VS Code has no command to delete a profile: that stays `Profiles: Delete Profile`.

export function vscodeBin(env = process.env) {
  if (env.CODE_BIN) return env.CODE_BIN;
  const found = which('code');
  if (found) return found;
  for (const app of ['/Applications/Visual Studio Code.app', path.join(home(env), 'Applications/Visual Studio Code.app')]) {
    const bin = path.join(app, 'Contents/Resources/app/bin/code');
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}
export function findProfile(name, env = process.env) {
  return vscodeProfiles(env).find((p) => p.name.toLowerCase() === String(name).toLowerCase()) || null;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Make a VS Code profile (or reuse it) and fill a new one from Default. opts: { folder, accounts: { claude,
 * chatgpt }, waitMs }. Returns result lines [status, text]. Opens a VS Code window on the folder.
 */
export async function makeProfile(name, opts = {}, env = process.env) {
  const lines = [];
  if (!name || /[\\/]/.test(name)) throw new Error('a profile name, without slashes');
  const bin = vscodeBin(env);
  if (!bin) throw new Error("VS Code's `code` command was not found (install VS Code, or set CODE_BIN)");
  const existed = findProfile(name, env);
  const folder = opts.folder ? realFolder(untilde(opts.folder, env)) : null;
  const args = ['--profile', name];
  if (folder) args.push(folder);
  else args.push('--new-window');
  const r = spawnSync(bin, args, { env, encoding: 'utf8', timeout: 60000 });
  if (r.status !== 0) throw new Error(`code --profile failed: ${(r.stderr || r.stdout || '').trim().split('\n')[0]}`);
  // VS Code writes the new profile into storage.json when the window opens.
  let prof = existed;
  for (let t = 0; !prof && t < (opts.waitMs ?? 20000); t += 500) {
    await sleep(500);
    prof = findProfile(name, env);
  }
  if (!prof) throw new Error(`VS Code did not list a profile "${name}" yet. If a window opened on it, run this again to finish setting it up.`);
  lines.push([existed ? 'ok' : 'add', `VS Code profile "${prof.name}"${folder ? `, with ${tilde(folder, env)} open in it` : ''}`]);
  if (!existed) lines.push(...fillFromDefault(prof, env, bin));
  for (const brand of BRAND_NAMES) {
    const acct = opts.accounts?.[brand];
    if (acct) {
      const p = pointProfile(prof.name, brand, acct, env);
      lines.push([p.status, p.line]);
    }
  }
  return lines;
}

/** Copy Default's settings, keybindings and snippets into a new profile, and install Default's extensions there. */
export function fillFromDefault(prof, env = process.env, bin = vscodeBin(env)) {
  const lines = [];
  const user = vscodeUserDir(env);
  const dest = path.dirname(prof.settings);
  fs.mkdirSync(dest, { recursive: true });
  for (const f of ['settings.json', 'keybindings.json', 'tasks.json']) {
    const from = path.join(user, f);
    const to = path.join(dest, f);
    if (!fs.existsSync(from)) continue;
    let mine = '';
    try { mine = fs.readFileSync(to, 'utf8').trim(); } catch {}
    if (mine && mine !== '{}' && mine !== '[]') continue; // VS Code or the person already wrote it
    fs.copyFileSync(from, to);
    lines.push(['add', `${f} copied from the Default profile`]);
  }
  const snippets = path.join(user, 'snippets');
  if (fs.existsSync(snippets) && !fs.existsSync(path.join(dest, 'snippets'))) {
    fs.cpSync(snippets, path.join(dest, 'snippets'), { recursive: true });
    lines.push(['add', 'snippets copied from the Default profile']);
  }
  if (bin) {
    const list = spawnSync(bin, ['--list-extensions'], { env, encoding: 'utf8', timeout: 60000 });
    const ids = (list.stdout || '').split('\n').map((x) => x.trim()).filter((x) => /^[\w.-]+\.[\w.-]+$/.test(x));
    if (ids.length) {
      const args = ids.flatMap((id) => ['--install-extension', id]).concat(['--profile', prof.name]);
      const r = spawnSync(bin, args, { env, encoding: 'utf8', timeout: 300000 });
      lines.push(r.status === 0 ? ['add', `${ids.length} extension${ids.length === 1 ? '' : 's'} from the Default profile installed`] : ['manual', `installing the Default profile's extensions failed; in VS Code, on the new profile: Extensions › install the ones you use`]);
    }
  }
  return lines;
}

/** Every VS Code profile with the Claude and ChatGPT account it runs on, and its folders. */
export function profileMap(env = process.env) {
  const all = accounts(env);
  const nameFor = (brand, dir) => {
    const hit = all.find((a) => a.brand === brand && same(a.dir, dir));
    return hit ? hit.name : fs.existsSync(dir) ? tilde(dir, env) : `${tilde(dir, env)} (missing)`;
  };
  return vscodeProfiles(env).map((p) => ({
    name: p.name, isDefault: p.id === '__default__profile__', folders: p.folders, unreadable: p.unreadable,
    claude: nameFor('claude', p.claudeDir), chatgpt: nameFor('chatgpt', p.codexDir),
  }));
}

/** Open a folder in a profile, which ties the folder to it (VS Code reopens the folder in that profile). */
export function openInProfile(name, folder, env = process.env) {
  const bin = vscodeBin(env);
  if (!bin) throw new Error("VS Code's `code` command was not found");
  if (!findProfile(name, env)) throw new Error(`VS Code has no profile named "${name}"`);
  const r = spawnSync(bin, ['--profile', name, realFolder(untilde(folder, env))], { env, encoding: 'utf8', timeout: 60000 });
  if (r.status !== 0) throw new Error(`code --profile failed: ${(r.stderr || '').trim().split('\n')[0]}`);
  return ['ok', `${tilde(realFolder(untilde(folder, env)), env)} opens in VS Code profile "${name}" from now on`];
}
