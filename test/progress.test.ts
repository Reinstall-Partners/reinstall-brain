// Live progress on generic fixtures (an acme epic, a widgets plan): the events file and its fold, claims
// (`reinstall-brain claim`), the items they name, what `meter` makes of them, and the hooks fed sample
// Claude Code hook input on stdin.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, appendFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { initBrain } from '../src/core/ops.js';
import { openBrain } from '../src/core/brain.js';
import { meter, meterFile, findItem, markOf } from '../src/core/meter.js';
import { renderMeter } from '../src/core/meter-render.js';
import { activity, appendEvent, askDue, elapsedText, liveItems, progressLog, readEvents, readStateWord, sessionId, type Claim } from '../src/core/progress.js';
import { claimCommand } from '../src/cli/live.js';
import { packageRoot } from '../src/core/wire.js';

const H = { S: 1, M: 3, L: 8, width: 1, owner: 'owner', session_overhead: 1 };
const PLAN = [
  '# Plan: widgets', '', '## Build Order', '',
  '### Phase 1 — Parts', '**Size:** M', '**Status:** done', '',
  '### Phase 2 — Assembly', '**Size:** L', '- [x] frame', '- [ ] wheels', '',
  '### Phase 3 — Paint',
  '| Unit | Covers | Size | Depends | State |', '|---|---|---|---|---|',
  '| U1 | primer | M | none | open |', '| U2 | colour | L | U1 | open |', '',
  '### Phase 4 — Polish',
  '| Unit | Covers | Size | Depends | State |', '|---|---|---|---|---|',
  '| U1 | wax | S | none | open |', '',
].join('\n');
const EPIC = [
  '---', 'id: ep01', 'type: epic', 'title: Launch', 'meta:', '  epic_id: "001"', '---', '', '# Epic 001: acme launch', '',
  '### Track A: build', '',
  '| Slice | Covers | Size | Depends on | State |', '|---|---|---|---|---|',
  '| S1 | Plan 001 Phase 3 | L | none | open |', '| S2 | docs | M | S1 | open |', '| S3 | site | S | none | done |', '',
].join('\n');

let saved: Record<string, string | undefined>;
let root: string;
beforeEach(() => {
  saved = { REINSTALL_BRAIN_SESSION: process.env.REINSTALL_BRAIN_SESSION, CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID };
  root = mkdtempSync(path.join(os.tmpdir(), 'rb-progress-'));
  execFileSync('git', ['init', '-q', root]);
  initBrain(root, 'acme');
  mkdirSync(path.join(root, 'brain', 'plans'), { recursive: true });
  mkdirSync(path.join(root, 'brain', 'epics'), { recursive: true });
  writeFileSync(path.join(root, 'brain', 'plans', '001_2026-01-01_widgets.md'), PLAN);
  writeFileSync(path.join(root, 'brain', 'epics', '001_2026-01-02_launch.md'), EPIC);
  process.env.REINSTALL_BRAIN_SESSION = 'sess-acme-1';
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const log = () => progressLog(path.join(root, 'brain'));
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

describe('progress events', () => {
  it('state words, session ids and elapsed text', () => {
    expect(readStateWord('Done')).toBe('done');
    expect(readStateWord('waiting:sam')).toBe('waiting:sam');
    expect(readStateWord('waiting')).toBe('waiting:someone');
    expect(readStateWord('maybe')).toBeNull();
    expect(sessionId({ CLAUDE_CODE_SESSION_ID: 'abc' })).toBe('abc');
    expect(sessionId({ REINSTALL_BRAIN_SESSION: 'x', CLAUDE_CODE_SESSION_ID: 'abc' })).toBe('x');
    expect(sessionId({ CODEX_THREAD_ID: 't1' })).toBe('t1');
    expect(sessionId({})).toBe('terminal');
    expect(elapsedText(45)).toBe('45m');
    expect(elapsedText(80)).toBe('1h20');
    expect(elapsedText(51 * 60)).toBe('2d3h');
  });

  it('folds claims, clears, answers and subagents; old claims and lost agents drop out', () => {
    const f = '/x/plan.md';
    const L = log();
    appendEvent([L], { t: ago(30), ev: 'claim', session: 'a', ref: 'plan:001', file: f, kind: 'plan', root, item: 'U1', mark: 'm1' });
    appendEvent([L], { t: ago(29), ev: 'claim', session: 'a', ref: 'plan:001', file: f, kind: 'plan', root, item: 'U2', mark: 'm2' });
    appendEvent([L], { t: ago(20), ev: 'state', session: 'a', file: f, item: 'U1', word: 'blocked', mark: 'm1b' });
    appendEvent([L], { t: ago(10), ev: 'clear', session: 'a', file: f, item: 'U2' });
    appendEvent([L], { t: ago(9), ev: 'agent_start', session: 'a', agent: 'g1' });
    appendEvent([L], { t: ago(8), ev: 'agent_start', session: 'a', agent: 'g2' });
    appendEvent([L], { t: ago(7), ev: 'agent_stop', session: 'a', agent: 'g2', ms: 60_000 });
    appendEvent([L], { t: ago(26 * 60), ev: 'claim', session: 'old', ref: 'plan:001', file: f, kind: 'plan', root, item: 'U1', mark: 'x' });
    appendEvent([L], { t: ago(13 * 60), ev: 'agent_start', session: 'b', agent: 'lost' });
    const act = activity(readEvents(L));
    expect(act.claims.map((c) => [c.session, c.item, c.word, c.mark])).toEqual([['a', 'U1', 'blocked', 'm1b']]);
    expect(act.agents.get('a')).toBe(1);
    expect(act.agents.get('b')).toBe(0);
    expect(readEvents(L, 'b')).toHaveLength(1);
    const live = liveItems(L);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ item: 'U1', agents: 1, sessions: 1, word: 'blocked' });
    expect(live[0].minutes).toBeGreaterThanOrEqual(29);
    appendEvent([L], { ev: 'clear', session: 'a' });
    expect(activity(readEvents(L)).claims).toEqual([]);
  });
});

