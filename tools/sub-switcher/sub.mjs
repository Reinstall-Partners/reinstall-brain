#!/usr/bin/env node
// reinstall-brain sub: the scriptable side of sub-switcher (the arrow-key menu is menu.mjs).
// Every verb reads and writes through core.mjs; the menu calls these same functions.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  BRANDS, BRAND_NAMES, HERE, tilde, accountDir, validName, loadRegistry, saveRegistry, accounts, findAccount, brandsFor,
  upsert, machineDefault, envFor, activeName, shellExports, shq, brandBin, signedIn, vscodeProfiles, pointProfile,
  chromeProfiles, openUrl, createAccount, brokenShares, relink, pinFor, realFolder, configDir,
  ladder, keyOf, parseKey, setLadder, moveOnLadder, moveToTrash, makeProfile, profileMap, openInProfile, findProfile,
} from './core.mjs';

export const HELP = `reinstall-brain sub: several Claude and ChatGPT subscription accounts on one machine.

  reinstall-brain sub-switcher            the arrow-key menu: add, sign in, set up and switch accounts
  reinstall-brain subs                    the same menu, shorter

  sub [check] [--json]                    every account: who is signed in, its browser and VS Code profile,
                                          the folders that open in it, and what needs attention
  sub add <name> --brand claude|chatgpt [--profile "<VS Code profile>" [--create-profile] [--folder F]]
          [--browser "<Chrome profile>"] [--share-history <account>] [--separate-config] [--label "<text>"]
                                          create the account folder and point the profiles at it
                                          (--create-profile makes the VS Code profile when it doesn't exist)
  sub vscode                              every VS Code profile: the Claude and ChatGPT account it runs on, its folders
  sub vscode new "<profile>" [--folder F] [--claude <account>] [--chatgpt <account>]
                                          make a VS Code profile, filled from Default (extensions, settings,
                                          keybindings, snippets), open F in it, and point it at the accounts
  sub vscode map "<profile>" [--claude <account>] [--chatgpt <account>]
                                          point a profile at accounts (default puts it back on the default)
  sub vscode open "<profile>" <folder>    open a folder in a profile, so it opens there from now on
  sub login <name> [--brand B]            sign in, in the account's browser profile. A person runs this, in a terminal
  sub use <name> [--brand B]              put this shell on the account (needs the shell hook: sub shell-init)
  sub default <name> [--brand B]          the account new shells start on
  sub pin <name> [--brand B] [--folder F] this folder (and below) uses the account in a shell with the hook
  sub unpin [--folder F]
  sub env <name> [--brand B] [--here]     print the shell lines that put a shell on the account (--here: this folder's)
  sub run <name> claude|codex [args...]   start the CLI on that account from any terminal
  sub set <name> --brand B [--profile P] [--browser P] [--label T]
  sub usage                               plan usage per account (both brands), in ladder order
  sub ladder                              the priority ladder: one order across every account of both brands
  sub ladder set <brand/name> ...         put it in this order (e.g. claude/default chatgpt/default claude/work)
  sub ladder move <brand/name> <n|up|down|top|bottom>
  sub next [--after <brand/name>] [--brand B] [--json]
                                          the highest account on the ladder with room under the usage threshold
  sub rm <name> --brand B [--keep-folder] [--yes]
                                          remove an account: sign it out, point its VS Code profiles back at the
                                          default, and move its folder to the Trash (--keep-folder: forget it only)
  sub shell-init zsh|bash                 the shell hook: add  eval "$(reinstall-brain sub shell-init zsh)"  to ~/.zshrc

<name> is \`default\` for ~/.claude and ~/.codex, otherwise the part after ~/.claude- or ~/.codex-.
--brand may be left out when only one brand has an account by that name (use and pin then switch both).
`;

// ---- small helpers ----

function parse(argv) {
  const pos = [];
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--') { pos.push(...argv.slice(i + 1)); break; }
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const k = eq > 0 ? t.slice(2, eq) : t.slice(2);
      if (eq > 0) opt[k] = t.slice(eq + 1);
      else if (['json', 'all', 'here', 'separate-config', 'shell', 'fresh', 'yes', 'keep-folder', 'create-profile'].includes(k)) opt[k] = true;
      else opt[k] = argv[++i];
    } else pos.push(t);
  }
  return { pos, opt };
}
const die = (msg, code = 1) => {
  process.stderr.write(`sub: ${msg}\n`);
  process.exit(code);
};
const brandOrder = (a, b) => BRAND_NAMES.indexOf(a) - BRAND_NAMES.indexOf(b);

/** The brands a verb acts on: --brand, else every brand with an account by that name. */
export function pickBrands(name, brand, env = process.env, { mustExist = true } = {}) {
  if (brand) {
    if (!BRANDS[brand]) die(`--brand must be ${BRAND_NAMES.join(' or ')}, not ${brand}`, 2);
    if (mustExist && !findAccount(brand, name, env)) die(`no ${BRANDS[brand].label} account named ${name}. \`reinstall-brain sub\` lists them.`);
    return [brand];
  }
  const found = brandsFor(name, env).sort(brandOrder);
  if (!found.length) die(`no account named ${name}. \`reinstall-brain sub\` lists them.`);
  return found;
}

