import { execFileSync } from 'node:child_process';
import { configDefaults, defineConfig } from 'vitest/config';

// Hooks export the caller's Git directory. Fixtures initialize and commit in
// disposable repos, so clear repository-local overrides before workers inherit them.
for (const key of execFileSync('git', ['rev-parse', '--local-env-vars'], {encoding:'utf8'}).trim().split(/\s+/)) {
  delete process.env[key];
}

export default defineConfig({
  test: {
    // Agent worktrees nested in this checkout hold their own copies of the tests; each runs from its own root.
    exclude: [...configDefaults.exclude, '**/.claude/worktrees/**'],
    // The session hook and the reminder read plan usage (hooks/usage.mjs): in tests, from the cache only,
    // never the sign-in or the network. Every process a test starts inherits this.
    // The owner's real model policy must never steer a test: point at a file that does not exist.
    env: { REINSTALL_BRAIN_USAGE_OFFLINE: '1', REINSTALL_BRAIN_WORKERS_CONFIG: '/nonexistent/workers.json' },
  },
});
