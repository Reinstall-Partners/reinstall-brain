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
  expect(claim).toEqual({ type: 'plan.claim', ref: 'plan:001', item: '1', cli: 'reinstall-brain', at: claim.at });
  expect(Number(claim.at)).toBeLessThanOrEqual(Date.now());
  const command = events.find((e) => e.type === 'command')!;
  expect(command).toMatchObject({ name: 'claim', exitCode: 0 });
  expect(Number(command.at)).toBeGreaterThanOrEqual(Number(command.startedAt));
  expect(JSON.stringify(events)).not.toContain('acme');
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
