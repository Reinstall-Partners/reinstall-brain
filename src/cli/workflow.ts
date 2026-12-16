import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { type Opened, listRecords, createRecord, updateRecord, updateRecordWithFile, findRecord } from '../core/ops.js';
import { appendPace } from '../core/hub.js';
import { nowIso, slugify } from '../core/record.js';
import { refresh } from '../core/indexer.js';
import { readPlan, dependenciesMet, readyPhases, phaseId as phaseOf } from '../core/plans.js';
import { meter, resolveMeterRef } from '../core/meter.js';
import { readSettings } from '../core/settings.js';
import { atomicWrite, withBrainLock } from '../core/write.js';
import { activity, appendEvent, progressLog, readEvents, sessionId } from '../core/progress.js';
import type { RefreshOptions } from '../core/refresh.js';
import { reconcileEnrolledBlockers, refreshCommand } from './refresh.js';
import { parseArgs, type Args } from './args.js';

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

// ---- Durable workflow checkpoints and recovery ----

export type WorkflowStatus = 'running' | 'paused' | 'completed' | 'cancelled';

export interface ProcessedWorkflowEvent {
  at: string;
  step: string;
  kind: string;
  outcome: string;
}

export interface PendingWorkflowEffect {
  path: string;
  expected_hash?: string;
  written_at: string;
  acknowledged: boolean;
}

export interface WorkflowCheckpoint {
  run_id: string;
  plan_ref: string;
  plan_path: string;
  phase: string;
  revision: string;
  worktree: string;
  status: WorkflowStatus;
  provider: string;
  pinned_provider: boolean;
  stop_rule: string;
  next_action: string;
  proof: string[];
  processed_events: Record<string, ProcessedWorkflowEvent>;
  pending_effects: Record<string, PendingWorkflowEffect>;
  pause_reason?: string;
  cancelled_at?: string;
  session?: string;
  created_at: string;
  updated_at: string;
}

const WORKFLOW_BOOLEAN_FLAGS = new Set(['pinned', 'ack', 'reconcile', 'stop-met', 'complete']);

/** Normalize workflow boolean flags and --run so generic CLI arg parsing handles them cleanly. */
export function normalizeWorkflowArgv(argv: string[]): string[] {
  const out: string[] = [];
  let passthrough = false;
  for (const t of argv) {
    if (t === '--') passthrough = true;
    if (!passthrough && t === '--run') {
      out.push('--run-id');
    } else if (!passthrough && t.startsWith('--run=')) {
      out.push(`--run-id=${t.slice('--run='.length)}`);
    } else if (!passthrough && t.startsWith('--') && !t.includes('=') && WORKFLOW_BOOLEAN_FLAGS.has(t.slice(2))) {
      out.push(`${t}=true`);
    } else {
      out.push(t);
    }
  }
  return out;
}

export function workflowsDir(brainDir: string): string {
  return path.join(brainDir, '.local', 'workflows');
}

function validateRunId(runId: string): string {
  const id = runId.trim();
  if (!id || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id)) {
    throw new Error(`invalid workflow run id "${runId}"`);
  }
  return id;
}

export function checkpointPath(brainDir: string, runId: string): string {
  return path.join(workflowsDir(brainDir), `${validateRunId(runId)}.json`);
}

export function readCheckpoint(brainDir: string, runId: string): WorkflowCheckpoint | null {
  const file = checkpointPath(brainDir, runId);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8')) as WorkflowCheckpoint;
}

export function listCheckpoints(brainDir: string): WorkflowCheckpoint[] {
  const dir = workflowsDir(brainDir);
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('.'));
  const rows: WorkflowCheckpoint[] = [];
  for (const f of files) {
    try {
      rows.push(JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as WorkflowCheckpoint);
    } catch {
      /* skip corrupt or partial files */
    }
  }
  rows.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.run_id.localeCompare(b.run_id));
  return rows;
}

