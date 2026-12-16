// `reinstall-brain refresh [epic:REF|plan:REF] [--select ID ...] [--owner-confirmed] [--yes]`.
// With no --select it only reports. With --select it gathers everything again (never trusting an earlier
// preview), refuses the whole call if any named finding is unknown or no longer actionable, previews the changes,
// and makes them only with --yes. Each change re-checks its own facts at the moment it is made.

import path from 'node:path';
import type { Opened } from '../core/ops.js';
import { findRecord, listRecords, updateRecord } from '../core/ops.js';
import { planDrift, refresh as refreshIndex } from '../core/indexer.js';
import { withBrainLock } from '../core/write.js';
import { activity, appendEvent, progressLog, readEvents, sessionId } from '../core/progress.js';
import { jobsFrom, processAlive } from '../core/jobs.js';
import { removeWorktree } from '../core/refresh-worktrees.js';
import {
  gatherRefresh,
  monitorOf,
  prerequisiteId,
  readPrerequisites,
  taskAlreadyReconciled,
  taskPreservedReason,
  taskTargetStatus,
  verifyPrerequisite,
  type Finding,
  type PrerequisiteCheck,
  type RefreshOptions,
  type RefreshReport,
} from '../core/refresh.js';
import { parseArgs, type Args } from './args.js';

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

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

async function reconcileBlocker(
  o: Opened,
  report: RefreshReport,
  f: Finding,
  author: string,
  opts: RefreshOptions | undefined,
  enrolledOnly: boolean,
): Promise<Applied> {
  const group = report.blockers.find((g) => g.id === f.id);
  if (!group) return { id: f.id, kind: 'reconcile-blocker', ok: false, result: 'blocker group no longer present' };

  // Re-verify every prerequisite fresh outside the write lock.
  const freshChecks: PrerequisiteCheck[] = [];
  for (const p of group.prerequisites) {
    freshChecks.push(await verifyPrerequisite(p, o.brain.root, opts?.verifier));
  }
  const failed = freshChecks.filter((c) => c.state !== 'verified');
  if (failed.length) {
    return {
      id: f.id,
      kind: 'reconcile-blocker',
      ok: false,
      result: `prerequisites not verified: ${failed.map((c) => `[${c.state}] ${c.summary}`).join('; ')}`,
    };
  }

  const prereqIds = group.prerequisites.map(prerequisiteId).sort();
  const verifiedAt = new Date(opts?.now ?? Date.now()).toISOString();
  const evidenceLine = freshChecks.map((c) => c.summary).join('; ');

  return withBrainLock(o.brain.dir, () => {
    refreshIndex(o.brain, o.db);
    const byId = new Map(listRecords(o, {}).map((r) => [r.id, r]));
    const updated: string[] = [];
    const preserved: string[] = [];
    const conflicts: string[] = [];
    const skipped: string[] = [];

    for (const entry of group.tasks) {
      if (enrolledOnly && !entry.enrolled) {
        skipped.push(`${entry.id} (not enrolled)`);
        continue;
      }
      const current = findRecord(o, entry.id);
      if (!current) {
        conflicts.push(`${entry.id} (missing)`);
        continue;
      }
      const freshPreserved = taskPreservedReason(current, byId);
      if (freshPreserved) {
        preserved.push(`${entry.id} (${freshPreserved})`);
        continue;
      }
      const currentTags = Array.isArray(current.fields.tags) ? current.fields.tags.map(String) : [];
      const currentPrereqIds = readPrerequisites(current.fields.meta as Record<string, unknown> | undefined)
        .map(prerequisiteId)
        .sort();
      if (
        current.status !== entry.status ||
        current.title !== entry.title ||
        !sameList(currentTags, entry.tags) ||
        !sameList(currentPrereqIds, prereqIds)
      ) {
        conflicts.push(`${entry.id} (concurrent edit)`);
        continue;
      }
      if (taskAlreadyReconciled(current, prereqIds)) {
        skipped.push(`${entry.id} (already reconciled)`);
        continue;
      }

      const existingMeta = (current.fields.meta as Record<string, unknown> | undefined) ?? {};
      const existingProof =
        existingMeta.proof && typeof existingMeta.proof === 'object' && !Array.isArray(existingMeta.proof)
          ? { ...(existingMeta.proof as Record<string, unknown>) }
          : {};
      for (const c of freshChecks) {
        existingProof[c.id] = {
          kind: c.kind,
          state: c.state,
          verified_at: verifiedAt,
          summary: c.summary,
          ...(c.details ? { details: c.details } : {}),
        };
      }
      const priorStatus = current.status;
      const nextTags = currentTags.filter((t) => !t.startsWith('waiting:'));
      const nextStatus = taskTargetStatus(current);
      const priorState: Record<string, unknown> = {
        finding: f.id,
        status: priorStatus,
        ...(currentTags.length ? { tags: currentTags } : {}),
        reconciled_at: verifiedAt,
      };
      const logLine =
        `${author}: reconciled ${f.id} ` +
        `(prior: status=${priorStatus}${currentTags.length ? ` tags=[${currentTags.join(',')}]` : ''} -> status=${nextStatus}); ` +
        `evidence: ${evidenceLine}`;
      updateRecord(
        o,
        current.id,
        {
          status: nextStatus,
          tags: nextTags.length ? nextTags : undefined,
          meta: { proof: existingProof, last_reconcile: priorState },
        },
        logLine,
        undefined,
        current,
      );
      updated.push(`${current.id}->${nextStatus}`);
    }

    const parts: string[] = [];
    if (updated.length) parts.push(`updated ${updated.length}: ${updated.join(', ')}`);
    if (preserved.length) parts.push(`preserved ${preserved.length}: ${preserved.join(', ')}`);
    if (conflicts.length) parts.push(`skipped ${conflicts.length}: ${conflicts.join(', ')}`);
    if (skipped.length) parts.push(`unchanged ${skipped.length}: ${skipped.join(', ')}`);
    return {
      id: f.id,
      kind: 'reconcile-blocker',
      ok: updated.length > 0,
      result: parts.join('; ') || 'no eligible tasks to update',
    };
  });
}

