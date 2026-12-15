// reinstall-brain sub-switcher: the arrow-key menu. Every action is a function from sub.mjs or core.mjs,
// the same ones the scriptable `reinstall-brain sub` verbs run.
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import {
  BRANDS, BRAND_NAMES, tilde, accountDir, validName, loadRegistry, saveRegistry, findAccount, brandsFor, machineDefault,
  chromeProfiles, nextChromeProfileDir, openUrl, vscodeProfiles, pinFor, realFolder, accounts,
} from './core.mjs';
import { survey, formatSurvey, addAccount, setAccount, forget, login, envLines, requestSwitch, hereLines, removeAccount } from './sub.mjs';
import { relink, ladder, keyOf, setLadder, makeProfile, profileMap, openInProfile, pointProfile, upsert, vscodeBin } from './core.mjs';

const out = process.stdout;
const C = out.isTTY && !process.env.NO_COLOR
  ? { dim: (s) => `\x1b[2m${s}\x1b[22m`, bold: (s) => `\x1b[1m${s}\x1b[22m`, inv: (s) => `\x1b[7m${s}\x1b[27m`, green: (s) => `\x1b[32m${s}\x1b[39m`, yellow: (s) => `\x1b[33m${s}\x1b[39m`, red: (s) => `\x1b[31m${s}\x1b[39m` }
  : { dim: (s) => s, bold: (s) => s, inv: (s) => `> ${s}`, green: (s) => s, yellow: (s) => s, red: (s) => s };

// ---- terminal primitives ----

let rawOn = false;
function raw(on) {
  if (!process.stdin.isTTY || rawOn === on) return;
  process.stdin.setRawMode(on);
  rawOn = on;
  if (on) process.stdin.resume();
  else {
    queue.length = 0;
    process.stdin.pause();
  }
}
function restore() {
  raw(false);
  if (out.isTTY) out.write('\x1b[?25h');
}
process.on('exit', restore);
readline.emitKeypressEvents(process.stdin);

// One listener for the whole run, feeding a queue: keys that arrive together (a held arrow, a paste)
// are all kept, never dropped between two reads.
const queue = [];
let waiting = null;
let listening = false;
function onKey(str, k = {}) {
  if (k.ctrl && k.name === 'c') {
    restore();
    out.write('\n');
    process.exit(130);
  }
  if (!rawOn) return; // a readline prompt owns the keys
  const ev = { str, name: k.name, ctrl: k.ctrl };
  if (waiting) {
    const w = waiting;
    waiting = null;
    w(ev);
  } else queue.push(ev);
}
function key() {
  if (!listening) {
    process.stdin.on('keypress', onKey);
    listening = true;
  }
  if (queue.length) return Promise.resolve(queue.shift());
  return new Promise((resolve) => (waiting = resolve));
}
const clear = () => out.write('\x1b[2J\x1b[H');

/**
 * Pick one item with the arrow keys. items: [{ label, hint?, value, disabled? }] or { section: 'text' }.
 * Enter picks; esc, q or ← goes back (null). Number keys 1-9 jump.
 */
async function select(title, items, { info = [], footer = '' } = {}) {
  const pickable = items.map((it, i) => (it.section !== undefined || it.disabled ? -1 : i)).filter((i) => i >= 0);
  if (!pickable.length) return null;
  let at = 0;
  raw(true);
  out.write('\x1b[?25l');
  for (;;) {
    clear();
    out.write(`${C.bold(title)}\n`);
    for (const l of info) out.write(`${l}\n`);
    out.write('\n');
    let n = 0;
    items.forEach((it, i) => {
      if (it.section !== undefined) { out.write(`${it.section ? C.dim(it.section) : ''}\n`); return; }
      const num = it.disabled ? '  ' : `${++n <= 9 ? n : ' '} `;
      const line = `${it.label}${it.hint ? '  ' + C.dim(it.hint) : ''}`;
      out.write(i === pickable[at] ? `${C.dim(num)}${C.inv(' ' + it.label + ' ')}${it.hint ? '  ' + C.dim(it.hint) : ''}\n` : `${C.dim(num)} ${it.disabled ? C.dim(line) : line}\n`);
    });
    out.write(`\n${C.dim(footer || '↑↓ move · enter choose · esc back · ctrl-c quit')}\n`);
    const k = await key();
    if (k.name === 'up' || k.str === 'k') at = (at - 1 + pickable.length) % pickable.length;
    else if (k.name === 'down' || k.str === 'j' || k.name === 'tab') at = (at + 1) % pickable.length;
    else if (k.name === 'return') { out.write('\x1b[?25h'); return items[pickable[at]].value; }
    else if (k.name === 'escape' || k.str === 'q' || k.name === 'left') { out.write('\x1b[?25h'); return null; }
    else if (k.str && /^[1-9]$/.test(k.str) && Number(k.str) <= pickable.length) at = Number(k.str) - 1;
  }
}

