// The bare `meter` navigator's pure parts: the tree and its roll-ups, key -> action, the state steps and a
// frame in plain text. Generic fixtures: a widgets hub with an acme spoke, and a loose gizmos brain.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initBrain } from '../src/core/ops.js';
import {
  brainsIn, buildMachine, cursorIndex, frameFor, keyAction, renderFrame, resolve, rollUp, rowsFor, startState, step, statPercent,
  type Action, type NavState,
} from '../src/core/meter-nav.js';

const put = (root: string, rel: string, text: string) => {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
};
const plan = (title: string, units: string) =>
  `# Plan: ${title}\n\n**Created:** 2026-01-01 · **Status:** open\n\n## Phase 1: Build\n\n| Unit | Covers | Depends | Size | State |\n|---|---|---|---|---|\n${units}`;
const u = (id: string, size: string, state: string) => `| ${id} | x | — | ${size} | ${state} |\n`;

function fixture() {
  const base = mkdtempSync(path.join(os.tmpdir(), 'rb-meter-nav-'));
  const acme = path.join(base, 'acme');
  initBrain(acme, 'acme');
  put(acme, 'brain/plans/001_2026-01-01_gadgets.md', plan('gadgets', u('U1', 'M', 'open') + u('U2', 'S', 'done')));
  put(acme, 'brain/plans/003_2026-01-01_unsized.md', plan('unsized', u('U1', '—', 'open')));
  const hub = path.join(base, 'hq');
  initBrain(hub, 'hq');
  put(hub, 'brain/brain.yaml', 'name: hq\nhub: true\nspokes:\n  - name: acme\n    path: ../acme\n');
  put(hub, 'brain/plans/acme/001_2026-01-01_widgets.md', plan('widgets', u('U1', 'L', 'open')));
  const gizmos = path.join(base, 'gizmos');
  initBrain(gizmos, 'gizmos');
  put(gizmos, 'brain/plans/001_2026-01-01_cogs.md', plan('cogs', u('U1', 'M', 'open')));
  return { base, acme, hub, gizmos };
}

const press = (tree: any, s: NavState, ...actions: Action[]) => actions.reduce((st, a) => step(tree, st, a).state, s);

describe('the machine tree', () => {
  it('builds hubs with their own brain and spokes, and the brains no hub covers', () => {
    const f = fixture();
    const tree = buildMachine([f.hub], [f.acme, f.gizmos, f.gizmos]);
    expect(tree.hubs.map((h) => [h.name, h.brains.map((b) => b.name)])).toEqual([['hq', ['hq', 'acme']]]);
    expect(tree.loose.map((b) => b.name)).toEqual(['gizmos']);
    expect(brainsIn(f.base).sort()).toEqual([f.acme, f.gizmos, f.hub].sort());
  });

  it('rolls up: hours weighted, sums for hours left, waiting and live, the largest session', () => {
    const a = { total: 2, done: 1, running: 0, agentLeft: 1, parked: 0, waitingH: 0, sessionLeft: 3, waiting: 1, claims: 1, agents: 2 };
    const b = { total: 2, done: 0, running: 1, agentLeft: 2, parked: 1, waitingH: 1, sessionLeft: 5, waiting: 0, claims: 0, agents: 0 };
    const s = rollUp([a, b]);
    expect(s).toEqual({ total: 4, done: 1, running: 1, agentLeft: 3, parked: 1, waitingH: 1, sessionLeft: 5, waiting: 1, claims: 1, agents: 2 });
    expect(statPercent(s)).toBe(25);
    expect(statPercent(rollUp([]))).toBeNull();
  });

  it('keeps the unsized items for the brain list and rolls the hub up from its brains', () => {
    const f = fixture();
    const tree = buildMachine([f.hub], []);
    const [hq, acme] = tree.hubs[0].brains;
    expect(hq.overview.rows.map((r) => r.ref)).toEqual(['plan:acme-001']);
    expect(acme.overview.unsized.map((x) => x.ref)).toEqual(['plan:003']);
    expect(tree.hubs[0].stat.total).toBe(hq.stat.total + acme.stat.total);
    expect(tree.hubs[0].stat.agentLeft).toBeCloseTo(hq.stat.agentLeft + acme.stat.agentLeft);
  });
});

