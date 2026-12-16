// `reinstall-brain refresh`: one deterministic look at where an epic and its plans, one plan, or the whole
// repository stand, against everything that says otherwise: linked tasks, git, live claims, jobs, swarm runs
// and worktrees. It gathers and proposes; it never decides. Each finding that a safe, mechanical change would
// settle carries an action, applied only when named (src/cli/refresh.ts). Plan and epic prose (status lines,
// handoffs, dependency notes) is the /refresh skill's to write, with the evidence in front of it.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { listRecords, type Opened, type RecordRow } from './ops.js';
import { planDrift } from './indexer.js';
import { readPlan, planFiles, planHeaderStatus, PLAN_CLOSED, planRefId, normPlan, planHandle, phaseId } from './plans.js';
import { meterFile, meterHours, resolveMeterRef, findItem, epicFiles, epicMembers, type MeterNode, type MeterReport } from './meter.js';
import { activity, progressLog, readEvents, sessionId, CLAIM_STALE_MS, type Claim } from './progress.js';
import { meterLive } from './meter-swarm.js';
import { jobsFrom, processAlive, shownJobs, type Job } from './jobs.js';
import type { Brain } from './brain.js';
import { readRecordFile } from './record.js';
import { parseFrontmatter } from './frontmatter.js';
import { getSetting, readSettings } from './settings.js';
import { swarmState, worktreeView, type SwarmState, type WorktreeView } from './refresh-worktrees.js';

export type ActionKind = 'close-task' | 'clear-claim' | 'stop-job' | 'remove-worktree' | 'reconcile-blocker';

export interface PrMergePrerequisite {
  id?: string;
  kind: 'pr_merge';
  repo: string;
  number: number | string;
  branch?: string;
  checkout?: string;
}

export interface InstalledBuildPrerequisite {
  id?: string;
  kind: 'installed_build';
  name?: string;
  path?: string;
  package?: string;
  command?: string;
  min_commit?: string;
  expected_version?: string;
  build_commit_file?: string;
}

export type Prerequisite = PrMergePrerequisite | InstalledBuildPrerequisite;
export type PrerequisiteState = 'verified' | 'pending' | 'conflict' | 'inaccessible';

export interface PrerequisiteCheck {
  id: string;
  kind: Prerequisite['kind'];
  state: PrerequisiteState;
  summary: string;
  evidence: string[];
  details?: Record<string, unknown>;
}

export interface PrLookupResult {
  state: string;
  baseRefName?: string | null;
  mergeCommit?: string | null;
  mergedAt?: string | null;
  headRefOid?: string | null;
  headRefName?: string | null;
}

export interface CheckoutCheckResult {
  ok: boolean;
  head?: string | null;
  reason?: string;
  inaccessible?: boolean;
}

export interface PrerequisiteVerifier {
  lookupPr?: (repo: string, number: number) => Promise<PrLookupResult> | PrLookupResult;
  verifyCheckout?: (checkoutDir: string, mergeCommit: string, targetBranch: string) => Promise<CheckoutCheckResult> | CheckoutCheckResult;
  verifyInstalledBuild?: (prereq: InstalledBuildPrerequisite, root: string) => Promise<Omit<PrerequisiteCheck, 'id' | 'kind'>> | Omit<PrerequisiteCheck, 'id' | 'kind'>;
}

export interface RefreshOptions {
  now?: number;
  verifier?: PrerequisiteVerifier;
}

export interface BlockerTaskEntry {
  id: string;
  title: string;
  path: string;
  status: string;
  tags: string[];
  plan_path: string | null;
  phase: string | null;
  enrolled: boolean;
  target_status: 'active' | 'done';
  eligible: boolean;
  preserved_reason: string | null;
}

export interface BlockerGroup {
  id: string;
  state: PrerequisiteState;
  prerequisites: Prerequisite[];
  checks: PrerequisiteCheck[];
  tasks: BlockerTaskEntry[];
}

export interface Finding {
  /** Stable across runs while the facts hold: what `--select` names. */
  id: string;
  kind: string;
  /** The file, record or folder it is about, from the repository root where it is inside it. */
  subject: string;
  message: string;
  evidence: string[];
  /** The safe change that settles it, or null when it needs judgement (the skill's, or the owner's). */
  action: { kind: ActionKind; needs: 'evidence' | 'owner-confirmation' } | null;
}

export interface RefreshReport {
  schema: 1;
  scope: { kind: 'repo' | 'plan' | 'epic'; ref: string | null; file: string | null; brain: string; root: string };
  session: string;
  git: ReturnType<typeof gitState>;
  plans: ReturnType<typeof planView>[];
  epics: ReturnType<typeof epicView>[];
  claims: (Claim & { status: 'live' | 'stale'; last_event: string })[];
  jobs: (Pick<Job, 'id' | 'name' | 'state' | 'pid' | 'ref' | 'item' | 'started' | 'last_at'> & { monitor: string })[];
  swarm: SwarmState;
  worktrees: WorktreeView;
  blockers: BlockerGroup[];
  findings: Finding[];
}

const rel = (root: string, file: string) => path.relative(root, file).split(path.sep).join('/');