/** A line of text. Returns null on esc. */
async function input(prompt, { initial = '', validate = () => null, hint = '' } = {}) {
  raw(false);
  for (;;) {
    const rl = readline.createInterface({ input: process.stdin, output: out, terminal: true });
    const answer = await new Promise((resolve) => {
      rl.question(`${prompt}${hint ? ' ' + C.dim(hint) : ''}${initial ? C.dim(` [${initial}]`) : ''}: `, resolve);
      rl.on('SIGINT', () => { rl.close(); restore(); out.write('\n'); process.exit(130); });
    });
    rl.close();
    const v = (answer.trim() || initial).trim();
    const bad = validate(v);
    if (!bad) return v;
    out.write(`  ${C.red(bad)}\n`);
  }
}

async function pause(text = 'Press any key to go on.') {
  out.write(`\n${C.dim(text)}`);
  raw(true);
  await key();
}

/** Run something that owns the terminal (a sign-in): leave raw mode, then wait for a key. */
async function handOver(title, fn) {
  raw(false);
  clear();
  out.write(`${C.bold(title)}\n\n`);
  let res;
  try {
    res = await fn();
  } catch (e) {
    out.write(`${C.red(e.message)}\n`);
  }
  await pause();
  return res;
}

// ---- words ----

const brandLabel = (b) => BRANDS[b].label.padEnd(8);
function accountLine(r) {
  const who = r.signedIn ? `${r.email}${r.plan ? ` (${r.plan})` : ''}` : C.yellow('not signed in');
  const marks = [r.active && C.green('this shell'), r.machineDefault && r.name !== 'default' && 'default', r.pinnedHere && 'pinned here'].filter(Boolean);
  return { label: `${String(r.rank).padStart(2)}. ${brandLabel(r.brand)}${r.name.padEnd(12)}`, hint: `${who}${r.label ? `  "${r.label}"` : ''}${marks.length ? '  · ' + marks.join(' · ') : ''}` };
}

// ---- screens ----

