// `meter` on generic fixtures (an acme epic, a widgets plan): tables found by their header row, sizes,
// state words, Depends, links from slices to plan phases, and the figures (percent by agent hours, agent
// hours left, session hours by the longest chain), with cycles and unknown dependencies reported.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initBrain } from '../src/core/ops.js';
import { openBrain } from '../src/core/brain.js';
import {
  readState, readSize, parseDepends, splitRow, itemColumns, findLink, readPlanTree, meterFile, meter,
  resolveMeterRef, DEFAULT_HOURS, type MeterNode, type MeterReport,
} from '../src/core/meter.js';
import { renderMeter } from '../src/core/meter-render.js';

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'rb-meter-'));

function find(n: MeterNode, id: string): MeterNode | undefined {
  if (n.id === id && n.kind !== 'epic' && n.kind !== 'plan') return n;
  for (const c of n.children) {
    const f = find(c, id);
    if (f) return f;
  }
  return undefined;
}

/** Round hours for readable arithmetic (not the defaults): S 1, M 3, L 8, no session overhead. */
const H = { S: 1, M: 3, L: 8, width: 1, owner: 'owner', session_overhead: 1 };

/** Write a file into a fresh folder and measure it. */
function measure(kind: 'epic' | 'plan', text: string, extra: Record<string, string> = {}): MeterReport {
  const root = tmp();
  const rel = kind === 'epic' ? 'brain/epics/001_2026-01-01_acme.md' : 'brain/plans/001_2026-01-01_widgets.md';
  for (const [f, t] of Object.entries({ [rel]: text, ...extra })) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    writeFileSync(path.join(root, f), t);
  }
  return meterFile(path.join(root, rel), kind, { root, hours: H });
}

const epicHead = '---\nid: ep01\ntype: epic\ntitle: "Epic 001: acme widgets"\nstatus: active\ntags: [epic, epic-001]\nmeta:\n  epic_id: "001"\n---\n\n# Epic 001: acme widgets\n\n## Tracks and slices\n\n';
const sliceHeader = '| Slice | Covers | Size | Depends on | Owns | State | Task |\n|---|---|---|---|---|---|---|\n';
const row = (id: string, covers: string, size: string, deps: string, state: string) => `| ${id} | ${covers} | ${size} | ${deps} | — | ${state} | — |\n`;

describe('reading cells', () => {
  it('maps State cells by their leading words, and reads nothing else', () => {
    const cases: [string, string, string | null][] = [
      ['done (on main)', 'done', null],
      ['**released 2026-01-05** (the owner: "ship it")', 'done', null],
      ['on main 2026-01-04 after two reviews', 'done', null],
      ['deployed 2026-01-04', 'done', null],
      ['PASSED 2026-01-04', 'done', null],
      ['2026-01-04: done, reviewed', 'done', null],
      ['running 2026-01-04: the gadget half', 'running', null],
      ['in review', 'running', null],
      ['in fixes after review', 'running', null],
      ['open', 'open', null],
      ['open: needs a plan first', 'open', null],
      ['parked: waits on Sam\'s choice', 'parked', null],
      ['dropped 2026-01-03 (no email)', 'dropped', null],
      ['moved to Plan 007 R3', 'dropped', null],
      ['blocked on the vendor', 'blocked', null],
      ['needs Sam\'s word', 'waiting', 'sam'],
      ['waits on Robin', 'waiting', 'robin'],
      ['first run agreed, more later', 'unread', null],
      ['', 'unread', null],
    ];
    for (const [text, state, who] of cases) expect(readState(text), text).toEqual({ state, who });
  });

  it('reads sizes S, M and L only', () => {
    expect(readSize('M')).toBe('M');
    expect(readSize(' l ')).toBe('L');
    expect(readSize('**S**')).toBe('S');
    expect(readSize('XL')).toBeNull();
    expect(readSize('—')).toBeNull();
    expect(readSize(undefined)).toBeNull();
  });

  it('splits rows, keeping a pipe inside backticks', () => {
    expect(splitRow('| S1 | `a|b` reader | M |')).toEqual(['S1', '`a|b` reader', 'M']);
    expect(splitRow('| S1 | a \\| b |')).toEqual(['S1', 'a | b']);
  });

  it('knows an item table by its header and skips others', () => {
    expect(itemColumns(['Slice', 'Covers', 'Size', 'Depends on', 'State'])).toMatchObject({ id: 0, covers: 1, size: 2, depends: 3, state: 4 });
    expect(itemColumns(['Unit', 'Covers', 'Owns', 'Depends', 'Size', 'State'])).toMatchObject({ id: 0, depends: 3, size: 4, state: 5 });
    expect(itemColumns(['Job', 'Schedule', 'State'])).toBeNull();
    expect(itemColumns(['Slice', 'Covers'])).toBeNull();
  });

  it('parses Depends into ids, the owner\'s queue, plan phases and leftover words', () => {
    const known = new Set(['S1', 'S2', 'S3', 'S4', 'S5', 'U1', 'U2', 'U3', 'U4', 'U6a', 'U7', '8.1', '8.2']);
    expect(parseDepends('none', known)).toMatchObject({ ids: [], words: [], missing: [] });
    expect(parseDepends('—', known).ids).toEqual([]);
    expect(parseDepends('none (approved 2026-01-02)', known).words).toEqual([]);
    expect(parseDepends("S3's interfaces", known).ids).toEqual(['S3']);
    expect(parseDepends('S1, S2, S5', known).ids).toEqual(['S1', 'S2', 'S5']);
    expect(parseDepends('S2-S4', known).ids).toEqual(['S2', 'S3', 'S4']);
    expect(parseDepends('U1-U4, U7', known).ids).toEqual(['U1', 'U2', 'U3', 'U4', 'U7']);
    expect(parseDepends('8.1, 8.2', known).ids).toEqual(['8.1', '8.2']);
    expect(parseDepends("S2's PASS; nights on also needs S4", known).ids).toEqual(['S2', 'S4']);
    expect(parseDepends('S1, O6', known)).toMatchObject({ ids: ['S1'], owner: ['O6'] });
    expect(parseDepends('Plan 004 Phase 8 done', known).plans).toEqual([{ plan: '004', phase: '8' }]);
    expect(parseDepends('S9', known).missing).toEqual(['S9']);
    expect(parseDepends('a talk with the owner', known).words).toEqual(['a talk with the owner']);
    // A semicolon inside parentheses does not split the entry.
    expect(parseDepends('S5 (same file; its bar is being reworked)', known)).toMatchObject({ ids: ['S5'], words: [] });
    // R4 is not this file's kind of id: a word, not a missing item.
    expect(parseDepends("S1's R4", known)).toMatchObject({ ids: ['S1'], missing: [] });
  });

  it('finds the plan phase a Covers text names', () => {
    expect(findLink('Plan 012 Phase 3: the gadget reader')).toMatchObject({ plan: '012', phases: ['3'], part: false });
    expect(findLink('Plan 012 Phases 1-2: the base')).toMatchObject({ phases: ['1', '2'] });
    expect(findLink('Plan 012 Phases 4, 6 and 7: the rest')).toMatchObject({ phases: ['4', '6', '7'] });
    expect(findLink('Plan 012 Phase 17 (Plan 013 Phase 4): layers')).toMatchObject({ plan: '012', phases: ['17'], aliases: ['Plan 013 Phase 4'] });
    expect(findLink('Plan 012 Phase 10.1: the gate')).toMatchObject({ part: true, text: 'Plan 012 Phase 10.1' });
    expect(findLink('Plan 012 Phase 8 item 0: the figures')).toMatchObject({ part: true });
    expect(findLink('Phase 4 fixes, unit U1')).toBeNull();
  });
});