// ---- check ----

/** Everything `check` shows, as data: { accounts: [...], problems, notes }. */
export async function survey(env = process.env) {
  const reg = loadRegistry(env);
  const list = ladder(env, reg);
  const who = await Promise.all(list.map((a) => signedIn(a, env).catch(() => ({ signedIn: false, email: '', plan: '' }))));
  const profs = vscodeProfiles(env);
  const chrome = chromeProfiles(env);
  const pin = pinFor(realFolder(process.cwd()), reg);
  const problems = [];
  const notes = [];
  const order = list.map(keyOf);
  const rows = list.map((a, i) => {
    const w = who[i];
    const key = a.brand === 'claude' ? 'claudeDir' : 'codexDir';
    const mine = profs.filter((p) => {
      try { return fs.realpathSync(p[key]) === fs.realpathSync(a.dir); } catch { return path.resolve(p[key]) === path.resolve(a.dir); }
    });
    const hist = path.join(a.dir, 'projects');
    let sharedWith = null;
    try { if (fs.lstatSync(hist).isSymbolicLink()) sharedWith = path.basename(path.dirname(fs.realpathSync(hist))).replace(/^\.claude-?/, '') || 'default'; } catch {}
    const browser = a.browser ? chrome.find((c) => c.dir === a.browser.profile) || { dir: a.browser.profile, name: a.browser.profile, missing: true } : null;
    return {
      brand: a.brand, name: a.name, rank: order.indexOf(keyOf(a)) + 1, dir: tilde(a.dir, env), label: a.label || '', registered: a.registered,
      signedIn: w.signedIn, email: w.email, plan: w.plan,
      expectedEmail: a.email || '',
      browser, vscodeProfiles: mine.map((p) => ({ name: p.name, folders: p.folders, isDefault: p.id === '__default__profile__', terminal: a.brand !== 'claude' || p.termClaude === p.claudeDir || a.name === 'default', wrapper: p.wrapper })),
      historySharedWith: sharedWith,
      active: activeName(a.brand, env) === a.name,
      machineDefault: machineDefault(reg, a.brand) === a.name,
      pinnedHere: pin?.name === a.name ? pin.folder : null,
      brokenShares: brokenShares(a, env),
    };
  });
  for (const r of rows) {
    const L = `${BRANDS[r.brand].label} ${r.name}`;
    if (!r.signedIn) problems.push(`${L}: nobody is signed in. In a terminal: reinstall-brain sub login ${r.name} --brand ${r.brand} (or the menu: reinstall-brain sub-switcher)`);
    if (r.signedIn && r.expectedEmail && r.email && r.email.toLowerCase() !== r.expectedEmail.toLowerCase()) problems.push(`${L}: signed in as ${r.email}, but it was set up for ${r.expectedEmail}. Sign in again with the right account.`);
    if (r.browser?.missing) problems.push(`${L}: its browser profile "${r.browser.dir}" is gone from Chrome. Pick another in the menu.`);
    for (const f of r.brokenShares) problems.push(`${L}: ${f} was shared with the default account and is now its own copy (Codex rewrote it). Relink: the menu, or reinstall-brain sub relink ${r.name}`);
    for (const p of r.vscodeProfiles) {
      if (!p.isDefault && !p.folders.length) notes.push(`VS Code profile "${p.name}" has no folder yet: open the project folder, 'Profiles: Switch Profile' -> ${p.name}, then 'Developer: Reload Window'.`);
      if (!p.terminal && !p.wrapper) notes.push(`VS Code profile "${p.name}": \`claude\` typed in its terminal uses the default account. Fix: reinstall-brain sub set ${r.name} --brand claude --profile "${p.name}"`);
    }
  }
  const byEmail = {};
  for (const r of rows) if (r.email) (byEmail[`${r.brand}:${r.email.toLowerCase()}`] ||= []).push(r.name);
  for (const [k, names] of Object.entries(byEmail)) {
    if (names.length > 1) problems.push(`${k.split(':')[1]} is signed in to ${BRANDS[k.split(':')[0]].label} accounts ${names.join(' and ')}. One was probably meant for another login (a sign-in from the VS Code panel can land in the wrong folder).`);
  }
  for (const p of profs) {
    if (!fs.existsSync(p.claudeDir)) problems.push(`VS Code profile "${p.name}" points Claude at ${tilde(p.claudeDir, env)}, which does not exist.`);
    if (p.unreadable) notes.push(`VS Code profile "${p.name}": its settings.json has comments, so which account it uses could not be read (shown as default).`);
  }
  const wrappers = [...new Set(profs.map((p) => p.wrapper).filter(Boolean))];
  if (wrappers.length) notes.push(`a Claude process wrapper is set (${wrappers.map((w) => tilde(w, env)).join(', ')}). It may pick accounts by folder on its own; sub-switcher leaves it alone.`);
  if (!rows.some((r) => r.brand === 'chatgpt')) notes.push('no ChatGPT account yet (no ~/.codex). Install the Codex CLI (npm i -g @openai/codex) to use ChatGPT subscriptions.');
  if (!vscodeHasCodex(env) && rows.some((r) => r.brand === 'chatgpt' && r.name !== 'default' && r.vscodeProfiles.length)) {
    notes.push('VS Code profiles set CODEX_HOME for their terminal; no Codex VS Code extension is installed, so only the terminal follows it.');
  }
  return { accounts: rows, problems, notes, shellHook: !!env.SUB_SHELL_PID };
}
function vscodeHasCodex(env) {
  try { return fs.readdirSync(path.join(env.HOME || '', '.vscode/extensions')).some((n) => n.startsWith('openai.')); } catch { return false; }
}