async function main() {
  if (!process.stdin.isTTY || !out.isTTY) {
    out.write(formatSurvey(await survey()) + '\n');
    out.write('\n(sub-switcher is a menu for a terminal; `reinstall-brain sub help` lists the scriptable verbs.)\n');
    return 0;
  }
  let status = '';
  for (;;) {
    clear();
    out.write(C.dim('Reading accounts…'));
    const s = await survey();
    const items = [{ section: 'Accounts, in ladder order (the first with room is used first)' }];
    for (const r of s.accounts) items.push({ ...accountLine(r), value: { kind: 'account', brand: r.brand, name: r.name } });
    items.push({ section: '' }, { section: 'Actions' });
    items.push({ label: 'Add an account', value: { kind: 'add' } });
    items.push({ label: 'Worker preferences', hint: 'routing mode, learning and ranked choices by role', value: {kind:'workers'} });
    items.push({ label: 'Priority ladder', hint: 'the order accounts are used in, across both brands', value: { kind: 'ladder' } });
    items.push({ label: 'VS Code profiles', hint: 'which accounts each profile runs on; make a new one', value: { kind: 'vscode' } });
    items.push({ label: 'Switch this shell', hint: s.shellHook ? '' : '(needs the shell hook)', value: { kind: 'switch' } });
    items.push({ label: 'Machine default', hint: 'the account new shells start on', value: { kind: 'default' } });
    items.push({ label: 'Pin this folder', hint: tilde(realFolder(process.cwd())), value: { kind: 'pin' } });
    items.push({ label: 'Full check', hint: s.problems.length ? `${s.problems.length} need attention` : '', value: { kind: 'check' } });
    if (!s.shellHook) items.push({ label: 'Set up the shell hook', hint: 'so `sub use` and pins work', value: { kind: 'hook' } });
    items.push({ label: 'Quit', value: { kind: 'quit' } });
    const info = [];
    if (s.problems.length) info.push(C.yellow(`${s.problems.length} thing${s.problems.length > 1 ? 's' : ''} need${s.problems.length > 1 ? '' : 's'} attention: Full check`));
    if (status) info.push(C.green(status));
    status = '';
    const v = await select('sub-switcher · Claude and ChatGPT subscriptions', items, { info });
    if (!v || v.kind === 'quit') { clear(); return 0; }
    if (v.kind === 'account') status = (await accountScreen(v.brand, v.name, s)) || '';
    else if (v.kind === 'add') status = (await addFlow()) || '';
    else if (v.kind === 'workers') {
      try { await workerMenu(); } catch(e) { status = e.message; }
    }
    else if (v.kind === 'ladder') status = (await ladderFlow()) || '';
    else if (v.kind === 'vscode') status = (await profilesFlow()) || '';
    else if (v.kind === 'switch') status = (await switchFlow(s)) || '';
    else if (v.kind === 'default') status = (await defaultFlow(s)) || '';
    else if (v.kind === 'pin') status = (await pinFlow(s)) || '';
    else if (v.kind === 'check') { raw(false); clear(); out.write(formatSurvey(s) + '\n'); await pause(); }
    else if (v.kind === 'hook') {
      raw(false); clear();
      out.write(`Add this line to ~/.zshrc (or ~/.bashrc with bash), then open a new terminal:\n\n  ${C.bold('eval "$(reinstall-brain sub shell-init zsh)"')}\n\n` +
        `It gives you:\n  sub use <name>       switch this shell (both brands that have the name)\n  sub here             back to this folder's pin or the machine default\n` +
        `  pins                 a pinned folder switches as you cd into it\n  $SUB_PROMPT          "[work] " when off the default; add it to your prompt if you like\n`);
      await pause();
    }
  }
}

