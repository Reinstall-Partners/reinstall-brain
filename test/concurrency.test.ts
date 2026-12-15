import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { initBrain, openFresh, createRecord, updateRecord, updateRecordWithFile, supersede, findRecord } from '../src/core/ops.js';
import { activity, progressLog, readEvents } from '../src/core/progress.js';
import { formatRecord } from '../src/core/record.js';
import { readPriorities } from '../src/core/hub.js';
import { claimCommand } from '../src/cli/live.js';
import { withBrainLock } from '../src/core/write.js';

const cli = path.resolve(__dirname, '../dist/cli/brain.js');
const temp = () => initBrain(mkdtempSync(path.join(os.tmpdir(), 'rb-writes-')), 'widgets').brain;

describe('coordinated writes', () => {
  it('merges log appends and unrelated fields while rejecting stale field and body changes', async () => {
    const o = await openFresh(temp());
    const first = createRecord(o, { type: 'task', title: 'Import' });
    const apply = (fields: object, log?: string, body?: string) => updateRecord(o, first.id, { ...fields }, log, body, first);
    apply({ assignee: 'one' }, 'one: first');
    const both = apply({ scope: 'widgets' }, 'two: second');
    expect(both.body).toMatch(/one: first\n- .*two: second/);
    expect(both.fields).toMatchObject({ assignee: 'one', scope: 'widgets' });
    expect(() => apply({ assignee: 'other' })).toThrow(/conflict/);
    expect(() => apply({}, undefined, 'replace')).toThrow(/conflict/);
    o.db.close();
  });

  it('rejects stale completion when another session recorded a new handoff', async () => {
    const o = await openFresh(temp());
    const task = createRecord(o, { type: 'task', title: 'Publish' });
    const after = updateRecord(o, task.id, { left_off: 'Verify receipts' });
    expect(() => updateRecord(o, task.id, { status: 'done' }, undefined, undefined, task)).toThrow(/conflict: .*left_off/);
    expect(findRecord(o, task.id)).toEqual(after);
    expect(updateRecord(o, task.id, { status: 'done' }, undefined, undefined, after).fields.left_off).toBeUndefined();
    o.db.close();
  });

  it('refuses to bypass a phase claim by claiming its linked task', async () => {
    const o = await openFresh(temp());
    for (const meta of [{ plan_id: '001' }, { plan_path: 'brain/plans/001_widgets.md', plan_brain: 'acme' }]) {
      const task = createRecord(o, { type: 'task', title: 'Plan 001 Phase 1: Build', extra: { meta } });
      expect(() => claimCommand(o.brain, ['task:' + task.id], { clear: false })).toThrow(/standalone tasks/);
    }
    expect(readEvents(progressLog(o.brain.dir))).toEqual([]);
    o.db.close();
  });

  it('rejects malformed records, broken links and decision chain cycles before editing any file', async () => {
    const o = await openFresh(temp());
    const a = createRecord(o, { type: 'task', title: 'Build' });
    const b = createRecord(o, { type: 'task', title: 'Ship', extra: { blocked_by: [a.id] } });
    const old = createRecord(o, { type: 'decision', title: 'Original' });
    const next = createRecord(o, { type: 'decision', title: 'Replacement' });
    const read = () => [a, b, old, next].map((r) => readFileSync(path.join(o.brain.root, r.path), 'utf8'));
    const initial = read();
    for (const change of [{ id: b.id }, { status: 'typo' }, { due: '2026-02-30' }, { serves: b.id }, { blocked_by: [b.id] }, { blocked_by: ['missing'] }]) {
      expect(() => updateRecord(o, a.id, change)).toThrow();
    }
    expect(() => supersede(o, old.id, a.id)).toThrow();
    expect(() => supersede(o, old.id, old.id)).toThrow();
    expect(read()).toEqual(initial);
    supersede(o, old.id, next.id);
    const valid = read();
    expect(() => supersede(o, next.id, old.id)).toThrow();
    expect(read()).toEqual(valid);
    o.db.close();
  });

  it('publishes a custom-root plan and task as a pair, leaving both unchanged on invalid edits', async () => {
    const b = temp();
    writeFileSync(path.join(b.dir, 'brain.yaml'), 'format: 1\nname: widgets\nsettings:\n  plan:\n    roots: [docs/plans]\n');
    const file = path.join(b.root, 'docs', 'plans', '001_widgets.md');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '# Plan: Widgets');
    const o = await openFresh(b);
    const task = createRecord(o, { type: 'task', title: 'Build' });
    expect(() => updateRecordWithFile(o, task, { status: 'typo' }, undefined, file, 'bad')).toThrow();
    expect(readFileSync(file, 'utf8')).toBe('# Plan: Widgets');
    expect(findRecord(o, task.id)?.status).toBe('active');
    updateRecordWithFile(o, task, { status: 'done' }, 'one: checked', file, 'checked');
    expect(readFileSync(file, 'utf8')).toBe('checked');
    expect(findRecord(o, task.id)?.status).toBe('done');
    o.db.close();
  });

  it('finishes an interrupted record pair exactly once on the next open', async () => {
    const o = await openFresh(temp());
    const records = ['First', 'Second'].map((title) => createRecord(o, { type: 'decision', title }));
    const pending = path.join(o.brain.dir, '.local', 'pending-records.json');
    const edits = records.map(({ fields, path: name, body }, i) => ({
      name: path.relative(o.brain.dir, path.join(o.brain.root, name)),
      before: createHash('sha256').update(readFileSync(path.join(o.brain.root, name))).digest('hex'),
      text: formatRecord({ ...fields, ...(i ? { supersedes: records[0].id } : { status: 'superseded', superseded_by: records[1].id }) }, body!),
    }));
    writeFileSync(pending, JSON.stringify(edits));
    writeFileSync(path.join(o.brain.dir, edits[0].name), edits[0].text);
    o.db.close();
    for (let i = 0; i < 2; i++) {
      const again = await openFresh(o.brain);
      expect(findRecord(again, records[1].id)?.fields.supersedes).toBe(records[0].id);
      expect(existsSync(pending)).toBe(false);
      again.db.close();
    }
  });

  it.skipIf(!existsSync(cli))('serializes two CLI sessions on the same task, claims, and priority list', async () => {
    const o = await openFresh(temp());
    const a = withBrainLock(o.brain.dir, () => createRecord(o, { type: 'task', title: 'Build' }));
    const b = createRecord(o, { type: 'task', title: 'Publish' });
    o.db.close();
    const run = (session: string, ...args: string[]) => promisify(execFile)(process.execPath, [cli, ...args], {
      cwd: o.brain.root, env: { ...process.env, REINSTALL_BRAIN_SESSION: session, HOME: o.brain.root, USERPROFILE: o.brain.root },
    });
    await Promise.all(['one', 'two'].map((s) => run(s, 'set', a.id, '--log', s + ': done')));
    const text = readFileSync(path.join(o.brain.root, a.path), 'utf8');
    expect(text).toContain('one: done');
    expect(text).toContain('two: done');
    // Two worker processes acting on the same snapshot must not silently overwrite an assignee.
    const ops = pathToFileURL(path.resolve(__dirname, '../dist/core/ops.js')).href;
    const assign = (assignee: string) => promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
      import { initBrain, openFresh, updateRecord } from '${ops}';
      const o = await openFresh(initBrain(process.cwd(), 'widgets').brain);
      updateRecord(o, '${a.id}', { assignee: '${assignee}' }, undefined, undefined, JSON.parse(process.argv[1]));
      o.db.close();
    `, JSON.stringify(a)], { cwd: o.brain.root });
    const edits = await Promise.allSettled([assign('one'), assign('two')]);
    expect(edits.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(String((edits.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason)).toContain('conflict:');
    const results = await Promise.allSettled(['one', 'two'].map((s) => run(s, 'claim', 'task:' + a.id)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(String((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason)).toContain('already claimed');
    expect(activity(readEvents(progressLog(o.brain.dir))).claims).toHaveLength(1);
    await Promise.all([a, b].map((r) => run(r.id, 'place', r.id, '--top')));
    expect(readPriorities(o.brain).sort()).toEqual([a, b].map((r) => 'widgets/' + r.id).sort());
  });
});
