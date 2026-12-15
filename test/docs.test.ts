// The docs can't drift from the code: every command they name exists, every command exists in the docs,
// the spec lists the types and fields the code knows, relative links resolve, and the demo's order is the
// one docs/hub.md prints. See docs/MAP.md for where each idea is explained.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, existsSync, statSync, cpSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CORE_TYPES, FIELD_ORDER } from '../src/core/record.js';
import { openBrain } from '../src/core/brain.js';
import { openHubDb, indexHub, priorities } from '../src/core/hub.js';

const ROOT = path.resolve(__dirname, '..');
// Windows checkouts may have CRLF line endings: compare as LF.
const read = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

function walk(rel: string, out: string[] = []): string[] {
  const abs = path.join(ROOT, rel);
  if (!existsSync(abs)) return out;
  if (statSync(abs).isFile()) {
    if (rel.endsWith('.md')) out.push(rel.split(path.sep).join('/'));
    return out;
  }
  for (const e of readdirSync(abs)) {
    if (e === 'node_modules' || e === '.local' || e === 'records' || e === 'templates') continue;
    walk(path.join(rel, e), out);
  }
  return out;
}

/** Command names in a CLI's help text: the first word of each two-space-indented line. */
function helpCommands(src: string): Set<string> {
  const help = /const HELP = `([\s\S]*?)`;/.exec(read(src))![1];
  const out = new Set<string>();
  for (const line of help.split('\n')) {
    const m = /^ {2}([a-z][a-z-]*)\b/.exec(line);
    if (m) out.add(m[1]);
  }
  // The ordering commands' help is shared by both CLIs (src/cli/order.ts).
  if (help.includes('${orderHelp(')) for (const c of ORDER_COMMANDS) out.add(c);
  return out;
}

import { ORDER_COMMANDS } from '../src/cli/order.js';

const DOCS = ['README.md', ...walk('docs'), ...walk('guide'), ...walk('skills'), 'templates/hub/HUB.md', 'templates/brain/README.md', 'examples/demo/README.md'];
const brainCmds = helpCommands('src/cli/brain.ts');
const hubCmds = helpCommands('src/cli/hub.ts');