function git(cwd: string, ...args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/** The checkout's branch, head, uncommitted files and distance from its upstream (as last fetched: no network). */
export function gitState(root: string) {
  const head = git(root, 'rev-parse', 'HEAD');
  const counts = git(root, 'rev-list', '--left-right', '--count', '@{upstream}...HEAD');
  const [behind, ahead] = counts ? counts.split(/\s+/).map(Number) : [null, null];
  return {
    root, head, branch: git(root, 'branch', '--show-current') || null,
    upstream: git(root, 'rev-parse', '--abbrev-ref', '@{upstream}'),
    ahead, behind,
    dirty: head === null ? null : (git(root, 'status', '--porcelain') ?? '').split('\n').filter(Boolean).length,
  };
}

/** Commits on HEAD after the plan file last changed whose subject names the plan (`Plan 012`, `plan-012`). */
function commitsNaming(root: string, file: string): string[] {
  const last = git(root, 'log', '-1', '--format=%H', '--', rel(root, file));
  if (!last) return [];
  const n = Number(normPlan(planHandle(rel(root, file), null)));
  if (!Number.isFinite(n)) return [];
  const re = new RegExp(`\\bplan[ _-]?0*${n}\\b`, 'i');
  return (git(root, 'log', '-n', '500', '--format=%h %s', `${last}..HEAD`) ?? '').split('\n').filter((l) => l && re.test(l));
}

const OPEN = ['active', 'blocked'];

function planView(o: Opened, file: string, tasks: RecordRow[], findings: Finding[]) {
  const root = o.brain.root, r = rel(root, file);
  const text = readFileSync(file, 'utf8');
  const doc = readPlan(text);
  const status = planHeaderStatus(text);
  const closed = PLAN_CLOSED.test(status ?? '');
  const report = meterFile(file, 'plan', { root, hours: meterHours(o.brain),
    live: meterLive(o.brain), jobs: shownJobs(progressLog(o.brain.dir)) });
  const linked = tasks.filter((t) => (t.fields.meta as Record<string, unknown> | undefined)?.plan_path === r &&
    !(t.fields.meta as Record<string, unknown> | undefined)?.plan_brain);
  const handoffs = [...text.matchAll(/^## Session handoff (\S+)[^\n]*\n(?!\s*Superseded\b)/gm)].map((m) => m[1]);
  const phases = doc.phases.map((p) => {
    const node = report.root.children.find((c) => c.id === p.num);
    const task = linked.find((t) => t.type === 'task' && phaseId(t.title) === p.num);
    const ready = !p.done && !p.dependencyError && (p.dependsOn ?? []).every((d) => doc.phases.some((q) => q.num === d && q.done));
    const at = `${r}#phase-${p.num}`;
    if (task?.status === 'done' && !p.done)
      findings.push({ id: `phase:${r}:${p.num}:task-done`, kind: 'phase-behind-task', subject: at,
        message: `task ${task.id} is done but the plan does not mark phase ${p.num} done`, evidence: [task.path], action: null });
    if (p.dependencyError)
      findings.push({ id: `phase:${r}:${p.num}:dependency`, kind: 'dependency', subject: at, message: p.dependencyError, evidence: [], action: null });
    if (p.done && handoffs.includes(p.num))
      findings.push({ id: `handoff:${r}:${p.num}`, kind: 'stale-handoff', subject: at,
        message: `a session handoff for phase ${p.num} remains after the phase was marked done`, evidence: [], action: null });
    if (task && typeof task.fields.left_off === 'string' && task.fields.left_off && (p.done || task.status === 'done'))
      findings.push({ id: `handoff:${task.id}`, kind: 'stale-handoff', subject: task.path,
        message: `task ${task.id} keeps a left_off note for a finished phase`, evidence: [task.fields.left_off], action: null });
    return { num: p.num, title: p.title, done: p.done, state: node?.state ?? null, status: p.status, depends_on: p.dependsOn ?? [],
      ready, task: task ? { id: task.id, status: task.status, path: task.path } : null, handoff: handoffs.includes(p.num) };
  });
  const open = linked.filter((t) => OPEN.includes(t.status));
  const finished = !!phases.length && phases.every((p) => p.done) && !doc.open_questions && !doc.review.length;
  if (finished && !closed)
    findings.push({ id: `plan:${r}:finished`, kind: 'plan-finished', subject: r,
      message: 'every phase is marked done but the header does not close the plan', evidence: [`status: ${status ?? 'none'}`], action: null });
  if (closed && open.length)
    findings.push({ id: `plan:${r}:open-tasks`, kind: 'plan-closed-open-tasks', subject: r,
      message: `the header closes the plan (${status}) but ${open.length} linked task(s) are open`, evidence: open.map((t) => t.path), action: null });
  const commits = closed ? [] : commitsNaming(root, file);
  if (commits.length)
    findings.push({ id: `plan:${r}:commits`, kind: 'plan-behind-git', subject: r,
      message: `${commits.length} commit(s) name this plan after its file last changed`, evidence: commits.slice(0, 8), action: null });
  return {
    ref: `plan:${planRefId(r, root)}`, file: r, title: doc.title, status, closed,
    percent_done: report.figures.percent_done, open_questions: doc.open_questions, reviews: doc.review.length,
    work_ahead: doc.work_ahead, phases, tasks: linked.map((t) => ({ id: t.id, title: t.title, status: t.status, path: t.path })),
  };
}

function epicView(o: Opened, report: MeterReport, findings: Finding[]) {
  const r = rel(o.brain.root, report.file);
  const at = (x: { id: string }) => `${r}#${x.id}`;
  for (const d of report.differs) findings.push({ id: `epic:${r}:${d.id}:differs`, kind: 'epic-differs', subject: at(d),
    message: `slice ${d.id} and its plan phases disagree`, evidence: d.text ? [d.text] : [], action: null });
  for (const u of report.unlinked) findings.push({ id: `epic:${r}:${u.id}:unlinked`, kind: 'epic-unlinked', subject: at(u),
    message: `slice ${u.id} names plan work the meter cannot find`, evidence: u.text ? [u.text] : [], action: null });
  for (const u of report.unknown_deps) findings.push({ id: `epic:${r}:${u.id}:dependency`, kind: 'dependency', subject: at(u),
    message: `${u.id} depends on something that names no item`, evidence: u.text ? [u.text] : [], action: null });
  report.cycles.forEach((c, i) => findings.push({ id: `epic:${r}:cycle:${i + 1}`, kind: 'dependency', subject: r,
    message: `dependency cycle ${c.join(' → ')}`, evidence: [], action: null }));
  return {
    ref: report.ref, file: r, title: report.title, percent_done: report.figures.percent_done,
    unsliced: report.unsliced.length, waiting: report.waiting, parked: report.parked.length,
  };
}

/** The plan files an epic's slices link and its Members section names, from the repository root. */
function epicPlans(o: Opened, report: MeterReport): string[] {
  const files = new Set<string>();
  const walk = (n: MeterNode) => { if (n.link?.file) files.add(n.link.file); n.children.forEach(walk); };
  walk(report.root);
  for (const u of report.unsliced) if (u.file) files.add(u.file);
  const lines = readFileSync(report.file, 'utf8').split('\n');
  for (const m of epicMembers(lines, rel(o.brain.root, report.file))) files.add(m.file);
  return [...files].filter((f) => existsSync(path.join(o.brain.root, f))).sort();
}

/** Why a claim may end with no word from its session: evidence beyond its age, else none. */
function claimEvidence(c: Claim, root: string): string[] {
  const out: string[] = [];
  if (c.worktree && !existsSync(c.worktree)) out.push(`its worktree ${c.worktree} is gone`);
  if (!existsSync(c.file)) return [...out, `its file ${c.file} is gone`];
  try {
    if (c.kind === 'task') {
      const s = String(readRecordFile(c.file).fields.status ?? '');
      if (['done', 'dropped'].includes(s)) out.push(`task reads ${s}`);
    } else {
      const found = findItem(meterFile(c.file, c.kind, { root: c.root || root }).root, c.kind, c.item);
      if (!('error' in found) && ['done', 'dropped'].includes(found.node.state)) out.push(`${c.item} reads ${found.node.state} in its file`);
    }
  } catch { /* unreadable: no evidence either way */ }
  return out;
}

export function monitorOf(j: Job): string {
  if (!j.pid) return 'unknown';
  try {
    process.kill(j.pid, 0);
    return 'alive';
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : (e as NodeJS.ErrnoException).code === 'EPERM' ? 'alive' : 'unknown';
  }
}

/** An epic's meter report, as `meter` gives it, read by file (a repo-wide refresh has no ref to give). */
function epicMeter(brain: Brain, file: string, ref: string): MeterReport {
  const log = progressLog(brain.dir);
  return meterFile(file, 'epic', { root: brain.root, brain: brain.config.name, ref, hours: meterHours(brain), live: meterLive(brain), jobs: shownJobs(log) });
}

const isTrue = (v: unknown): boolean => v === true || String(v).toLowerCase() === 'true';

/** Canonical stable identifier for one prerequisite. */
export function prerequisiteId(p: Prerequisite): string {
  if (p.id && String(p.id).trim()) return String(p.id).trim();
  if (p.kind === 'pr_merge') {
    const branch = p.branch || 'main';
    return `pr:${p.repo}#${Number(p.number)}@${branch}${p.checkout ? `:${p.checkout}` : ''}`;
  }
  const label = p.name || p.package || p.path || p.build_commit_file || p.command || 'build';
  return `build:${label}${p.min_commit ? `@${p.min_commit.slice(0, 12)}` : ''}${p.expected_version ? `@${p.expected_version}` : ''}`;
}

/** Extract well-formed prerequisites from a record's meta block. */
export function readPrerequisites(meta: Record<string, unknown> | undefined): Prerequisite[] {
  const raw = meta?.prerequisites;
  if (!Array.isArray(raw)) return [];
  const out: Prerequisite[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    if (r.kind === 'pr_merge' && typeof r.repo === 'string' && r.number !== undefined) {
      out.push({
        ...(typeof r.id === 'string' ? { id: r.id } : {}),
        kind: 'pr_merge',
        repo: r.repo.trim(),
        number: Number(r.number),
        ...(typeof r.branch === 'string' && r.branch.trim() ? { branch: r.branch.trim() } : {}),
        ...(typeof r.checkout === 'string' && r.checkout.trim() ? { checkout: r.checkout.trim() } : {}),
      });
    } else if (r.kind === 'installed_build') {
      out.push({
        ...(typeof r.id === 'string' ? { id: r.id } : {}),
        kind: 'installed_build',
        ...(typeof r.name === 'string' && r.name.trim() ? { name: r.name.trim() } : {}),
        ...(typeof r.path === 'string' && r.path.trim() ? { path: r.path.trim() } : {}),
        ...(typeof r.package === 'string' && r.package.trim() ? { package: r.package.trim() } : {}),
        ...(typeof r.command === 'string' && r.command.trim() ? { command: r.command.trim() } : {}),
        ...(typeof r.min_commit === 'string' && r.min_commit.trim() ? { min_commit: r.min_commit.trim() } : {}),
        ...(typeof r.expected_version === 'string' && r.expected_version.trim() ? { expected_version: r.expected_version.trim() } : {}),
        ...(typeof r.build_commit_file === 'string' && r.build_commit_file.trim() ? { build_commit_file: r.build_commit_file.trim() } : {}),
      });
    }
  }
  return out;
}

function defaultLookupPr(repo: string, number: number): PrLookupResult {
  const raw = execFileSync(
    'gh',
    ['pr', 'view', String(number), '--repo', repo, '--json', 'state,mergedAt,mergeCommit,baseRefName,headRefOid,headRefName'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const data = JSON.parse(raw) as Record<string, unknown>;
  const mc = data.mergeCommit;
  const mergeCommit = typeof mc === 'string' ? mc : mc && typeof mc === 'object' ? String((mc as Record<string, unknown>).oid ?? '') || null : null;
  return {
    state: String(data.state ?? ''),
    baseRefName: typeof data.baseRefName === 'string' ? data.baseRefName : null,
    mergeCommit,
    mergedAt: typeof data.mergedAt === 'string' ? data.mergedAt : null,
    headRefOid: typeof data.headRefOid === 'string' ? data.headRefOid : null,
    headRefName: typeof data.headRefName === 'string' ? data.headRefName : null,
  };
}

function defaultVerifyCheckout(checkoutDir: string, mergeCommit: string, _targetBranch: string): CheckoutCheckResult {
  if (!existsSync(checkoutDir)) return { ok: false, inaccessible: true, reason: `checkout ${checkoutDir} not found` };
  const head = git(checkoutDir, 'rev-parse', 'HEAD');
  if (!head) return { ok: false, inaccessible: true, reason: `${checkoutDir} is not a readable git checkout` };
  // Squash merges create a new commit on the target branch whose SHA is mergeCommit (original branch tip is not an ancestor).
  const present = git(checkoutDir, 'merge-base', '--is-ancestor', mergeCommit, 'HEAD') !== null;
  if (!present) return { ok: false, head, reason: `merge commit ${mergeCommit.slice(0, 12)} is not in checkout HEAD ${head.slice(0, 12)}` };
  return { ok: true, head };
}

function defaultVerifyInstalledBuild(prereq: InstalledBuildPrerequisite, root: string): Omit<PrerequisiteCheck, 'id' | 'kind'> {
  const label = prereq.name || prereq.package || prereq.path || prereq.build_commit_file || 'installed build';
  const commitMatches = (installed: string, min: string, gitDir?: string): boolean => {
    if (installed === min || installed.startsWith(min) || min.startsWith(installed)) return true;
    if (gitDir && existsSync(gitDir)) return git(gitDir, 'merge-base', '--is-ancestor', min, installed) !== null;
    return false;
  };
  if (prereq.build_commit_file) {
    const file = path.isAbsolute(prereq.build_commit_file) ? prereq.build_commit_file : path.resolve(root, prereq.build_commit_file);
    if (!existsSync(file)) {
      return { state: 'pending', summary: `${label}: installed build metadata missing (${prereq.build_commit_file})`, evidence: [`missing ${prereq.build_commit_file}`] };
    }
    try {
      const raw = readFileSync(file, 'utf8').trim();
      let installedCommit: string | null = null;
      let installedVersion: string | null = null;
      if (raw.startsWith('{')) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        installedCommit = typeof parsed.commit === 'string' ? parsed.commit : typeof parsed.gitHead === 'string' ? parsed.gitHead : null;
        installedVersion = typeof parsed.version === 'string' ? parsed.version : null;
      } else {
        installedCommit = raw.split(/\s+/)[0] || null;
      }
      const gitDir = prereq.path ? (path.isAbsolute(prereq.path) ? prereq.path : path.resolve(root, prereq.path)) : undefined;
      if (prereq.min_commit) {
        if (!installedCommit) return { state: 'inaccessible', summary: `${label}: build metadata has no commit`, evidence: [`${prereq.build_commit_file} missing commit`] };
        if (!commitMatches(installedCommit, prereq.min_commit, gitDir)) {
          return {
            state: 'pending',
            summary: `${label}: installed build is at ${installedCommit.slice(0, 12)}, needs ${prereq.min_commit.slice(0, 12)}`,
            evidence: [`installed=${installedCommit}`, `required=${prereq.min_commit}`],
            details: { installed_commit: installedCommit, min_commit: prereq.min_commit },
          };
        }
      }
      if (prereq.expected_version && installedVersion !== prereq.expected_version) {
        return {
          state: 'pending',
          summary: `${label}: installed version ${installedVersion ?? 'unknown'}, needs ${prereq.expected_version}`,
          evidence: [`installed_version=${installedVersion ?? 'unknown'}`, `expected_version=${prereq.expected_version}`],
          details: { installed_version: installedVersion, expected_version: prereq.expected_version },
        };
      }
      return {
        state: 'verified',
        summary: `${label}: installed build verified${installedCommit ? ` (${installedCommit.slice(0, 12)})` : ''}${installedVersion ? ` v${installedVersion}` : ''}`,
        evidence: [
          `build_file=${prereq.build_commit_file}`,
          ...(installedCommit ? [`installed_commit=${installedCommit}`] : []),
          ...(installedVersion ? [`installed_version=${installedVersion}`] : []),
        ],
        details: {
          name: label,
          build_commit_file: prereq.build_commit_file,
          ...(installedCommit ? { installed_commit: installedCommit } : {}),
          ...(installedVersion ? { installed_version: installedVersion } : {}),
        },
      };
    } catch (e) {
      return { state: 'inaccessible', summary: `${label}: unreadable build metadata (${(e as Error).message})`, evidence: [(e as Error).message] };
    }
  }
  if (prereq.command) {
    try {
      const out = execFileSync('sh', ['-c', prereq.command], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      if (prereq.min_commit && !out.includes(prereq.min_commit) && !out.includes(prereq.min_commit.slice(0, 7))) {
        return { state: 'pending', summary: `${label}: command output does not include commit ${prereq.min_commit.slice(0, 12)}`, evidence: [out.slice(0, 120)] };
      }
      if (prereq.expected_version && !out.includes(prereq.expected_version)) {
        return { state: 'pending', summary: `${label}: command output does not match version ${prereq.expected_version}`, evidence: [out.slice(0, 120)] };
      }
      return {
        state: 'verified',
        summary: `${label}: installed build verified via command`,
        evidence: [`command=${prereq.command}`, ...(out ? [`output=${out.slice(0, 120)}`] : [])],
        details: { name: label, command: prereq.command, output: out.slice(0, 200) },
      };
    } catch (e) {
      return { state: 'inaccessible', summary: `${label}: build check command failed`, evidence: [(e as Error).message] };
    }
  }
  if (prereq.path) {
    const target = path.isAbsolute(prereq.path) ? prereq.path : path.resolve(root, prereq.path);
    if (!existsSync(target)) return { state: 'pending', summary: `${label}: installed path ${prereq.path} not found`, evidence: [`missing ${prereq.path}`] };
    let pkg: Record<string, unknown> | null = null;
    try {
      const pkgPath = statSync(target).isDirectory() ? path.join(target, 'package.json') : null;
      if (pkgPath && existsSync(pkgPath)) pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
    } catch { /* ignore */ }
    const installedVersion = typeof pkg?.version === 'string' ? pkg.version : null;
    const installedCommit = typeof pkg?.gitHead === 'string' ? pkg.gitHead : null;
    if (prereq.min_commit) {
      if (!installedCommit) return { state: 'inaccessible', summary: `${label}: cannot verify min_commit from ${prereq.path}`, evidence: [`${prereq.path} has no gitHead`] };
      if (!commitMatches(installedCommit, prereq.min_commit, target)) {
        return { state: 'pending', summary: `${label}: installed build is at ${installedCommit.slice(0, 12)}, needs ${prereq.min_commit.slice(0, 12)}`, evidence: [`installed=${installedCommit}`, `required=${prereq.min_commit}`] };
      }
    }
    if (prereq.expected_version && installedVersion !== prereq.expected_version) {
      return { state: 'pending', summary: `${label}: installed version ${installedVersion ?? 'unknown'}, needs ${prereq.expected_version}`, evidence: [`installed=${installedVersion ?? 'unknown'}`, `expected=${prereq.expected_version}`] };
    }
    return {
      state: 'verified',
      summary: `${label}: installed build present at ${prereq.path}`,
      evidence: [`path=${prereq.path}`, ...(installedVersion ? [`version=${installedVersion}`] : [])],
      details: { name: label, path: prereq.path, ...(installedVersion ? { installed_version: installedVersion } : {}), ...(installedCommit ? { installed_commit: installedCommit } : {}) },
    };
  }
  return { state: 'inaccessible', summary: `${label}: installed_build prerequisite has no check target`, evidence: ['missing build_commit_file, command, or path'] };
}

/** Verify one prerequisite independently. Never throws: failures map to `inaccessible` or `conflict`. */
export async function verifyPrerequisite(prereq: Prerequisite, root: string, verifier?: PrerequisiteVerifier): Promise<PrerequisiteCheck> {
  const id = prerequisiteId(prereq);
  if (prereq.kind === 'pr_merge') {
    const number = Number(prereq.number);
    const branch = prereq.branch || 'main';
    if (!prereq.repo || !Number.isInteger(number) || number <= 0) {
      return { id, kind: 'pr_merge', state: 'conflict', summary: `invalid PR prerequisite (${prereq.repo}#${prereq.number})`, evidence: ['invalid repo or PR number'] };
    }
    let pr: PrLookupResult;
    try {
      pr = verifier?.lookupPr ? await verifier.lookupPr(prereq.repo, number) : defaultLookupPr(prereq.repo, number);
    } catch (e) {
      return { id, kind: 'pr_merge', state: 'inaccessible', summary: `${prereq.repo}#${number}: PR lookup inaccessible`, evidence: [(e as Error).message] };
    }
    const prState = String(pr.state ?? '').toUpperCase();
    if (prState === 'OPEN') {
      return { id, kind: 'pr_merge', state: 'pending', summary: `${prereq.repo}#${number} is still OPEN (target ${branch})`, evidence: [`${prereq.repo}#${number} state=OPEN base=${pr.baseRefName ?? '?'}`] };
    }
    if (prState === 'CLOSED') {
      return { id, kind: 'pr_merge', state: 'conflict', summary: `${prereq.repo}#${number} was CLOSED without merging`, evidence: [`${prereq.repo}#${number} state=CLOSED (unmerged)`] };
    }
    if (prState !== 'MERGED') {
      return { id, kind: 'pr_merge', state: 'conflict', summary: `${prereq.repo}#${number} has unexpected state ${prState}`, evidence: [`${prereq.repo}#${number} state=${prState}`] };
    }
    if (pr.baseRefName && pr.baseRefName !== branch) {
      return {
        id, kind: 'pr_merge', state: 'conflict',
        summary: `${prereq.repo}#${number} merged into ${pr.baseRefName}, expected ${branch}`,
        evidence: [`${prereq.repo}#${number} base=${pr.baseRefName} expected=${branch}`],
      };
    }
    if (!pr.mergeCommit) {
      return { id, kind: 'pr_merge', state: 'conflict', summary: `${prereq.repo}#${number} reports MERGED without a merge commit`, evidence: [`${prereq.repo}#${number} missing mergeCommit`] };
    }
    let checkoutHead: string | null = null;
    if (prereq.checkout) {
      const checkoutDir = path.isAbsolute(prereq.checkout) ? prereq.checkout : path.resolve(root, prereq.checkout);
      let chk: CheckoutCheckResult;
      try {
        chk = verifier?.verifyCheckout
          ? await verifier.verifyCheckout(checkoutDir, pr.mergeCommit, branch)
          : defaultVerifyCheckout(checkoutDir, pr.mergeCommit, branch);
      } catch (e) {
        return { id, kind: 'pr_merge', state: 'inaccessible', summary: `${prereq.repo}#${number}: checkout check failed`, evidence: [(e as Error).message] };
      }
      if (chk.inaccessible) {
        return { id, kind: 'pr_merge', state: 'inaccessible', summary: `${prereq.repo}#${number}: checkout inaccessible (${chk.reason ?? prereq.checkout})`, evidence: [chk.reason ?? prereq.checkout] };
      }
      if (!chk.ok) {
        return {
          id, kind: 'pr_merge', state: 'pending',
          summary: `${prereq.repo}#${number} merged (${pr.mergeCommit.slice(0, 12)}) but not yet in checkout ${prereq.checkout}`,
          evidence: [`${prereq.repo}#${number} merged=${pr.mergeCommit}`, chk.reason ?? `missing in ${prereq.checkout}`],
        };
      }
      checkoutHead = chk.head ?? null;
    }
    return {
      id, kind: 'pr_merge', state: 'verified',
      summary: `${prereq.repo}#${number} merged to ${branch} (${pr.mergeCommit.slice(0, 12)})${prereq.checkout ? `, checkout ${checkoutHead ? checkoutHead.slice(0, 12) : 'ok'}` : ''}`,
      evidence: [
        `${prereq.repo}#${number} MERGED -> ${branch} commit=${pr.mergeCommit}`,
        ...(prereq.checkout ? [`checkout ${prereq.checkout} HEAD=${checkoutHead ?? 'ok'}`] : []),
      ],
      details: {
        repo: prereq.repo,
        number: String(number),
        branch,
        merge_commit: pr.mergeCommit,
        ...(pr.mergedAt ? { merged_at: pr.mergedAt } : {}),
        ...(pr.headRefOid ? { head_ref_oid: pr.headRefOid } : {}),
        ...(prereq.checkout ? { checkout: prereq.checkout, ...(checkoutHead ? { checkout_head: checkoutHead } : {}) } : {}),
      },
    };
  }
  try {
    const res = verifier?.verifyInstalledBuild
      ? await verifier.verifyInstalledBuild(prereq, root)
      : defaultVerifyInstalledBuild(prereq, root);
    return { id, kind: 'installed_build', ...res };
  } catch (e) {
    return { id, kind: 'installed_build', state: 'inaccessible', summary: `${prereq.name || 'installed build'}: verification failed`, evidence: [(e as Error).message] };
  }
}

function combineStates(checks: PrerequisiteCheck[]): PrerequisiteState {
  if (checks.some((c) => c.state === 'inaccessible')) return 'inaccessible';
  if (checks.some((c) => c.state === 'conflict')) return 'conflict';
  if (checks.some((c) => c.state === 'pending')) return 'pending';
  return 'verified';
}

export function taskPreservedReason(t: RecordRow, byId: Map<string, RecordRow>): string | null {
  const meta = t.fields.meta as Record<string, unknown> | undefined;
  const tags = Array.isArray(t.fields.tags) ? t.fields.tags.map(String) : [];
  if (typeof t.fields.managed_by === 'string' && t.fields.managed_by.trim()) return `managed by ${t.fields.managed_by.trim()}`;
  if (meta?.owner_decision !== undefined && String(meta.owner_decision).trim()) return `owner decision (${String(meta.owner_decision).trim()})`;
  if (isTrue(meta?.owner_hold) || tags.includes('owner:hold') || tags.includes('decision:hold')) return 'owner decision hold';
  const blockers = Array.isArray(t.fields.blocked_by) ? t.fields.blocked_by.map(String) : [];
  const unresolved = blockers.filter((b) => !['done', 'dropped'].includes(byId.get(b)?.status ?? ''));
  if (unresolved.length) return `unrelated blocker(s): ${unresolved.join(', ')}`;
  return null;
}

export function taskTargetStatus(t: RecordRow): 'active' | 'done' {
  const meta = t.fields.meta as Record<string, unknown> | undefined;
  if (meta?.on_prerequisites_met === 'done' || isTrue(meta?.finish_on_proof)) return 'done';
  return 'active';
}

export function taskAlreadyReconciled(t: RecordRow, prereqIds: string[]): boolean {
  const target = taskTargetStatus(t);
  const tags = Array.isArray(t.fields.tags) ? t.fields.tags.map(String) : [];
  if (t.status === 'blocked' || tags.some((x) => x.startsWith('waiting:'))) return false;
  if (t.status !== target) return false;
  const proof = (t.fields.meta as Record<string, unknown> | undefined)?.proof;
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)) return false;
  return prereqIds.every((id) => Boolean((proof as Record<string, unknown>)[id]));
}

function taskEnrolled(t: RecordRow, brain: Brain): boolean {
  const meta = t.fields.meta as Record<string, unknown> | undefined;
  if (meta?.auto_reconcile !== undefined) return isTrue(meta.auto_reconcile);
  return isTrue(getSetting(readSettings(brain), 'refresh.autoReconcile'));
}

/** Gather everything for one scope: `epic:REF`, `plan:REF`, or null for the whole repository. */
export async function gatherRefresh(o: Opened, ref: string | null, nowOrOpts: number | RefreshOptions = Date.now()): Promise<RefreshReport> {
  const opts: RefreshOptions = typeof nowOrOpts === 'number' ? { now: nowOrOpts } : nowOrOpts;
  const now = opts.now ?? Date.now();
  const { brain } = o, root = brain.root;
  const findings: Finding[] = [];
  const records = listRecords(o, {});
  let scope: RefreshReport['scope'] = { kind: 'repo', ref: null, file: null, brain: brain.config.name, root };
  let planList: string[];
  let epicReports: MeterReport[] = [];
  if (ref) {
    const target = resolveMeterRef(brain, ref);
    if (target.brain.root !== root) throw new Error('run refresh in the brain that owns ' + ref);
    scope = { kind: target.kind, ref, file: rel(root, target.file), brain: brain.config.name, root };
    if (target.kind === 'epic') {
      epicReports = [epicMeter(brain, target.file, ref)];
      planList = epicPlans(o, epicReports[0]);
    } else planList = [rel(root, target.file)];
  } else {
    planList = planFiles(root).filter((f) => !PLAN_CLOSED.test(planHeaderStatus(readFileSync(path.join(root, f), 'utf8')) ?? ''));
    for (const f of epicFiles(brain)) {
      let status = '';
      try { status = String(parseFrontmatter(readFileSync(f, 'utf8')).data.status ?? ''); } catch { /* none */ }
      const num = /^(\d+)_/.exec(path.basename(f))?.[1];
      if (!/^(done|dropped|closed|superseded)$/.test(status)) epicReports.push(epicMeter(brain, f, `epic:${num ?? rel(root, f)}`));
    }
  }
  const scoped = new Set([...planList.map((f) => path.join(root, f)), ...epicReports.map((e) => e.file)]);
  const inScope = (file: string | null | undefined) => !ref || (!!file && scoped.has(path.resolve(file)));

  const plans = planList.map((f) => planView(o, path.join(root, f), records, findings));
  const epics = epicReports.map((e) => epicView(o, e, findings));
  const planRels = new Set(planList);
  for (const d of planDrift(brain, o.db)) if (planRels.has(d.plan))
    findings.push({ id: `task:${d.id}:close`, kind: 'task-behind-plan', subject: `brain/${d.path}`,
      message: `${d.plan} marks phase ${d.phase} done; its task is still ${d.status}`, evidence: [d.plan], action: { kind: 'close-task', needs: 'evidence' } });
  const byId = new Map(records.map((r) => [r.id, r]));
  for (const t of records) {
    const blockers = Array.isArray(t.fields.blocked_by) ? t.fields.blocked_by.map(String) : [];
    const planPath = (t.fields.meta as Record<string, unknown> | undefined)?.plan_path;
    if (t.status !== 'blocked' || !blockers.length || (ref && !planRels.has(String(planPath)))) continue;
    if (blockers.every((b) => ['done', 'dropped'].includes(byId.get(b)?.status ?? '')))
      findings.push({ id: `task:${t.id}:unblocked`, kind: 'dependency', subject: t.path,
        message: `every task ${t.id} is blocked by has finished`, evidence: blockers, action: null });
  }

  // Group open tasks that declare explicit prerequisites, verify each unique prerequisite once, and emit one finding per group.
  const groupBuckets = new Map<string, { prereqs: Prerequisite[]; tasks: RecordRow[] }>();
  for (const t of records) {
    if (t.type !== 'task' || !OPEN.includes(t.status)) continue;
    const meta = t.fields.meta as Record<string, unknown> | undefined;
    const planPath = typeof meta?.plan_path === 'string' ? meta.plan_path : null;
    if (ref && (!planPath || !planRels.has(planPath))) continue;
    const prereqs = readPrerequisites(meta);
    if (!prereqs.length) continue;
    const tags = Array.isArray(t.fields.tags) ? t.fields.tags.map(String) : [];
    const prereqIds = prereqs.map(prerequisiteId).sort();
    // Skip tasks that are neither blocked nor waiting and already hold matching proof (idempotent replay).
    if (taskAlreadyReconciled(t, prereqIds)) continue;
    if (t.status !== 'blocked' && !tags.some((x) => x.startsWith('waiting:'))) continue;
    const key = prereqIds.join('\n');
    const bucket = groupBuckets.get(key) ?? { prereqs, tasks: [] };
    bucket.tasks.push(t);
    groupBuckets.set(key, bucket);
  }
  const checkCache = new Map<string, PrerequisiteCheck>();
  const blockers: BlockerGroup[] = [];
  for (const [key, bucket] of [...groupBuckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const checks: PrerequisiteCheck[] = [];
    for (const p of bucket.prereqs) {
      const pid = prerequisiteId(p);
      let c = checkCache.get(pid);
      if (!c) {
        c = await verifyPrerequisite(p, root, opts.verifier);
        checkCache.set(pid, c);
      }
      checks.push(c);
    }
    const state = combineStates(checks);
    const id = `blocker:${createHash('sha256').update(key).digest('hex').slice(0, 10)}`;
    const entries: BlockerTaskEntry[] = bucket.tasks
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((t) => {
        const meta = t.fields.meta as Record<string, unknown> | undefined;
        const planPath = typeof meta?.plan_path === 'string' ? meta.plan_path : null;
        const preserved = taskPreservedReason(t, byId);
        return {
          id: t.id,
          title: t.title,
          path: t.path,
          status: t.status,
          tags: Array.isArray(t.fields.tags) ? t.fields.tags.map(String) : [],
          plan_path: planPath,
          phase: phaseId(t.title) ?? null,
          enrolled: taskEnrolled(t, brain),
          target_status: taskTargetStatus(t),
          eligible: state === 'verified' && preserved === null,
          preserved_reason: preserved,
        };
      });
    blockers.push({ id, state, prerequisites: bucket.prereqs, checks, tasks: entries });
    const eligibleCount = entries.filter((e) => e.eligible).length;
    const preservedEntries = entries.filter((e) => e.preserved_reason !== null);
    const verifiedCount = checks.filter((c) => c.state === 'verified').length;
    const planPaths = [...new Set(entries.map((e) => e.plan_path).filter(Boolean))];
    const subject = entries.length === 1 ? entries[0].path : planPaths.length === 1 ? `${planPaths[0]} (${entries.length} tasks)` : `${entries.length} tasks`;
    const who = entries.length === 1 ? `task ${entries[0].id}` : `${entries.length} tasks`;
    let kind: string;
    let message: string;
    let action: Finding['action'] = null;
    if (state === 'verified' && eligibleCount > 0) {
      kind = 'blocker-verified';
      const enrolledCount = entries.filter((e) => e.eligible && e.enrolled).length;
      message = `${who} share proven prerequisites (${verifiedCount}/${checks.length} verified): ${eligibleCount} eligible` +
        (enrolledCount ? ` (${enrolledCount} enrolled)` : '') +
        (preservedEntries.length ? `, ${preservedEntries.length} preserved` : '');
      action = { kind: 'reconcile-blocker', needs: 'evidence' };
    } else if (state === 'verified') {
      kind = 'blocker-preserved';
      message = `${who} share proven prerequisites (${verifiedCount}/${checks.length} verified), but all ${entries.length} preserved`;
    } else if (state === 'pending') {
      kind = 'blocker-pending';
      message = `${who} wait on incomplete prerequisites (${verifiedCount}/${checks.length} verified; ${checks.length - verifiedCount} pending)`;
    } else {
      kind = 'blocker-unresolved';
      message = `${who} have ${state} prerequisite evidence (${verifiedCount}/${checks.length} verified): left unresolved`;
    }
    const evidence = [
      ...checks.map((c) => `[${c.state}] ${c.summary}`),
      `tasks: ${entries.map((e) => e.id).join(', ')}`,
      ...preservedEntries.map((e) => `preserved ${e.id}: ${e.preserved_reason}`),
    ];
    findings.push({ id, kind, subject, message, evidence, action });
  }

  const events = readEvents(progressLog(brain.dir));
  const current = activity(events, now);
  const claims = activity(events, 0).claims.filter((c) => inScope(c.file)).map((c) => {
    const last = current.last.get(c.session) ?? c.since;
    const status = current.claims.some((x) => x.session === c.session && x.file === c.file && x.item === c.item) ? 'live' as const : 'stale' as const;
    return { ...c, status, last_event: last };
  }).sort((a, b) => (a.file + a.item + a.session).localeCompare(b.file + b.item + b.session));
  for (const c of claims) {
    const evidence = claimEvidence(c, root);
    const hours = Math.floor((now - Date.parse(c.last_event)) / 3600_000);
    if (!evidence.length && c.status === 'live') continue;
    findings.push({
      id: `claim:${c.session}:${c.ref}:${c.item}`, kind: evidence.length ? 'claim-settled' : 'claim-stale', subject: rel(root, c.file),
      message: evidence.length ? `${c.ref} ${c.item} is still claimed by session ${c.session}`
        : `${c.ref} ${c.item}: session ${c.session} has written nothing for ${hours}h (age alone proves nothing: ask its owner)`,
      evidence: evidence.length ? evidence : [`last event ${c.last_event}`, `lease ${CLAIM_STALE_MS / 3600_000}h`],
      action: { kind: 'clear-claim', needs: evidence.length ? 'evidence' : 'owner-confirmation' },
    });
  }

  const jobs = jobsFrom(events, now).filter((j) => ['running', 'stalled', 'lost'].includes(j.state) && (!ref || inScope(j.file)))
    .map((j) => ({ id: j.id, name: j.name, state: j.state, pid: j.pid, ref: j.ref, item: j.item, started: j.started, last_at: j.last_at,
      monitor: j.state === 'lost' ? monitorOf(j) : 'heartbeat', alive: j.alive }));
  for (const j of jobs) {
    if (j.state !== 'lost') continue;
    const work = j.alive ? processAlive(j.alive) : 'gone';
    const safe = j.monitor === 'gone' && work === 'gone';
    findings.push({
      id: `job:${j.id}`, kind: 'job-lost', subject: j.name,
      message: safe ? `job ${j.id} still reads running but its monitor is gone` : `job ${j.id} has no heartbeat; monitor ${j.monitor}, its process ${work}: restart its watch or ask its owner`,
      evidence: [`last event ${j.last_at}`, `monitor pid ${j.pid ?? 'unknown'}: ${j.monitor}`, ...(j.alive ? [`--alive ${j.alive}: ${work}`] : [])],
      action: safe ? { kind: 'stop-job', needs: 'evidence' } : null,
    });
  }

  const swarm = await swarmState(brain);
  if (ref) swarm.runs = swarm.runs.filter((r) => planRels.has(r.plan_path) || planList.some((f) => planRefId(f, root) === r.plan_id));
  for (const r of swarm.runs) if (r.status === 'running' && r.open_attempts.length)
    findings.push({ id: `swarm:${r.id}:attempts`, kind: 'swarm-attempts', subject: r.plan_path,
      message: `swarm run ${r.id} holds ${r.open_attempts.length} open attempt(s): /swarm resume reconciles them`,
      evidence: r.open_attempts.map((a) => `${a.unit} ${a.checkpoint} since ${a.at} (${a.owner}@${a.host})`), action: null });
  // A scoped report still inventories the whole repository. Protect every unresolved claim.
  const live = activity(events, 0).claims.flatMap((c) => c.worktree ? [c.worktree] : []);
  const worktrees = worktreeView(brain, swarm, live);
  for (const w of worktrees.rows) {
    if (w.verdict === 'keep') continue;
    findings.push({
      id: `worktree:${w.path}`, kind: w.verdict === 'remove' ? 'worktree-landed' : 'worktree-ask', subject: w.path,
      message: w.removable ? `worktree [${w.branch ?? 'detached'}] can go: ${w.why}`
        : w.protected_by.length ? `worktree [${w.branch ?? 'detached'}] is kept: ${w.protected_by.join('; ')}`
        : `worktree [${w.branch ?? 'detached'}] needs the owner's pick (/swarm prune): ${w.why}`,
      evidence: [w.why, ...w.protected_by], action: w.removable ? { kind: 'remove-worktree', needs: 'evidence' } : null,
    });
  }
  findings.sort((a, b) => a.id.localeCompare(b.id));
  return {
    schema: 1, scope, session: sessionId(), git: gitState(root), plans, epics,
    claims, jobs: jobs.map(({ alive: _a, ...j }) => j), swarm, worktrees, blockers, findings,
  };
}
