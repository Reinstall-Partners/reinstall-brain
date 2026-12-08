// @ts-nocheck: exercises a plain .mjs module (Node standard library only)
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { parseArgs, buildCommand, buildPrompt } from '../skills/cross-model/scripts/peer.mjs';

const base = ['--model', 'm', '--effort', 'high', '--prompt', 'p', '--out', '/tmp/out'];

test('peer refuses a run without a model or a reasoning level', () => {
  assert.throws(() => parseArgs(['--provider', 'openai', '--model', 'm', '--prompt', 'p', '--out', '/tmp/o']), /--effort/);
  assert.throws(() => parseArgs(['--provider', 'anthropic', '--effort', 'high', '--prompt', 'p', '--out', '/tmp/o']), /--model/);
  assert.throws(() => parseArgs(['--provider', 'openai', ...base.slice(0, 2), '--effort', 'extreme', '--prompt', 'p', '--out', '/tmp/o']), /effort must be/);
});

test('openai: model and effort reach codex exec, images come last, the prompt goes on stdin', () => {
  const a = parseArgs(['--provider', 'openai', ...base, '--image', '/tmp/a.png', '--image', '/tmp/b.png', '--schema', '/tmp/s.json']);
  const { args } = buildCommand(a, { CODEX_BIN: 'codex' });
  assert.deepEqual(args.slice(0, 5), ['exec', '-m', 'm', '-c', 'model_reasoning_effort=high']);
  assert.ok(args.includes('read-only'));
  assert.deepEqual(args.slice(-3), ['-i', '/tmp/a.png', '/tmp/b.png']);
  assert.ok(!args.includes('p'), 'prompt is not an argument');
});

test('openai: write sandbox maps to workspace-write', () => {
  const { args } = buildCommand(parseArgs(['--provider', 'openai', ...base, '--sandbox', 'write']), { CODEX_BIN: 'codex' });
  assert.ok(args.includes('workspace-write'));
});

test('anthropic: model, effort and read-only tools; images listed in the prompt to be read first', () => {
  const a = parseArgs(['--provider', 'anthropic', ...base, '--image', '/tmp/shots/a.png']);
  const { bin, args } = buildCommand(a, {});
  assert.equal(bin, 'claude');
  assert.deepEqual(args.slice(0, 5), ['-p', '--model', 'm', '--effort', 'high']);
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.ok(args.includes('/tmp/shots'), 'image folder is readable');
  assert.match(buildPrompt(a, 'p'), /open every one of these with the Read tool[\s\S]*\/tmp\/shots\/a\.png/);
});

test('anthropic: bash only when asked', () => {
  const t = (extra) => { const { args } = buildCommand(parseArgs(['--provider', 'anthropic', ...base, ...extra]), {}); return args[args.indexOf('--tools') + 1]; };
  assert.ok(!t([]).includes('Bash'));
  assert.ok(t(['--allow-bash']).includes('Bash'));
  assert.ok(t(['--sandbox', 'write']).includes('Edit'));
});

test('peer runs when invoked through a symlink, as the kit installs it', async () => {
  const { spawnSync } = await import('node:child_process');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-xm-'));
  const link = path.join(dir, 'peer.mjs');
  fs.symlinkSync(path.resolve('skills/cross-model/scripts/peer.mjs'), link);
  const r = spawnSync('node', [link, '--provider', 'openai', ...base, '--dry-run'], { encoding: 'utf8', env: { ...process.env, CODEX_BIN: 'codex' } });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /"exec"/, 'main ran and printed the command');
});

test('--account: a name or auto; anything else is refused', () => {
  assert.equal(parseArgs(['--provider', 'openai', ...base, '--account', 'work']).account, 'work');
  assert.equal(parseArgs(['--provider', 'openai', ...base, '--account', 'auto']).account, 'auto');
  assert.throws(() => parseArgs(['--provider', 'openai', ...base, '--account', '../x']), /--account must be/);
});
