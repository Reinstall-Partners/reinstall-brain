// `refresh`'s view of a repository's worktrees and swarm runs. The worktree rules live in one place,
// tools/worktree-sweep (shared with /swarm prune); this module only reads its verdicts and adds the protections
// refresh holds on top: never a locked, host-managed, current, live-claimed or running-swarm worktree.
// Swarm state is read from brain/.local/swarm.db and never written here: /swarm owns it.

import { existsSync, realpathSync } from 'node:fs';
import { spawnSync, execFileSync } from 'node:child_process';
import path from 'node:path';
import type { Brain } from './brain.js';
import { openDb } from './sqlite.js';
import { packageRoot } from './wire.js';
import { globRegex } from './jobs.js';
import { getSetting, readSettings } from './settings.js';

export interface SwarmRun {
  id: number;
  plan_id: string;
  plan_path: string;
  status: string;
  integration_branch: string | null;
  started_at: string | null;
  /** Units per status. */
  units: Record<string, number>;
  /** Attempts not closed: a unit some worker holds (or held and never released). */
  open_attempts: { unit: string; host: string; owner: string; checkout: string | null; checkpoint: string; at: string }[];
}

export interface SwarmState {
  /** False when the brain has no swarm database (no swarm ever ran here). */
  available: boolean;
  runs: SwarmRun[];
  /** Branches and folders of ready or running runs (whatever the scope): refresh never removes them. */
  protected: { branches: string[]; prefixes: string[]; checkouts: string[] };
}

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** Every run of the brain's swarm database, with unit counts and open attempts; protections from live runs. */
export async function swarmState(brain: Brain): Promise<SwarmState> {
  const file = path.join(brain.dir, '.local', 'swarm.db');
  const empty: SwarmState = { available: false, runs: [], protected: { branches: [], prefixes: [], checkouts: [] } };
  if (!existsSync(file)) return empty;
  const db = await openDb(file);
  try {
    const has = (t: string) => !!db.prepare('SELECT name FROM sqlite_master WHERE type = ? AND name = ?').get('table', t);
    if (!has('swarm_runs')) return empty;
    const runs = db.prepare('SELECT id, plan_id, plan_path, status, integration_branch, started_at FROM swarm_runs ORDER BY id').all()
      .map((r) => ({
        id: Number(r.id), plan_id: String(r.plan_id), plan_path: String(r.plan_path), status: String(r.status),
        integration_branch: r.integration_branch ? String(r.integration_branch) : null,
        started_at: r.started_at ? String(r.started_at) : null, units: {} as Record<string, number>,
        open_attempts: [] as SwarmRun['open_attempts'],
      }));
    const byId = new Map(runs.map((r) => [r.id, r]));
    const branches = new Set<string>();
    const live = new Set(runs.filter((r) => ['ready', 'running'].includes(r.status)).map((r) => r.id));
    if (has('swarm_units')) {
      for (const u of db.prepare('SELECT run_id, status, branch FROM swarm_units ORDER BY id').all()) {
        const run = byId.get(Number(u.run_id));
        if (!run) continue;
        run.units[String(u.status)] = (run.units[String(u.status)] ?? 0) + 1;
        if (live.has(run.id) && u.branch) branches.add(String(u.branch));
      }
    }
    const checkouts = new Set<string>();
    if (has('swarm_attempts') && has('swarm_units')) {
      const rows = db.prepare(`SELECT u.run_id, u.unit_key, a.host, a.owner, a.checkout, a.checkpoint, a.at
        FROM swarm_attempts a JOIN swarm_units u ON u.id = a.unit_id WHERE a.closed_at IS NULL ORDER BY a.at, u.unit_key`).all();
      for (const a of rows) {
        const run = byId.get(Number(a.run_id));
        if (!run) continue;
        run.open_attempts.push({
          unit: String(a.unit_key), host: String(a.host), owner: String(a.owner),
          checkout: a.checkout ? String(a.checkout) : null, checkpoint: String(a.checkpoint), at: String(a.at),
        });
        // An open attempt's checkout is protected whatever its run's status: a worker may still be in it.
        if (a.checkout) checkouts.add(real(String(a.checkout)));
      }
    }
    for (const r of runs) if (live.has(r.id) && r.integration_branch) branches.add(r.integration_branch);
    const prefixes = runs.filter((r) => live.has(r.id)).flatMap((r) => [`swarm/${r.plan_id}-`, `swarm-${r.plan_id}`]);
    return { available: true, runs, protected: { branches: [...branches].sort(), prefixes: prefixes.sort(), checkouts: [...checkouts].sort() } };
  } finally {
    db.close();
  }
}