describe('claim', () => {
  it('finds items: slices, phases, units, and a repeated unit id only by phase', () => {
    const p = meterFile(path.join(root, 'brain', 'plans', '001_2026-01-01_widgets.md'), 'plan', { root });
    expect(findItem(p.root, 'plan', '2')).toMatchObject({ item: '2' });
    expect(findItem(p.root, 'plan', 'Phase 2')).toMatchObject({ item: '2' });
    // Skills write phases as `Ph8` (`P085 Ph8`, `claim plan:085 Ph8`).
    for (const t of ['Ph2', 'ph2', 'P2', 'phase2', '2']) expect(findItem(p.root, 'plan', t), t).toMatchObject({ item: '2' });
    expect(findItem(p.root, 'plan', 'Ph3/U2')).toMatchObject({ item: 'U2' });
    expect(findItem(p.root, 'plan', 'U2')).toMatchObject({ item: 'U2' });
    expect(findItem(p.root, 'plan', 'u1')).toMatchObject({ error: expect.stringMatching(/U1 names 2 items: 3\/U1, 4\/U1/i) });
    expect(findItem(p.root, 'plan', '4/U1')).toMatchObject({ item: '4/U1' });
    expect(findItem(p.root, 'plan', 'U9')).toMatchObject({ error: expect.stringMatching(/no item U9.*1, 2, 3, 3\/U1, U2, 4, 4\/U1/) });
    const e = meterFile(path.join(root, 'brain', 'epics', '001_2026-01-02_launch.md'), 'epic', { root });
    expect(findItem(e.root, 'epic', 's2')).toMatchObject({ item: 'S2' });
    expect(findItem(e.root, 'epic', '3')).toMatchObject({ error: expect.stringMatching(/its slices: S1, S2, S3/) });
  });

  it('excludes duplicate units and whole-phase claims while allowing siblings', () => {
    const b = openBrain(root);
    claimCommand(b, ['plan:001', 'U2'], { clear: false });
    process.env.REINSTALL_BRAIN_SESSION = 'sess-acme-2';
    expect(() => claimCommand(b, ['plan:001', '3/U2'], { clear: false })).toThrow(/already claimed/);
    expect(() => claimCommand(b, ['plan:001', '3'], { clear: false })).toThrow(/already claimed/);
    claimCommand(b, ['plan:001', '3/U1'], { clear: false });
    expect(activity(readEvents(log())).claims.map(c => c.item)).toEqual(['U2', '3/U1']);
  });

  it('claims, lists, refuses an unknown item, records a word, and done clears', () => {
    const b = openBrain(root);
    expect(claimCommand(b, [], { clear: false }).lines).toEqual(['no claims in this session (sess-acme-1)']);
    expect(() => claimCommand(b, ['epic:001', 'S9'], { clear: false })).toThrow(/epic:001: no item S9/);
    expect(() => claimCommand(b, ['epic:009', 'S1'], { clear: false })).toThrow(/no epic "009"/);
    expect(claimCommand(b, ['epic:001', 'S2'], { clear: false }).lines).toEqual(['claimed epic:001 S2 for session sess-acme-1']);
    expect(claimCommand(b, ['epic:001', 'S2'], { clear: false }).lines[0]).toMatch(/^already claimed: epic:001 S2/);
    claimCommand(b, ['plan:001', 'U2'], { clear: false });
    expect(claimCommand(b, [], { clear: false }).lines).toEqual([
      expect.stringMatching(/^epic:001 S2 · claimed 0m ago$/), expect.stringMatching(/^plan:001 U2 · claimed 0m ago$/),
    ]);
    expect(() => claimCommand(b, ['plan:001', 'U2'], { clear: false, state: 'maybe' })).toThrow(/not a state word/);
    // A word for an item this session has not claimed would change nothing: refused, with the way to claim it.
    expect(() => claimCommand(b, ['plan:001', 'Ph4'], { clear: false, state: 'running' })).toThrow(/no claim on plan:001 4 in this session \(sess-acme-1\); claim it first with `reinstall-brain claim plan:001 4`/);
    expect(claimCommand(b, ['plan:001', 'U2'], { clear: false, state: 'waiting:sam' }).lines).toEqual(['plan:001 U2: waiting:sam (recorded)']);
    expect(claimCommand(b, ['epic:001', 'S2'], { clear: false, state: 'done' }).lines).toEqual(['epic:001 S2: done, claim cleared']);
    expect(claimCommand(b, [], { clear: false }).lines).toEqual([expect.stringMatching(/^plan:001 U2 · claimed 0m ago · last word waiting:sam$/)]);
    // Another session's claims are its own.
    process.env.REINSTALL_BRAIN_SESSION = 'sess-acme-2';
    expect(claimCommand(b, ['--clear'].slice(1), { clear: true }).lines).toEqual(['no claim to clear in this session (sess-acme-2)']);
    process.env.REINSTALL_BRAIN_SESSION = 'sess-acme-1';
    expect(claimCommand(b, ['u2'], { clear: true }).lines).toEqual(['cleared plan:001 U2']);
    claimCommand(b, ['plan:001', '2'], { clear: false });
    claimCommand(b, ['plan:001', '3'], { clear: false });
    expect(claimCommand(b, [], { clear: true }).lines).toEqual(['cleared 2 claims (plan:001 2, plan:001 3)']);
    const evs = readEvents(log()).map((e) => e.ev);
    expect(evs).toEqual(['claim', 'claim', 'state', 'state', 'clear', 'clear', 'claim', 'claim', 'clear']);
  });
});