describe('a widgets plan', () => {
  const plan = `# Plan: widgets

## Goal

Widgets on files.

## Build Order

### Phase 1 — The base
**Size:** M
**Status:** done 2026-01-02
- [x] one
- [x] two

### Phase 2 — The reader
**Size:** L
- [x] one
- [ ] two
- [ ] three
- [ ] four

### Phase 3 — No size yet
- [ ] one

### Phase 4 — Migration
- [ ] the switch itself

| Unit | Covers | Owns | Depends | Size | State |
|---|---|---|---|---|---|
| 4.1 | saves inside the build | build.mjs | — | M | done 2026-01-05 (on main) |
| U1 | refresh at scale | refresh.js | 4.1 | L | running 2026-01-05 |
| U2 | condos | condos.js | U1 | S | open |
| U3 | the gadget gate | gate.js | — | L | open |
| U4 | moved | — | — | S | moved to Plan 009 |
| U5 | a row missing two cells | hooks.js | on main 2026-01-05 |
| U6 | with a note past the header | sweep.js | U3 | M | running | on main later, see the log |

### Phase 5 — Retirement
**Size:** S
**Status:** waits on Robin
`;

  it('reads phases, sizes, status lines, checklists and unit tables', () => {
    const t = readPlanTree(plan, 'brain/plans/001_w.md', DEFAULT_HOURS);
    expect(t.children.map((p) => p.id)).toEqual(['1', '2', '3', '4', '5']);
    const [p1, p2, p3, p4, p5] = t.children;
    expect(p1).toMatchObject({ size: 'M', state: 'done', state_from: 'status' });
    expect(p2).toMatchObject({ size: 'L', state: 'running', state_from: 'items', checklist: { done: 1, total: 4 } });
    expect(p3).toMatchObject({ size: null, state: 'open' });
    expect(p4.children.map((u) => u.id)).toEqual(['4.1', 'U1', 'U2', 'U3', 'U4', 'U5', 'U6']);
    expect(p4.notes.join(' ')).toMatch(/1 open checklist item/);
    expect(p5).toMatchObject({ state: 'waiting', waiting_on: 'robin' });
    const u5 = p4.children[5];
    expect(u5).toMatchObject({ state: 'done', size: null });
    expect(u5.notes[0]).toMatch(/4 cells, its header 6/);
    const u6 = p4.children[6];
    expect(u6.cells['+1']).toBe('on main later, see the log');
    expect(u6.depends).toEqual(['U3']);
    expect(p4.children[1].depends).toEqual(['4.1']);
  });

  it('measures it: percent by agent hours, running as half or its checklist, units chained', () => {
    const r = measure('plan', plan);
    const p = (id: string) => r.root.children.find((x) => x.id === id)!;
    expect(p('1').figures).toMatchObject({ agent_hours_total: 3, agent_hours_left: 0, percent_done: 100 });
    // Phase 2 is L (8 h), a quarter of its checklist ticked.
    expect(p('2').figures).toMatchObject({ agent_hours_total: 8, agent_hours_done: 2, agent_hours_left: 6, session_hours_left: 6 });
    expect(p('3').figures.counts.unsized).toBe(1);
    // Phase 4: 4.1 M done (3), U1 L running (8, half), U2 S open (1), U3 L open (8), U6 M running (3, half);
    // U4 dropped, U5 unsized. Total 23, done 3 + 4 + 1.5 = 8.5.
    const f4 = p('4').figures;
    expect(f4.agent_hours_total).toBe(23);
    expect(f4.agent_hours_done).toBe(8.5);
    expect(f4.counts).toMatchObject({ dropped: 1, unsized: 1, running: 2, open: 2, done: 2 });
    // Chains: 4.1 -> U1 -> U2 = 0 + 4 + 1 = 5; U3 -> U6 = 8 + 1.5 = 9.5.
    expect(f4.session_hours_left).toBe(9.5);
    expect(p('4').critical_path.map((k) => k.split('/').pop())).toEqual(['U3', 'U6']);
    // Phases run in sequence: the open phases' session hours add up (2: 6, 4: 9.5, and 5, waiting on robin: 1; D10).
    expect(r.figures.session_hours_left).toBe(16.5);
    expect(r.critical_path.map((c) => c.id)).toEqual(['2', '4', '5']);
    expect(r.figures.agent_hours_total).toBe(3 + 8 + 23 + 1);
    expect(r.figures.agent_hours_waiting).toBe(1);
    expect(r.waiting).toEqual([{ who: 'robin', items: [expect.objectContaining({ id: '5' })] }]);
    expect(r.unsized.map((u) => u.id).sort()).toEqual(['3', 'U5']);
    expect(r.hours_per_size).toMatchObject({ S: 1, M: 3, L: 8, width: 1, session_overhead: 1, calibrated: false, from: 'measured-default' });
  });
});