export async function refreshCommand(o: Opened, pos: string[], a: Args, opts?: RefreshOptions): Promise<RefreshResult> {
  const select = a.values('select');
  if (pos.length > 1 || (pos[0] && !/(^|\/)(plan|epic):/.test(pos[0])))
    throw new Error('use refresh [epic:REF|plan:REF] [--select ID ...] [--owner-confirmed] [--yes]');
  if ((a.flag('yes') || a.flag('owner-confirmed')) && !select.length) throw new Error('--yes and --owner-confirmed need --select ID');
  const report = await gatherRefresh(o, pos[0] ?? null, opts);
  if (!select.length) return { report, selected: [], applied: null };

  const explicitIds = new Set(select.filter((id) => id !== 'enrolled'));
  const wantEnrolled = select.includes('enrolled');
  const selectedIds: string[] = [];
  const seen = new Set<string>();
  const enrolledOnlyIds = new Set<string>();

  for (const id of select) {
    if (id === 'enrolled') {
      for (const g of report.blockers) {
        if (g.state !== 'verified') continue;
        if (!g.tasks.some((t) => t.eligible && t.enrolled)) continue;
        if (!seen.has(g.id)) {
          seen.add(g.id);
          selectedIds.push(g.id);
          if (!explicitIds.has(g.id)) enrolledOnlyIds.add(g.id);
        }
      }
      continue;
    }
    if (!seen.has(id)) {
      seen.add(id);
      selectedIds.push(id);
    }
  }

  const selected = selectedIds.map((id) => {
    const f = report.findings.find((x) => x.id === id);
    if (!f) throw new Error(`no finding ${id} now (refresh again: the facts may have changed)`);
    if (!f.action) throw new Error(`${id} has no safe change: it needs judgement (${f.message})`);
    if (f.action.needs === 'owner-confirmation' && !a.flag('owner-confirmed'))
      throw new Error(`${id} rests on age alone: confirm with its owner that the session ended, then add --owner-confirmed`);
    return f;
  });
  if (!a.flag('yes')) return { report, selected, applied: null };
  if (wantEnrolled && !selected.length) return { report, selected: [], applied: [] };
  const author = a.value('author') ?? 'reinstall-brain refresh';
  const apply = async (f: Finding): Promise<Applied> => {
    try {
      switch (f.action!.kind) {
        case 'close-task': return closeTask(o, f, author);
        case 'clear-claim': return clearClaim(o, report, f);
        case 'stop-job': return stopJob(o, f);
        case 'reconcile-blocker': return await reconcileBlocker(o, report, f, author, opts, enrolledOnlyIds.has(f.id));
        case 'remove-worktree': {
          // The user may have selected several items. Earlier removals can take minutes.
          const fresh = await gatherRefresh(o, pos[0] ?? null, opts);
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

/** Convenience entry point for enrolled automatic blocker reconciliation (reuses refresh selection and fresh checks). */
export async function reconcileEnrolledBlockers(
  o: Opened,
  ref: string | null,
  opts?: RefreshOptions & { author?: string },
): Promise<RefreshResult> {
  const argv = [...(ref ? [ref] : []), '--select', 'enrolled', '--yes', ...(opts?.author ? ['--author', opts.author] : [])];
  const a = parseArgs(argv);
  return refreshCommand(o, a.positional, a, opts);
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
      (p.worktrees.available ? `${p.worktrees.rows.length} worktree(s)` : p.worktrees.note ?? 'worktrees unavailable') +
      (p.blockers.length ? ` · ${p.blockers.length} blocker group(s)` : ''),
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