describe('meter with claims', () => {
  it('a claimed leaf reads running, its share is time since the claim over its hours (at most 95%), and it says so beside its bar', () => {
    const plan = path.join(root, 'brain', 'plans', '001_2026-01-01_widgets.md');
    const L = log();
    appendEvent([L], { t: ago(80), ev: 'claim', session: 'a', ref: 'plan:001', file: plan, kind: 'plan', root, item: 'U2', mark: '' });
    appendEvent([L], { t: ago(10), ev: 'claim', session: 'a', ref: 'plan:001', file: plan, kind: 'plan', root, item: '2', mark: '' });
    appendEvent([L], { t: ago(5), ev: 'agent_start', session: 'a', agent: 'g1' });
    appendEvent([L], { t: ago(4), ev: 'agent_start', session: 'a', agent: 'g2' });
    const r = meterFile(plan, 'plan', { root, hours: H, live: liveItems(L) });
    const u2 = r.root.children[2].children[1];
    expect(u2.state).toBe('running');
    expect(u2.live).toMatchObject({ agents: 2, word: 'running' });
    expect(u2.fraction_done).toBeCloseTo(80 / 60 / 8, 2);
    // A phase with a checklist keeps its checklist's share.
    expect(r.root.children[1].fraction_done).toBe(0.5);
    expect(r.live.map((l) => l.id)).toEqual(['2', 'U2']);
    const capped = meterFile(plan, 'plan', { root, hours: { ...H, L: 1 }, live: liveItems(L) });
    expect(capped.root.children[2].children[1].fraction_done).toBe(0.95);
    const text = renderMeter(r, { width: 100, color: false, detail: false });
    expect(text).toMatch(/live: 2 claimed \(2, U2\) · 2 agents running/);
    expect(text).toMatch(/U2 .*running · 2 agents · 1h20 in — colour/);
    expect(text).toMatch(/\n◆ 2 .*running · 2 agents · 10m in — Assembly/);
    // The brain-level command reads the brain's own events file.
    expect(meter(openBrain(root), 'plan:001').live.map((l) => l.id)).toEqual(['2', 'U2']);
  });

  it('a claim on an item its file calls done is left over: no live mark', () => {
    const plan = path.join(root, 'brain', 'plans', '001_2026-01-01_widgets.md');
    appendEvent([log()], { t: ago(5), ev: 'claim', session: 'a', ref: 'plan:001', file: plan, kind: 'plan', root, item: '1', mark: '' });
    const r = meterFile(plan, 'plan', { root, hours: H, live: liveItems(log()) });
    expect(r.root.children[0].live).toBeNull();
    expect(r.live).toEqual([]);
  });
});

