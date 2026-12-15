// /look's browser registry: tools/look-port finds a project's live browser in browsers.json (the brain's config
// folder), never another project's or a dead one; and the server carries the old registry file over once.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(__dirname, '..');
const LOOK_PORT = path.join(ROOT, 'tools', 'look-port');
const SERVER = path.join(ROOT, 'tools', 'look-server.cjs');

function sandbox() {
  const home = mkdtempSync(path.join(os.tmpdir(), 'look-home-'));
  const config = path.join(home, 'config');
  const project = path.join(home, 'widgets');
  mkdirSync(project, { recursive: true });
  const env = { ...process.env, HOME: home, REINSTALL_BRAIN_CONFIG_DIR: config, GIT_DIR: '', GIT_WORK_TREE: '' };
  delete (env as Record<string, string | undefined>).GIT_DIR;
  delete (env as Record<string, string | undefined>).GIT_WORK_TREE;
  return { home, config, project, env };
}

const port = (s: ReturnType<typeof sandbox>, ...args: string[]) =>
  spawnSync(process.execPath, [LOOK_PORT, ...args], { cwd: s.project, env: s.env, encoding: 'utf8' }).stdout.trim();

describe('look-port', () => {
  it("prints this project's live port, and nothing for a dead or another project's entry", () => {
    const s = sandbox();
    mkdirSync(s.config, { recursive: true });
    const file = path.join(s.config, 'browsers.json');
    writeFileSync(file, JSON.stringify([{ profile: 'acme', port: 9616, pid: process.pid }]));
    expect(port(s)).toBe('');
    expect(port(s, '--profile', 'acme')).toBe('9616');
    writeFileSync(file, JSON.stringify([{ profile: 'widgets', port: 9615, pid: process.pid }]));
    expect(port(s)).toBe('9615');
    expect(port(s, '--pid')).toBe(`9615 ${process.pid}`);
    writeFileSync(file, JSON.stringify([{ profile: 'widgets', port: 9615, pid: 2 ** 22 + 7 }]));
    expect(port(s)).toBe('');
  });

  it('reads the old registry only while browsers.json does not exist', () => {
    const s = sandbox();
    writeFileSync(path.join(s.home, '.claude-chrome-registry.json'), JSON.stringify([{ profile: 'widgets', port: 9617, pid: process.pid }]));
    expect(port(s)).toBe('9617');
    mkdirSync(s.config, { recursive: true });
    writeFileSync(path.join(s.config, 'browsers.json'), '[]');
    expect(port(s)).toBe('');
  });
});

describe('look-server registry carry-over', () => {
  it('moves live entries from the old file into browsers.json once, and removes the old file', () => {
    const s = sandbox();
    const old = path.join(s.home, '.claude-chrome-registry.json');
    writeFileSync(old, JSON.stringify([
      { profile: 'widgets', port: 9615, pid: process.pid },
      { profile: 'gone', port: 9616, pid: 2 ** 22 + 7 },
    ]));
    // Load the server's registry functions without starting a browser: stop at the first puppeteer require.
    const src = readFileSync(SERVER, 'utf8');
    const start = src.indexOf('const CONFIG_DIR');
    const end = src.indexOf('function isPortFree');
    const body = src.slice(start, end);
    const script = `const fs=require('fs'),path=require('path'),os=require('os');${body};readRegistry();`;
    const r = spawnSync(process.execPath, ['-e', script], { env: s.env, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(old)).toBe(false);
    const now = JSON.parse(readFileSync(path.join(s.config, 'browsers.json'), 'utf8'));
    expect(now.map((e: { profile: string }) => e.profile)).toEqual(['widgets']);
  });
});