describe('docs match the code', () => {
  it('every command the docs name exists', () => {
    const bad: string[] = [];
    for (const f of DOCS) {
      const text = read(f);
      for (const [, tool, cmd] of text.matchAll(/\breinstall-(brain|hub) ([a-z][a-z-]+)\b/g)) {
        const known = tool === 'brain' ? brainCmds : hubCmds;
        if (!known.has(cmd) && !['help'].includes(cmd)) bad.push(`${f}: reinstall-${tool} ${cmd}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('every command is documented somewhere besides --help', () => {
    const all = DOCS.map(read).join('\n');
    const missing = [
      ...[...brainCmds].filter((c) => !new RegExp(`reinstall-brain ${c}\\b`).test(all)).map((c) => `reinstall-brain ${c}`),
      ...[...hubCmds].filter((c) => !new RegExp(`reinstall-hub ${c}\\b`).test(all)).map((c) => `reinstall-hub ${c}`),
    ].filter((c) => !/ (version|index|localdb|where)$/.test(c));
    expect(missing).toEqual([]);
  });

  it('the /next confirm examples are two lines or fewer, and the skill is wired for every brain', async () => {
    const skill = read('skills/next/SKILL.md');
    const blocks = [...skill.matchAll(/```confirm\n([\s\S]*?)```/g)].map((m) => m[1].trimEnd().split('\n'));
    expect(blocks.length).toBeGreaterThanOrEqual(3);
    for (const b of blocks) expect(b.length, b.join(' / ')).toBeLessThanOrEqual(2);
    const { skillsFor } = await import('../src/core/wire.js');
    expect(skillsFor('brain')).toContain('next');
    expect(skillsFor('hub')).toContain('next');
    expect(skillsFor('brain')).toContain('epic');
    expect(existsSync(path.join(ROOT, 'skills', 'epic', 'SKILL.md'))).toBe(true);
  });

  it('stands alone: nothing it ships names a path in another toolkit', () => {
    // The brain is the base layer: a toolkit may build on it, never the reverse. Every shipped file is
    // read for another toolkit's folder, its machine pointer or its config folder.
    const shipped = (JSON.parse(read('package.json')).files as string[]).filter((f) => !['dist', 'LICENSE'].includes(f));
    const files: string[] = [];
    const add = (rel: string) => {
      const abs = path.join(ROOT, rel);
      if (!existsSync(abs)) return;
      if (statSync(abs).isDirectory()) for (const n of readdirSync(abs)) add(path.join(rel, n));
      else if (!/__pycache__|\.pyc$/.test(rel)) files.push(rel);
    };
    for (const f of [...shipped, 'src', 'templates', 'docs']) add(f);
    // No layer on top is named at all: not its word, its files, its commands or its folders. The word is
    // matched whole, so "skit" and "kitchen" pass.
    const named = /\bkits?\b|kitdb|kit\.json|kit-installed|reinstall-kit/i;
    const bad = files.filter((f) => named.test(readFileSync(path.join(ROOT, f), 'utf8')));
    expect(bad).toEqual([]);

    // Every slash command a document names is a skill this package ships, or the host's own command.
    const skills = new Set(readdirSync(path.join(ROOT, 'skills')).filter((n) => existsSync(path.join(ROOT, 'skills', n, 'SKILL.md'))));
    const host = new Set(['loop', 'rc', 'usage', 'hooks', 'mcp', 'status', 'config', 'model', 'clear', 'compact', 'init', 'help', 'resume', 'agents', 'permissions', 'memory', 'fast', 'review', 'context']);
    const unknown: string[] = [];
    for (const f of files.filter((x) => x.endsWith('.md'))) {
      for (const m of readFileSync(path.join(ROOT, f), 'utf8').matchAll(/`\/([a-z][a-z0-9-]*)(?=[`\s])/g)) {
        if (!skills.has(m[1]) && !host.has(m[1])) unknown.push(`${f}: /${m[1]}`);
      }
    }
    expect(unknown).toEqual([]);
  });

  it('every ~/.reinstall-brain path the skills, agents and tools name exists in this package', () => {
    const bad: string[] = [];
    for (const dir of ['skills', 'agents', 'tools']) {
      const walk = (rel: string): string[] => (statSync(path.join(ROOT, rel)).isDirectory() ? readdirSync(path.join(ROOT, rel)).flatMap((n) => walk(path.join(rel, n))) : [rel]);
      for (const f of walk(dir).filter((x) => !/__pycache__/.test(x))) {
        for (const [, rel] of readFileSync(path.join(ROOT, f), 'utf8').matchAll(/~\/\.reinstall-brain\/([A-Za-z0-9._\/-]+[A-Za-z0-9_-])/g)) {
          if (!rel.startsWith('shim/') && !existsSync(path.join(ROOT, rel))) bad.push(`${f}: ${rel}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it('the swarm Bash guard refuses what its own test says', () => {
    const r = spawnSync('bash', [path.join(ROOT, 'skills', 'swarm', 'test-bash-guard.sh')], { encoding: 'utf8' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it('package.json and the CLI report the same version', async () => {
    const { VERSION } = await import('../src/core/version.js');
    expect(JSON.parse(read('package.json')).version).toBe(VERSION);
  });

  it('the spec lists every core type and field, in the code\'s field order', () => {
    const spec = read('docs/brain-spec.md');
    for (const [type, folder] of Object.entries(CORE_TYPES)) {
      expect(spec).toContain(`| \`${type}\` | \`${folder}/\` |`);
      expect(spec).toContain(`│   ├── ${folder}/`.replace('├', spec.includes(`│   └── ${folder}/`) ? '└' : '├'));
    }
    for (const f of FIELD_ORDER) expect(spec).toContain(`| \`${f}\` |`);
    const order = /\*\*Field order\.\*\*[^\n]*\n\n([\s\S]*?)\.\n/.exec(spec)![1].match(/`([a-z_]+)`/g)!.map((x) => x.slice(1, -1));
    expect(order).toEqual([...FIELD_ORDER]);
  });

  it('the type lists in the guides name every core type', () => {
    for (const f of ['docs/brain-spec.md', 'templates/brain/README.md', 'skills/brain/SKILL.md']) {
      const first = read(f).split('\n').slice(0, 12).join(' ');
      for (const type of Object.keys(CORE_TYPES)) {
        const plural = CORE_TYPES[type];
        expect(first.includes(type) || first.includes(plural), `${f} names ${type}`).toBe(true);
      }
    }
  });

  it('nothing calls the project a store of records: it is context and project management', () => {
    // The old tagline, built here so this file does not contain it.
    // Neither does anything use the two-word product name: it is this framework, or the repo's name.
    const old = new RegExp(`${['record', 'store'].join('[ -]')}|${['Reinstall', 'Brain'].join(' ')}`, 'i');
    const skip = new Set(['node_modules', 'dist', '.git', '.local', 'bin', 'shim']);
    const bad: string[] = [];
    const scan = (rel: string) => {
      for (const e of readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
        if (skip.has(e.name)) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) scan(r);
        else if (/\.(md|ts|mjs|json|ya?ml)$/.test(e.name) && e.name !== 'package-lock.json' && old.test(read(r))) bad.push(r);
      }
    };
    scan('');
    expect(bad).toEqual([]);
    for (const f of ['README.md', 'package.json', 'src/cli/brain.ts']) {
      expect(read(f).toLowerCase(), f).toContain('context and project management');
    }
  });

  it('relative links resolve', () => {
    const bad: string[] = [];
    for (const f of DOCS) {
      for (const [, target] of read(f).matchAll(/\]\(([^)\s]+)\)/g)) {
        if (/^(https?:|mailto:|#|\/)/.test(target)) continue;
        if (/^(\.\.\/[^/]+\/)?brain\/(records|plans)\//.test(target)) continue; // an example link into the reader's own brain
        if (/[<…]|YYYY/.test(target)) continue; // a placeholder in a template (an epic's member list)
        const file = target.split('#')[0];
        if (!existsSync(path.join(ROOT, path.dirname(f), file))) bad.push(`${f}: ${target}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('the demo hub ranks the way docs/hub.md says', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'rb-demo-'));
    cpSync(path.join(ROOT, 'examples', 'demo'), tmp, { recursive: true });
    const hub = openBrain(path.join(tmp, 'acme-hub'));
    const db = await openHubDb(hub);
    await indexHub(hub, db);
    const got = priorities(hub, db).ranked.map((r) => String(r.key));
    db.close();
    const block = /reinstall-hub priorities --hub examples\/demo\/acme-hub\n```\n\n```\n([\s\S]*?)```/.exec(read('docs/hub.md'))![1];
    const documented = [...block.matchAll(/^\s+\d+\.\s+(\S+)/gm)].map((m) => m[1]);
    expect(got).toEqual(documented);
  });
});
