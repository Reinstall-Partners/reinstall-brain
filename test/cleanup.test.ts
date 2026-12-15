import { expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, utimesSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanup } from '../src/cli/cleanup.js';
import { parseArgs } from '../src/cli/args.js';
import { createRecord, findRecord, initBrain, openFresh } from '../src/core/ops.js';
import { appendEvent, progressLog } from '../src/core/progress.js';
import { brainOverview } from '../src/core/meter-hub.js';

async function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'rb-clean-'));
  const o = await openFresh(initBrain(root, 'widgets').brain);
  const rel = 'brain/plans/001_widgets.md';
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  const text = '# Widgets\n**Status:** active\n## Phase 1 — Make\n**Size:** M\n- [ ] make\n';
  writeFileSync(file, text);
  const task = createRecord(o, { type: 'task', title: 'Phase 1: Make', extra: { meta: { plan_path: rel } } });
  const run = (...args: string[]) => {
    const a = parseArgs(args);
    return cleanup(o, a.positional, a);
  };
  return { o, file, text, task, run };
}

it('previews age, preserves history and retires only exact local tasks with the plan', async () => {
  const { o, file, text, task, run } = await fixture();
  try {
    const other = createRecord(o, { type: 'task', title: 'Elsewhere', extra: { meta: { plan_path: 'brain/plans/001_widgets.md', plan_brain: 'elsewhere' } } });
    expect(run()).toEqual([]);
    for (const f of [file, path.join(o.brain.root, task.path)]) utimesSync(f, 1, 1);
    expect(run()[0].state).toBe('stale');
    expect(run('drop', '001')[0].tasks).toEqual([task.path]);
    expect(readFileSync(file, 'utf8')).toBe(text);
    expect(brainOverview(o.brain).rows).toHaveLength(1);
    expect(() => run('finish', '001', '--yes')).toThrow(/verify/);
    run('drop', '001', '--yes');
    expect(findRecord(o, task.id)?.status).toBe('dropped');
    expect(findRecord(o, other.id)?.status).toBe('active');
    expect(readFileSync(file, 'utf8')).toContain('- [ ] make');
    expect(brainOverview(o.brain).rows).toHaveLength(0);
    expect(run()).toEqual([]);
  } finally { o.db.close(); }
});

it('refuses live work and ambiguous scopes, then finishes a verified plan', async () => {
  const { o, file, text, task, run } = await fixture();
  try {
    writeFileSync(file, text.replace('[ ]', '[x]').replace('**Size:** M', '**Status:** done'));
    expect(run()[0].state).toBe('finished');
    appendEvent([progressLog(o.brain.dir)], { ev: 'claim', session: 'a', file, item: '1' });
    expect(() => run('finish', '001', '--yes')).toThrow(/live/);
    appendEvent([progressLog(o.brain.dir)], { ev: 'clear', session: 'a' });
    writeFileSync(file.replace('widgets', 'other'), text);
    expect(() => run('drop', '001', '--yes')).toThrow(/unambiguous/);
    run('finish', file, '--yes');
    expect(findRecord(o, task.id)?.status).toBe('done');
  } finally { o.db.close(); }
});