describe('an acme epic', () => {
  it('honours a dependency across tracks at epic level only, and skips tables that are not slices', () => {
    const text = epicHead
      + '### Track A: the gadget\n\n' + sliceHeader
      + row('S1', 'the gadget reader', 'L', 'none', 'open')
      + row('S2', 'the gadget writer', 'S', 'S1', 'done (on main)')
      + '\n| Job | Schedule | State |\n|---|---|---|\n| the night | nightly | open |\n\n'
      + '### Track B: the sprocket\n\n' + sliceHeader
      + row('S3', 'the sprocket', 'M', 'S1', 'open')
      + row('S4', 'the sprocket test', 'S', 'none', 'running')
      + '\n## Decision log\n';
    const r = measure('epic', text);
    expect(r.root.children.map((t) => [t.id, t.children.map((s) => s.id)])).toEqual([['A', ['S1', 'S2']], ['B', ['S3', 'S4']]]);
    const [a, b] = r.root.children;
    expect(a.figures.session_hours_left).toBe(8);
    expect(b.figures.session_hours_left).toBe(3); // S1 is in another track: not chained here
    expect(r.figures.session_hours_left).toBe(11); // S1 -> S3 across tracks
    expect(r.critical_path.map((c) => c.id)).toEqual(['S1', 'S3']);
    // S1 8 + S2 1 + S3 3 + S4 1 (half done) = 13 total; done 1 + 0.5.
    expect(r.figures).toMatchObject({ agent_hours_total: 13, agent_hours_done: 1.5, agent_hours_left: 11.5, percent_done: 11.5 });
  });

  it('a diamond takes its longest side; a cycle is reported, not looped; a missing dependency is listed', () => {
    const text = epicHead + '### Track A: shapes\n\n' + sliceHeader
      + row('S1', 'base', 'S', 'none', 'open')
      + row('S2', 'left', 'M', 'S1', 'open')
      + row('S3', 'right', 'L', 'S1', 'open')
      + row('S4', 'top', 'S', 'S2, S3', 'open')
      + row('S5', 'loop one', 'S', 'S6', 'open')
      + row('S6', 'loop two', 'S', 'S5', 'open')
      + row('S7', 'orphan', 'S', 'S99', 'open');
    const r = measure('epic', text);
    expect(r.critical_path.map((c) => c.id)).toEqual(['S1', 'S3', 'S4']);
    expect(r.figures.session_hours_left).toBe(10);
    expect(r.cycles).toHaveLength(1);
    expect([...r.cycles[0]].sort()).toEqual(['S5', 'S5', 'S6'].sort());
    expect(r.unknown_deps).toEqual([expect.objectContaining({ id: 'S7', text: 'S99' })]);
  });

  it('counts waiting (D10) and parked (D9), each told apart; only dropped, unread and unsized stay out; lists them', () => {
    const text = epicHead + '### Track A: mixed\n\n' + sliceHeader
      + row('S1', 'a', 'M', 'none', 'done')
      + row('S2', 'b', 'M', 'O3', 'open')
      + row('S3', 'c', 'L', 'none', 'parked (the owner)')
      + row('S4', 'd', 'L', 'none', 'needs Robin\'s word')
      + row('S5', 'e', 'S', 'none', 'dropped')
      + row('S6', 'f', 'M', 'none', 'first half agreed')
      + row('S7', 'g', '—', 'none', 'open');
    const r = measure('epic', text);
    // S1 done (3 h); S2 (3 h, the owner's queue), S3 (8 h, parked) and S4 (8 h, Robin) are left: set aside or waiting is not dropped.
    expect(r.figures).toMatchObject({ agent_hours_total: 22, agent_hours_left: 19, agent_hours_parked: 8, agent_hours_waiting: 11, percent_done: 13.6, session_hours_left: 8 });
    expect(r.figures.counts).toMatchObject({ waiting: 2, parked: 1, dropped: 1, unread: 1, unsized: 1 });
    expect(r.figures.waiting_on).toEqual({ owner: 1, robin: 1 });
    expect(r.waiting.map((w) => [w.who, w.items.map((i) => i.id)])).toEqual([['owner', ['S2']], ['robin', ['S4']]]);
    expect(r.parked.map((i) => i.id)).toEqual(['S3']);
    expect(r.unread).toEqual([expect.objectContaining({ id: 'S6', text: 'first half agreed' })]);
    expect(r.unsized.map((i) => i.id)).toEqual(['S7']);
  });

  it('links a slice to its plan phases, which give its figures; a closed slice keeps its own', () => {
    const plan = `# Plan: widgets

## Build Order

### Phase 1 — Base
- [x] one
- [x] two

### Phase 2 — Reader
- [x] one
- [ ] two
- [ ] three
- [ ] four

### Phase 3 — Migration

| Unit | Covers | Depends | Size | State |
|---|---|---|---|---|
| U1 | first | — | L | done |
| U2 | second | U1 | M | open |

### Phase 4 — Retirement
- [ ] one
`;
    const text = epicHead + '### Track A: widgets\n\n' + sliceHeader
      + row('S1', 'Plan 002 Phases 1-2: base and reader', 'L', 'none', 'running')
      + row('S2', 'Plan 002 Phase 3: migration', 'S', 'S1', 'running')
      + row('S3', 'Plan 002 Phase 4: retirement', 'M', 'S2', 'done 2026-01-09')
      + row('S4', 'Plan 002 Phase 2.5: a part', 'S', 'none', 'open')
      + row('S5', 'Plan 077 Phase 1: no such plan', 'S', 'none', 'open')
      + row('S6', 'after the migration', 'S', 'Plan 002 Phase 3 done', 'open');
    const r = measure('epic', text, { 'brain/plans/002_2026-01-01_widgets.md': plan });
    const s1 = find(r.root, 'S1')!;
    // Phases 1 and 2 have no size: they share S1's L (4 h each); Phase 2 has a quarter ticked.
    expect(s1.link).toMatchObject({ plan: '002', phases: ['1', '2'], resolved: true, used: true, file: 'brain/plans/002_2026-01-01_widgets.md' });
    expect(s1.children.map((c) => [c.id, c.hours, c.hours_from])).toEqual([['1', 4, 'slice'], ['2', 4, 'slice']]);
    expect(s1.figures).toMatchObject({ agent_hours_total: 8, agent_hours_done: 5, agent_hours_left: 3 });
    // S2 takes Phase 3's units (L + M = 11 h), not its own S.
    const s2 = find(r.root, 'S2')!;
    expect(s2.figures).toMatchObject({ agent_hours_total: 11, agent_hours_left: 3 });
    // S3's own State is done: it stands, and the disagreement is listed.
    const s3 = find(r.root, 'S3')!;
    expect(s3).toMatchObject({ state: 'done', children: [] });
    expect(s3.link).toMatchObject({ resolved: true, used: false });
    expect(r.differs.map((d) => d.id)).toContain('S3');
    expect(r.unlinked.map((u) => [u.id, u.text])).toEqual([['S4', 'names part of a phase: Plan 002 Phase 2.5'], ['S5', 'no Plan 077 in this brain']]);
    // "Plan 002 Phase 3 done" in Depends is the slice linked to it.
    expect(find(r.root, 'S6')!.depends).toEqual(['S2']);
    expect(r.critical_path.map((c) => c.id)).toEqual(['S1', 'S2', 'S6']);
  });
});

