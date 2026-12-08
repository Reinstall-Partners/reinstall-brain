#!/usr/bin/env node
// peer.mjs: run one cross-model participant headless, through its provider's CLI.
//
//   node peer.mjs --provider openai|anthropic --model <id> --effort <level> \
//     --prompt-file brief.md [--image a.png --image b.png] [--schema s.json] \
//     [--sandbox read|write] [--cd <dir>] [--add-dir <dir>] [--allow-bash] \
//     [--collect-images <dir>] [--timeout 1800] [--account <name>|auto] --out <dir> [--dry-run]
//
// --account runs the participant on one of the machine's subscription accounts (reinstall-brain's
// sub-switcher: CLAUDE_CONFIG_DIR or CODEX_HOME for that account). `auto` picks the account of the provider's
// brand highest on the priority ladder (`reinstall-brain sub ladder`) with room under the usage threshold. Left out, the CLI's own default account runs it.
//
// Writes into --out: output.md (the final message), output.json (when --schema), run.json (who,
// when, exit, usage), and log.txt (the CLI's own output). Exit code is the CLI's.
//
// Both CLIs get the prompt on stdin. Their list-taking flags (codex -i, claude --allowedTools)
// otherwise swallow a prompt placed after them.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as subs from '../../../tools/sub-switcher/core.mjs';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const CODEX_APP_BIN = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';

export function parseArgs(argv) {
  const a = { image: [], addDir: [], sandbox: 'read', timeout: 1800 };
  const repeat = { '--image': 'image', '--add-dir': 'addDir' };
  const single = {
    '--provider': 'provider', '--model': 'model', '--effort': 'effort', '--prompt-file': 'promptFile',
    '--prompt': 'prompt', '--schema': 'schema', '--sandbox': 'sandbox', '--cd': 'cd', '--out': 'out',
    '--collect-images': 'collectImages', '--timeout': 'timeout', '--label': 'label', '--account': 'account',
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--dry-run') a.dryRun = true;
    else if (k === '--allow-bash') a.allowBash = true;
    else if (repeat[k]) a[repeat[k]].push(argv[++i]);
    else if (single[k]) a[single[k]] = argv[++i];
    else throw new Error(`unknown argument: ${k}`);
  }
  const missing = ['provider', 'model', 'effort', 'out'].filter((k) => !a[k]);
  if (!a.promptFile && !a.prompt) missing.push('prompt-file');
  if (missing.length) throw new Error(`missing: ${missing.map((m) => '--' + m).join(', ')} (model and effort are always required)`);
  if (!['openai', 'anthropic'].includes(a.provider)) throw new Error(`--provider must be openai or anthropic, not ${a.provider}`);
  if (!EFFORTS.includes(a.effort)) throw new Error(`--effort must be one of ${EFFORTS.join(', ')}, not ${a.effort}`);
  if (!['read', 'write'].includes(a.sandbox)) throw new Error(`--sandbox must be read or write`);
  a.timeout = Number(a.timeout);
  a.cd = path.resolve(a.cd || process.cwd());
  a.out = path.resolve(a.out);
  a.image = a.image.map((p) => path.resolve(p));
  if (a.schema) a.schema = path.resolve(a.schema);
  if (a.account !== undefined && a.account !== 'auto' && !/^(default|[a-z0-9][a-z0-9-]{0,31})$/.test(a.account)) throw new Error(`--account must be an account name or auto, not ${a.account}`);
  return a;
}

export const brandOf = (provider) => (provider === 'openai' ? 'chatgpt' : 'claude');

/**
 * The account a run goes to and the environment it runs with: { account, env }. account is null when
 * --account was left out (the CLI's own default, the environment unchanged).
 */