export function formatSurvey(s) {
  const out = ['Subscription accounts on this machine, in ladder order (the first with room is used first)', ''];
  for (const r of s.accounts) {
    const marks = [r.active && '<- this shell', r.machineDefault && r.name !== 'default' && 'machine default', r.pinnedHere && 'pinned here'].filter(Boolean);
    out.push(`${String(r.rank).padStart(2)}. ${BRANDS[r.brand].label.padEnd(8)} ${r.name}${r.label ? `  "${r.label}"` : ''}  (${r.dir})${marks.length ? '   ' + marks.join(', ') : ''}`);
    out.push(`    signed in:  ${r.signedIn ? r.email + (r.plan ? `  (${r.plan})` : '') : 'nobody'}`);
    out.push(`    browser:    ${r.browser ? `Chrome "${r.browser.name}"${r.browser.email ? ` (${r.browser.email})` : ''}` : 'default browser'}`);
    if (r.vscodeProfiles.length) {
      for (const p of r.vscodeProfiles) out.push(`    VS Code:    profile "${p.name}"  ->  ${p.isDefault ? 'every folder not tied to another profile' : p.folders.join(', ') || 'no folder opened in it yet'}`);
    } else out.push(`    VS Code:    no profile uses it (terminal: sub use ${r.name})`);
    if (r.historySharedWith) out.push(`    history:    shared with ${r.historySharedWith}`);
    out.push('');
  }
  if (s.problems.length) out.push('Needs attention:', ...s.problems.map((l) => `  - ${l}`));
  if (s.notes.length) out.push('Notes:', ...s.notes.map((l) => `  - ${l}`));
  if (!s.problems.length && !s.notes.length) out.push('Nothing needs attention.');
  return out.join('\n');
}

// ---- add / set / rm ----

export function addAccount(name, brand, o = {}, env = process.env) {
  if (!BRANDS[brand]) throw new Error(`--brand must be ${BRAND_NAMES.join(' or ')}`);
  const lines = createAccount(brand, name, { shareHistory: o.shareHistory, separateConfig: o.separateConfig }, env);
  const reg = loadRegistry(env);
  const fields = { label: o.label, separateConfig: o.separateConfig || undefined, shareHistory: o.shareHistory };
  if (o.browser) fields.browser = { app: 'chrome', profile: o.browser };
  if (o.profile) fields.vscodeProfile = o.profile;
  upsert(reg, brand, name, fields);
  saveRegistry(reg, env);
  lines.push(['ok', 'registered']);
  if (o.profile) {
    const r = pointProfile(o.profile, brand, name, env);
    lines.push([r.status, r.line]);
  }
  return lines;
}
export function setAccount(name, brand, o = {}, env = process.env) {
  const reg = loadRegistry(env);
  const acct = findAccount(brand, name, env, reg);
  if (!acct) throw new Error(`no ${BRANDS[brand].label} account named ${name}`);
  const fields = {};
  const lines = [];
  if (o.label !== undefined) fields.label = o.label;
  if (o.browser !== undefined) fields.browser = o.browser ? { app: 'chrome', profile: o.browser } : undefined;
  if (o.profile) {
    fields.vscodeProfile = o.profile;
    const r = pointProfile(o.profile, brand, name, env);
    lines.push([r.status, r.line]);
  }
  if (o.email !== undefined) fields.email = o.email;
  upsert(reg, brand, name, fields);
  saveRegistry(reg, env);
  lines.push(['ok', `${BRANDS[brand].label} ${name} updated`]);
  return lines;
}
export function forget(name, brand, env = process.env) {
  if (name === 'default') throw new Error('the default account is the plain folder itself; it cannot be forgotten');
  const reg = loadRegistry(env);
  reg.accounts = reg.accounts.filter((a) => !(a.brand === brand && a.name === name));
  for (const [f, n] of Object.entries(reg.pins)) if (n === name && brandsFor(name, env, reg).length <= 1) delete reg.pins[f];
  if (reg.default[brand] === name) delete reg.default[brand];
  reg.ladder = (reg.ladder || []).filter((k) => k !== `${brand}/${name}`);
  saveRegistry(reg, env);
  return [['ok', `forgot ${BRANDS[brand].label} ${name}. Its folder ${tilde(accountDir(brand, name, env), env)} is still there, with its sessions; delete it yourself if it should go.`]];
}

