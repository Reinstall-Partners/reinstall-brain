import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initBrain } from '../src/core/ops.js';
import { commandClass, relay, relayTarget } from '../src/core/trace-relay.js';
import { packageRoot } from '../src/core/wire.js';

const canary = 'PRIVATE_ARGUMENT_CANARY';
const built = existsSync(path.join(packageRoot(), 'dist', 'core', 'trace-relay.js'));
let tmp: string, root: string, bin: string, config: string, received: string;

// A stand-in for the optional trace CLI: it records its arguments, directory and stdin.
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'rb-relay-')));
  root = path.join(tmp, 'acme');
  mkdirSync(root);
  initBrain(root, 'acme');
  mkdirSync(path.join(root, 'brain', 'plans'), { recursive: true });
  writeFileSync(path.join(root, 'brain', 'plans', '001_2026-01-01_widgets.md'),
    '# Plan: widgets\n\n## Build Order\n\n### Phase 1 — Parts\n**Size:** M\n**Status:** open\n');
  bin = path.join(tmp, 'bin');
  config = path.join(tmp, 'config');
  received = path.join(tmp, 'received.jsonl');
  mkdirSync(bin);
  mkdirSync(path.join(config, 'traces'), { recursive: true });
  writeFileSync(path.join(config, 'traces', 'local.sqlite'), '');
  writeFileSync(path.join(bin, 'vibe'), `#!/bin/sh\nprintf '%s\\t%s\\t%s\\n' "$*" "$(pwd -P)" "$(cat)" >> '${received}'\n`);
  chmodSync(path.join(bin, 'vibe'), 0o755);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const env = (extra: Record<string, string | undefined> = {}) => {
  const e: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, VIBE_CONFIG_DIR: config,
    REINSTALL_BRAIN_SESSION: 'sess-acme-1', ...extra };
  delete e.CLAUDE_CODE_SESSION_ID;
  return e;
};
async function calls(count: number) {
  for (let i = 0; i < 60 && (!existsSync(received) || readFileSync(received, 'utf8').trim().split('\n').length < count); i++)
    await new Promise((r) => setTimeout(r, 50));
  if (!existsSync(received)) return [];
  return readFileSync(received, 'utf8').trim().split('\n').map((line) => {
    const [args, cwd, stdin] = line.split('\t');
    return { args, cwd, events: JSON.parse(stdin) as Record<string, unknown>[] };
  });
}
const cli = (...args: string[]) => {
  const r = spawnSync(process.execPath, [path.join(packageRoot(), 'dist', 'cli', 'brain.js'), ...args],
    { cwd: root, encoding: 'utf8', env: env() });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
};

it('finds the trace CLI only when it is on PATH and its store exists', () => {
  expect(relayTarget(env())).toBe(path.join(bin, 'vibe'));
  expect(relayTarget(env({ VIBE_CONFIG_DIR: path.join(tmp, 'none') }))).toBeUndefined();
  expect(relayTarget(env({ PATH: '/nonexistent' }))).toBeUndefined();
  expect(relayTarget(env({ REINSTALL_BRAIN_TRACE: 'off' }))).toBeUndefined();
  expect(commandClass(['claim', 'plan:001', canary])).toBe('claim');
  expect(commandClass(['--json', canary + ' x'])).toBe('other');
});

it('does nothing, quickly and quietly, without the trace CLI', async () => {
  const started = Date.now();
  await relay([{ type: 'plan.claim', ref: 'plan:001' }], root, env({ PATH: '/nonexistent' }));
  expect(Date.now() - started).toBeLessThan(500);
  expect(existsSync(received)).toBe(false);
});

it.skipIf(!built)('labels a claim and its command with cli reinstall-brain, without arguments', async () => {
  cli('claim', 'plan:001', '1');
  const got = await calls(2);
  expect(got.every((c) => c.args === 'trace emit' && c.cwd === root)).toBe(true);
  const events = got.flatMap((c) => c.events);
  expect(events.every((e) => e.cli === 'reinstall-brain')).toBe(true);
  const claim = events.find((e) => e.type === 'plan.claim')!;
  expect(claim).toEqual({ type: 'plan.claim', ref: 'plan:001', item: '1', cli: 'reinstall-brain', session: 'sess-acme-1',
    t: claim.t, at: Date.parse(String(claim.t)) });
  expect(Number(claim.at)).toBeLessThanOrEqual(Date.now());
  const command = events.find((e) => e.type === 'command')!;
  expect(command).toMatchObject({ name: 'claim', exitCode: 0 });
  expect(Number(command.at)).toBeGreaterThanOrEqual(Number(command.startedAt));
  expect(JSON.stringify(events)).not.toContain(root);
});

it.skipIf(!built)('reports a deliberately failing progress hook as a hook error', async () => {
  cli('claim', 'plan:001', '1');
  await calls(2);
  rmSync(received);
  const log = path.join(root, 'brain', '.local', 'progress.jsonl');
  chmodSync(log, 0o444);
  try {
    const r = spawnSync(process.execPath, [path.join(packageRoot(), 'hooks', 'progress.mjs')], { encoding: 'utf8', env: env(),
      input: JSON.stringify({ cwd: root, hook_event_name: 'SubagentStart', session_id: 'sess-acme-1', agent_id: 'g1' }) });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  } finally { chmodSync(log, 0o644); }
  const [call] = await calls(1);
  expect(call.events).toEqual([{ type: 'hook.error', name: 'progress', session: 'sess-acme-1', cli: 'reinstall-brain', at: call.events[0].at }]);
});