async function accountScreen(brand, name, s) {
  for (;;) {
    const r = (await survey()).accounts.find((a) => a.brand === brand && a.name === name);
    if (!r) return '';
    const reg = loadRegistry();
    const entry = reg.accounts.find((a) => a.brand === brand && a.name === name) || {};
    const chrome = chromeProfiles();
    const bp = entry.browser ? chrome.find((c) => c.dir === entry.browser.profile) : null;
    const info = [
      `${C.dim('folder')}      ${r.dir}`,
      `${C.dim('signed in')}   ${r.signedIn ? `${r.email}${r.plan ? ` (${r.plan})` : ''}` : C.yellow('nobody')}`,
      `${C.dim('browser')}     ${entry.browser ? `Chrome "${bp?.name || entry.browser.profile}"${bp?.email ? ` (${bp.email})` : ''}` : 'default browser'}`,
      `${C.dim('VS Code')}     ${r.vscodeProfiles.map((p) => `"${p.name}"`).join(', ') || 'no profile'}`,
    ];
    if (r.historySharedWith) info.push(`${C.dim('history')}     shared with ${r.historySharedWith}`);
    for (const f of r.brokenShares) info.push(C.yellow(`${f} is no longer shared with the default account`));
    const items = [
      { label: r.signedIn ? 'Sign in again' : 'Sign in', hint: `opens in ${entry.browser ? 'its Chrome profile' : 'the default browser'}`, value: 'login' },
      { label: 'Browser profile', hint: 'which Chrome profile its sign-in opens in', value: 'browser' },
      { label: 'VS Code profile', hint: 'the profile that runs on this account', value: 'vscode' },
      { label: 'Label', hint: entry.label || '(none)', value: 'label' },
      { label: 'Use in this shell', value: 'use' },
      { label: 'Make machine default', hint: r.machineDefault ? '(it is)' : '', value: 'default', disabled: r.machineDefault },
      { label: 'Pin this folder to it', value: 'pin' },
    ];
    if (r.brokenShares.length) items.push({ label: 'Share config with the default again', value: 'relink' });
    if (name !== 'default') items.push({ label: 'Remove this account', hint: 'sign it out, folder to the Trash', value: 'forget' });
    items.push({ label: 'Back', value: 'back' });
    const v = await select(`${BRANDS[brand].label} account ${name}`, items, { info });
    if (!v || v === 'back') return '';
    if (v === 'login') await handOver(`Sign in: ${BRANDS[brand].label} ${name}`, () => login(name, brand));
    else if (v === 'browser') {
      const b = await pickBrowser(entry.browser?.profile);
      if (b !== undefined) setAccount(name, brand, { browser: b });
    } else if (v === 'vscode') {
      const p = await pickVscode(r.vscodeProfiles[0]?.name || entry.vscodeProfile || name);
      if (p) await showLines(`VS Code profile for ${BRANDS[brand].label} ${name}`, setAccount(name, brand, { profile: p }),
        [`In the project's VS Code window: 'Profiles: Switch Profile' -> ${p}, then 'Developer: Reload Window'.`]);
    } else if (v === 'label') {
      raw(false); clear();
      const l = await input('Label (a few words, e.g. "client work")', { initial: entry.label || '' });
      setAccount(name, brand, { label: l });
    } else if (v === 'use') return switchTo(name, [brand]);
    else if (v === 'default') {
      const reg2 = loadRegistry();
      if (name === 'default') delete reg2.default[brand];
      else reg2.default[brand] = name;
      saveRegistry(reg2);
      return `New shells start on ${BRANDS[brand].label} ${name}.`;
    } else if (v === 'pin') return pinTo(name);
    else if (v === 'relink') {
      const acct = findAccount(brand, name);
      const kept = r.brokenShares.map((f) => relink(acct, f));
      return `Shared again; the old copies are kept as ${kept.map((k) => tilde(k)).join(', ')}.`;
    } else if (v === 'forget') {
      const how = await select(`Remove ${BRANDS[brand].label} ${name}?`, [
        { label: 'Remove it', hint: `sign it out, point its VS Code profiles back at the default, move ${r.dir} to the Trash`, value: 'remove' },
        { label: 'Forget it only', hint: `take it off the list; ${r.dir} and its sessions stay`, value: 'forget' },
        { label: 'Keep it', value: null },
      ], { info: r.historySharedWith ? [C.dim(`Its history is shared with ${r.historySharedWith}: those sessions live there and stay.`)] : [] });
      if (!how) continue;
      let lines;
      try {
        lines = await removeAccount(name, brand, { keepFolder: how === 'forget' });
      } catch (e) {
        lines = [['error', e.message]];
      }
      await showLines(`${how === 'remove' ? 'Removed' : 'Forgot'} ${BRANDS[brand].label} ${name}`, lines);
      return `${how === 'remove' ? 'Removed' : 'Forgot'} ${BRANDS[brand].label} ${name}.`;
    }
  }
}

/** undefined: cancelled; null: the default browser; else the Chrome profile folder. */
async function pickBrowser(current) {
  const chrome = chromeProfiles();
  const items = chrome.map((c) => ({ label: c.name, hint: `${c.email || 'no Google sign-in'} · ${c.dir}${c.dir === current ? ' · current' : ''}`, value: c.dir }));
  items.push({ label: 'A new Chrome profile', hint: 'for a login that should never share cookies with another', value: '__new__' });
  items.push({ label: 'Default browser', hint: 'no profile', value: '__none__' });
  const v = await select('Which browser profile should its sign-in open in?', items, {
    info: [C.dim('One Chrome profile per account keeps each login in its own cookies, so a sign-in never lands on the wrong account.')],
  });
  if (v === null) return undefined;
  if (v === '__none__') return null;
  if (v === '__new__') {
    const dir = nextChromeProfileDir();
    openUrl('chrome://newtab', { profile: dir });
    raw(false); clear();
    out.write(`Opened a new Chrome window on a fresh profile ("${dir}").\nName it if you like (the person icon, top right). Signing in to Google there is optional.\n`);
    await pause();
    return dir;
  }
  return v;
}

async function pickVscode(suggest) {
  const profs = vscodeProfiles();
  const items = profs.map((p) => ({ label: p.name, hint: p.folders.slice(0, 2).join(', '), value: p.name }));
  items.push({ label: 'A new profile', hint: 'you create it in VS Code first', value: '__new__' });
  const v = await select('Which VS Code profile should run on this account?', items, {
    info: [C.dim('VS Code remembers a profile per folder, so the profile decides the account for every project opened in it.')],
  });
  if (v !== '__new__') return v;
  return newProfileFlow(suggest);
}

