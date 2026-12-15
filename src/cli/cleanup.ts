import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { listRecords, retirePlan, type Opened } from '../core/ops.js';
import { fenceMask, planFiles, planMatches, planHeaderStatus, PLAN_CLOSED, readPlan, phaseId } from '../core/plans.js';
import { meterFile } from '../core/meter.js';
import { activity, progressLog, readEvents } from '../core/progress.js';
import { jobsFrom } from '../core/jobs.js';
import { recoverRecords } from '../core/journal.js';
import { withBrainLock } from '../core/write.js';
import { refresh } from '../core/indexer.js';
import type { Args } from './args.js';

function closeHeader(text: string, next: string) {
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(nl);
  const mask = fenceMask(lines);
  const title = lines.findIndex((line, i) => !mask[i] && /^# /.test(line));
  if (title < 0) throw Error('missing plan title, reconcile the header first');
  for (let i = title + 1; i < lines.length; i++) {
    if (mask[i]) continue;
    if (/^#{2,4}\s/.test(lines[i])) break;
    const label = /\*\*Status:?\*\*:?/i;
    if (label.test(lines[i])) {
      lines[i] = lines[i].replace(label, '**Status:** ' + next + ' · **Previous status:**');
      return lines.join(nl);
    }
  }
  lines.splice(title + 1, 0, '', '**Status:** ' + next);
  return lines.join(nl);
}

export function cleanup(o: Opened, pos: string[], a: Args) {
  const days = Number(a.value('days') ?? 30);
  const [action, ref] = pos;
  if (!Number.isSafeInteger(days) || days < 0 || pos.length > 2 ||
      (pos.length && (!ref || !['drop', 'finish'].includes(action))) || (!action && a.flag('yes')))
    throw Error('use cleanup [drop|finish REF] [--days N] [--yes]');
  const { root, dir } = o.brain;
  return withBrainLock(dir, () => {
    recoverRecords(dir);
    const refreshed = refresh(o.brain, o.db);
    const files = planFiles(root);
    const selected = ref ? planMatches(root, ref.replace(/^plan:/, ''), files) : files;
    if (ref && selected.length !== 1) throw Error('supply one unambiguous local plan path');
    const events = readEvents(progressLog(dir));
    const busy = new Set([...activity(events).claims.map(c => c.file),
      ...jobsFrom(events).filter(j => !j.ended_at).map(j => j.file)]);
    const records = listRecords(o, {});
    return selected.flatMap(file => {
      const abs = path.join(root, file);
      const text = readFileSync(abs, 'utf8');
      const doc = readPlan(text);
      const status = planHeaderStatus(text) ?? '';
      const closed = PLAN_CLOSED.test(status);
      const linked = records.filter(r => {
        const meta = r.fields.meta as Record<string, unknown> | undefined;
        return !meta?.plan_brain && meta?.plan_path === file && ['goal','task'].includes(r.type);
      });
      const tasks = linked.filter(r => r.type === 'task' && ['active', 'blocked'].includes(r.status));
      const last = Math.max(statSync(abs).mtimeMs, ...linked.map(r => statSync(path.join(root, r.path)).mtimeMs),
        ...events.filter(e => e.file === abs).map(e => Date.parse(e.t) || 0));
      const age = Math.max(0, Math.floor((Date.now() - last) / 86400000));
      const finished = !!doc.phases.length && !doc.open_questions && !doc.review.length &&
        doc.phases.every(p => p.done && !p.warning && !p.dependencyError) &&
        meterFile(abs, 'plan', { root, text }).root.children.every(p => p.state === 'done');
      if (!ref && (closed ? !tasks.length : !finished && age < days)) return [];
      const reason = busy.has(abs) ? 'live claim or job' :
        action === 'finish' && (!finished || tasks.some(t => !doc.phases.some(p => p.num === phaseId(t.title)))) ?
          'verify phases, reviews and linked tasks first' :
        closed && action && (action === 'drop') !== /^(dropped|abandoned|superseded|cancelled|canceled)\b/i.test(status) ?
          'conflicts with existing plan status' : null;
      const applied = a.flag('yes');
      if (applied) {
        if (reason) throw Error(reason);
        if (refreshed.errors.length) throw Error('resolve record errors before cleanup');
        const next = action === 'finish' ? 'done' : 'dropped';
        const updated = closed ? text : closeHeader(text, next);
        if (!PLAN_CLOSED.test(planHeaderStatus(updated) ?? '')) throw Error('reconcile the plan header first');
        retirePlan(o, abs, updated, tasks, next, a.value('author') ?? 'rb cleanup');
      }
      return [{ file, title: doc.title, age, state: closed ? status : finished ? 'finished' : age >= days ? 'stale' : 'recent',
        reason, action, applied, tasks: tasks.map(t => t.path), goals: linked.filter(r => r.type === 'goal' && ['active', 'blocked'].includes(r.status)).map(g => g.path) }];
    });
  });
}
