// `reinstall-brain refresh [epic:REF|plan:REF] [--select ID ...] [--owner-confirmed] [--yes]`.
// With no --select it only reports. With --select it gathers everything again (never trusting an earlier
// preview), refuses the whole call if any named finding is unknown or no longer actionable, previews the changes,
// and makes them only with --yes. Each change re-checks its own facts at the moment it is made.

import path from 'node:path';
import type { Opened } from '../core/ops.js';
import { updateRecord } from '../core/ops.js';
import { planDrift } from '../core/indexer.js';
import { withBrainLock } from '../core/write.js';
import { activity, appendEvent, progressLog, readEvents, sessionId } from '../core/progress.js';
import { jobsFrom, processAlive } from '../core/jobs.js';
import { removeWorktree } from '../core/refresh-worktrees.js';
import { gatherRefresh, monitorOf, type Finding, type RefreshReport } from '../core/refresh.js';
import type { Args } from './args.js';

export interface Applied {
  id: string;
  kind: string;
  ok: boolean;
  result: string;
}

export interface RefreshResult {
  report: RefreshReport;
  selected: Finding[];
  applied: Applied[] | null;
}

function closeTask(o: Opened, f: Finding, author: string): Applied {
  const id = /^task:([^:]+):close$/.exec(f.id)![1];
  return withBrainLock(o.brain.dir, () => {
    const d = planDrift(o.brain, o.db).find((x) => x.id === id);
    if (!d) return { id: f.id, kind: 'close-task', ok: false, result: 'no longer behind its plan' };
    updateRecord(o, d.id, { status: 'done' }, `${author}: closed, ${d.plan} marks phase ${d.phase} done (refresh)`);
    return { id: f.id, kind: 'close-task', ok: true, result: `closed brain/${d.path}` };
  });
}

function clearClaim(o: Opened, report: RefreshReport, f: Finding): Applied {
  const c = report.claims.find((x) => f.id === `claim:${x.session}:${x.ref}:${x.item}`)!;
  return withBrainLock(o.brain.dir, () => {
    // Fresh: the claim must still be open in the log (its session may have cleared it, or written since).
    const active = activity(readEvents(progressLog(o.brain.dir)), 0);
    const open = active.claims
      .find((x) => x.session === c.session && x.file === c.file && x.item === c.item);
    if (!open) return { id: f.id, kind: 'clear-claim', ok: false, result: 'already cleared' };
    if (active.last.get(c.session) !== c.last_event || open.since !== c.since || open.mark_at !== c.mark_at)
      return { id: f.id, kind: 'clear-claim', ok: false, result: 'the session wrote since the report: refresh again' };
    const logs = [progressLog(o.brain.dir), ...(c.root ? [progressLog(path.join(c.root, 'brain'))] : [])];
    appendEvent(logs, { ev: 'clear', session: c.session, ref: c.ref, file: c.file, item: c.item, by: sessionId(), reason: f.evidence.join('; ') });
    return { id: f.id, kind: 'clear-claim', ok: true, result: `cleared ${c.ref} ${c.item} of session ${c.session}` };
  });
}

function stopJob(o: Opened, f: Finding): Applied {
  const id = f.id.slice('job:'.length);
  return withBrainLock(o.brain.dir, () => {
    const j = jobsFrom(readEvents(progressLog(o.brain.dir))).find((x) => x.id === id);
    if (!j || j.state !== 'lost' || monitorOf(j) !== 'gone' || (j.alive && processAlive(j.alive) !== 'gone')) return { id: f.id, kind: 'stop-job', ok: false, result: `now ${j?.state ?? 'gone'}` };
    const logs = [...new Set([progressLog(path.join(j.from, 'brain')), progressLog(path.join(j.root, 'brain')), progressLog(o.brain.dir)])];
    appendEvent(logs, { ev: 'job_end', session: sessionId(), job: id, state: 'stopped', count: j.count ?? undefined }, { create: false });
    return { id: f.id, kind: 'stop-job', ok: true, result: `ended the watch of ${j.name} (nothing was killed)` };
  });
}