/** Make a VS Code profile from the menu: name, a folder to open in it, then code --profile and the fill. */
async function newProfileFlow(suggest = '', accounts = {}) {
  raw(false); clear();
  out.write(`${C.bold('A new VS Code profile')}\n${C.dim('Made with your Default profile\'s extensions, settings, keybindings and snippets. A VS Code window opens on it.')}\n\n`);
  if (!vscodeBin()) {
    out.write(C.yellow("VS Code's `code` command was not found. In VS Code: 'Profiles: Create Profile', copy from Default.\n"));
    await pause();
    return null;
  }
  const taken = new Set(vscodeProfiles().map((p) => p.name.toLowerCase()));
  const name = await input('Profile name', { initial: suggest && !taken.has(suggest.toLowerCase()) ? suggest : '', validate: (x) => (!x ? 'a name' : /[\\/]/.test(x) ? 'no slashes' : taken.has(x.toLowerCase()) ? `"${x}" exists already` : null) });
  const folder = await input('Folder to open in it', { initial: tilde(realFolder(process.cwd())), hint: '(it opens in this profile from now on; - for none)' });
  const lines = await handOver(`Making VS Code profile "${name}"`, async () => {
    out.write(C.dim('Opening VS Code, then installing the Default profile\'s extensions into it (a minute or two)…\n\n'));
    const res = await makeProfile(name, { folder: folder === '-' ? undefined : folder, accounts });
    for (const [st, t] of res) out.write(`${st === 'manual' || st === 'todo' ? C.yellow(`[${st}]`) : C.green(`[${st}]`)} ${t}\n`);
    return res;
  });
  return lines ? name : null;
}

/** Every VS Code profile and the accounts it runs on; pick one to change it, or make a new one. */
async function profilesFlow() {
  for (;;) {
    const map = profileMap();
    const items = map.map((p) => ({
      label: `"${p.name}"`,
      hint: `Claude: ${p.claude} · ChatGPT: ${p.chatgpt} · ${p.isDefault ? 'every other folder' : `${p.folders.length} folder${p.folders.length === 1 ? '' : 's'}`}`,
      value: p.name,
    }));
    items.push({ section: '' }, { label: 'Make a new profile', hint: "filled from Default, pointed at the accounts you pick", value: '__new__' }, { label: 'Back', value: null });
    const v = await select('VS Code profiles', items, { info: [C.dim('A VS Code profile runs on one Claude and one ChatGPT account. VS Code opens each folder in the profile it was last opened in.')] });
    if (!v) return '';
    if (v === '__new__') {
      const claude = await pickAccount('claude', 'Which Claude account should the new profile run on?');
      if (claude === undefined) continue;
      const chatgpt = await pickAccount('chatgpt', 'Which ChatGPT account should it run on?');
      if (chatgpt === undefined) continue;
      const accts = {};
      if (claude) accts.claude = claude;
      if (chatgpt) accts.chatgpt = chatgpt;
      const name = await newProfileFlow(claude && claude !== 'default' ? claude : '', accts);
      if (name) noteProfile(name, accts);
      continue;
    }
    await profileScreen(v);
  }
}

/** undefined: cancelled; null: no such brand here; else the account name. */
async function pickAccount(brand, title, current) {
  const list = accounts().filter((a) => a.brand === brand);
  if (!list.length) return null;
  const v = await select(title, list.map((a) => ({ label: a.name, hint: `${a.email || ''}${a.name === current ? ' · now' : ''}`, value: a.name })));
  return v === null ? undefined : v;
}
function noteProfile(profile, accts) {
  const reg = loadRegistry();
  for (const [b, a] of Object.entries(accts)) if (a !== 'default') upsert(reg, b, a, { vscodeProfile: profile });
  saveRegistry(reg);
}