describe('the progress hooks (sample Claude Code input on stdin)', () => {
  const hook = path.join(packageRoot(), 'hooks', 'progress.mjs');
  const built = existsSync(path.join(packageRoot(), 'dist', 'core', 'progress.js'));
  const run = (input: Record<string, unknown>) => {
    const env = { ...process.env };
    delete env.REINSTALL_BRAIN_SESSION;
    delete env.CLAUDE_CODE_SESSION_ID;
    const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ cwd: root, ...input }), encoding: 'utf8', env });
    return { code: r.status, out: r.stdout };
  };

  it.skipIf(!built)('write nothing without a claim; record subagents and ask once for a word when a claim did not move', () => {
    expect(run({ hook_event_name: 'SubagentStart', session_id: 's1', agent_id: 'g1', agent_type: 'Explore' })).toEqual({ code: 0, out: '' });
    expect(existsSync(log())).toBe(false);
    claimCommand(openBrain(root), ['epic:001', 'S2'], { clear: false }); // session sess-acme-1
    expect(run({ hook_event_name: 'SubagentStart', session_id: 'other', agent_id: 'g0' }).out).toBe('');
    run({ hook_event_name: 'SubagentStart', session_id: 'sess-acme-1', agent_id: 'g1', agent_type: 'Explore' });
    run({ hook_event_name: 'SubagentStop', session_id: 'sess-acme-1', agent_id: 'g1', agent_type: 'Explore', agent_transcript_path: '/x' });
    const evs = readEvents(log());
    expect(evs.map((e) => e.ev)).toEqual(['claim', 'agent_start', 'agent_stop']);
    expect(typeof evs[2].ms).toBe('number');
    // Within 5 minutes of the claim it does not ask.
    expect(run({ hook_event_name: 'Stop', session_id: 'sess-acme-1', stop_hook_active: false }).out).toBe('');
    // Backdate the claim: now it asks, once, and never while stop_hook_active is set.
    const text = readFileSync(log(), 'utf8').replace(/"t":"[^"]+","ev":"claim"/, `"t":"${ago(30)}","ev":"claim"`);
    writeFileSync(log(), text);
    const asked = run({ hook_event_name: 'Stop', session_id: 'sess-acme-1', stop_hook_active: false });
    expect(asked.code).toBe(0);
    const out = JSON.parse(asked.out);
    expect(out.decision).toBe('block');
    expect(out.reason).toMatch(/epic:001 S2 has not moved .*`reinstall-brain claim epic:001 S2 --state <word>`/);
    expect(run({ hook_event_name: 'Stop', session_id: 'sess-acme-1', stop_hook_active: true }).out).toBe('');
    // The agent edits the epic: the hook takes the change as the new baseline and does not ask.
    const epic = path.join(root, 'brain', 'epics', '001_2026-01-02_launch.md');
    writeFileSync(epic, readFileSync(epic, 'utf8').replace('| S2 | docs | M | S1 | open |', '| S2 | docs | M | S1 | running: outline |'));
    expect(run({ hook_event_name: 'Stop', session_id: 'sess-acme-1', stop_hook_active: false }).out).toBe('');
    expect(readEvents(log()).at(-1)!.ev).toBe('moved');
    // The session ends: its claims are cleared.
    expect(run({ hook_event_name: 'SessionEnd', session_id: 'sess-acme-1', reason: 'prompt_input_exit' })).toEqual({ code: 0, out: '' });
    expect(readEvents(log()).at(-1)).toMatchObject({ ev: 'clear', session: 'sess-acme-1' });
    expect(activity(readEvents(log())).claims).toEqual([]);
    // Bad input is silence.
    const bad = spawnSync(process.execPath, [hook], { input: 'not json', encoding: 'utf8' });
    expect([bad.status, bad.stdout]).toEqual([0, '']);
  });

  // One claim, written as `claim` writes it but backdated, and its answers.
  const PLANF = () => path.join(root, 'brain', 'plans', '001_2026-01-01_widgets.md');
  const EPICF = () => path.join(root, 'brain', 'epics', '001_2026-01-02_launch.md');
  const claimAt = (kind: 'plan' | 'epic', item: string, min: number) => {
    const file = kind === 'plan' ? PLANF() : EPICF();
    appendEvent([log()], { t: ago(min), ev: 'claim', session: 's9', ref: `${kind}:001`, file, kind, root, item, mark: markOf(file, kind, root, item)! });
  };
  const wordAt = (kind: 'plan' | 'epic', item: string, word: string, min: number) => {
    const file = kind === 'plan' ? PLANF() : EPICF();
    appendEvent([log()], { t: ago(min), ev: 'state', session: 's9', ref: `${kind}:001`, file, kind, root, item, word, mark: markOf(file, kind, root, item)! });
  };
  const stop = () => run({ hook_event_name: 'Stop', session_id: 's9', stop_hook_active: false });
  const asks = (out: string) => (out ? (JSON.parse(out).reason as string).split('\n').filter((l) => / has not moved /.test(l)).map((l) => l.replace(/^reinstall-brain: /, '').split(' has not')[0]) : []);

  it.skipIf(!built)('Stop: blocked, waiting and parked are not asked about again until the item moves; then 5 minutes', () => {
    claimAt('epic', 'S2', 120);
    wordAt('epic', 'S2', 'blocked', 100);
    claimAt('plan', '2', 120);
    wordAt('plan', '2', 'waiting:sam', 100);
    claimAt('plan', '3/U1', 120);
    wordAt('plan', '3/U1', 'parked', 100);
    expect(stop()).toEqual({ code: 0, out: '' });
    // S2 moves in its file: a new baseline, no ask yet.
    writeFileSync(EPICF(), readFileSync(EPICF(), 'utf8').replace('| S2 | docs | M | S1 | open |', '| S2 | docs | M | S1 | blocked: on S1 |'));
    expect(stop().out).toBe('');
    expect(readEvents(log()).at(-1)).toMatchObject({ ev: 'moved', item: 'S2' });
    // Five minutes after the move with no further change, the old word no longer holds: it asks about S2 only.
    writeFileSync(log(), readFileSync(log(), 'utf8').replace(/"t":"[^"]+","ev":"moved"/, `"t":"${ago(6)}","ev":"moved"`));
    expect(asks(stop().out)).toEqual(['epic:001 S2']);
  });

  it.skipIf(!built)('Stop: after running, asks again only after max(45 minutes, the item\'s expected session hours)', () => {
    appendFileSync(path.join(root, 'brain', 'brain.yaml'), '\nsettings:\n  meter:\n    hours: { S: 0.1, M: 2, L: 3 }\n    session_overhead: 1\n');
    claimAt('epic', 'S2', 300); // M: 2 expected session hours
    claimAt('plan', '4/U1', 300); // S: 0.1 hours, so 45 minutes
    wordAt('epic', 'S2', 'running', 30);
    wordAt('plan', '4/U1', 'running', 30);
    expect(stop().out).toBe('');
    const shift = (min: number) => writeFileSync(log(), readFileSync(log(), 'utf8').replace(/"t":"[^"]+","ev":"state"/g, `"t":"${ago(min)}","ev":"state"`));
    shift(50);
    expect(asks(stop().out)).toEqual(['plan:001 4/U1']);
    shift(125);
    expect(asks(stop().out)).toEqual(['epic:001 S2', 'plan:001 4/U1']);
  });

  it.skipIf(!built)('Stop: an item its file marks done or dropped gets a clear, not an ask; a fresh claim waits 5 minutes', () => {
    claimAt('epic', 'S1', 60);
    claimAt('epic', 'S2', 60);
    claimAt('plan', '4/U1', 2);
    writeFileSync(EPICF(), readFileSync(EPICF(), 'utf8').replace('| S1 | Plan 001 Phase 3 | L | none | open |', '| S1 | Plan 001 Phase 3 | L | none | done |').replace('| S2 | docs | M | S1 | open |', '| S2 | docs | M | S1 | dropped |'));
    expect(stop()).toEqual({ code: 0, out: '' });
    expect(readEvents(log()).filter((e) => e.ev === 'clear').map((e) => e.item)).toEqual(['S1', 'S2']);
    expect(activity(readEvents(log())).claims.map((c) => c.item)).toEqual(['4/U1']);
  });

  it.skipIf(!built)('Stop: `meter.stop_ask: off` turns the ask off; subagents are still recorded', () => {
    appendFileSync(path.join(root, 'brain', 'brain.yaml'), '\nsettings:\n  meter:\n    stop_ask: off\n');
    claimAt('epic', 'S2', 60);
    expect(stop().out).toBe('');
    run({ hook_event_name: 'SubagentStart', session_id: 's9', agent_id: 'g7' });
    expect(readEvents(log()).at(-1)).toMatchObject({ ev: 'agent_start', agent: 'g7' });
  });
});