/**
 * Remove an account for good: sign it out (its Keychain item or auth.json), point every VS Code profile that
 * used it back at the default, forget it (registry, pins, default, ladder), and move its folder to the Trash.
 * keepFolder: forget it only. The person asks for this; an agent never removes an account on its own.
 */
export async function removeAccount(name, brand, { keepFolder = false } = {}, env = process.env) {
  if (name === 'default') throw new Error('the default account is the plain folder itself; it cannot be removed');
  const acct = findAccount(brand, name, env);
  if (!acct) throw new Error(`no ${BRANDS[brand].label} account named ${name}`);
  const lines = [];
  if (!keepFolder) {
    const w = await signedIn(acct, env).catch(() => ({ signedIn: false }));
    if (w.signedIn) {
      const bin = brandBin(brand, env);
      const r = bin ? spawnSync(bin, brand === 'claude' ? ['auth', 'logout'] : ['logout'], { env: envFor(brand, name, env), cwd: env.HOME, encoding: 'utf8', timeout: 30000 }) : { status: 1 };
      lines.push(r.status === 0 ? ['ok', `signed out ${w.email || ''}`.trim()] : ['manual', `could not sign it out; in a terminal: reinstall-brain sub run ${name} ${brand === 'claude' ? 'claude auth logout' : 'codex logout'}`]);
    }
  }
  const key = brand === 'claude' ? 'claudeDir' : 'codexDir';
  for (const p of vscodeProfiles(env)) {
    let uses = false;
    try { uses = fs.realpathSync(p[key]) === fs.realpathSync(acct.dir); } catch { uses = path.resolve(p[key]) === path.resolve(acct.dir); }
    if (uses) {
      const r = pointProfile(p.name, brand, 'default', env);
      lines.push([r.status === 'add' ? 'fix' : r.status, `VS Code profile "${p.name}" back on the default account${r.status === 'manual' ? `: ${r.line}` : ''}`]);
      if (p.id !== '__default__profile__') lines.push(['note', `if "${p.name}" is no longer needed: in VS Code, 'Profiles: Delete Profile' (VS Code has no command for it)`]);
    }
  }
  lines.push(...forget(name, brand, env).map(([st]) => [st, `forgot ${BRANDS[brand].label} ${name} (registry, pins, ladder)`]));
  if (keepFolder) lines.push(['ok', `its folder ${tilde(acct.dir, env)} is still there`]);
  else if (fs.existsSync(acct.dir)) lines.push(['ok', `moved ${tilde(acct.dir, env)} to the Trash (${tilde(moveToTrash(acct.dir, env), env)})`]);
  return lines;
}

/** Keep each account's registry note of its VS Code profile in step with a mapping just made. */
function syncProfileField(profile, accts, env) {
  const reg = loadRegistry(env);
  for (const [b, a] of Object.entries(accts)) if (a !== 'default') upsert(reg, b, a, { vscodeProfile: profile });
  saveRegistry(reg, env);
}

// ---- the ladder ----

/** The highest account on the ladder with confirmed room under the threshold. */
export async function nextWithRoom(env = process.env, { after, brand } = {}) {
  const usage = await import('../../hooks/usage.mjs');
  return usage.roomFor(brand, { env, except: after ? [after] : [], budgetMs: 4000 });
}

// ---- sign-in ----

/**
 * Sign in to an account, in its browser profile. Interactive: a person runs it in a terminal.
 * Claude honours $BROWSER, so the opener script gets the URL; Codex's plain login opens the default browser
 * itself, so ChatGPT uses device auth: the page opens in the right profile and the code is shown and copied.
 */
