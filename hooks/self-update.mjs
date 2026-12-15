import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';

const GIT_TIMEOUT = 4000;
const NPM_TIMEOUT = 20000;

export async function selfUpdate(pkg) {
  if (process.env.REINSTALL_BRAIN_NO_AUTO_UPDATE === '1') return '';
  const installed = path.join(os.homedir(), '.reinstall-brain');
  if (!fs.existsSync(installed) || fs.realpathSync(installed) !== pkg || !fs.existsSync(path.join(pkg, '.git'))) return '';

  const run = (cmd, args, timeout, shell = false) => execFileSync(cmd, args, {
    cwd: pkg, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, shell,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo', GCM_INTERACTIVE: 'never' },
  }).trim();
  const git = (...args) => run('git', args, GIT_TIMEOUT);
  const npm = (...args) => run('npm', args, NPM_TIMEOUT, process.platform === 'win32');

  // The lock name is shared with other tools that update this checkout, so only one runs at a time.
  const lock = path.join(git('rev-parse', '--absolute-git-dir'), 'reinstall-sync.lock');
  const deadline = Date.now() + GIT_TIMEOUT;
  for (;;) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const stat = fs.statSync(lock, { throwIfNoEntry: false });
      if (stat && Date.now() - stat.mtimeMs > 120000) {
        fs.rmSync(lock, { force: true });
        continue;
      }
      if (Date.now() >= deadline) return 'another session is updating it';
      await wait(100);
    }
  }

  try {
    let offline = false;
    try {
      git('fetch', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main');
    } catch {
      offline = true;
    }
    const head = git('rev-parse', 'HEAD');
    const branch = git('branch', '--show-current');
    const dirty = git('status', '--porcelain', '--untracked-files=no');
    const remote = offline ? head : git('rev-parse', 'origin/main');
    const ahead = offline ? 0 : Number(git('rev-list', '--count', 'origin/main..HEAD'));
    const why = branch !== 'main' ? `on ${branch || 'a detached HEAD'}`
      : dirty ? 'uncommitted changes'
      : ahead ? 'local commits'
      : '';
    if (why) return remote !== head ? `kept the local checkout (${why})` : '';
    if (remote !== head) git('merge', '--ff-only', '--quiet', 'origin/main');

    // Read the refreshed build helpers, including on the session that pulled them.
    const { readStamp, sourceHash } = await import('../scripts/freshness.mjs');
    const stamp = readStamp();
    const needsBuild = stamp?.src !== sourceHash() || !fs.existsSync(path.join(pkg, 'dist', 'cli', 'brain.js'));
    if (needsBuild) {
      try {
        const lockfileChanged = !stamp?.head || git('diff', '--name-only', stamp.head, 'HEAD', '--', 'package.json', 'package-lock.json');
        if (lockfileChanged || !fs.existsSync(path.join(pkg, 'node_modules', 'yaml'))) {
          npm('install', '--ignore-scripts', '--no-audit', '--no-fund');
        }
        npm('run', 'build', '--silent');
      } catch {
        return 'could not rebuild the CLI. Run `reinstall-brain update`';
      }
    }
    if (offline) return 'could not check GitHub. Using the local checkout';
    if (remote !== head) return `updated to ${remote.slice(0, 7)}${needsBuild ? ' and rebuilt the CLI' : ''}`;
    return needsBuild ? 'rebuilt the CLI from the local checkout' : '';
  } finally {
    fs.rmSync(lock, { force: true });
  }
}