describe('meter <ref>', () => {
  const epic = epicHead + '### Track A: gadgets\n\n' + sliceHeader + row('S1', 'Plan 002 Phase 1: the reader', 'M', 'none', 'open');
  const plan = '# Plan: gadgets\n\n## Build Order\n\n### Phase 1 — The reader\n**Size:** L\n- [ ] one\n';

  function acme(base: string): string {
    const dir = path.join(base, 'acme');
    mkdirSync(dir, { recursive: true });
    initBrain(dir, 'acme');
    mkdirSync(path.join(dir, 'brain/epics'), { recursive: true });
    mkdirSync(path.join(dir, 'brain/plans'), { recursive: true });
    writeFileSync(path.join(dir, 'brain/epics/001_2026-01-01_gadgets.md'), epic);
    writeFileSync(path.join(dir, 'brain/plans/002_2026-01-01_gadgets.md'), plan);
    return dir;
  }

  it('resolves epic and plan refs in a brain, and reads hours per size from its settings', () => {
    const dir = acme(tmp());
    const brain = openBrain(dir);
    expect(resolveMeterRef(brain, 'epic:001').file).toMatch(/001_2026-01-01_gadgets\.md$/);
    expect(resolveMeterRef(brain, 'epic:1').kind).toBe('epic');
    expect(resolveMeterRef(brain, 'epic:ep01').kind).toBe('epic');
    expect(resolveMeterRef(brain, 'plan:002').kind).toBe('plan');
    expect(resolveMeterRef(brain, 'plan:2').kind).toBe('plan');
    expect(() => resolveMeterRef(brain, 'plan:404')).toThrow(/no plan/);
    expect(() => resolveMeterRef(brain, 'goal:x')).toThrow(/meter takes/);
    // The linked phase is sized L in its plan: S1 takes it, at the measured default (1 h; session × 1.9).
    const d = meter(brain, 'epic:001');
    expect(d.hours_per_size).toMatchObject({ S: 0.1, M: 0.7, L: 1, width: 1, session_overhead: 1.9, from: 'measured-default', calibrated: false });
    expect(d.figures).toMatchObject({ agent_hours_total: 1, session_hours_left: 1.9 });
    appendFileSync(path.join(dir, 'brain/brain.yaml'), '\nsettings:\n  meter:\n    hours: { S: 2, M: 5, L: 12 }\n    width: 2\n    session_overhead: 1.5\n');
    const r = meter(openBrain(dir), 'epic:001');
    expect(r.hours_per_size).toMatchObject({ S: 2, M: 5, L: 12, width: 2, session_overhead: 1.5, from: 'settings', calibrated: false });
    // Session hours: 12 agent hours over a width of 2, times 1.5.
    expect(r.figures).toMatchObject({ agent_hours_total: 12, session_hours_left: 9 });
  });

  it('reads a spoke\'s brain from a hub with <spoke>/', () => {
    const base = tmp();
    acme(base);
    const hub = path.join(base, 'hq');
    mkdirSync(path.join(hub, 'brain'), { recursive: true });
    writeFileSync(path.join(hub, 'brain/brain.yaml'), 'name: hq\nhub: true\nspokes:\n  - name: acme\n    path: ../acme\n');
    const h = openBrain(hub);
    const r = meter(h, 'acme/epic:001');
    expect(r).toMatchObject({ brain: 'acme', kind: 'epic', ref: 'acme/epic:001' });
    expect(r.root.children[0].children[0].id).toBe('S1');
    expect(meter(h, 'epic:001').brain).toBe('acme'); // unprefixed: found in the one spoke that has it
    expect(() => meter(h, 'widgets/epic:001')).toThrow(/no brain named widgets/);
  });
});