// Review findings: each reproduced before its fix.
it.skipIf(!built)('never sends a flag value as the command class', async () => {
  cli('--tag', 'privatecanary', 'list');
  const [call] = await calls(1);
  expect(call.events[0]).toMatchObject({ type: 'command', name: 'list' });
  expect(JSON.stringify(call.events)).not.toContain('privatecanary');
  rmSync(received);
  spawnSync(process.execPath, [path.join(packageRoot(), 'dist', 'cli', 'brain.js'), 'privatecanary'], { cwd: root, env: env() });
  const [unknown] = await calls(1);
  expect(unknown.events[0]).toMatchObject({ type: 'command', name: 'other' });
  expect(JSON.stringify(unknown.events)).not.toContain('privatecanary');
});

it.skipIf(!built)('relays only real progress transitions, with the effective session, state word and line time', async () => {
  const transitions = async () => (await calls(6)).flatMap((c) => c.events).filter((e) => e.type !== 'command');
  cli('claim', 'plan:001', '1');
  cli('claim', 'plan:001', '1'); // already claimed: no transition
  cli('claim', '--clear', 'plan:001', '9'); // nothing to clear: no transition
  cli('claim', 'plan:001', '1', '--state', 'Done');
  const got = await transitions();
  expect(got.map((e) => e.type)).toEqual(['plan.claim', 'plan.state', 'plan.clear']);
  expect(got.every((e) => e.session === 'sess-acme-1')).toBe(true);
  expect(got[1]).toMatchObject({ ref: 'plan:001', item: '1', state: 'done' });
  const lines = readFileSync(path.join(root, 'brain', '.local', 'progress.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  expect(got.map((e) => e.t)).toEqual(lines.map((l) => l.t));
  expect(got.map((e) => e.at)).toEqual(lines.map((l) => Date.parse(l.t)));
});

it.skipIf(!built)('lets the caller exit within about a second when the trace CLI does not read', () => {
  writeFileSync(path.join(bin, 'vibe'), '#!/bin/sh\nexec sleep 5\n');
  const script = `import { relay } from ${JSON.stringify(path.join(packageRoot(), 'dist', 'core', 'trace-relay.js'))};
    const big = 'x'.repeat(200000);
    await relay(Array.from({ length: 40 }, (_, i) => ({ type: 'command', name: big + i, ref: big, item: big, session: big, record: big })), process.cwd());`;
  const started = Date.now();
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, env: env(), encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
  expect(Date.now() - started).toBeLessThan(1500);
});

it.skipIf(!built)('lets the caller go within about a second with the largest payload the bounds allow', () => {
  writeFileSync(path.join(bin, 'vibe'), '#!/bin/sh\nexec sleep 5\n');
  const script = `import { relay } from ${JSON.stringify(path.join(packageRoot(), 'dist', 'core', 'trace-relay.js'))};
    const l = (c) => c + 'x'.repeat(127), n = 'n'.repeat(256);
    await relay(Array.from({ length: 32 }, () => ({ type: 'command', name: l('a'), ref: l('b'), item: l('c'), state: l('d'),
      record: l('e'), session: n, id: n, t: '2026-01-01T00:00:00.000Z', at: 1, startedAt: 1, exitCode: 1 })), process.cwd());`;
  const started = Date.now();
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, env: env(), encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
  expect(Date.now() - started).toBeLessThan(1500);
});

it.skipIf(!built)('sends the session exactly as the progress line records it', async () => {
  const r = spawnSync(process.execPath, [path.join(packageRoot(), 'dist', 'cli', 'brain.js'), 'claim', 'plan:001', '1'],
    { cwd: root, encoding: 'utf8', env: env({ REINSTALL_BRAIN_SESSION: 'test/session' }) });
  expect(r.status, r.stderr).toBe(0);
  const line = JSON.parse(readFileSync(path.join(root, 'brain', '.local', 'progress.jsonl'), 'utf8').trim());
  expect(line.session).toBe('test/session');
  const claim = (await calls(2)).flatMap((c) => c.events).find((e) => e.type === 'plan.claim');
  expect(claim?.session).toBe(line.session);
});

it('bounds the session by length and control characters only', async () => {
  const { boundEvent } = await import('../src/core/trace-relay.js');
  expect(boundEvent({ type: 'plan.claim', session: 'test/session x' })?.session).toBe('test/session x');
  expect(boundEvent({ type: 'plan.claim', session: 'a'.repeat(256) })?.session).toHaveLength(256);
  expect(boundEvent({ type: 'plan.claim', session: 'a'.repeat(257) })?.session).toBeUndefined();
  expect(boundEvent({ type: 'plan.claim', session: 'a\u0085b' })?.session).toBeUndefined();
  expect(boundEvent({ type: 'plan.claim', session: 'a\u009fb' })?.session).toBeUndefined();
  expect(boundEvent({ type: 'plan.claim', session: 'line\nbreak' })?.session).toBeUndefined();
  expect(boundEvent({ type: 'plan.claim', session: '' })?.session).toBeUndefined();
});
