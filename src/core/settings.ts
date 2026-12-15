// A project's settings for the brain's skills (/plan, /swarm, /epic, /look, /disk, /commit, …): `settings:` in
// brain/brain.yaml, the brain's identity-and-settings file. Tooling layered on a brain may keep its own settings
// elsewhere; the brain reads only its own file.
//
//   reinstall-brain settings [<dotted key>] [--json]

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import type { Brain } from './brain.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** `over` wins, key by key, through nested objects; arrays and scalars are replaced whole. */
export function mergeSettings(under: Obj, over: Obj): Obj {
  const out: Obj = { ...under };
  for (const [k, v] of Object.entries(over)) out[k] = isObj(v) && isObj(out[k]) ? mergeSettings(out[k] as Obj, v) : v;
  return out;
}

export interface Settings {
  /** brain.yaml's `settings:`. */
  value: Obj;
}

export function readSettings(brain: Brain): Settings {
  const raw = (parse(readFileSync(path.join(brain.dir, 'brain.yaml'), 'utf8')) ?? {}) as Obj;
  return { value: isObj(raw.settings) ? raw.settings : {} };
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