async function profileScreen(name) {
  for (;;) {
    const p = profileMap().find((x) => x.name === name);
    if (!p) return;
    const info = [
      `${C.dim('Claude')}     ${p.claude}`,
      `${C.dim('ChatGPT')}    ${p.chatgpt}  ${C.dim('(the integrated terminal)')}`,
      `${C.dim('folders')}    ${p.isDefault ? 'every folder not tied to another profile' : p.folders.join(', ') || 'none yet'}`,
    ];
    if (p.unreadable) info.push(C.yellow('Its settings.json has comments, so it is shown as default and changes print what to add by hand.'));
    const v = await select(`VS Code profile "${name}"`, [
      { label: 'Claude account', hint: p.claude, value: 'claude' },
      { label: 'ChatGPT account', hint: p.chatgpt, value: 'chatgpt' },
      { label: 'Open a folder in it', hint: 'the folder opens in this profile from now on', value: 'open' },
      { label: 'Back', value: null },
    ], { info });
    if (!v) return;
    if (v === 'claude' || v === 'chatgpt') {
      const a = await pickAccount(v, `Which ${BRANDS[v].label} account should "${name}" run on?`, p[v]);
      if (!a) continue;
      const r = pointProfile(name, v, a);
      if (a !== 'default') noteProfile(name, { [v]: a });
      await showLines(`VS Code profile "${name}"`, [[r.status, r.line]], ["Reload its windows ('Developer: Reload Window') for the change to reach them."]);
    } else if (v === 'open') {
      raw(false); clear();
      const folder = await input('Folder', { initial: tilde(realFolder(process.cwd())) });
      let line;
      try { line = openInProfile(name, folder); } catch (e) { line = ['error', e.message]; }
      await showLines(`VS Code profile "${name}"`, [line]);
    }
  }
}

async function showLines(title, lines, after = []) {
  raw(false); clear();
  out.write(`${C.bold(title)}\n\n`);
  for (const [s, t] of lines) out.write(`${s === 'todo' || s === 'manual' ? C.yellow(`[${s}]`) : C.green(`[${s}]`)} ${t}\n`);
  for (const l of after) out.write(`\n${l}\n`);
  await pause();
}

/** Reorder the ladder: enter picks an account up, the arrows carry it, enter puts it down; esc saves. */
async function ladderFlow() {
  const s = await survey();
  const byKey = new Map(s.accounts.map((r) => [`${r.brand}/${r.name}`, r]));
  const keys = ladder().map(keyOf);
  const start = keys.join(' ');
  let at = 0;
  let held = false;
  raw(true);
  out.write('\x1b[?25l');
  for (;;) {
    clear();
    out.write(`${C.bold('Priority ladder')}\n${C.dim('One order across every account. /orchestrate, /swarm and cross-model use the first with room, then the next.')}\n\n`);
    keys.forEach((k, i) => {
      const r = byKey.get(k);
      const who = r ? (r.signedIn ? `${r.email}${r.plan ? ` (${r.plan})` : ''}` : C.yellow('not signed in')) : '';
      const line = `${String(i + 1).padStart(2)}. ${brandLabel(k.split('/')[0])}${k.split('/')[1].padEnd(12)}`;
      out.write(i === at ? `${held ? C.green('⇅ ') : '  '}${C.inv(' ' + line + ' ')}  ${C.dim(who)}\n` : `   ${line}  ${C.dim(who)}\n`);
    });
    out.write(`\n${C.dim(held ? '↑↓ carry it · enter put it down' : '↑↓ move · enter pick up · t to the top · esc save and back')}\n`);
    const k = await key();
    if (k.name === 'up' || k.str === 'k') {
      if (held && at > 0) [keys[at - 1], keys[at]] = [keys[at], keys[at - 1]];
      at = Math.max(0, at - 1);
    } else if (k.name === 'down' || k.str === 'j') {
      if (held && at < keys.length - 1) [keys[at + 1], keys[at]] = [keys[at], keys[at + 1]];
      at = Math.min(keys.length - 1, at + 1);
    } else if (k.name === 'return' || k.name === 'space') held = !held;
    else if (k.str === 't' && !held) { keys.unshift(...keys.splice(at, 1)); at = 0; }
    else if (k.name === 'escape' || k.str === 'q' || k.name === 'left') {
      out.write('\x1b[?25h');
      if (keys.join(' ') === start) return '';
      const reg = loadRegistry();
      setLadder(reg, keys);
      saveRegistry(reg);
      return `Ladder saved: ${keys.map((x, i) => `${i + 1}. ${x}`).join('  ')}`;
    }
  }
}