/**
 * Worktrees a host app makes and tidies itself (agent and thread worktrees). refresh never removes them;
 * `refresh.hostManaged` in the project's settings adds globs, matched against the whole path.
 */
const HOST_MANAGED = [/[\\/]\.t3[\\/]worktrees[\\/]/, /[\\/]\.codex[\\/]worktrees[\\/]/, /[\\/]conductor[\\/]workspaces[\\/]/,
  /[\\/]\.claude[\\/]worktrees[\\/]agent-[^\\/]+$/];

export interface WorktreeRow {
  path: string;
  branch: string | null;
  /** worktree-sweep's verdict: remove, ask or keep, and why. */
  verdict: string;
  why: string;
  lock: string | null;
  gb: number | null;
  /** Why refresh will not remove it, whatever the sweep says. Empty: removable once selected. */
  protected_by: string[];
  removable: boolean;
}

export interface WorktreeView {
  available: boolean;
  note: string | null;
  rows: WorktreeRow[];
}

function sweep(args: string[]): { rows: Record<string, unknown>[] | null; error: string | null } {
  const tool = path.join(packageRoot(), 'tools', 'worktree-sweep');
  const r = spawnSync('python3', ['-I', tool, '--refresh', ...args], { encoding: 'utf8', timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
  if (r.error || r.status !== 0) return { rows: null, error: (r.error?.message ?? r.stderr ?? '').trim() || `exit ${r.status}` };
  try {
    const rows = JSON.parse(r.stdout || '[]');
    return Array.isArray(rows) ? { rows, error: null } : { rows: null, error: 'unexpected output' };
  } catch {
    return { rows: null, error: 'unreadable output' };
  }
}

function currentCheckout(): string | null {
  try {
    return real(execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch {
    return null;
  }
}

/** The repository's worktrees, with the sweep's verdict and refresh's own protections. */
export function worktreeView(brain: Brain, swarm: SwarmState, claimed: string[]): WorktreeView {
  const { rows, error } = sweep(['--json', brain.root]);
  if (!rows) return { available: false, note: `worktree-sweep unavailable: ${error}`, rows: [] };
  const setting = getSetting(readSettings(brain), 'refresh.hostManaged');
  const globs = (Array.isArray(setting) ? setting : []).filter((g): g is string => typeof g === 'string').map(globRegex);
  const current = currentCheckout();
  const cwd = real(process.cwd());
  const claims = new Set(claimed.map(real));
  const out = rows.map((r): WorktreeRow => {
    const p = real(String(r.path));
    const branch = r.branch ? String(r.branch) : null;
    const lock = r.lock ? String(r.lock) : null;
    const by: string[] = [];
    if (p === current || cwd === p || cwd.startsWith(p + path.sep)) by.push('this session runs in it');
    if (lock && lock !== 'none') by.push(`locked (${lock} lock)`);
    if (HOST_MANAGED.some((re) => re.test(p)) || globs.some((re) => re.test(p))) by.push('host-managed');
    if (claims.has(p)) by.push('an unresolved claim names it');
    if (swarm.protected.checkouts.includes(p)) by.push('an open swarm attempt uses it');
    if (branch && (swarm.protected.branches.includes(branch) || swarm.protected.prefixes.some((x) => branch.startsWith(x))))
      by.push('a running swarm owns its branch');
    if (swarm.protected.prefixes.some((x) => path.basename(p) === x)) by.push('a running swarm owns it');
    return {
      path: p, branch, verdict: String(r.verdict), why: String(r.why), lock, gb: typeof r.gb === 'number' ? r.gb : null,
      protected_by: by, removable: r.verdict === 'remove' && !by.length,
    };
  });
  return { available: true, note: null, rows: out.sort((a, b) => a.path.localeCompare(b.path)) };
}

/** Remove one worktree through the sweep, which assesses it afresh and removes it only if it still may go. */
export function removeWorktree(brain: Brain, worktree: string): { ok: boolean; result: string } {
  const { rows, error } = sweep(['--apply', '--json', '--only', worktree, brain.root]);
  if (!rows) return { ok: false, result: `worktree-sweep failed: ${error}` };
  const row = rows.find((r) => real(String(r.path)) === real(worktree));
  const result = row?.result ? String(row.result) : 'not found by the sweep';
  return { ok: /^(removed|pruned)/.test(result), result };
}
