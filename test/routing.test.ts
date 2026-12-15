import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initBrain } from '../src/core/ops.js';
import { wire } from '../src/core/wire.js';

describe('delegation policy', () => {
  for (const host of ['.claude', '.agents']) it(`routes a fresh and repaired ${host} installation`, () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), 'rb-routing-'));
    try {
      initBrain(repo, 'widgets');
      const skills = path.join(repo, host, 'skills');
      const script = path.join(skills, 'swarm', 'route.mjs');
      const choose = (facts: object) => JSON.parse(execFileSync(process.execPath, [script,
        JSON.stringify({ scopeMatches: true, proven: true, ...facts })], { encoding: 'utf8' }));
      wire(repo, 'brain');
      for (const skill of ['orchestrate', 'swarm']) {
        const source = readFileSync(path.join(skills, skill, 'SKILL.md'), 'utf8');
        expect(source).toContain('route.mjs');
        expect(source).toContain('Host support');
      }
      expect(choose({work: 'tiny'})).toMatchObject({ dispatch: 'inline', review: 'direct' });
      rmSync(path.join(skills, 'swarm'), { recursive: true });
      wire(repo, 'brain');
      // Run from this skill root with the other host absent.
      rmSync(path.join(repo, host === '.agents' ? '.claude' : '.agents'), { recursive: true });
      expect(choose({work: 'mechanical'})).toMatchObject({ effort: 'low', review: 'direct' });
      expect(choose({})).toMatchObject({ effort: 'medium', review: 'direct' });
      expect(choose({risk: 'permissions'})).toMatchObject({ effort: 'medium', review: 'independent' });
      expect(choose({shared: 'interface'}).review).toBe('shared');
      expect(choose({work: 'mechanical', failure: 'fix', cycle: 2})).toMatchObject({ dispatch: 'reuse', effort: 'low' });
      const previous = {model: 'opus', effort: 'medium'};
      expect(choose({failure: 'infrastructure', previous})).toMatchObject({ ...previous, dispatch: 'resume' });
      expect(choose({highReason: 'race under reordered writes', risk: 'concurrency'}))
        .toMatchObject({ effort: 'high', review: 'independent' });
      expect(choose({teamReview: true, risk: 'contract'}).review).toBe('team');
      expect(choose({requiredReview: true, teamReview: true}).review).toBe('independent');
      expect(choose({proven: false}).review).toBe('get-evidence');
      expect(choose({critical: true}).review).toBe('park');
      for (const effort of ['high', 'xhigh', 'max']) {
        expect(spawnSync(process.execPath, [script, JSON.stringify({pin: {effort}})]).status).toBe(2);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it.skipIf(spawnSync('python3', ['--version']).status !== 0)('accounts for direct and shared review timing', () => {
    execFileSync('python3', ['-B', '-c', `
import runpy
eta = runpy.run_path('skills/swarm/eta.py')
units = {k: dict(kind='', lane='', deps=[], route='direct' if k=='a' else 'shared:api') for k in 'abc'}
state = {k: ('pending', 0) for k in units}
finish, blocked = eta['simulate'](units, eta['Model']({}), state, 1, False)
assert finish == {'a': 1, 'b': 3.75, 'c': 3.75} and not blocked, finish
rows = [dict(unit_key=k, run_id=1, **v) for k, v in units.items()]
events = [dict(run_id=1, unit_key=k, to_status=status, at=f"2026-02-02T0{h}:00:00Z")
          for k,h,status in [('b',1,'review'),('c',2,'review'),('c',3,'merged'),('b',3,'merged')]]
assert eta['samples'](rows, events, 2) == {('land','shared'): [1]}
`]);
  });
});