export async function resolveAccount(a, env = process.env) {
  if (a.account === undefined) return { account: null, env: { ...env } };
  const brand = brandOf(a.provider);
  let name = a.account;
  if (name === 'auto') {
    const usage = await import('../../../hooks/usage.mjs');
    // The highest account of the brand on the priority ladder with room. A ChatGPT account with no recent
    // session has no figure; it counts as having room.
    const room = await usage.roomFor(brand, { env, unknownHasRoom: brand === 'chatgpt', budgetMs: 4000 });
    if (!room) throw new Error(`no ${brand === 'claude' ? 'Claude' : 'ChatGPT'} account has room under the usage threshold`);
    name = room.name;
  }
  if (!subs.findAccount(brand, name, env)) throw new Error(`no ${brand === 'claude' ? 'Claude' : 'ChatGPT'} account named ${name} (reinstall-brain sub lists them)`);
  return { account: name, env: subs.envFor(brand, name, env) };
}

// The ChatGPT desktop app bundles a Codex CLI, but it lags the npm release, and an older client
// can't see the newest models (they come back as model_not_in_accessible_catalog). So: CODEX_BIN,
// then `codex` on PATH (npm i -g @openai/codex), then the app's copy as a last resort.
export function codexBin(env = process.env) {
  if (env.CODEX_BIN) return env.CODEX_BIN;
  const onPath = spawnSync('sh', ['-c', 'command -v codex'], { encoding: 'utf8' }).stdout.trim();
  if (onPath) return onPath;
  if (fs.existsSync(CODEX_APP_BIN)) return CODEX_APP_BIN;
  return 'codex';
}

// The prompt each CLI receives on stdin.
export function buildPrompt(a, base) {
  let p = base;
  if (a.provider === 'anthropic' && a.image.length) {
    p += '\n\n## Images\nBefore you answer, open every one of these with the Read tool and look at it. ' +
      'Do not answer from the file names.\n' + a.image.map((f) => `- ${f}`).join('\n');
  }
  return p;
}

// The command line for one run. Pure, so tests can check it.
export function buildCommand(a, env = process.env) {
  if (a.provider === 'openai') {
    const args = ['exec', '-m', a.model, '-c', `model_reasoning_effort=${a.effort}`,
      '-s', a.sandbox === 'write' ? 'workspace-write' : 'read-only', '-C', a.cd,
      '--skip-git-repo-check', '-o', path.join(a.out, 'output.md')];
    for (const d of a.addDir) args.push('--add-dir', d);
    if (a.schema) args.push('--output-schema', a.schema);
    if (a.image.length) args.push('-i', ...a.image); // last: -i takes every value after it; the prompt comes on stdin
    return { bin: codexBin(env), args };
  }
  const tools = ['Read', 'Glob', 'Grep'];
  if (a.sandbox === 'write') tools.push('Edit', 'Write');
  if (a.allowBash) tools.push('Bash');
  const args = ['-p', '--model', a.model, '--effort', a.effort, '--output-format', 'json',
    '--tools', tools.join(','), '--allowedTools', tools.join(','), '--add-dir', a.cd];
  for (const d of new Set([...a.addDir, ...a.image.map((f) => path.dirname(f))])) args.push('--add-dir', d);
  if (a.schema) args.push('--json-schema', fs.readFileSync(a.schema, 'utf8'));
  if (a.sandbox === 'write') args.push('--permission-mode', 'acceptEdits');
  return { bin: env.CLAUDE_BIN || 'claude', args };
}

function listImages(dir) {
  const out = new Map();
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(png|jpe?g|webp)$/i.test(e.name)) out.set(p, fs.statSync(p).mtimeMs);
    }
  };
  walk(dir);
  return out;
}