export function writeCheckpoint(brainDir: string, cp: WorkflowCheckpoint): void {
  atomicWrite(checkpointPath(brainDir, cp.run_id), JSON.stringify(cp, null, 2) + '\n');
}

function gitHead(cwd: string): string {
  try {
    return git(cwd, 'rev-parse', 'HEAD');
  } catch {
    return 'uncommitted';
  }
}

function gitTopLevel(cwd: string): string {
  try {
    return git(cwd, 'rev-parse', '--show-toplevel');
  } catch {
    return cwd;
  }
}

function fileSha256(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function hasConflictingClaim(
  brainDir: string,
  targetFile: string,
  phase: string,
  curSession: string,
): boolean {
  const abs = path.resolve(targetFile);
  const claims = activity(readEvents(progressLog(brainDir))).claims.filter(
    (c) => path.resolve(c.file) === abs,
  );
  return claims.some(
    (c) =>
      c.session !== curSession &&
      (c.item === phase || c.phase === phase || c.item.startsWith(`${phase}/`)),
  );
}

export async function workflowCommand(
  o: Opened,
  pos: string[],
  a: Args,
  opts?: RefreshOptions,
): Promise<unknown> {
  const [op, ...rest] = pos;
  const { root, dir } = o.brain;
  if (!op || !['start', 'checkpoint', 'event', 'resume', 'cancel', 'status'].includes(op)) {
    throw new Error('use workflow start|checkpoint|event|resume|cancel|status ...');
  }

  if (op === 'status') {
    const [runId] = rest;
    if (runId) {
      const cp = readCheckpoint(dir, runId);
      if (!cp) throw new Error(`no workflow checkpoint "${runId}"`);
      return cp;
    }
    return listCheckpoints(dir);
  }

  if (op === 'start') {
    const [rawRef, phase] = rest;
    if (!rawRef || !phase) {
      throw new Error('use workflow start <plan-ref> <phase> [--run ID] [--provider NAME] [--pinned] [--stop TEXT] [--next TEXT] [--worktree PATH]');
    }
    const planRef = rawRef.includes(':') ? rawRef : `plan:${rawRef}`;
    const target = resolveMeterRef(o.brain, planRef);
    if (target.brain.root !== root) throw new Error('run workflow in the owning brain');
    const rel = path.relative(root, target.file).split(path.sep).join('/');
    const worktree = a.value('worktree') ?? gitTopLevel(process.cwd());
    const revision = gitHead(existsSync(worktree) ? worktree : root);
    const explicitRun =
      a.value('run-id') ?? (a.value('run') && a.value('run') !== 'true' ? a.value('run') : undefined);
    const runId = validateRunId(
      explicitRun ?? `wf-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
    );
    const curSession = sessionId();
    const now = nowIso();

    return withBrainLock(dir, () => {
      const conflicting = hasConflictingClaim(dir, target.file, phase, curSession);
      const cp: WorkflowCheckpoint = {
        run_id: runId,
        plan_ref: planRef,
        plan_path: rel,
        phase,
        revision,
        worktree,
        status: conflicting ? 'paused' : 'running',
        provider: a.value('provider') ?? '',
        pinned_provider: a.flag('pinned'),
        stop_rule: a.value('stop') ?? '',
        next_action: a.value('next') ?? '',
        proof: [],
        processed_events: {},
        pending_effects: {},
        ...(conflicting ? { pause_reason: 'conflicting_ownership' } : {}),
        session: curSession,
        created_at: now,
        updated_at: now,
      };
      if (!conflicting) {
        appendEvent([progressLog(dir)], {
          ev: 'claim',
          session: curSession,
          ref: planRef,
          file: target.file,
          kind: 'plan',
          root,
          item: phase,
          worktree,
          revision,
        });
      }
      writeCheckpoint(dir, cp);
      return cp;
    });
  }

  if (op === 'checkpoint') {
    const [runId] = rest;
    const step = a.value('step');
    if (!runId || !step) {
      throw new Error('use workflow checkpoint <run-id> --step <key> [--next TEXT] [--proof TEXT] [--effect-path PATH] [--effect-hash HEX] [--ack]');
    }
    const effectPath = a.value('effect-path');
    const effectHash = a.value('effect-hash');
    const ack = a.flag('ack');
    const nextAction = a.value('next');
    const proof = a.value('proof');
    const now = nowIso();

    return withBrainLock(dir, () => {
      const cp = readCheckpoint(dir, runId);
      if (!cp) throw new Error(`no workflow checkpoint "${runId}"`);
      if (cp.status === 'cancelled') throw new Error(`workflow "${runId}" is cancelled`);

      const rev = gitHead(existsSync(cp.worktree) ? cp.worktree : root);
      if (rev !== 'uncommitted' || cp.revision === 'uncommitted') cp.revision = rev;
      if (nextAction !== undefined) cp.next_action = nextAction;
      if (proof && !cp.proof.includes(proof)) cp.proof.push(proof);

      const eventKey = `${cp.run_id}:${step}`;
      if (effectPath && !ack) {
        cp.pending_effects[step] = {
          path: effectPath,
          ...(effectHash ? { expected_hash: effectHash } : {}),
          written_at: now,
          acknowledged: false,
        };
      } else {
        if (cp.pending_effects[step]) {
          cp.pending_effects[step].acknowledged = true;
        } else if (effectPath) {
          cp.pending_effects[step] = {
            path: effectPath,
            ...(effectHash ? { expected_hash: effectHash } : {}),
            written_at: now,
            acknowledged: true,
          };
        }
        cp.processed_events[eventKey] = {
          at: now,
          step,
          kind: 'checkpoint',
          outcome: 'acknowledged',
        };
      }
      cp.updated_at = now;
      writeCheckpoint(dir, cp);
      return cp;
    });
  }

  if (op === 'event') {
    const [runId] = rest;
    const step = a.value('step');
    if (!runId || !step) {
      throw new Error('use workflow event <run-id> --step <key> [--kind pr|manual] [--reconcile] [--yes]');
    }
    const kind = a.value('kind') ?? 'manual';
    const wantReconcile = a.flag('reconcile');
    const yes = a.flag('yes');
    const author = a.value('author') ?? 'reinstall-brain workflow';

    const initial = withBrainLock(dir, () => {
      const cp = readCheckpoint(dir, runId);
      if (!cp) throw new Error(`no workflow checkpoint "${runId}"`);
      return cp;
    });

    const eventKey = `${initial.run_id}:${step}`;
    if (initial.status === 'cancelled') {
      return { run_id: initial.run_id, step, status: 'cancelled', ignored: true, applied: false };
    }
    if (Object.hasOwn(initial.processed_events, eventKey)) {
      return { run_id: initial.run_id, step, duplicate: true, applied: false, status: initial.status };
    }

    let reconcileOutcome: string | undefined;
    let reconcileSummary: unknown;
    if (wantReconcile) {
      const ref = initial.plan_ref.includes(':') ? initial.plan_ref : `plan:${initial.plan_ref}`;
      const res = yes
        ? await reconcileEnrolledBlockers(o, ref, { ...opts, author })
        : await refreshCommand(o, [ref], parseArgs([ref]), opts);
      const appliedCount = res.applied ? res.applied.filter((x) => x.ok).length : 0;
      reconcileOutcome = yes
        ? `reconciled (${appliedCount} applied, ${res.report.findings.length} finding(s))`
        : `previewed (${res.report.findings.length} finding(s))`;
      reconcileSummary = {
        findings: res.report.findings.length,
        applied: res.applied,
      };
    }

    const now = nowIso();
    return withBrainLock(dir, () => {
      const cp = readCheckpoint(dir, runId);
      if (!cp) throw new Error(`no workflow checkpoint "${runId}"`);
      if (cp.status === 'cancelled') {
        return { run_id: cp.run_id, step, status: 'cancelled', ignored: true, applied: false };
      }
      if (Object.hasOwn(cp.processed_events, eventKey)) {
        return { run_id: cp.run_id, step, duplicate: true, applied: false, status: cp.status };
      }
      const outcome = reconcileOutcome ?? 'applied';
      cp.processed_events[eventKey] = { at: now, step, kind, outcome };
      cp.updated_at = now;
      writeCheckpoint(dir, cp);
      return {
        run_id: cp.run_id,
        step,
        kind,
        duplicate: false,
        applied: true,
        status: cp.status,
        outcome,
        ...(reconcileSummary ? { reconcile: reconcileSummary } : {}),
      };
    });
  }

  if (op === 'resume') {
    const [runId] = rest;
    if (!runId) {
      throw new Error('use workflow resume <run-id> [--step KEY] [--provider NAME] [--available-providers a,b] [--stop-met] [--complete] [--proof TEXT]');
    }
    const step = a.value('step');
    const explicitProvider = a.value('provider');
    const availRaw = a.value('available-providers');
    const availableProviders =
      availRaw !== undefined ? availRaw.split(',').map((s) => s.trim()).filter(Boolean) : null;
    const stopMet = a.flag('stop-met');
    const complete = a.flag('complete');
    const proof = a.value('proof');
    const curSession = sessionId();
    const now = nowIso();

    return withBrainLock(dir, () => {
      const cp = readCheckpoint(dir, runId);
      if (!cp) throw new Error(`no workflow checkpoint "${runId}"`);

      // Cancellation stays stopped: zero mutations.
      if (cp.status === 'cancelled') {
        return { run_id: cp.run_id, status: 'cancelled', resumed: false, reason: 'cancelled' };
      }

      const targetFile = path.resolve(root, cp.plan_path);

      // Recheck live ownership claims.
      if (hasConflictingClaim(dir, targetFile, cp.phase, curSession)) {
        cp.status = 'paused';
        cp.pause_reason = 'conflicting_ownership';
        cp.updated_at = now;
        writeCheckpoint(dir, cp);
        return {
          run_id: cp.run_id,
          status: 'paused',
          resumed: false,
          reason: 'conflicting_ownership',
          checkpoint: cp,
        };
      }

      // Recheck stop rules and owner decisions.
      if (stopMet) {
        cp.status = 'paused';
        cp.pause_reason = 'stop_rule';
        cp.updated_at = now;
        writeCheckpoint(dir, cp);
        return {
          run_id: cp.run_id,
          status: 'paused',
          resumed: false,
          reason: 'stop_rule',
          checkpoint: cp,
        };
      }

      const doc = existsSync(targetFile) ? readPlan(readFileSync(targetFile, 'utf8')) : null;
      if (doc && (doc.open_questions > 0 || doc.review.some((r) => r.kind === 'critical'))) {
        cp.status = 'paused';
        cp.pause_reason = 'owner_decision';
        cp.updated_at = now;
        writeCheckpoint(dir, cp);
        return {
          run_id: cp.run_id,
          status: 'paused',
          resumed: false,
          reason: 'owner_decision',
          checkpoint: cp,
        };
      }

      // Respect routing and pinned providers.
      if (explicitProvider) {
        cp.provider = explicitProvider;
        if (cp.pause_reason === 'pinned_provider_unavailable') delete cp.pause_reason;
      } else if (cp.pinned_provider && availableProviders !== null && !availableProviders.includes(cp.provider)) {
        cp.status = 'paused';
        cp.pause_reason = 'pinned_provider_unavailable';
        cp.updated_at = now;
        writeCheckpoint(dir, cp);
        return {
          run_id: cp.run_id,
          status: 'paused',
          resumed: false,
          reason: 'pinned_provider_unavailable',
          checkpoint: cp,
        };
      }

      // Inspect uncertain side effects on disk before retrying.
      const recoveredSteps: string[] = [];
      const retrySteps: string[] = [];
      for (const [stepKey, effect] of Object.entries(cp.pending_effects)) {
        if (effect.acknowledged) continue;
        const effectFile = path.isAbsolute(effect.path)
          ? effect.path
          : path.resolve(cp.worktree || root, effect.path);
        const onDisk =
          existsSync(effectFile) &&
          (!effect.expected_hash || fileSha256(effectFile) === effect.expected_hash);
        if (onDisk) {
          effect.acknowledged = true;
          cp.processed_events[`${cp.run_id}:${stepKey}`] = {
            at: now,
            step: stepKey,
            kind: 'effect',
            outcome: 'recovered_from_disk',
          };
          recoveredSteps.push(stepKey);
        } else {
          retrySteps.push(stepKey);
        }
      }

      const rev = gitHead(existsSync(cp.worktree) ? cp.worktree : root);
      if (rev !== 'uncommitted' || cp.revision === 'uncommitted') cp.revision = rev;
      if (proof && !cp.proof.includes(proof)) cp.proof.push(proof);
      delete cp.pause_reason;

      const liveClaims = activity(readEvents(progressLog(dir))).claims.filter(
        (c) => path.resolve(c.file) === targetFile && c.item === cp.phase,
      );

      if (complete) {
        cp.status = 'completed';
        const sessionsToClear = new Set([curSession, ...(cp.session ? [cp.session] : [])]);
        for (const c of liveClaims) {
          if (!sessionsToClear.has(c.session)) continue;
          appendEvent([progressLog(dir)], {
            ev: 'clear',
            session: c.session,
            ref: cp.plan_ref,
            file: c.file,
            item: c.item,
            ...(c.session !== curSession ? { by: curSession, reason: 'workflow completed' } : {}),
          });
        }
      } else {
        cp.status = 'running';
        cp.session = curSession;
        if (!liveClaims.some((c) => c.session === curSession)) {
          appendEvent([progressLog(dir)], {
            ev: 'claim',
            session: curSession,
            ref: cp.plan_ref,
            file: targetFile,
            kind: 'plan',
            root,
            item: cp.phase,
            worktree: cp.worktree,
            revision: cp.revision,
          });
        }
      }

      cp.updated_at = now;
      writeCheckpoint(dir, cp);
      return {
        run_id: cp.run_id,
        status: cp.status,
        resumed: true,
        recovered_steps: recoveredSteps,
        retry_steps: retrySteps,
        ...(step ? { step_already_processed: Object.hasOwn(cp.processed_events, `${cp.run_id}:${step}`) } : {}),
        checkpoint: cp,
      };
    });
  }

  // cancel
  const [runId] = rest;
  if (!runId) throw new Error('use workflow cancel <run-id> [--reason TEXT]');
  const reason = a.value('reason') ?? 'cancelled';
  const curSession = sessionId();
  const now = nowIso();

  return withBrainLock(dir, () => {
    const cp = readCheckpoint(dir, runId);
    if (!cp) throw new Error(`no workflow checkpoint "${runId}"`);
    cp.status = 'cancelled';
    cp.cancelled_at = now;
    cp.pause_reason = reason;
    cp.updated_at = now;

    const targetFile = path.resolve(root, cp.plan_path);
    const sessionsToClear = new Set([curSession, ...(cp.session ? [cp.session] : [])]);
    const activeClaims = activity(readEvents(progressLog(dir))).claims.filter(
      (c) =>
        path.resolve(c.file) === targetFile &&
        c.item === cp.phase &&
        sessionsToClear.has(c.session),
    );
    for (const c of activeClaims) {
      appendEvent([progressLog(dir)], {
        ev: 'clear',
        session: c.session,
        ref: cp.plan_ref,
        file: c.file,
        item: c.item,
        ...(c.session !== curSession ? { by: curSession, reason } : {}),
      });
    }
    writeCheckpoint(dir, cp);
    return {
      run_id: cp.run_id,
      status: 'cancelled',
      cancelled_at: now,
      reason,
      cleared_claims: activeClaims.length,
      checkpoint: cp,
    };
  });
}
