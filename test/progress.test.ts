// Live progress on generic fixtures (an acme epic, a widgets plan): the events file and its fold, claims
// (`reinstall-brain claim`), the items they name, what `meter` makes of them, and the hooks fed sample
// Claude Code hook input on stdin.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { initBrain } from '../src/core/ops.js';
import { openBrain } from '../src/core/brain.js';
import { meter, meterFile, findItem } from '../src/core/meter.js';
import { renderMeter } from '../src/core/meter-render.js';
import { activity, appendEvent, elapsedText, liveItems, progressLog, readEvents, readStateWord, sessionId } from '../src/core/progress.js';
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
    expect(findItem(p.root, 'plan', 'U2')).toMatchObject({ item: 'U2' });
    expect(findItem(p.root, 'plan', 'u1')).toMatchObject({ error: expect.stringMatching(/U1 names 2 items: 3\/U1, 4\/U1/i) });
    expect(findItem(p.root, 'plan', '4/U1')).toMatchObject({ item: '4/U1' });
    expect(findItem(p.root, 'plan', 'U9')).toMatchObject({ error: expect.stringMatching(/no item U9.*1, 2, 3, 3\/U1, U2, 4, 4\/U1/) });
    const e = meterFile(path.join(root, 'brain', 'epics', '001_2026-01-02_launch.md'), 'epic', { root });
    expect(findItem(e.root, 'epic', 's2')).toMatchObject({ item: 'S2' });
    expect(findItem(e.root, 'epic', '3')).toMatchObject({ error: expect.stringMatching(/its slices: S1, S2, S3/) });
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
    // Bad input is silence.
    const bad = spawnSync(process.execPath, [hook], { input: 'not json', encoding: 'utf8' });
    expect([bad.status, bad.stdout]).toEqual([0, '']);
  });
});