async function addFlow() {
  const brand = await select('Add an account: which subscription?', [
    { label: 'Claude', hint: 'Claude Code, on a Pro/Max/Team plan', value: 'claude' },
    { label: 'ChatGPT', hint: 'Codex CLI, on a Plus/Pro/Team plan', value: 'chatgpt' },
  ]);
  if (!brand) return '';
  raw(false); clear();
  out.write(`${C.bold(`Add a ${BRANDS[brand].label} account`)}\n\n`);
  const taken = new Set(accounts().filter((a) => a.brand === brand).map((a) => a.name));
  const other = accounts().filter((a) => a.brand !== brand && !taken.has(a.name) && a.name !== 'default').map((a) => a.name);
  const name = await input('Short name', {
    hint: other.length ? `(lowercase; reuse ${other.join(', ')} to switch both brands together)` : '(lowercase, e.g. work)',
    validate: (v) => (v === 'default' ? '`default` is the plain folder itself' : !validName(v) ? 'letters, digits and dashes, lowercase' : taken.has(v) ? `${v} exists already` : null),
  });
  const label = await input('Label', { hint: '(optional, e.g. "client work")' });
  const browser = await pickBrowser();
  const profile = await pickVscode(name);
  let shareHistory;
  let separateConfig;
  if (brand === 'claude') {
    const v = await select('Session history', [
      { label: 'Separate', hint: "it can't see the other accounts' sessions and memories (a client's or an employer's)", value: null },
      { label: 'Shared with default', hint: 'the same work, another login: one session list', value: 'default' },
    ]);
    shareHistory = v || undefined;
  } else {
    const v = await select('Codex config, AGENTS.md and skills', [
      { label: 'Shared with default', hint: 'one place to change them; the sign-in and history stay its own', value: false },
      { label: 'Separate', hint: 'its own copy from now on', value: true },
    ]);
    separateConfig = v || undefined;
  }
  let lines;
  try {
    lines = addAccount(name, brand, { label, browser: browser || undefined, profile: profile || undefined, shareHistory, separateConfig });
  } catch (e) {
    await showLines('Could not add it', [['error', e.message]]);
    return '';
  }
  await showLines(`${BRANDS[brand].label} account ${name}`, lines, [`Folder: ${tilde(accountDir(brand, name))}`]);
  const go = await select(`Sign in to ${BRANDS[brand].label} ${name} now?`, [
    { label: 'Sign in now', hint: browser ? 'opens in its Chrome profile' : 'opens in the default browser', value: true },
    { label: 'Later', hint: `reinstall-brain sub login ${name} --brand ${brand}`, value: false },
  ]);
  if (go) await handOver(`Sign in: ${BRANDS[brand].label} ${name}`, () => login(name, brand));
  return `Added ${BRANDS[brand].label} ${name}.`;
}

function names(s) {
  const by = new Map();
  for (const r of s.accounts) by.set(r.name, [...(by.get(r.name) || []), r.brand]);
  return [...by].map(([name, brands]) => ({ name, brands }));
}

async function switchFlow(s) {
  const items = names(s).map(({ name, brands }) => ({ label: name, hint: brands.map((b) => BRANDS[b].label).join(' + '), value: name }));
  items.push({ label: "This folder's own", hint: 'its pin, or the machine default', value: '__here__' });
  const v = await select('Switch this shell to', items);
  if (!v) return '';
  if (v === '__here__') return requestSwitch(['unset SUB_MANUAL', ...hereLines(process.cwd())]) ? 'This shell goes back to its folder\'s account at the next prompt.' : hookMissing();
  return switchTo(v, brandsFor(v));
}
function switchTo(name, brands) {
  if (!requestSwitch(envLines(name, brands, process.env, true))) return hookMissing(name);
  return `This shell switches to ${name} (${brands.map((b) => BRANDS[b].label).join(' + ')}) when the menu closes.`;
}
function hookMissing(name) {
  return `No shell hook in this shell, so it can't be switched from here.${name ? ` For now: eval "$(reinstall-brain sub env ${name})"` : ''} To set the hook up: "Set up the shell hook".`;
}