describe('askDue', () => {
  const c = (over: Partial<Claim>): Claim => ({ session: 's', ref: 'plan:001', file: '/f', kind: 'plan', root: '/', item: '2', since: ago(600), mark: 'm', mark_at: ago(10), word: null, word_at: null, ...over });
  it('follows the rule for each answer', () => {
    const now = Date.now();
    expect(askDue(c({ mark_at: ago(4) }), now)).toBe(false);
    expect(askDue(c({ mark_at: ago(6) }), now)).toBe(true);
    for (const w of ['blocked', 'parked', 'waiting:sam']) {
      const t = ago(600);
      expect(askDue(c({ word: w, word_at: t, mark_at: t }), now), w).toBe(false);
      expect(askDue(c({ word: w, word_at: t, mark_at: ago(6) }), now), `${w} then moved`).toBe(true);
    }
    expect(askDue(c({ word: 'running', word_at: ago(44), mark_at: ago(44) }), now)).toBe(false);
    expect(askDue(c({ word: 'running', word_at: ago(46), mark_at: ago(46) }), now)).toBe(true);
    expect(askDue(c({ word: 'running', word_at: ago(90), mark_at: ago(90) }), now, 2)).toBe(false);
    expect(askDue(c({ word: 'running', word_at: ago(121), mark_at: ago(121) }), now, 2)).toBe(true);
  });
});
