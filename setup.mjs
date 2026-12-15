#!/usr/bin/env node
// reinstall-brain: set up this machine from a git clone. Run once per machine, and again after
// moving the clone.
//
//   git clone https://github.com/Reinstall-Partners/reinstall-brain ~/dev/reinstall-brain
//   node ~/dev/reinstall-brain/setup.mjs [--hub <folder>] [--dry-run]
//
// It:
//   1. checks Node is 22.13 or newer (the built-in SQLite needs it; nothing native is compiled).
//   2. installs dependencies and builds the CLI (npm install runs the build).
//   3. points ~/.reinstall-brain at this clone (a symlink; a junction on Windows). Every wired folder
//      links its skills through that pointer, so a `git pull` here updates all of them at once.
//   4. puts `reinstall-brain` and `reinstall-hub` on your PATH with `npm link`, and writes shims in
//      ~/.reinstall-brain/shim/ that work from any process, PATH or not (skill preambles, hooks). `rb`, a
//      short name for reinstall-brain, is added beside them only when no other `rb` is on PATH or in npm's
//      global bin folder; otherwise setup says it skipped it.
//   5. with --hub <folder>: creates (or adopts) a hub there and wires its skills.
//   6. if Codex is installed (~/.codex exists): adds this brain's session hook to ~/.codex/hooks.json, so
//      Codex sessions load the brain like Claude Code's do. Codex asks you to trust a new hook once
//      (/hooks in the CLI, Settings > Hooks in the app). --no-codex skips it.
//
// Then: open the hub folder with your agent and run /hub, or `reinstall-hub connect <repo>`.
// Later: `reinstall-brain update` pulls, rebuilds and re-wires every hub.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const IS_WIN = process.platform === 'win32';
const HERE = fs.realpathSync(path.dirname(fileURLToPath(import.meta.url)));
const POINTER = path.join(os.homedir(), '.reinstall-brain');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const hubAt = (() => {
  const i = args.findIndex((a) => a === '--hub' || a.startsWith('--hub='));
  if (i < 0) return null;
  return args[i].includes('=') ? args[i].split('=')[1] : args[i + 1];
})();
if (args.includes('--help') || args.includes('-h')) {
  const src = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n');
  console.log(src.slice(1).filter((l) => l.startsWith('//')).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
  process.exit(0);
}

const say = (s) => console.log(s);
const run = (cmd, a, opts = {}) => {
  say(`  $ ${cmd} ${a.join(' ')}`);
  if (dryRun) return '';
  return execFileSync(cmd, a, { cwd: HERE, stdio: 'inherit', shell: IS_WIN, ...opts });
};

say(`reinstall-brain setup${dryRun ? ' (dry run: nothing will be changed)' : ''}\n`);

// 1. Node.
const [maj, min] = process.versions.node.split('.').map(Number);
if (maj < 22 || (maj === 22 && min < 13)) {
  console.error(`Node ${process.versions.node} is too old: reinstall-brain needs Node 22.13 or newer (for its built-in SQLite).`);
  process.exit(1);
}
say(`[ok] Node ${process.versions.node}`);

// 2. Build.
say('[build] installing dependencies and building the CLI');
// Scripts are skipped on install and the build is run by name: newer npm versions hold back
// lifecycle scripts (prepare) until they are approved.
run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund']);
run('npm', ['run', 'build']);

// 3. Pointer.
let st = null;
try {
  st = fs.lstatSync(POINTER);
} catch {}
const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};
if (!st) {
  if (!dryRun) fs.symlinkSync(HERE, POINTER, IS_WIN ? 'junction' : 'dir');
  say(`[link] ~/.reinstall-brain -> ${HERE}`);
} else if (!st.isSymbolicLink()) {
  console.error(`~/.reinstall-brain is a real folder, not a link. Move it aside, then re-run.`);
  process.exit(1);
} else if (real(POINTER) === HERE) {
  say(`[ok] ~/.reinstall-brain -> ${HERE}`);
} else {
  if (!dryRun) {
    try {
      fs.unlinkSync(POINTER);
    } catch {
      fs.rmdirSync(POINTER);
    }
    fs.symlinkSync(HERE, POINTER, IS_WIN ? 'junction' : 'dir');
  }
  say(`[relink] ~/.reinstall-brain -> ${HERE} (every wired folder follows)`);
}