export async function refreshCommand(o: Opened, pos: string[], a: Args): Promise<RefreshResult> {
  const select = a.values('select');
  if (pos.length > 1 || (pos[0] && !/(^|\/)(plan|epic):/.test(pos[0])))
    throw new Error('use refresh [epic:REF|plan:REF] [--select ID ...] [--owner-confirmed] [--yes]');
  if ((a.flag('yes') || a.flag('owner-confirmed')) && !select.length) throw new Error('--yes and --owner-confirmed need --select ID');
  const report = await gatherRefresh(o, pos[0] ?? null);
  if (!select.length) return { report, selected: [], applied: null };
  const selected = [...new Set(select)].map((id) => {
    const f = report.findings.find((x) => x.id === id);
    if (!f) throw new Error(`no finding ${id} now (refresh again: the facts may have changed)`);
    if (!f.action) throw new Error(`${id} has no safe change: it needs judgement (${f.message})`);
    if (f.action.needs === 'owner-confirmation' && !a.flag('owner-confirmed'))
      throw new Error(`${id} rests on age alone: confirm with its owner that the session ended, then add --owner-confirmed`);
    return f;
  });
  if (!a.flag('yes')) return { report, selected, applied: null };
  const author = a.value('author') ?? 'reinstall-brain refresh';
  const apply = async (f: Finding): Promise<Applied> => {
    try {
      switch (f.action!.kind) {
        case 'close-task': return closeTask(o, f, author);
        case 'clear-claim': return clearClaim(o, report, f);
        case 'stop-job': return stopJob(o, f);
        case 'remove-worktree': {
          // The user may have selected several items. Earlier removals can take minutes.
          const fresh = await gatherRefresh(o, pos[0] ?? null);
          if (!fresh.worktrees.rows.some((w) => w.path === f.subject && w.removable))
            throw new Error('worktree is no longer eligible');
          const r = removeWorktree(o.brain, f.subject);
          return { id: f.id, kind: 'remove-worktree', ok: r.ok, result: r.result };
        }
      }
    } catch (e) {
      return { id: f.id, kind: f.action!.kind, ok: false, result: (e as Error).message };
    }
  };
  const applied: Applied[] = [];
  for (const f of selected) applied.push(await apply(f));
  return { report, selected, applied };
}

/** The human view: scope and git in one line each, then findings, safe changes first. */
export function showRefresh(r: RefreshResult): string {
  const { report: p } = r;
  const g = p.git;
  const out = [
    `refresh ${p.scope.kind}${p.scope.ref ? ' ' + p.scope.ref : ''} · ${p.scope.brain}`,
    `git ${g.branch ?? 'detached'} ${g.head?.slice(0, 7) ?? '?'} · ${g.dirty ?? '?'} uncommitted` +
      (g.upstream ? ` · ${g.ahead} ahead, ${g.behind} behind ${g.upstream} (as last fetched)` : ' · no upstream'),
    ...p.plans.map((x) => `plan ${x.ref} ${x.status ?? 'no status'} · ${x.percent_done ?? 0}% · ${x.phases.filter((ph) => ph.done).length}/${x.phases.length} phases` +
      (x.phases.some((ph) => ph.ready) ? ` · ready: ${x.phases.filter((ph) => ph.ready).map((ph) => ph.num).join(', ')}` : '')),
    ...p.epics.map((x) => `epic ${x.ref} · ${x.percent_done ?? 0}%`),
    `${p.claims.filter((c) => c.status === 'live').length} live claim(s) · ${p.jobs.length} job(s) · ${p.swarm.runs.length} swarm run(s) · ` +
      (p.worktrees.available ? `${p.worktrees.rows.length} worktree(s)` : p.worktrees.note ?? 'worktrees unavailable'),
  ];
  const safe = p.findings.filter((f) => f.action), judge = p.findings.filter((f) => !f.action);
  if (safe.length) out.push('', 'Safe changes (name one with --select ID; --yes applies):',
    ...safe.map((f) => `  ${f.id}${f.action!.needs === 'owner-confirmation' ? '  [needs --owner-confirmed]' : ''}\n      ${f.message}`));
  if (judge.length) out.push('', 'Needs judgement:', ...judge.map((f) => `  ${f.id}\n      ${f.message}`));
  if (!p.findings.length) out.push('', 'Nothing to reconcile');
  if (r.selected.length && !r.applied) out.push('', `Would apply ${r.selected.length}: ${r.selected.map((f) => f.id).join(', ')}. Add --yes.`);
  if (r.applied) out.push('', ...r.applied.map((x) => `${x.ok ? 'applied' : 'refused'}  ${x.id}  ${x.result}`));
  return out.join('\n');
}