export async function login(name, brand, env = process.env) {
  const acct = findAccount(brand, name, env);
  if (!acct) throw new Error(`no ${BRANDS[brand].label} account named ${name}. Create it first: reinstall-brain sub add ${name} --brand ${brand}`);
  const bin = brandBin(brand, env);
  if (!bin) throw new Error(brand === 'claude' ? 'the claude command is not installed' : 'the codex command is not installed (npm i -g @openai/codex)');
  const aenv = envFor(brand, name, env);
  const browser = acct.browser || null;
  const where = browser ? `Chrome profile "${(chromeProfiles(env).find((c) => c.dir === browser.profile) || {}).name || browser.profile}"` : 'your default browser';
  let code;
  if (brand === 'claude') {
    aenv.BROWSER = path.join(HERE, 'open-url');
    if (browser) aenv.SUB_SWITCHER_BROWSER_PROFILE = browser.profile;
    else delete aenv.SUB_SWITCHER_BROWSER_PROFILE;
    process.stdout.write(`Signing in to Claude account ${name} in ${where}.\n`);
    const args = ['auth', 'login'];
    if (acct.email) args.push('--email', acct.email);
    code = await new Promise((r) => spawn(bin, args, { env: aenv, cwd: env.HOME, stdio: 'inherit' }).on('close', (c) => r(c ?? 1)));
  } else {
    process.stdout.write(`Signing in to ChatGPT account ${name} in ${where}, with a one-time code.\n`);
    code = await new Promise((resolve) => {
      const child = spawn(bin, ['login', '--device-auth'], { env: aenv, cwd: env.HOME, stdio: ['inherit', 'pipe', 'pipe'] });
      let seen = '';
      let opened = false;
      const onData = (b) => {
        process.stdout.write(b);
        seen += b.toString().replace(/\x1b\[[0-9;]*m/g, '');
        const url = seen.match(/https:\/\/auth\.openai\.com\/codex\/device\S*/)?.[0];
        const otc = seen.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4,6})\b/)?.[1];
        if (!opened && url && otc) {
          opened = true;
          const copied = spawnSync('pbcopy', { input: otc }).status === 0;
          openUrl(url, browser);
          process.stdout.write(`\n>> Opened ${url} in ${where}.${copied ? ` The code ${otc} is on the clipboard.` : ` Enter the code ${otc}.`}\n` +
            `>> If the page says device codes are off: ChatGPT Settings > Security > allow device code sign-in for Codex.\n\n`);
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('close', (c) => resolve(c ?? 1));
    });
  }
  const w = await signedIn(acct, env);
  if (w.signedIn) {
    const reg = loadRegistry(env);
    const prev = reg.accounts.find((a) => a.brand === brand && a.name === name)?.email;
    upsert(reg, brand, name, { email: w.email || prev, plan: w.plan || undefined });
    saveRegistry(reg, env);
    process.stdout.write(`\n${BRANDS[brand].label} ${name}: signed in as ${w.email || '(email not shown)'}${w.plan ? ` (${w.plan})` : ''}.\n`);
    if (prev && w.email && prev.toLowerCase() !== w.email.toLowerCase()) process.stdout.write(`Note: it was set up for ${prev}. If that was wrong, it now records ${w.email}.\n`);
    const twin = (await Promise.all(accounts(env).filter((a) => a.brand === brand && a.name !== name).map(async (a) => ({ a, w: await signedIn(a, env) }))))
      .find((x) => x.w.email && w.email && x.w.email.toLowerCase() === w.email.toLowerCase());
    if (twin) process.stdout.write(`Warning: ${w.email} is also signed in to ${twin.a.name}. Two accounts on one login is usually a mistake.\n`);
    return 0;
  }
  process.stdout.write(`\n${BRANDS[brand].label} ${name}: not signed in (exit ${code}).\n`);
  return code || 1;
}

// ---- switching ----

/** Shell lines to put a shell on <name>; with `here`, the folder's pin (or the machine default). */
export function envLines(name, brands, env = process.env, manual) {
  return shellExports(name, brands, env, { manual });
}
export function hereLines(folder, env = process.env) {
  const reg = loadRegistry(env);
  const pin = pinFor(realFolder(folder), reg);
  const lines = [];
  for (const brand of BRAND_NAMES) {
    let name = pin && findAccount(brand, pin.name, env, reg) ? pin.name : machineDefault(reg, brand);
    if (!findAccount(brand, name, env, reg)) name = 'default';
    lines.push(...shellExports(name, [brand], env));
  }
  lines.push(`export SUB_PIN=${shq(pin ? pin.folder : '')}`);
  return lines;
}

