// `rb`, the short name, is made only where it is free: a link in npm's global bin folder (and a shim beside
// reinstall-brain's) when nothing else named rb is on PATH; otherwise one line says it was skipped.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, realpathSync, readFileSync, lstatSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { linkShortName } from '../src/core/alias.js';

function setup() {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'rb-alias-')));
  const clone = path.join(base, 'widgets-cli');
  const target = path.join(clone, 'dist', 'cli', 'brain.js');
  const bin = path.join(base, 'npm', 'bin');
  const shimDir = path.join(clone, 'shim');
  const other = path.join(base, 'acme', 'bin');
  for (const d of [path.dirname(target), bin, shimDir, other]) mkdirSync(d, { recursive: true });
  writeFileSync(target, '#!/usr/bin/env node\n');
  writeFileSync(path.join(shimDir, 'reinstall-brain'), `#!/bin/sh\nexec node '${target}' "$@" || echo "reinstall-brain: node not found"\n`);
  return { target, bin, shimDir, other, pathEnv: [other, bin].join(path.delimiter) };
}

describe('linkShortName', () => {
  it('links rb and writes its shim when the name is free, and says ok the second time', () => {
    const s = setup();
    const o = { name: 'rb', target: s.target, binDir: s.bin, pathEnv: s.pathEnv, shimDir: s.shimDir, platform: 'darwin' as const };
    const r = linkShortName(o);
    expect(r.kind).toBe('link');
    expect(realpathSync(path.join(s.bin, 'rb'))).toBe(s.target);
    expect(readFileSync(path.join(s.shimDir, 'rb'), 'utf8')).toContain(s.target);
    expect(linkShortName(o).kind).toBe('ok');
  });

  it('skips rb, in one line, when another tool owns it on PATH or in npm\'s bin folder', () => {
    const s = setup();
    writeFileSync(path.join(s.other, 'rb'), '#!/bin/sh\necho acme\n');
    const r = linkShortName({ name: 'rb', target: s.target, binDir: s.bin, pathEnv: s.pathEnv, shimDir: s.shimDir, platform: 'darwin' });
    expect(r).toEqual({ kind: 'skip', line: `[skip] rb was not added: ${path.join(s.other, 'rb')} is another tool's rb; use reinstall-brain` });
    expect(existsSync(path.join(s.bin, 'rb'))).toBe(false);
    expect(existsSync(path.join(s.shimDir, 'rb'))).toBe(false);

    const t = setup();
    writeFileSync(path.join(t.bin, 'rb'), '#!/bin/sh\necho widgets\n');
    const r2 = linkShortName({ name: 'rb', target: t.target, binDir: t.bin, pathEnv: t.other, platform: 'darwin' });
    expect(r2.kind).toBe('skip');
    expect(readFileSync(path.join(t.bin, 'rb'), 'utf8')).toContain('widgets');
  });

  it('takes back its own rb shim when the name is taken later, and changes nothing on a dry run', () => {
    const s = setup();
    linkShortName({ name: 'rb', target: s.target, binDir: s.bin, pathEnv: s.pathEnv, shimDir: s.shimDir, platform: 'darwin' });
    expect(existsSync(path.join(s.shimDir, 'rb'))).toBe(true);
    writeFileSync(path.join(s.other, 'rb'), '#!/bin/sh\necho acme\n');
    expect(linkShortName({ name: 'rb', target: s.target, binDir: s.bin, pathEnv: s.pathEnv, shimDir: s.shimDir, platform: 'darwin' }).kind).toBe('skip');
    expect(existsSync(path.join(s.shimDir, 'rb'))).toBe(false);
    expect(() => lstatSync(path.join(s.bin, 'rb'))).toThrow();

    const d = setup();
    expect(linkShortName({ name: 'rb', target: d.target, binDir: d.bin, pathEnv: d.pathEnv, shimDir: d.shimDir, dryRun: true, platform: 'darwin' }).kind).toBe('link');
    expect(() => lstatSync(path.join(d.bin, 'rb'))).toThrow();
  });
});