describe('review fixes', () => {
  const plan = `# Plan: widgets

## Build Order

### Phase 1 — Base
- [x] one
- [x] two

### Phase 2 — Reader
- [ ] one
- [ ] two

### Phase 3 — Migration

| Unit | Covers | Depends | Size | State |
|---|---|---|---|---|
| U1 | first | — | L | done |
| U2 | second | U1 | M | done |
`;
  const plans = { 'brain/plans/002_2026-01-01_widgets.md': plan };

  it('links a plan phase once: a later slice naming it keeps its own figures and state, listed as unlinked', () => {
    const text = epicHead + '### Track A: widgets\n\n' + sliceHeader
      + row('S1', 'Plan 002 Phase 1: base', 'M', 'none', 'running')
      + row('S2', 'Plan 002 Phase 1: base, again', 'S', 'none', 'open');
    const r = measure('epic', text, plans);
    const s2 = find(r.root, 'S2')!;
    expect(s2).toMatchObject({ state: 'open', children: [] });
    expect(s2.figures).toMatchObject({ agent_hours_total: 1, agent_hours_left: 1 });
    expect(find(r.root, 'S1')!.link).toMatchObject({ used: true });
    expect(r.unlinked.map((u) => [u.id, u.text])).toEqual([['S2', 'Plan 002 Phase 1 already linked by S1']]);
  });

  it('an open slice whose linked phase reads done keeps its own State, listed as differs', () => {
    const text = epicHead + '### Track A: widgets\n\n' + sliceHeader
      + row('S1', 'Plan 002 Phase 3: migration', 'M', 'none', 'open');
    const r = measure('epic', text, plans);
    const s1 = find(r.root, 'S1')!;
    expect(s1).toMatchObject({ state: 'open', children: [] });
    expect(s1.link).toMatchObject({ resolved: true, used: false });
    expect(s1.figures).toMatchObject({ agent_hours_left: 3 });
    expect(r.differs.map((d) => [d.id, d.text])).toEqual([['S1', 'own open; Plan 002 Phase 3 done']]);
  });

  it('a done item ends a chain: S1 open L <- S2 done <- S3 open S is 1h, not 9h', () => {
    const text = epicHead + '### Track A: chain\n\n' + sliceHeader
      + row('S1', 'first', 'L', 'none', 'open')
      + row('S2', 'second', 'S', 'S1', 'done')
      + row('S3', 'third', 'S', 'S2', 'open');
    const r = measure('epic', text);
    expect(r.critical_path.map((c) => c.id)).toEqual(['S1']);
    expect(find(r.root, 'A')!.figures.session_hours_left).toBe(8);
    // S3's own chain stops at S2 (1 h); with S1 dropped it is the longest left.
    const chain = (s1: string) => measure('epic', epicHead + '### Track A: chain\n\n' + sliceHeader
      + row('S1', 'first', 'L', 'none', s1)
      + row('S2', 'second', 'S', 'S1', 'done')
      + row('S3', 'third', 'S', 'S2', 'open'));
    expect(chain('dropped').figures.session_hours_left).toBe(1);
    // A parked S1 still counts (D9): it is the longest chain.
    const parked = chain('parked');
    expect(parked.figures.session_hours_left).toBe(8);
    expect(parked.critical_path.map((c) => c.id)).toEqual(['S1']);
  });

  it('a parked slice linked to plan phases takes their hours (done units credited) and stays parked', () => {
    const plan2 = plan.replace('| U2 | second | U1 | M | done |', '| U2 | second | U1 | M | open |');
    const text = epicHead + '### Track A: widgets\n\n' + sliceHeader
      + row('S1', 'Plan 002 Phase 3: migration', 'S', 'none', 'parked (after the launch)')
      + row('S2', 'Plan 002 Phase 1: base', 'M', 'none', 'parked');
    const r = measure('epic', text, { 'brain/plans/002_2026-01-01_widgets.md': plan2 });
    const s1 = find(r.root, 'S1')!;
    // Phase 3's units (L done + M open = 11 h), not S1's own S; U1 is credited, U2 reads parked.
    expect(s1).toMatchObject({ state: 'parked', state_from: 'link' });
    expect(s1.link).toMatchObject({ resolved: true, used: true });
    expect(s1.figures).toMatchObject({ agent_hours_total: 11, agent_hours_done: 8, agent_hours_left: 3, agent_hours_parked: 3, session_hours_left: 3 });
    expect(find(s1, 'U2')!.state).toBe('parked');
    // S2's Phase 1 reads done: it stays parked, with nothing left, and the disagreement is listed.
    const s2 = find(r.root, 'S2')!;
    expect(s2).toMatchObject({ state: 'parked' });
    expect(s2.figures).toMatchObject({ agent_hours_left: 0, agent_hours_parked: 0 });
    expect(r.differs.map((d) => [d.id, d.text])).toEqual([['S2', 'own parked; linked Phase 1 done']]);
    expect(r.parked.map((i) => i.id)).toEqual(['S1', 'S2']);
    expect(r.figures).toMatchObject({ agent_hours_left: 3, agent_hours_parked: 3 });
    expect(find(r.root, 'A')!.state).toBe('parked');
    const out = renderMeter(r, { color: false, width: 100, detail: false });
    expect(out).toContain('3 agent h left (incl. 3 h parked)');
    expect(out).toMatch(/A +[█░▓]+ +parked +3h +3h/);
  });

  it('a parked phase in a plan counts, its ticked items credited', () => {
    const r = measure('plan', '# Plan: widgets\n\n## Build Order\n\n### Phase 1 — Base\n**Size:** L\n**Status:** parked\n- [x] one\n- [ ] two\n\n### Phase 2 — Reader\n**Size:** M\n- [ ] one\n');
    expect(find(r.root, '1')!).toMatchObject({ state: 'parked', fraction_done: 0.5 });
    expect(r.figures).toMatchObject({ agent_hours_total: 11, agent_hours_done: 4, agent_hours_left: 7, agent_hours_parked: 4, session_hours_left: 7 });
    expect(r.parked.map((i) => i.id)).toEqual(['1']);
  });

  it('a slice that names a plan phase and waits on the owner (O<n>) takes the phase hours and stays waiting', () => {
    const text = epicHead + '### Track A: widgets\n\n' + sliceHeader
      + row('S1', 'Plan 002 Phase 2: reader', 'M', 'O3', 'open');
    const r = measure('epic', text, plans);
    const s1 = find(r.root, 'S1')!;
    expect(s1).toMatchObject({ state: 'waiting', waiting_on: 'owner' });
    expect(s1.link).toMatchObject({ resolved: true, used: true });
    expect(s1.figures.waiting_on).toEqual({ owner: 1 });
    expect(s1.figures.agent_hours_waiting).toBe(s1.figures.agent_hours_left);
    expect(r.waiting.map((w) => [w.who, w.items.map((i) => i.id)])).toEqual([['owner', ['S1']]]);
    expect(r.differs).toEqual([]);
  });

  it('a waiting slice linked to plan phases takes their hours (done units credited) and stays waiting', () => {
    const plan2 = plan.replace('| U2 | second | U1 | M | done |', '| U2 | second | U1 | M | open |');
    const text = epicHead + '### Track A: widgets\n\n' + sliceHeader
      + row('S1', 'Plan 002 Phase 3: migration', 'S', 'none', 'needs Sam\'s word')
      + row('S2', 'Plan 002 Phase 1: base', 'M', 'none', 'waiting on Sam');
    const r = measure('epic', text, { 'brain/plans/002_2026-01-01_widgets.md': plan2 });
    const s1 = find(r.root, 'S1')!;
    // Phase 3's units (L done + M open = 11 h), not S1's own S; U1 is credited, U2 reads waiting.
    expect(s1).toMatchObject({ state: 'waiting', waiting_on: 'sam', state_from: 'link' });
    expect(s1.figures).toMatchObject({ agent_hours_total: 11, agent_hours_done: 8, agent_hours_left: 3, agent_hours_waiting: 3, agent_hours_parked: 0, session_hours_left: 3 });
    expect(s1.figures.waiting_on).toEqual({ sam: 1 });
    expect(find(s1, 'U2')!.state).toBe('waiting');
    // S2's Phase 1 reads done: it stays waiting with nothing left, and the disagreement is listed.
    expect(r.differs.map((d) => [d.id, d.text])).toEqual([['S2', 'own waiting; linked Phase 1 done']]);
    expect(r.waiting.map((w) => [w.who, w.items.map((i) => i.id)])).toEqual([['sam', ['S1', 'S2']]]);
    expect(r.figures).toMatchObject({ agent_hours_left: 3, agent_hours_waiting: 3 });
    expect(r.critical_path.map((c) => c.id)).toEqual(['S1']);
    const out = renderMeter(r, { color: false, width: 100, detail: false });
    expect(out).toContain('3 agent h left (incl. 3 h waiting)');
  });

  it('measures a closed slice\'s linked phases before comparing: no false "unread"', () => {
    const text = epicHead + '### Track A: widgets\n\n' + sliceHeader
      + row('S1', 'Plan 002 Phase 3: migration', 'M', 'none', 'done');
    expect(measure('epic', text, plans).differs).toEqual([]);
  });

  it('matches Plan 12 and Plan 012 on both sides of a Depends', () => {
    const text = epicHead + '### Track A: widgets\n\n' + sliceHeader
      + row('S1', 'Plan 002 Phase 2: reader', 'M', 'none', 'open')
      + row('S2', 'after it', 'S', 'Plan 2 Phase 2 done', 'open')
      + row('S3', 'after it too', 'S', 'Plan 0002 Phase 2', 'open');
    const r = measure('epic', text, plans);
    expect(find(r.root, 'S2')!.depends).toEqual(['S1']);
    expect(find(r.root, 'S3')!.depends).toEqual(['S1']);
    expect(r.unknown_deps).toEqual([]);
  });

  it('skips headings, tables and status lines inside code fences', () => {
    const epic = epicHead + '### Track A: real\n\n' + sliceHeader
      + row('S1', 'real', 'S', 'none', 'open')
      + '\nAn example:\n\n```markdown\n### Track Z: example\n\n' + sliceHeader + row('S9', 'example', 'L', 'none', 'open') + '```\n'
      + '\n~~~\n' + sliceHeader + row('S8', 'example', 'L', 'none', 'open') + '~~~\n';
    const r = measure('epic', epic);
    expect(r.root.children.map((t) => [t.id, t.children.map((s) => s.id)])).toEqual([['A', ['S1']]]);
    const p = `# Plan: widgets

## Build Order

### Phase 1 — Base
**Size:** M
\`\`\`bash
# not a heading
**Status:** done
\`\`\`
- [ ] one

\`\`\`
### Phase 9 — an example
| Unit | Covers | Depends | Size | State |
|---|---|---|---|---|
| U1 | example | — | L | open |
\`\`\`

### Phase 2 — Reader
**Size:** S
`;
    const t = readPlanTree(p, 'brain/plans/001_w.md', DEFAULT_HOURS);
    expect(t.children.map((x) => x.id)).toEqual(['1', '2']);
    expect(t.children[0]).toMatchObject({ state: 'open', state_from: 'items', children: [] });
  });

  it('reads emoji marks and struck-through text, and tells a person from a process step', () => {
    expect(readState('✅ done')).toEqual({ state: 'done', who: null });
    expect(readState('🟡 running: half')).toEqual({ state: 'running', who: null });
    expect(readState('~~open~~ done 2026-01-04')).toEqual({ state: 'done', who: null });
    expect(readState('needs review')).toEqual({ state: 'running', who: null });
    expect(readState('waiting on CI')).toEqual({ state: 'running', who: null });
    expect(readState('needs Sam\'s word')).toEqual({ state: 'waiting', who: 'sam' });
    expect(readState('needs the owner\'s word')).toEqual({ state: 'waiting', who: 'owner' });
    expect(readState('needs robin', 'robin')).toEqual({ state: 'waiting', who: 'robin' });
    const known = new Set(['S1', 'S2']);
    expect(parseDepends('S1; the I/O layer', known).owner).toEqual([]);
    expect(parseDepends('S1, O14', known).owner).toEqual(['O14']);
  });
});