async function defaultFlow(s) {
  const reg = loadRegistry();
  const items = names(s).map(({ name, brands }) => ({
    label: name, hint: brands.map((b) => `${BRANDS[b].label}${machineDefault(reg, b) === name ? ' (now)' : ''}`).join(' + '), value: name,
  }));
  const v = await select('New shells start on', items);
  if (!v) return '';
  for (const b of brandsFor(v)) {
    if (v === 'default') delete reg.default[b];
    else reg.default[b] = v;
  }
  saveRegistry(reg);
  return `New shells start on ${v}.`;
}

async function pinFlow(s) {
  const reg = loadRegistry();
  const here = realFolder(process.cwd());
  const cur = pinFor(here, reg);
  const items = names(s).map(({ name, brands }) => ({ label: name, hint: brands.map((b) => BRANDS[b].label).join(' + '), value: name }));
  if (cur) items.push({ label: 'Unpin', hint: `remove the pin on ${tilde(cur.folder)}`, value: '__unpin__' });
  const v = await select(`Pin ${tilde(here)} (and the folders under it) to`, items, {
    info: cur ? [C.dim(`Now: ${tilde(cur.folder)} -> ${cur.name}`)] : [],
  });
  if (!v) return '';
  if (v === '__unpin__') {
    delete reg.pins[cur.folder];
    saveRegistry(reg);
    return `Unpinned ${tilde(cur.folder)}.`;
  }
  return pinTo(v);
}
function pinTo(name) {
  const reg = loadRegistry();
  const here = realFolder(process.cwd());
  reg.pins[here] = name;
  saveRegistry(reg);
  return `${tilde(here)} is pinned to ${name}; a shell with the hook switches as you cd into it.`;
}

main().then((code) => { restore(); process.exit(code ?? 0); }).catch((e) => { restore(); process.stderr.write(`sub-switcher: ${e.stack || e.message}\n`); process.exit(1); });

async function workerMenu() {
  const {preferences} = await import('../workers.mjs');
  const {modes,efforts,undoPreferences} = await import('../preferences.mjs');
  for (;;) {
    const p = preferences();
    const roles = new Set(['default','mechanical','implementation','design','debugging','review','visual','research',...Object.keys(p.stacks)]);
    const role = await select('Worker preferences', [
      {label:'Mode · '+p.mode,value:'@mode'},
      {label:'Learning · '+(p.learning?'on':'off'),value:'@learn'},
      {label:'Undo learned ranking',value:'@undo'},
      ...Array.from(roles, key => ({label:key,hint:(p.stacks[key]?.length || 0)+' choices',value:key})),
    ]);
    if (!role) return;
    if (role === '@mode') {
      const mode = await select('Routing mode',modes.map(value=>({label:value,value})));
      if (mode) preferences(now=>({...now,mode}));
    } else if (role === '@learn') preferences(now=>({...now,learning:!now.learning}));
    else if (role === '@undo') preferences(undoPreferences);
    else {
      const list = [...(p.stacks[role] || [])];
      const action = await select(role, [
        ...list.map((r,i)=>({label:[r.provider,r.model,r.effort,r.account,r.pin?'pinned':r.disabled?'disabled':''].filter(Boolean).join(' · '),value:String(i)})),
        {label:'Add a choice',value:'add'}, {label:'Reset this role',value:'reset'},
      ]);
      if (!action) continue;
      if (action === 'add') {
        const provider = await select('Provider',['claude','codex','antigravity'].map(value=>({label:value,value})));
        if (!provider) continue;
        const model = await input('Exact model from your host catalog');
        if (!model) continue;
        const effort = await select('Effort',efforts.map(value=>({label:value,value})));
        if (!effort) continue;
        list.push({provider,model,effort});
      } else if (action === 'reset') list.length=0;
      else {
        const i = Number(action);
        const op = await select(list[i].model,['Move to top','Pin','Disable','Enable / unpin','Remove'].map(value=>({label:value,value})));
        if (!op) continue;
        if (op === 'Move to top') list.unshift(...list.splice(i,1));
        else if (op === 'Remove') list.splice(i,1);
        else {
          if (op === 'Pin') for (const r of list) r.pin=false;
          Object.assign(list[i],{pin:op==='Pin',disabled:op==='Disable'});
        }
      }
      preferences(now=>{
        const stacks = {...now.stacks};
        if (list.length) stacks[role]=list; else delete stacks[role];
        return {...now,stacks};
      });
    }
  }
}
