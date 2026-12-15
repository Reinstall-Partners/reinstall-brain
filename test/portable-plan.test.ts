import { expect, it } from 'vitest';
import { readPlan, readyPhases } from '../src/core/plans.js';

const sample = [
  '### Phase 1 — Identify', '**Depends on:** None · **Owner:** core/parser',
  '### Phase 2 — Build', '**Depends on:** 1', 'RESUME WORK HERE',
  '### Phase 3 — Translate', '**Depends on:** 1',
  '### Phase 4 — Verify', '**Depends on:** 2, 3',
  '## Open questions', '**Answer:** (open)',
].join('\n');

it('reports only explicit, unblocked phases and keeps decisions across handoffs', () => {
  const doc = readPlan(sample);
  expect(doc.phases[0].owner).toBe('core/parser');
  expect(doc.open_questions).toBe(1);
  expect(readyPhases(doc).map(p => p.num)).toEqual(['1']);
  const resume = readPlan(sample.replace('### Phase 2', '**Status:** done\n### Phase 2'));
  expect(readyPhases(resume).map(p => p.num)).toEqual(['2','3']);
  expect(resume.phases[3].dependsOn).toEqual(['2','3']);
});

it('isolates malformed, missing and cyclic dependencies from independent work', () => {
  for (const dep of ['9', '1 and 2', '2']) {
    const doc = readPlan(sample.replace('None',dep) + '\n### Phase 5 — Other\n**Depends on:** None');
    expect(doc.phases[0].dependencyError).toBeTruthy();
    expect(readyPhases(doc).map(p => p.num)).toEqual(['5']);
  }
});

it('keeps legacy banner order without assuming independence', () => {
  const doc = readPlan('### Phase 1 — A\n### Phase 2 — B\nRESUME WORK HERE');
  expect(readyPhases(doc).map(p => p.num)).toEqual(['2']);
});
