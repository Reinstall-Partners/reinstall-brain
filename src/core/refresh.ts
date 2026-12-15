// `reinstall-brain refresh`: one deterministic look at where an epic and its plans, one plan, or the whole
// repository stand, against everything that says otherwise: linked tasks, git, live claims, jobs, swarm runs
// and worktrees. It gathers and proposes; it never decides. Each finding that a safe, mechanical change would
// settle carries an action, applied only when named (src/cli/refresh.ts). Plan and epic prose (status lines,
// handoffs, dependency notes) is the /refresh skill's to write, with the evidence in front of it.

import { existsSync, readFileSync } from 'node:fs';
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
import { swarmState, worktreeView, type SwarmState, type WorktreeView } from './refresh-worktrees.js';

export type ActionKind = 'close-task' | 'clear-claim' | 'stop-job' | 'remove-worktree';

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

/** Gather everything for one scope: `epic:REF`, `plan:REF`, or null for the whole repository. */
export async function gatherRefresh(o: Opened, ref: string | null, now = Date.now()): Promise<RefreshReport> {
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
    claims, jobs: jobs.map(({ alive: _a, ...j }) => j), swarm, worktrees, findings,
  };
}