describe('keys', () => {
  it('maps keys to actions', () => {
    expect(keyAction(undefined, { name: 'down' })).toBe('down');
    expect(keyAction('j', { name: 'j' })).toBe('down');
    expect(keyAction('k', { name: 'k' })).toBe('up');
    expect(keyAction('\r', { name: 'return' })).toBe('open');
    expect(keyAction(undefined, { name: 'right' })).toBe('open');
    expect(keyAction(undefined, { name: 'left' })).toBe('back');
    expect(keyAction('\x7f', { name: 'backspace' })).toBe('back');
    expect(keyAction('\x1b', { name: 'escape' })).toBe('back');
    expect(keyAction('q', { name: 'q' })).toBe('quit');
    expect(keyAction('\x03', { name: 'c', ctrl: true })).toBe('quit');
    expect(keyAction('x', { name: 'x' })).toBeNull();
  });
});

describe('navigating', () => {
  it('starts at the level of the folder and goes down, up and back to the cursor', () => {
    const f = fixture();
    const tree = buildMachine([f.hub], [f.gizmos]);
    expect(startState(tree, null).path).toEqual([]);
    const inHub = startState(tree, f.hub);
    expect(resolve(tree, inHub.path).at.level).toBe('hub');
    const inSpoke = startState(tree, f.acme);
    const at = resolve(tree, inSpoke.path).at;
    expect([at.level, at.brain?.name, at.hub?.name]).toEqual(['brain', 'acme', 'hq']);
    expect(resolve(tree, startState(tree, f.gizmos).path).at.brain?.name).toBe('gizmos');
    // Up from the spoke lands on the spoke's row in the hub's list, and on the hub's row above that.
    const up = press(tree, inSpoke, 'back');
    const hubRows = rowsFor(tree, resolve(tree, up.path).at, []);
    expect(hubRows[cursorIndex(up, up.path, hubRows)].label).toBe('acme');
    const top = press(tree, up, 'back');
    const rows = rowsFor(tree, resolve(tree, top.path).at, []);
    expect(rows.map((r) => r.label)).toEqual(['hq', 'gizmos']);
    expect(rows[cursorIndex(top, top.path, rows)].label).toBe('hq');
    expect(press(tree, top, 'back').path).toEqual([]); // the root stays the root
  });

  it('moves, opens an item, goes back to the list with the cursor kept, and quits', () => {
    const f = fixture();
    const tree = buildMachine([f.hub], []);
    let s = startState(tree, f.acme); // acme: one sized plan, one unsized
    s = press(tree, s, 'back'); // the hub's list: hq, acme; the cursor is on acme
    s = press(tree, s, 'up');
    const rowsHub = rowsFor(tree, resolve(tree, s.path).at, []);
    expect(rowsHub[cursorIndex(s, s.path, rowsHub)].label).toBe('hq');
    s = press(tree, s, 'open'); // into hq: its one plan
    s = press(tree, s, 'open'); // into the item
    expect(resolve(tree, s.path).at.level).toBe('item');
    expect(resolve(tree, s.path).at.item?.ref).toBe('plan:acme-001');
    s = press(tree, s, 'detail');
    expect(s.detail).toBe(true);
    s = press(tree, s, 'back');
    const rows = rowsFor(tree, resolve(tree, s.path).at, []);
    expect(rows[cursorIndex(s, s.path, rows)].label).toBe('plan:acme-001');
    expect(step(tree, s, 'quit').quit).toBe(true);
    // Down at the end stays on the last row.
    expect(cursorIndex(press(tree, s, 'down', 'down', 'down'), s.path, rows)).toBe(rows.length - 1);
  });

  it('lists the unsized items under one dim row that opens and closes', () => {
    const f = fixture();
    const tree = buildMachine([f.hub], []);
    let s = startState(tree, f.acme);
    let rows = rowsFor(tree, resolve(tree, s.path).at, s.expanded);
    expect(rows.map((r) => r.kind)).toEqual(['item', 'unsized-head']);
    expect(rows[1].label).toBe('▸ 1 with nothing sized');
    s = press(tree, s, 'down', 'open');
    rows = rowsFor(tree, resolve(tree, s.path).at, s.expanded);
    expect(rows.map((r) => r.kind)).toEqual(['item', 'unsized-head', 'unsized-item']);
    s = press(tree, s, 'down', 'open'); // opens the unsized plan's own view
    expect(resolve(tree, s.path).at.item).toMatchObject({ ref: 'plan:003', sized: false });
    s = press(tree, s, 'back', 'up', 'open'); // up to the head, which closes
    expect(rowsFor(tree, resolve(tree, s.path).at, s.expanded)).toHaveLength(2);
  });

  it('drops a path that no longer exists back to the list that does', () => {
    const f = fixture();
    const tree = buildMachine([f.hub], []);
    const s = startState(tree, f.acme);
    const gone = buildMachine([], []);
    expect(step(gone, s, 'refresh').state.path).toEqual([]);
  });
});