async function main() {
  let a;
  try { a = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`peer: ${e.message}`); process.exit(2); }
  const base = a.prompt ?? fs.readFileSync(a.promptFile, 'utf8');
  const prompt = buildPrompt(a, base);
  let acct;
  try { acct = await resolveAccount(a); } catch (e) { console.error(`peer: ${e.message}`); process.exit(2); }
  const { bin, args } = buildCommand(a, acct.env);
  if (a.dryRun) { console.log(JSON.stringify({ bin, args, prompt, account: acct.account }, null, 2)); return; }

  fs.mkdirSync(a.out, { recursive: true });
  const genDir = path.join(acct.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'generated_images');
  const before = a.collectImages ? listImages(genDir) : null;
  const started = new Date();
  const log = fs.openSync(path.join(a.out, 'log.txt'), 'w');
  const child = spawn(bin, args, { cwd: a.cd, env: acct.env, stdio: ['pipe', 'pipe', log] });
  let stdout = '';
  child.stdout.on('data', (b) => { stdout += b; fs.writeSync(log, b); });
  child.stdin.end(prompt);
  const timer = setTimeout(() => { child.kill('SIGTERM'); }, a.timeout * 1000);
  const code = await new Promise((r) => child.on('close', (c, sig) => r(c ?? (sig ? 124 : 1))));
  clearTimeout(timer);

  const run = { label: a.label || `${a.provider}:${a.model}`, provider: a.provider, account: acct.account || 'default', model: a.model, effort: a.effort,
    sandbox: a.sandbox, images: a.image, started: started.toISOString(), ended: new Date().toISOString(),
    seconds: Math.round((Date.now() - started) / 1000), exit: code };

  if (a.provider === 'anthropic') {
    try {
      const d = JSON.parse(stdout);
      fs.writeFileSync(path.join(a.out, 'output.md'), d.result ?? '');
      if (d.structured_output) fs.writeFileSync(path.join(a.out, 'output.json'), JSON.stringify(d.structured_output, null, 2));
      // An alias hides the version; the run record keeps the id that really ran.
      run.resolved_model = Object.keys(d.modelUsage || {}).join(',') || undefined;
      Object.assign(run, { is_error: d.is_error, turns: d.num_turns, usage: d.usage, cost_usd_reported: d.total_cost_usd,
        permission_denials: d.permission_denials });
      if (d.is_error && code === 0) run.exit = 1;
    } catch { run.parse_error = 'claude did not return JSON; see log.txt'; if (code === 0) run.exit = 1; }
  } else if (a.schema && fs.existsSync(path.join(a.out, 'output.md'))) {
    const txt = fs.readFileSync(path.join(a.out, 'output.md'), 'utf8');
    try { fs.writeFileSync(path.join(a.out, 'output.json'), JSON.stringify(JSON.parse(txt), null, 2)); }
    catch { run.parse_error = 'codex output was not JSON'; }
  }

  if (before) {
    // Prefer the images this run's own log names: with several image runs at once, everything new in
    // the shared generated_images folder also includes the other runs' images.
    const logText = fs.readFileSync(path.join(a.out, 'log.txt'), 'utf8');
    const named = [...new Set(logText.match(/[^\s"'`()\[\]]*generated_images\/[^\s"'`()\[\]]+\.(?:png|jpe?g|webp)/gi) || [])]
      .filter((f) => fs.existsSync(f));
    const after = listImages(genDir);
    const fresh = named.length ? named
      : [...after].filter(([p, m]) => !before.has(p) || before.get(p) !== m).map(([p]) => p);
    fs.mkdirSync(a.collectImages, { recursive: true });
    run.collected = fresh.map((p) => {
      const dest = path.join(a.collectImages, path.basename(p));
      fs.copyFileSync(p, dest);
      return dest;
    });
  }

  if (/token_expired|401 Unauthorized|Not logged in|Please run .*login/i.test(fs.readFileSync(path.join(a.out, 'log.txt'), 'utf8'))) {
    const who = acct.account || 'default';
    run.auth = `sign in again (a person, in a terminal): reinstall-brain sub login ${who} --brand ${brandOf(a.provider)}`;
  }
  fs.writeFileSync(path.join(a.out, 'run.json'), JSON.stringify(run, null, 2));
  console.log(JSON.stringify({ label: run.label, account: run.account, exit: run.exit, seconds: run.seconds, out: a.out, auth: run.auth, collected: run.collected }));
  process.exit(run.exit);
}

// Run main only when executed, not imported (tests import it). Compare real paths: the kit installs
// this file through a symlink (.claude/skills, .agents/skills), so argv[1] is often the link.
const isMain = (() => { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) main();
