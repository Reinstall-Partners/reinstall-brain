import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { type Opened, listRecords, createRecord, updateRecord, updateRecordWithFile, findRecord } from '../core/ops.js';
import { appendPace } from '../core/hub.js';
import { nowIso, slugify } from '../core/record.js';
import { refresh } from '../core/indexer.js';
import { readPlan, dependenciesMet, readyPhases, phaseId as phaseOf } from '../core/plans.js';
import { meter, resolveMeterRef } from '../core/meter.js';
import { readSettings } from '../core/settings.js';
import { atomicWrite, withBrainLock } from '../core/write.js';
import { activity, progressLog, readEvents, sessionId } from '../core/progress.js';
import type { Args } from './args.js';

function git(root: string, ...args: string[]) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function createPlan(o: Opened, title: string, a: Args, author: string) {
  const scope = a.value('scope') ?? '';
  if (!title || /[\r\n]/.test(title) || (scope && !/^[\w-]+(?:\/[\w-]+)*$/.test(scope)))
    throw Error('use plan new "title" [--scope folder]');
  const dir = path.join(o.brain.dir, 'plans', scope);
  const files = existsSync(dir) ? readdirSync(dir) : [];
  const phases = a.values('phase');
  if (!phases.length || phases.some((p) => /[\r\n]/.test(p))) throw Error('supply one --phase "title" per phase');
  const slug = slugify(title);
  const prior = files.filter((f) => /^\d{3}_/.test(f) && f.endsWith('_' + slug + '.md'));
  if (prior.length > 1) throw Error('ambiguous previous plan');
  const n = Math.max(-1, ...files.map((f) => Number(/^(\d{3})_/.exec(f)?.[1] ?? -1))) + 1;
  if (!prior.length && n > 999) throw Error('plan numbering full');
  const num = prior[0]?.slice(0, 3) ?? String(n).padStart(3, '0');
  const file = path.join(dir, prior[0] ?? num + '_' + nowIso().slice(0, 10) + '_' + slug + '.md');
  const rel = path.relative(o.brain.root, file).split(path.sep).join('/');
  const id = [...scope.split('/').filter(Boolean), num].join('-');
  const meta = { plan_id: id, plan_path: rel };
  const extra = { meta, docs: [rel.slice(6)] };
  const goal = a.value('goal') ?? title,
    finish = a.value('done-when') ?? 'All phases verified and shipped',
    measure = a.value('measure') ?? 'Phases complete out of ' + phases.length;
  const skeleton = [
    '# Plan: ' + title,
    '## Goal',
    goal,
    '**Done when:** ' + finish,
    '**Measure:** ' + measure,
    '## Handoff',
    'Execute directly by default. Identify independent work and owner decisions before dispatch.',
    '## Build Order',
    ...phases.map((p, i) => '### Phase ' + (i + 1) + ' — ' + p + '\n**Size:** M\n\n**Depends on:** ' +
      (i ? String(i) : 'None') + ' · **Owner:** Session lead\n\n- [ ] ' + p +
      '\n\n**Acceptance:** Record the affected paths and evidence that verifies this outcome.'),
    '## Verification',
    'Record the checks and evidence for each phase.',
    '',
  ].join('\n\n');
  if (!prior.length) atomicWrite(file, skeleton);
  const doc = readPlan(readFileSync(file, 'utf8'));
  if (doc.title !== title || JSON.stringify(phases) !== JSON.stringify(doc.phases.map((p) => p.title)))
    throw Error('existing plan differs, use plan resume ' + id);
  const linked = listRecords(o, {}).filter((r) => (r.fields.meta as Record<string, unknown>)?.plan_path === rel);
  const g =
    linked.find((r) => r.type === 'goal') ??
    createRecord(o, { type: 'goal', title: goal, author, extra: { ...extra, done_when: finish, measure } });
  const tasks = doc.phases.map(
    (p) =>
      linked.find((r) => r.type === 'task' && phaseOf(r.title) === p.num) ??
      createRecord(o, {
        type: 'task',
        title: 'Plan ' + id + ' Phase ' + p.num + ': ' + p.title,
        author,
        extra: { ...extra, serves: g.id },
      }),
  );
  return { file: rel, id, goal: g.id, tasks: tasks.map((t) => t.id) };
}

