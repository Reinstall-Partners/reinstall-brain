import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, unlinkSync, readFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initBrain, openFresh, listRecords, searchRecords } from '../src/core/ops.js';
import { openBrain } from '../src/core/brain.js';
import { changeStatus, findings, observe, summarize } from '../src/core/ci.js';
import { lintBrain } from '../src/core/indexer.js';

const temp = () => mkdtempSync(path.join(os.tmpdir(), 'improve-'));
const event = { id: 'run-1', author: 'agent', evidence: 'Reused listener', kind: 'success',
  work: 'preview', provider: 'codex', verified: 'true', interventions: '0' };

describe('continuous improvement', () => {
  it('stores a searchable opportunity, preserves decisions and refreshes after file changes', async () => {
    const root = temp();
    const { brain } = initBrain(root, 'widgets');
    const opened = await openFresh(brain);
    const first = observe(opened, 'Reuse preview', 'preview', event);
    expect(first.path).toMatch(/^brain\/ci\//);
    expect(observe(opened, 'A retry', 'preview', event).id).toBe(first.id);
    expect(listRecords(opened, { type: 'task' })).toHaveLength(0);
    expect(searchRecords(opened, 'listener')[0].id).toBe(first.id);
    expect(() => changeStatus(opened, first.id, 'done', 'oops', 'a')).toThrow();
    expect(() => observe(opened, 'A', 'preview', { ...event, rework: '-1' })).toThrow();
    for (const state of ['proposed', 'accepted', 'implemented', 'dismissed'])
      changeStatus(opened, first.id, state, 'observed ' + state, 'operator');
    expect(observe(opened, 'Another', 'preview', { ...event, id: 'run-2' }).status).toBe('dismissed');
    expect(lintBrain(brain, opened.db).filter(i => i.level === 'error')).toEqual([]);
    opened.db.close();
    const before = await findings(brain);
    expect(before.items[0].occurrences).toBe(2);
    expect(before.items[0].sources[0].reason).toBe('observed dismissed');
    (await openFresh(brain, true)).db.close();
    expect(await findings(brain)).toEqual(before);
    const file = path.join(root, first.path);
    writeFileSync(file, readFileSync(file, 'utf8') + '\nNew evidence from audit\n');
    expect((await findings(brain, { query: 'audit codex' })).items).toHaveLength(1);
    unlinkSync(file);
    expect((await findings(brain)).items).toHaveLength(0);
  });

  it('aggregates across connected sources once, retaining local paths and warnings', async () => {
    const dir = temp();
    for (const name of ['hub', 'east', 'west']) {
      const root = path.join(dir, name);
      mkdirSync(root);
      const opened = await openFresh(initBrain(root, name).brain);
      observe(opened, 'Reuse listener', 'preview', name === 'west' ? { ...event, author: 'other', id: 'run-2' } : event);
      opened.db.close();
    }
    const root = path.join(dir, 'hub');
    writeFileSync(path.join(root, 'brain', 'brain.yaml'), 'name: hub\nspokes:\n' +
      ['east', 'west', 'missing'].map(n => '  - name: ' + n + '\n    path: ../' + n).join('\n') + '\n');
    const brain = openBrain(root);
    expect((await findings(brain, { local: true })).items[0].sources).toHaveLength(1);
    const result = await findings(brain);
    expect(result.warnings[0]).toContain('missing');
    expect(result.items[0].sources.map(s => s.brain)).toEqual(['hub', 'east', 'west']);
    expect(result.items[0].sources[1].path).toMatch(/^\.\.\/east\/brain\/ci\//);
    expect(summarize(result)).toMatchObject({ topics: 1, records: 3, occurrences: 2, contributors: 2 });
    expect(summarize(result).evidence[0]).toMatchObject({ verified: true, interventions: 0, rework: null });
  });

  it('exposes observe, set, filtered search and stats on the installed command', () => {
    const cwd = temp();
    initBrain(cwd, 'widgets');
    const run = (...args: string[]) => JSON.parse(execFileSync(process.execPath,
      [path.resolve(__dirname, '../dist/cli/brain.js'), 'ci', ...args, '--json'], { cwd, encoding: 'utf8' }));
    const record = run('observe', 'Start faster', '--key', 'startup', '--event', 'first', '--author', 'a',
      '--evidence', 'Skipped duplicate startup', '--environment', 't3');
    run('set', record.id, 'proposed', '--reason', 'Repeated', '--author', 'a');
    expect(run('search', 't3', '--status', 'proposed', '--local').items[0].key).toBe('startup');
    expect(run('stats').statuses.proposed).toBe(1);
  });
});
