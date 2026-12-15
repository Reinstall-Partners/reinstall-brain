import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { parse } from 'yaml';
import { CORE_TYPES } from './record.js';

/**
 * Built-in types whose records live in a folder of their own under brain/ (searched recursively) and may
 * be named freely, like a kit's `path` type: `epic` files are `brain/epics/NNN_YYYY-MM-DD_<slug>.md` (the
 * /epic skill), and `swarm-run` records sit anywhere under `brain/swarm/` (the /swarm skill). A brain.yaml that still registers one of them (written before it was built in) is harmless:
 * its entry points at the same folder.
 */
export const BUILTIN_PATH_TYPES: Record<string, string> = {
  ci: 'ci',
  epic: 'epics',
  'swarm-run': 'swarm',
};

export const FORMAT = 1;

export interface TypeDef {
  name: string;
  /** Folder under brain/records/ (default <name>s). */
  folder: string;
  /** Instead of folder: a kit-owned folder relative to brain/, searched recursively. */
  path?: string;
  kit?: string;
  /** `loose`: files written by another tool (e.g. Claude Code memory). Indexed and searchable, never linted for brain fields. */
  schema?: 'record' | 'loose';
}

export interface Connection {
  name: string;
  path?: string;
  remote?: string;
}

export interface BrainConfig {
  format: number;
  name: string;
  title?: string;
  /** true for a hub: a brain that connects other brains (also implied by a non-empty spokes: list). */
  hub: boolean;
  scopes: string[];
  types: TypeDef[];
  /** The spokes: the brains a hub connects, in project order. Read from `spokes:`, or the older `connects:`. */
  spokes: Connection[];
}

export interface Brain {
  /** The repository (or folder) that holds brain/. */
  root: string;
  /** <root>/brain */
  dir: string;
  config: BrainConfig;
  /** type name -> absolute folder holding its records */
  typeDirs: Map<string, string>;
  /** Types whose files are indexed loosely (see TypeDef.schema). */
  looseTypes: Set<string>;
}

function gitPrimaryCheckout(cwd: string): string | undefined {
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!common) return undefined;
    // A normal clone's common dir is <checkout>/.git. Bare repos and odd layouts fall through.
    if (path.basename(common) === '.git') return path.dirname(common);
  } catch {
    /* not a git repository, or git is not installed */
  }
  return undefined;
}

/**
 * Find the brain that serves `cwd`. Inside any git worktree this is the primary checkout's brain,
 * so every worktree reads and writes one shared brain. Outside git, walk up to the nearest brain/.
 */
export function locateBrain(cwd: string = process.cwd()): string | undefined {
  const primary = gitPrimaryCheckout(cwd);
  if (primary && existsSync(path.join(primary, 'brain', 'brain.yaml'))) return primary;
  let dir = path.resolve(cwd);
  for (;;) {
    if (existsSync(path.join(dir, 'brain', 'brain.yaml'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

export function loadConfig(brainDir: string): BrainConfig {
  const raw = (parse(readFileSync(path.join(brainDir, 'brain.yaml'), 'utf8')) ?? {}) as Record<string, any>;
  const spokes = spokeList(raw);
  const format = Number(raw.format ?? FORMAT);
  if (!raw.name) throw new Error(`brain.yaml in ${brainDir} has no name`);
  return {
    format,
    name: String(raw.name),
    title: raw.title ? String(raw.title) : undefined,
    hub: raw.hub === true || (Array.isArray(spokes) && spokes.length > 0),
    scopes: Array.isArray(raw.scopes) ? raw.scopes.map(String) : [],
    types: Array.isArray(raw.types)
      ? raw.types.map((t: any) => ({
          name: String(t.name),
          folder: String(t.folder ?? `${t.name}s`),
          path: t.path ? String(t.path) : undefined,
          kit: t.kit ? String(t.kit) : undefined,
          schema: t.schema === 'loose' ? 'loose' : 'record',
        }))
      : [],
    spokes: Array.isArray(spokes)
      ? spokes.map((c: any) => ({ name: String(c.name), path: c.path ? String(c.path) : undefined, remote: c.remote ? String(c.remote) : undefined }))
      : [],
  };
}

/** The key that holds a hub's spokes: `spokes:`, or `connects:` in a hub written before the rename. */
export const SPOKE_KEYS = ['spokes', 'connects'] as const;

/** The spoke list from a parsed brain.yaml: `spokes:` when present, else the older `connects:`. */
export function spokeList(raw: Record<string, any>): unknown {
  return raw.spokes ?? raw.connects;
}

export function expandHome(p: string): string {
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) {
    const home = process.env.HOME ?? process.env.USERPROFILE ?? '';
    return path.join(home, p.slice(1));
  }
  return p;
}

export function openBrain(root: string): Brain {
  const dir = path.join(root, 'brain');
  const config = loadConfig(dir);
  if (config.format > FORMAT) {
    throw new Error(`this brain uses format ${config.format}; this reinstall-brain only knows format ${FORMAT}. Update reinstall-brain.`);
  }
  const typeDirs = new Map<string, string>();
  for (const [name, folder] of Object.entries(CORE_TYPES)) typeDirs.set(name, path.join(dir, 'records', folder));
  for (const [name, folder] of Object.entries(BUILTIN_PATH_TYPES)) typeDirs.set(name, path.join(dir, folder));
  const looseTypes = new Set<string>();
  // Older projects may explicitly register memory, including a different schema.
  if (!config.types.some(t => t.name === 'memory') && existsSync(path.join(dir, 'memory'))) {
    typeDirs.set('memory', path.join(dir, 'memory'));
    looseTypes.add('memory');
  }
  for (const t of config.types) {
    typeDirs.set(t.name, t.path ? path.join(dir, t.path) : path.join(dir, 'records', t.folder));
    if (t.schema === 'loose') looseTypes.add(t.name);
  }
  return { root, dir, config, typeDirs, looseTypes };
}

export function requireBrain(cwd?: string): Brain {
  const root = locateBrain(cwd);
  if (!root) throw new Error('no brain found here or in any parent folder (run `reinstall-brain init` to create one)');
  return openBrain(root);
}