describe('track plan context and member plans', () => {
  // Phases 1-3 open and sized (M = 3 h each), Phase 4 done.
  const widgets = `# Plan: widgets

## Build Order

### Phase 1 — Base
**Size:** M

### Phase 2 — Reader
**Size:** M

### Phase 3 — Migration
**Size:** M

### Phase 4 — Retirement
**Size:** M
**Status:** done
`;
  const gadgets = `# Plan: gadgets

**Created:** 2026-01-01 · **Status:** open

## Build Order

### Phase 1 — Gadget base
**Size:** S

### Phase 2 — Gadget reader
**Size:** L
`;
  const closed = `# Plan: sprockets

**Created:** 2026-01-01 · **Status:** closed 2026-01-05

## Build Order

### Phase 1 — Sprocket
**Size:** L
`;
  const files = {
    'brain/plans/002_2026-01-01_widgets.md': widgets,
    'brain/plans/003_2026-01-01_gadgets.md': gadgets,
    'brain/plans/004_2026-01-01_sprockets.md': closed,
  };
  const members = '## Members\n\n- [Plan 002](../plans/002_2026-01-01_widgets.md) · the widgets\n'
    + '- Plans [003](../plans/003_2026-01-01_gadgets.md) and [004](../plans/004_2026-01-01_sprockets.md) · gadgets, sprockets ([a note](../records/notes/x.md))\n\n';

  it('reads bare phases in a Covers as the phases of the one plan its track heading names', () => {
    const text = epicHead + '### Track A: widgets (Plan 002) — added 2026-01-01\n\n' + sliceHeader
      + row('S1', 'Phases 1-2: base and reader', 'S', 'none', 'open')
      + row('S2', 'Plan 003 Phase 1: an explicit plan wins', 'S', 'none', 'open')
      + row('S3', 'Plan 003 work: Phase 2', 'S', 'none', 'open')
      + row('S4', 'Phase 3, unit U1: part of a phase', 'S', 'none', 'open')
      + '\n### Track B: several (Plans 002, 003)\n\n' + sliceHeader
      + row('S5', 'Phase 3: which plan?', 'S', 'none', 'open');
    const r = measure('epic', text, files);
    const s1 = find(r.root, 'S1')!;
    expect(s1.link).toMatchObject({ plan: '002', phases: ['1', '2'], plan_from: 'track', resolved: true, used: true });
    expect(s1.figures).toMatchObject({ agent_hours_total: 6, agent_hours_left: 6 });
    expect(find(r.root, 'S2')!.link).toMatchObject({ plan: '003', phases: ['1'], plan_from: 'covers' });
    // A Covers that names one plan takes it over the track's.
    expect(find(r.root, 'S3')!.link).toMatchObject({ plan: '003', phases: ['2'], plan_from: 'covers', used: true });
    expect(r.unlinked.map((u) => [u.id, u.text])).toEqual([['S4', 'names part of a phase: Phase 3, unit U1']]);
    // A heading that names several plans gives no context.
    expect(find(r.root, 'S5')!.link).toBeNull();
    expect(r.unsliced).toEqual([]);
  });

  it('adds member plans\' open phases no slice names, under the track naming the plan, and counts them', () => {
    const text = epicHead + members + '### Track A: widgets (Plan 002)\n\n' + sliceHeader
      + row('S1', 'Phase 1: base', 'S', 'none', 'open')
      // The epic says done while the plan's Phase 2 is open: it keeps its own state and still covers Phase 2.
      + row('S2', 'Plan 002 Phase 2: reader', 'S', 'none', 'done 2026-01-04')
      + row('S3', 'after the migration', 'S', 'Plan 002 Phase 3', 'open');
    const r = measure('epic', text, files);
    const a = r.root.children.find((t) => t.id === 'A')!;
    const p002 = a.children.find((c) => c.id === 'P002')!;
    expect(p002).toMatchObject({ kind: 'plan', title: 'Plan 002: 1 open phase in no slice' });
    expect(p002.children.map((c) => [c.id, c.kind, c.figures.agent_hours_left])).toEqual([['3', 'phase', 3]]);
    // Plan 003 is named by no track: it goes under the pseudo-track at the end; the closed Plan 004 adds nothing.
    const extra = r.root.children[r.root.children.length - 1];
    expect(extra).toMatchObject({ id: '+', title: 'Unsliced plan work' });
    expect(extra.children.map((c) => [c.id, c.title])).toEqual([['P003', 'Plan 003: 2 open phases in no slice']]);
    // Plan order: the plan's phases add up in session hours (1 + 8), in parallel with Track A.
    expect(extra.children[0].figures).toMatchObject({ agent_hours_left: 9, session_hours_left: 9 });
    expect(r.unsliced.map((u) => [u.text, u.id])).toEqual([['Plan 002', '3'], ['Plan 003', '1'], ['Plan 003', '2']]);
    // S1 (Phase 1, 3 h) + Phase 3 (3 h) + S3 (1 h) + Plan 003 (9 h); S2 is done.
    expect(r.figures.agent_hours_left).toBe(16);
    // A Depends naming an unsliced phase waits on its row.
    expect(find(r.root, 'S3')!.depends).toEqual(['P002']);
    expect(r.figures.session_hours_left).toBe(9);
    const out = renderMeter(r, { color: false, width: 100, detail: false });
    expect(out).toContain('unsliced   3 phases in 2 plans: Plan 002 (1), Plan 003 (2) (--detail lists them)');
    expect(renderMeter(r, { color: false, width: 100, detail: true })).toContain('Plan 003 Phase 2: Gadget reader');
  });

  it('a member plan with every phase in a slice, or fully done, adds nothing', () => {
    const text = epicHead + members + '### Track A: widgets (Plan 002)\n\n' + sliceHeader
      + row('S1', 'Phases 1-3: everything', 'S', 'none', 'parked')
      + '\n### Track G: gadgets (Plan 003)\n\n' + sliceHeader
      + row('S2', 'Phases 1-2: all of it', 'S', 'none', 'open');
    const r = measure('epic', text, files);
    expect(r.unsliced).toEqual([]);
    expect(r.root.children.map((t) => t.id)).toEqual(['A', 'G']);
  });
});