/** The shell hook. zsh and bash. Pins are matched in the shell itself (sub-pins.tsv), so `cd` costs no node start. */
export function shellInit(shell) {
  const pins = path.join(configDir(), 'sub-pins.tsv');
  const sw = path.join(configDir(), 'sub-switch');
  const common = `# reinstall-brain sub-switcher shell hook
export SUB_SHELL_PID=$$
sub() {
  case "$1" in
    use|here) local _o; _o="$(command reinstall-brain sub "$@" --shell)" && eval "$_o" && _sub_prompt ;;
    *) command reinstall-brain sub "$@" ;;
  esac
}
sub-switcher() { command reinstall-brain sub-switcher "$@"; _sub_hook; }
_sub_prompt() {
  local c="default" g="default"
  case "$CLAUDE_CONFIG_DIR" in */.claude-*) c="\${CLAUDE_CONFIG_DIR##*/.claude-}" ;; esac
  case "$CODEX_HOME" in */.codex-*) g="\${CODEX_HOME##*/.codex-}" ;; esac
  if [ "$c" = default ] && [ "$g" = default ]; then SUB_PROMPT=""
  elif [ "$c" = "$g" ]; then SUB_PROMPT="[$c] "
  elif [ "$g" = default ]; then SUB_PROMPT="[claude:$c] "
  elif [ "$c" = default ]; then SUB_PROMPT="[chatgpt:$g] "
  else SUB_PROMPT="[claude:$c chatgpt:$g] "; fi
}
_sub_pin_for() {
  local d; d="$(pwd -P)"
  [ -f ${shq(pins)} ] || { echo ""; return; }
  while IFS="$(printf '\\t')" read -r f n; do
    case "$d/" in "$f"/*) echo "$f"; return ;; esac
  done < ${shq(pins)}
  echo ""
}
_sub_hook() {
  if [ -f ${shq(sw)}.$$ ]; then . ${shq(sw)}.$$; rm -f ${shq(sw)}.$$; _sub_prompt; return; fi
  [ -n "$SUB_MANUAL" ] && return
  local p; p="$(_sub_pin_for)"
  if [ "$p" != "\${SUB_PIN-unset}" ]; then
    eval "$(command reinstall-brain sub env --here --shell)"; _sub_prompt
  fi
}
# A new shell: a VS Code profile's own CLAUDE_CONFIG_DIR / CODEX_HOME stands unless a pin says otherwise.
if [ -z "$CLAUDE_CONFIG_DIR$CODEX_HOME" ] || [ -n "$(_sub_pin_for)" ]; then
  eval "$(command reinstall-brain sub env --here --shell)"
else
  export SUB_PIN="$(_sub_pin_for)"
fi
_sub_prompt
`;
  if (shell === 'bash') return common + `PROMPT_COMMAND="_sub_hook\${PROMPT_COMMAND:+;$PROMPT_COMMAND}"\n`;
  return common + `autoload -Uz add-zsh-hook\nadd-zsh-hook precmd _sub_hook\n`;
}

/** The menu asks the shell it was started from to switch: a one-shot file the hook reads at the next prompt. */
export function requestSwitch(lines, env = process.env) {
  const pid = env.SUB_SHELL_PID;
  if (!pid) return false;
  fs.mkdirSync(configDir(env), { recursive: true });
  fs.writeFileSync(path.join(configDir(env), `sub-switch.${pid}`), lines.join('\n') + '\n');
  return true;
}

// ---- usage ----

export async function usageLines(env = process.env) {
  const usage = await import('../../hooks/usage.mjs');
  const rows = await usage.workerSubscriptions({ env, budgetMs: 5000 });
  const describe = row => {
    const window = (used, resets_at) => used == null ? null : { used, resets_at };
    const words = usage.figureWords({ five_hour: window(row.five, row.fiveReset), weekly: window(row.week, row.weekReset) });
    const status = row.availability === 'available' ? '' : ' (' + row.availability + ')';
    return (row.five == null && row.week == null ? 'no figure' : words) + status;
  };
  const out = ladder(env).map((a, i) => {
    const mark = activeName(a.brand, env) === a.name ? '*' : ' ';
    const provider = a.brand === 'claude' ? 'Claude' : 'Codex';
    const matches = rows.filter(r => r.provider === provider && (r.account === a.name || r.aliases.includes(a.name)));
    const summary = matches.map(r => (matches.length > 1 ? r.group + ' ' : '') + describe(r)).join(' · ');
    return `${mark}${String(i + 1).padStart(2)}. ${BRANDS[a.brand].label} ${a.name}: ${summary || 'no figure'}`;
  });
  for (const r of rows.filter(r => r.provider === 'Antigravity')) out.push(`    Antigravity ${r.group}: ${describe(r)}`);
  return out;
}

// ---- command line ----

const print = (lines) => lines.forEach(([s, t]) => process.stdout.write(`[${s}]${' '.repeat(Math.max(1, 7 - s.length))}${t}\n`));