describe('the frame', () => {
  const opts = { width: 100, height: 20, color: false };

  it('draws each level in plain text, with the cursor row marked and a key hint', () => {
    const f = fixture();
    const tree = buildMachine([f.hub], [f.gizmos]);
    const root = renderFrame(frameFor(tree, startState(tree, null), null), opts).join('\n');
    expect(root).toMatch(/^meter\n/);
    expect(root).toMatch(/> hq +[█▓░]{10} +\d+% .*hub · 2 brains/);
    expect(root).toMatch(/ {2}gizmos +[█▓░]{10} .*1 open/);
    expect(root).toMatch(/q quit/);
    const brain = startState(tree, f.acme);
    const lines = renderFrame(frameFor(tree, brain, null), opts);
    expect(lines[0]).toBe('meter › hq › acme');
    expect(lines.join('\n')).toMatch(/> plan:001 +[█▓░]{10} +12% .*gadgets/);
    expect(lines.join('\n')).toMatch(/ {2}▸ 1 with nothing sized/);
    const item = press(tree, brain, 'open');
    const frame = frameFor(tree, item, ['body line']);
    expect(renderFrame(frame, opts).join('\n')).toMatch(/^meter › hq › acme › plan:001\nbody line\n\n←\/Esc back/);
  });

  it('scrolls a long list to keep the cursor in view, and says when it is empty', () => {
    const f = fixture();
    const tree = buildMachine([f.hub], []);
    const s = startState(tree, f.hub);
    const small = renderFrame(frameFor(tree, press(tree, s, 'down'), null), { ...opts, height: 5 }).join('\n');
    expect(small).toMatch(/> acme/);
    expect(small).not.toMatch(/ hq /);
    const none = renderFrame(frameFor(buildMachine([], []), startState(buildMachine([], []), null), null), opts).join('\n');
    expect(none).toMatch(/no hubs or brains found on this machine/);
  });
});

it('pages to the last full screen and clamps after resize or shrink', async () => {
  const { Pager } = await import('../src/cli/pager.js');
  const p = new Pager();
  const lines = Array.from({ length: 12 }, (_, i) => String(i));
  p.page(lines, 5);
  p.move('pagedown');
  expect(p.page(lines, 5)[0]).toBe('5');
  p.move('bottom');
  expect(p.page(lines, 5).at(-1)).toBe('11');
  expect(p.hint).toContain('8–12/12');
  expect(p.page(lines, 9)[0]).toBe('3');
  p.move('pageup');
  expect(p.offset).toBe(0);
  p.move('bottom');
  expect(p.page(['one'], 3)).toEqual(['one']);
  expect(p.hint).toBe('');
});