it('credits ticks under an open status and measures parallel phases by their critical path', () => {
  const text = ['# Widgets', '## Phase 1 — First', '**Size:** 2h', '**Depends on:** None',
    '**Status:** open', '- [x] One', '- [ ] Two', '## Phase 2 — Second', '**Size:** 90min',
    '**Depends on:** None', '## Phase 3 — Last', '**Size:** S', '**Depends on:** 1, 2'].join('\n');
  const r = meterFile('/plan.md', 'plan', { root: '/', text, hours: H });
  expect(r.figures).toMatchObject({ agent_hours_left: 3.5, session_hours_left: 2.5, agent_hours_done: 1 });
  expect(r.critical_path.map(p => p.id)).toEqual(['2','3']);
  const legacy = meterFile('/plan.md', 'plan', { root: '/', text: text.replace('**Depends on:** None', ''), hours: H });
  expect(legacy.figures.session_hours_left).toBe(3.5);
});

it('uses session time for live progress and respects an agent reporting a hold', () => {
  const live = { file: '/plan.md', item: '1', since: '', minutes: 30, agents: 0, sessions: 1, agents_by_session: {}, word: 'running' };
  const report = () => meterFile(live.file, 'plan', { root: '/', text: '## Phase 1 — Make\n**Size:** S\n- [ ] build',
    hours: { ...H, session_overhead: 2 }, live: [live] });
  expect(report().figures).toMatchObject({ agent_hours_left: 0.75, session_hours_left: 1.5 });
  live.word = 'waiting:sam';
  expect(report().figures).toMatchObject({ agent_hours_waiting: 1, waiting_on: { sam: 1 } });
});
