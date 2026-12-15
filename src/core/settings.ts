// A project's settings for the brain's own skills (/epic, and the planning skills that ship beside it):
// `settings:` in brain/brain.yaml, the brain's identity-and-settings file. Projects set up before these
// skills moved here keep theirs in `.claude/kit.json` (the toolkit that used to ship them); its keys for
// these skills are still read, under brain.yaml's, so no existing setting stops working. Keys found only
// there are reported, so a project can move them when it likes.
//
//   reinstall-brain settings [<dotted key>] [--json]

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import type { Brain } from './brain.js';

/** The top-level keys the brain's skills read. Anything else in the legacy file belongs to its own tool. */
export const SETTING_KEYS = ['plan', 'swarm', 'prune', 'issues', 'rules', 'clearCache', 'commit', 'subtrees'] as const;

/** The older per-project settings file these keys were read from, relative to the repository root. */
export const LEGACY_SETTINGS = '.claude/kit.json';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** `over` wins, key by key, through nested objects; arrays and scalars are replaced whole. */
export function mergeSettings(under: Obj, over: Obj): Obj {
  const out: Obj = { ...under };
  for (const [k, v] of Object.entries(over)) out[k] = isObj(v) && isObj(out[k]) ? mergeSettings(out[k] as Obj, v) : v;
  return out;
}

export interface Settings {
  /** The merged settings: brain.yaml's `settings:` over the legacy file's keys. */
  value: Obj;
  /** Top-level keys that came only from the legacy file. */
  legacy: string[];
}

export function readSettings(brain: Brain): Settings {
  const raw = (parse(readFileSync(path.join(brain.dir, 'brain.yaml'), 'utf8')) ?? {}) as Obj;
  const own = isObj(raw.settings) ? raw.settings : {};
  let old: Obj = {};
  const legacyFile = path.join(brain.root, LEGACY_SETTINGS);
  if (existsSync(legacyFile)) {
    try {
      const all = JSON.parse(readFileSync(legacyFile, 'utf8'));
      if (isObj(all)) for (const k of SETTING_KEYS) if (all[k] !== undefined) old[k] = all[k];
    } catch {
      old = {};
    }
  }
  return { value: mergeSettings(old, own), legacy: Object.keys(old).filter((k) => own[k] === undefined) };
}

/** One dotted key (`swarm.machine.weights`, `rules.epic`); undefined when absent. */
export function getSetting(s: Settings, key: string | undefined): unknown {
  if (!key) return s.value;
  let node: unknown = s.value;
  for (const part of key.split('.')) {
    if (!isObj(node)) return undefined;
    node = node[part];
  }
  return node;
}