// 4. PATH.
run('npm', ['link', '--ignore-scripts', '--no-audit', '--no-fund']);
let onPath = false;
try {
  execFileSync(IS_WIN ? 'where' : 'which', ['reinstall-brain'], { stdio: 'ignore' });
  onPath = true;
} catch {}
say(onPath ? '[ok] reinstall-brain and reinstall-hub are on your PATH' : `[note] reinstall-brain is not on this shell's PATH yet. Open a new terminal, or run it as: node ${path.join(HERE, 'dist', 'cli', 'brain.js')}`);

// 4b. Stable shims. A version manager (fnm, nvm, volta) can put npm's links on a PATH that only its
// own shells see, so an agent's tool runner, a skill preamble or a hook may not find the CLI. The
// shims in ~/.reinstall-brain/shim/ always work: they name node by its real path (falling back to
// any node on PATH) and run this clone's build.
if (!IS_WIN) {
  const shimDir = path.join(HERE, 'shim');
  let nodeBin = process.execPath;
  try { nodeBin = fs.realpathSync(process.execPath); } catch {}
  if (!dryRun) fs.mkdirSync(shimDir, { recursive: true });
  for (const [name, entry] of [['reinstall-brain', 'brain.js'], ['reinstall-hub', 'hub.js']]) {
    const body = `#!/bin/sh
# Written by reinstall-brain setup.mjs: runs the CLI without depending on PATH. Re-run setup after
# changing Node versions (it falls back to any node on PATH meanwhile).
NODE='${nodeBin.replace(/'/g, "'\\''")}'
[ -x "$NODE" ] || NODE=$(command -v node) || { echo "${name}: node not found; re-run setup.mjs" >&2; exit 127; }
exec "$NODE" '${path.join(HERE, 'dist', 'cli', entry).replace(/'/g, "'\\''")}' "$@"
`;
    if (!dryRun) {
      fs.writeFileSync(path.join(shimDir, name), body);
      fs.chmodSync(path.join(shimDir, name), 0o755);
    }
  }
  say(`[shim] ~/.reinstall-brain/shim/reinstall-brain and reinstall-hub (node: ${nodeBin})`);
}

// 4c. rb, only where the name is free (npm link would fail outright, linking nothing, if rb were a bin
// another package owns). `reinstall-brain update` does the same after each build.
{
  const mod = path.join(HERE, 'dist', 'core', 'alias.js');
  if (!fs.existsSync(mod)) {
    say('[note] rb: the build is not there yet (dry run); setup adds rb when the name is free');
  } else {
    const { linkShortName } = await import(pathToFileURL(mod).href);
    let binDir = null;
    try {
      const prefix = execFileSync('npm', ['prefix', '-g'], { encoding: 'utf8', shell: IS_WIN }).trim();
      binDir = IS_WIN ? prefix : path.join(prefix, 'bin');
    } catch {}
    const r = linkShortName({ name: 'rb', target: path.join(HERE, 'dist', 'cli', 'brain.js'), binDir, pathEnv: process.env.PATH ?? '', shimDir: IS_WIN ? undefined : path.join(HERE, 'shim'), dryRun });
    say(r.line);
  }
}