export async function main(argv) {
  const { pos, opt } = parse(argv);
  const [verb = 'check', name, ...rest] = pos;
  const env = process.env;
  try {
    switch (verb) {
      case 'check':
      case 'list':
      case 'status': {
        const s = await survey(env);
        process.stdout.write(opt.json ? JSON.stringify(s, null, 2) + '\n' : formatSurvey(s) + '\n');
        return 0;
      }
      case 'add': {
        if (!name) die('add needs a name: sub add <name> --brand claude|chatgpt', 2);
        if (!opt.brand) die('add needs --brand claude or --brand chatgpt', 2);
        if (opt.profile && opt['create-profile'] && !findProfile(opt.profile, env)) {
          print(await makeProfile(opt.profile, { folder: opt.folder }, env));
        }
        print(addAccount(name, opt.brand, { profile: opt.profile, browser: opt.browser, shareHistory: opt['share-history'], separateConfig: opt['separate-config'], label: opt.label }, env));
        const w = await signedIn(findAccount(opt.brand, name, env), env);
        process.stdout.write(`\nNext:\n  - ${w.signedIn ? `signed in as ${w.email}; nothing to do there.` : `sign in, in a terminal: reinstall-brain sub login ${name} --brand ${opt.brand}`}\n`);
        if (opt.profile) process.stdout.write(`  - in the project's VS Code window: 'Profiles: Switch Profile' -> ${opt.profile}, then 'Developer: Reload Window'.\n`);
        return 0;
      }
      case 'set': {
        if (!name || !opt.brand) die('set needs a name and --brand', 2);
        print(setAccount(name, opt.brand, { profile: opt.profile, browser: opt.browser, label: opt.label }, env));
        return 0;
      }
      case 'forget': {
        if (!name || !opt.brand) die('forget needs a name and --brand', 2);
        print(forget(name, opt.brand, env));
        return 0;
      }
      case 'rm':
      case 'remove': {
        if (!name) die('rm needs a name: sub rm <name> --brand claude|chatgpt', 2);
        const [brand] = opt.brand ? [opt.brand] : pickBrands(name, null, env).length === 1 ? pickBrands(name, null, env) : die(`${name} exists for both brands: add --brand claude or --brand chatgpt`, 2);
        const acct = findAccount(brand, name, env) || die(`no ${BRANDS[brand]?.label || brand} account named ${name}`);
        if (!opt.yes) {
          if (!process.stdin.isTTY) die(`removing signs ${name} out and moves ${tilde(acct.dir, env)} to the Trash; add --yes to do it (or --keep-folder to forget it only)`, 2);
          process.stdout.write(`Remove ${BRANDS[brand].label} ${name}: ${opt['keep-folder'] ? 'forget it, keeping its folder' : `sign it out and move ${tilde(acct.dir, env)} to the Trash`}? [y/N] `);
          const ans = await new Promise((r) => process.stdin.once('data', (b) => r(String(b).trim())));
          process.stdin.pause();
          if (!/^y(es)?$/i.test(ans)) { process.stdout.write('Left as it was.\n'); return 1; }
        }
        print(await removeAccount(name, brand, { keepFolder: !!opt['keep-folder'] }, env));
        return 0;
      }
      case 'vscode': {
        const accts = {};
        for (const b of BRAND_NAMES) {
          if (opt[b] === undefined) continue;
          if (!findAccount(b, opt[b], env)) die(`no ${BRANDS[b].label} account named ${opt[b]}`);
          accts[b] = opt[b];
        }
        if (name === 'new') {
          const [prof] = rest;
          if (!prof) die('vscode new "<profile>" [--folder F] [--claude A] [--chatgpt A]', 2);
          print(await makeProfile(prof, { folder: opt.folder, accounts: accts }, env));
          syncProfileField(prof, accts, env);
          return 0;
        }
        if (name === 'map') {
          const [prof] = rest;
          if (!prof || !Object.keys(accts).length) die('vscode map "<profile>" --claude <account> and/or --chatgpt <account>', 2);
          for (const [b, a] of Object.entries(accts)) { const r = pointProfile(prof, b, a, env); print([[r.status, r.line]]); }
          syncProfileField(prof, accts, env);
          return 0;
        }
        if (name === 'open') {
          const [prof, folder] = rest;
          if (!prof || !folder) die('vscode open "<profile>" <folder>', 2);
          print([openInProfile(prof, folder, env)]);
          return 0;
        }
        if (name) die('vscode, vscode new, vscode map or vscode open', 2);
        const map = profileMap(env);
        if (opt.json) { process.stdout.write(JSON.stringify(map, null, 2) + '\n'); return 0; }
        for (const p of map) {
          process.stdout.write(`"${p.name}"\n    Claude:   ${p.claude}\n    ChatGPT:  ${p.chatgpt}\n    folders:  ${p.isDefault ? 'every folder not tied to another profile' : p.folders.join(', ') || 'none yet'}\n`);
        }
        return 0;
      }
      case 'ladder': {
        const reg = loadRegistry(env);
        if (name === 'set') {
          setLadder(reg, rest, env);
          saveRegistry(reg, env);
        } else if (name === 'move') {
          const [k, where] = rest;
          if (!parseKey(k) || !where) die('ladder move <brand/name> <n|up|down|top|bottom>', 2);
          moveOnLadder(reg, k, where, env);
          saveRegistry(reg, env);
        } else if (name) die('ladder, ladder set <brand/name>..., or ladder move <brand/name> <place>', 2);
        const list = ladder(env, loadRegistry(env));
        if (opt.json) { process.stdout.write(JSON.stringify(list.map(keyOf)) + '\n'); return 0; }
        list.forEach((a, i) => process.stdout.write(`${String(i + 1).padStart(2)}. ${keyOf(a)}${a.label ? `  "${a.label}"` : ''}\n`));
        return 0;
      }
      case 'next': {
        const hit = await nextWithRoom(env, { after: opt.after, brand: opt.brand });
        if (opt.json) { process.stdout.write(JSON.stringify(hit ? { brand: hit.brand, name: hit.name, key: hit.key } : null) + '\n'); return 0; }
        process.stdout.write(hit ? `${hit.key}\n` : 'no account has room\n');
        return hit ? 0 : 1;
      }
      case 'login': {
        if (!name) die('login needs a name', 2);
        if (!process.stdin.isTTY && !opt.yes) die('login is interactive: a person runs it in a terminal (it opens a browser and waits).');
        let code = 0;
        for (const b of pickBrands(name, opt.brand, env)) code = (await login(name, b, env)) || code;
        return code;
      }
      case 'use': {
        if (!name) die('use needs a name', 2);
        const brands = pickBrands(name, opt.brand, env);
        const lines = envLines(name, brands, env, true);
        if (opt.shell) { process.stdout.write(lines.join('\n') + '\n'); return 0; }
        process.stderr.write('sub use changes the shell it runs in, which needs the shell hook. Add this line to ~/.zshrc, then open a new terminal:\n' +
          '  eval "$(reinstall-brain sub shell-init zsh)"\nFor this one shell now:  eval "$(reinstall-brain sub env ' + name + ')"\n');
        return 1;
      }
      case 'here': {
        // Back to the folder's pin or the machine default (undoes a manual `use`).
        process.stdout.write(['unset SUB_MANUAL', ...hereLines(process.cwd(), env)].join('\n') + '\n');
        return 0;
      }
      case 'env': {
        if (opt.here) { process.stdout.write(hereLines(process.cwd(), env).join('\n') + '\n'); return 0; }
        if (!name) die('env needs a name, or --here', 2);
        process.stdout.write(envLines(name, pickBrands(name, opt.brand, env), env).join('\n') + '\n');
        return 0;
      }
      case 'default': {
        if (!name) die('default needs a name', 2);
        const reg = loadRegistry(env);
        for (const b of pickBrands(name, opt.brand, env)) {
          if (name === 'default') delete reg.default[b];
          else reg.default[b] = name;
          process.stdout.write(`[ok]    new shells start on ${BRANDS[b].label} ${name}\n`);
        }
        saveRegistry(reg, env);
        return 0;
      }
      case 'pin': {
        if (!name) die('pin needs a name', 2);
        pickBrands(name, opt.brand, env);
        const folder = realFolder(opt.folder || process.cwd());
        const reg = loadRegistry(env);
        reg.pins[folder] = name;
        saveRegistry(reg, env);
        process.stdout.write(`[ok]    ${tilde(folder, env)} and the folders under it use ${name} (${brandsFor(name, env).map((b) => BRANDS[b].label).join(' and ')}) in a shell with the hook\n`);
        return 0;
      }
      case 'unpin': {
        const folder = realFolder(opt.folder || name || process.cwd());
        const reg = loadRegistry(env);
        const hit = pinFor(folder, reg);
        if (!hit) { process.stdout.write('[ok]    no pin covers this folder\n'); return 0; }
        delete reg.pins[hit.folder];
        saveRegistry(reg, env);
        process.stdout.write(`[ok]    unpinned ${tilde(hit.folder, env)}\n`);
        return 0;
      }
      case 'relink': {
        if (!name) die('relink needs a name', 2);
        const acct = findAccount('chatgpt', name, env);
        if (!acct) die(`no ChatGPT account named ${name}`);
        for (const f of brokenShares(acct, env)) process.stdout.write(`[fix]   ${f} shared again; its own copy kept as ${tilde(relink(acct, f, env), env)}\n`);
        return 0;
      }
      case 'run': {
        if (!name) die('run needs a name: sub run <name> claude|codex [args...]', 2);
        const [tool, ...args] = rest;
        const brand = tool === 'codex' ? 'chatgpt' : tool === 'claude' ? 'claude' : die('run needs the tool: claude or codex', 2);
        if (!findAccount(brand, name, env)) die(`no ${BRANDS[brand].label} account named ${name}`);
        const bin = brandBin(brand, env) || die(`${tool} is not installed`);
        const r = spawnSync(bin, args, { env: envFor(brand, name, env), stdio: 'inherit' });
        return r.status ?? 1;
      }
      case 'usage': {
        process.stdout.write((await usageLines(env)).join('\n') + '\n');
        return 0;
      }
      case 'shell-init': {
        process.stdout.write(shellInit(name || 'zsh'));
        return 0;
      }
      case 'help':
        process.stdout.write(HELP);
        return 0;
      default:
        die(`unknown verb ${verb}. reinstall-brain sub help lists them.`, 2);
    }
  } catch (e) {
    die(e.message);
  }
  return 0;
}

const isMain = (() => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname); } catch { return false; }
})();
if (isMain) main(process.argv.slice(2)).then((c) => process.exit(c ?? 0));