export function planCommand(o: Opened, pos: string[], a: Args) {
  const [op, ref, phase, item] = pos;
  const { root, dir } = o.brain;
  if (!ref || !['new', 'resume', 'tick', 'finish', 'handoff'].includes(op))
    throw Error('plan new|resume|tick|finish|handoff requires a title or reference');
  const agent =
    a.value('agent') ??
    (process.env.CODEX_THREAD_ID ? 'codex' : process.env.CLAUDE_CODE_SESSION_ID ? 'claude' : 'agent');
  let owner = '';
  try {
    owner = git(root, 'config', 'user.name');
  } catch {}
  const author = a.value('author') ?? (owner ? agent + ' (for ' + owner + ')' : agent);
  let revision = 'uncommitted';
  try {
    revision = git(process.cwd(), 'rev-parse', 'HEAD');
  } catch {}
  return withBrainLock(dir, () => {
    refresh(o.brain, o.db);
    if (op === 'new') return createPlan(o, ref, a, author);
    const target = resolveMeterRef(o.brain, ref.includes('plan:') ? ref : 'plan:' + ref);
    if (target.brain.root !== root) throw Error('run plan in the owning brain');
    const rel = path.relative(root, target.file).split(path.sep).join('/');
    const text = readFileSync(target.file, 'utf8'),
      lines = text.split('\n'),
      doc = readPlan(text);
    const tasks = listRecords(o, { type: 'task' }).filter(
      (r) =>
        (r.fields.meta as Record<string, unknown>)?.plan_path === rel &&
        !(r.fields.meta as Record<string, unknown>)?.plan_brain,
    );
    const claims = activity(readEvents(progressLog(dir))).claims.filter((c) => c.file === target.file);
    if (op === 'resume')
      return {
        file: rel,
        revision,
        claims,
        ...doc,
        tasks: tasks.map((t) => ({ id: t.id, title: t.title, status: t.status, left_off: t.fields.left_off })),
        handoff: [...text.matchAll(/^## Session handoff.*\n([\s\S]*?)(?=^## |(?![\s\S]))/gm)].map((m) =>
          m[0].trim(),
        ),
        ready: readyPhases(doc).map(p => p.num),
        next: readyPhases(doc)[0] ?? null,
      };
    const p = doc.phases.find((p) => p.num === phase);
    if (!p || doc.phases.filter((q) => q.num === phase).length !== 1) throw Error('supply a unique phase number');
    if (
      claims.some(
        (c) =>
          c.session !== sessionId() && (c.item === phase || c.phase === phase || c.item.startsWith(phase + '/')),
      )
    )
      throw Error('another session holds this phase');
    const matches = tasks.filter((t) => phaseOf(t.title) === phase);
    if (matches.length > 1) throw Error('multiple tasks for phase');
    const task = matches[0];
    let content = text;
    if (op !== 'handoff' && !p.done && !dependenciesMet(doc, p))
      throw Error(p.dependencyError ?? 'finish phase dependencies first');
    if (op === 'tick') {
      const it = p.items[Number(item) - 1];
      if (!it || !/^\d+$/.test(item)) throw Error('supply a 1-based checklist number');
      if (!it.done) lines[it.line - 1] = lines[it.line - 1].replace('[ ]', '[x]');
      content = lines.join('\n');
    } else if (op === 'finish') {
      if (
        (p.warning && !p.warning.startsWith('every item')) ||
        !a.value('proof') ||
        p.items.some((i) => !i.done) ||
        doc.open_questions ||
        doc.review.some((r) => r.kind === 'critical') ||
        (task && !['active', 'done'].includes(task.status))
      )
        throw Error('resolve open work and supply --proof before finishing');
      if (!p.done) {
        const end = doc.phases.find((q) => q.line > p.line)?.line ?? lines.length + 1;
        const status = lines.findIndex((l, i) => i >= p.line && i < end - 1 && /^\*\*Status:\*\*/.test(l));
        if (status >= 0) throw Error('reconcile the existing phase status manually');
        const at = p.line + Number(/^\*\*Size:/.test(lines[p.line] ?? ''));
        lines.splice(at, 0, '**Status:** done — ' + a.value('proof')!.replace(/[\r\n]+/g, ' '));
        content = lines.join('\n');
      }
    } else {
      const note = a.value('note');
      if (!note || /[\r\n]/.test(note))
        throw Error('supply a one-line --note with proof, open reviews and next step');
      const block =
        '## Session handoff ' +
        phase +
        '\nPhase ' +
        phase +
        ' · ' +
        revision +
        ' · ' +
        agent +
        '\n' +
        note +
        '\n\n';
      const section = new RegExp('^## Session handoff ' + phase + '\\n[\\s\\S]*?(?=^## |(?![\\s\\S]))', 'm');
      content = section.test(text) ? text.replace(section, () => block) : text.trimEnd() + '\n\n' + block;
    }
    if (task && op === 'finish' && task.status !== 'done')
      updateRecordWithFile(o, task, { status: 'done' }, author + ': ' + a.value('proof'), target.file, content);
    else if (task && op === 'handoff' && task.fields.left_off !== a.value('note'))
      updateRecordWithFile(o, task, { left_off: a.value('note') }, undefined, target.file, content);
    else if (content !== text) atomicWrite(target.file, content);

    let goalPaced: string | undefined;
    if (op === 'finish' && content !== text) {
      const brainRel = rel.startsWith('brain/') ? rel.slice('brain/'.length) : rel;
      const servesId = typeof task?.fields.serves === 'string' ? task.fields.serves : undefined;
      const goal =
        (servesId ? findRecord(o, servesId) : undefined) ??
        listRecords(o, { type: 'goal', status: 'active' }).find((g) => {
          const docs = Array.isArray(g.fields.docs) ? g.fields.docs.map(String) : [];
          return docs.includes(brainRel) || docs.includes(rel);
        });
      if (goal && goal.type === 'goal' && goal.status === 'active') {
        const doneCount = doc.phases.filter((q) => q.done || q.num === phase).length;
        const proofLine = a.value('proof')!.replace(/[\r\n]+/g, ' ').slice(0, 140);
        const entry = `${nowIso().slice(0, 10)}: Phase ${phase} done (${doneCount}/${doc.phases.length} phases in ${brainRel}) — ${proofLine}`;
        updateRecord(o, goal.id, {}, undefined, appendPace(goal.body ?? '', entry), goal);
        goalPaced = goal.id;
      }
    }
    return { file: rel, phase, task: task?.id, changed: content !== text, ...(goalPaced ? { goal_paced: goalPaced } : {}) };
  });
}

export function syncEpic(o: Opened, ref: string) {
  if (!ref) throw Error('epic sync <ref>');
  return withBrainLock(o.brain.dir, () => {
    refresh(o.brain, o.db);
    const id = ref.includes('epic:') ? ref : 'epic:' + ref;
    if (resolveMeterRef(o.brain, id).brain.root !== o.brain.root) throw Error('sync in the owning brain');
    const report = meter(o.brain, id);
    const busy = activity(readEvents(progressLog(o.brain.dir))).claims.filter((c) => c.session !== sessionId());
    const rows = report.root.children.flatMap((t) => t.children);
    const tasks = listRecords(o, { type: 'task' });
    const changes = [];
    for (const row of rows) {
      const key = Object.entries(row.cells)
        .find(([k]) => /^task$/i.test(k))?.[1]
        ?.trim();
      const t = tasks.find((r) => r.id === key);
      const close =
        t &&
        row.kind === 'slice' &&
        !row.link &&
        !busy.some((c) => c.file === report.file || c.item === key) &&
        rows.filter((r) => Object.entries(r.cells).some(([k, v]) => /^task$/i.test(k) && v.trim() === key))
          .length === 1 &&
        t.status === 'active' &&
        row.state === 'done' &&
        !(t.fields.meta as Record<string, unknown>)?.plan_path &&
        row.state_from === 'cell';
      if (close) updateRecord(o, t.id, { status: 'done' });
      changes.push({
        slice: row.id,
        state: row.state,
        task: key,
        action: close ? 'closed' : !t ? 'check task link' : 'preserved',
      });
    }
    return { file: report.file, changes, drift: report.differs };
  });
}

// Cache only explicitly identified inputs. A different checkout or environment invalidates proof.
export function runCheck(o: Opened, kind: string, pkg: string | undefined, a: Args) {
  if (!['check', 'test', 'build'].includes(kind)) throw Error('check [check|test|build] [package]');
  const root = process.cwd(),
    cwd = path.resolve(root, pkg ?? '.');
  if (cwd !== root && !cwd.startsWith(root + path.sep)) throw Error('package outside working directory');
  const commands = readSettings(o.brain).value.commands as
    Record<string, string | Record<string, string>> | undefined;
  const setting = commands?.[kind];
  const manifest = path.join(cwd, 'package.json');
  const fallback = existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).scripts?.[kind];
  const command =
    (typeof setting === 'string' ? setting : setting?.[pkg ?? '.']) ?? (fallback ? 'npm run ' + kind : null);
  if (!command) throw Error('no configured command for ' + kind + ' in ' + cwd);
  const input = a.value('inputs');
  const manifestDigest = existsSync(manifest)
    ? createHash('sha256').update(readFileSync(manifest)).digest('hex')
    : null;
  const key = createHash('sha256')
    .update(JSON.stringify([root, cwd, command, kind, input, manifestDigest, process.version, process.platform]))
    .digest('hex');
  const file = path.join(o.brain.dir, '.local', 'checks', key + '.json');
  if (input && existsSync(file)) return { ...JSON.parse(readFileSync(file, 'utf8')), reused: true };
  execFileSync(command, {
    shell: true,
    cwd: typeof setting === 'string' || setting?.[pkg ?? '.'] ? root : cwd,
    stdio: ['ignore', a.flag('json') ? 'pipe' : 'inherit', 'inherit'],
    maxBuffer: 32 * 1024 * 1024,
  });
  const result = { key, kind, package: pkg ?? '.', passed: true, at: nowIso() };
  if (input) atomicWrite(file, JSON.stringify(result));
  return { ...result, reused: false };
}