// 6. Codex: the session hook in ~/.codex/hooks.json (a JSON merge: other hooks are kept).
const CODEX = path.join(os.homedir(), '.codex');
if (!args.includes('--no-codex') && fs.existsSync(CODEX)) {
  const file = path.join(CODEX, 'hooks.json');
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (fs.existsSync(file)) {
      say(`[skip] ~/.codex/hooks.json is not valid JSON; add the reinstall-brain hook by hand (see README, Agents)`);
      cfg = null;
    }
  }
  if (cfg) {
    const command = 'node ~/.reinstall-brain/hooks/session-start.mjs --agent codex';
    cfg.hooks ??= {};
    const groups = Array.isArray(cfg.hooks.SessionStart) ? cfg.hooks.SessionStart : [];
    const ours = groups.flatMap((g) => g.hooks || []).find((h) => typeof h.command === 'string' && /reinstall-brain[\\/]+hooks[\\/]+session-start\.mjs/.test(h.command));
    if (ours && ours.command === command && ours.additionalContextLimit >= 20000) {
      say('[ok] Codex loads the brain at session start (~/.codex/hooks.json)');
    } else {
      if (ours) Object.assign(ours, { command, additionalContextLimit: 20000 });
      else groups.push({ matcher: 'startup|resume', hooks: [{ type: 'command', command, statusMessage: 'Loading the brain', additionalContextLimit: 20000 }] });
      cfg.hooks.SessionStart = groups;
      if (!dryRun) fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`);
      say('[codex] added the brain\'s session hook to ~/.codex/hooks.json. Open Codex once and trust it (/hooks, or Settings > Hooks): until then Codex skips it silently.');
    }
  }
}

// 7. Antigravity / Gemini: the session hook in ~/.gemini/config/hooks.json (and any T3 Code Antigravity
// profile dirs under ~/.t3/userdata/providers/antigravity/*), as a JSON merge so other hooks stay.
if (!args.includes('--no-antigravity') && !args.includes('--no-gemini')) {
  const homes = [];
  const seen = new Set();
  const addHome = (p) => {
    if (!p || !fs.existsSync(p)) return;
    const r = real(p) || p;
    if (seen.has(r)) return;
    seen.add(r);
    homes.push(p);
  };
  addHome(path.join(os.homedir(), '.gemini'));
  if (process.env.GEMINI_HOME) addHome(process.env.GEMINI_HOME);
  const t3Agy = path.join(os.homedir(), '.t3', 'userdata', 'providers', 'antigravity');
  if (fs.existsSync(t3Agy)) {
    try {
      for (const e of fs.readdirSync(t3Agy, { withFileTypes: true })) {
        if (e.isDirectory()) addHome(path.join(t3Agy, e.name));
      }
    } catch {}
  }
  const tilde = (p) => (p.startsWith(os.homedir() + path.sep) ? `~/${p.slice(os.homedir().length + 1).split(path.sep).join('/')}` : p);
  for (const GEMINI of homes) {
    const dir = path.join(GEMINI, 'config');
    const file = path.join(dir, 'hooks.json');
    let cfg = {};
    try {
      cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      if (fs.existsSync(file)) {
        say(`[skip] ${tilde(file)} is not valid JSON; add the reinstall-brain hook by hand (see README, Agents)`);
        cfg = null;
      }
    }
    if (cfg) {
      const command = 'node ~/.reinstall-brain/hooks/session-start.mjs --agent antigravity';
      const entry = cfg['reinstall-brain'];
      const handlers = Array.isArray(entry?.SessionStart) ? entry.SessionStart : [];
      const ours = handlers.find((h) => typeof h?.command === 'string' && /reinstall-brain[\\/]+hooks[\\/]+session-start\.mjs/.test(h.command));
      if (ours && ours.command === command) {
        say(`[ok] Antigravity loads the brain at session start (${tilde(file)})`);
      } else {
        if (ours) Object.assign(ours, { type: 'command', command, timeout: 20 });
        else handlers.push({ type: 'command', command, timeout: 20 });
        cfg['reinstall-brain'] = { ...(entry && typeof entry === 'object' ? entry : {}), SessionStart: handlers };
        if (!dryRun) {
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`);
        }
        say(`[antigravity] added the brain's session hook to ${tilde(file)}.`);
      }
    }
  }
}

// 5. A hub.
if (hubAt) {
  say(`\n[hub] ${hubAt}`);
  run(process.execPath, [path.join(HERE, 'dist', 'cli', 'hub.js'), 'init', hubAt, '--default']);
}

say(`
Done. Next:
  - a hub (one place to see and rank work across your repos):  reinstall-hub init <folder>
    then open that folder with your agent and run /hub
  - or just one repo:  cd <repo> && reinstall-brain init, then use /brain
Update later with: reinstall-brain update`);
