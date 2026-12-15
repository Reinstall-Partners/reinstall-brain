// The model behind bare `meter` on a terminal: a tree of Machine > Hub > Brain > open epic or plan, the
// roll-ups for its list rows, the key -> action mapping, the state steps and the frame as text. Nothing here
// touches the terminal or watches a file; src/cli/nav.ts does, and calls these.
//
// Roll-up (the same for a hub and a brain): the bar and the percent are agent-hour weighted over the rows
// beneath (done hours / counted hours); agent hours left, waiting and live claims and agents are sums; session
// hours left is the largest of the rows (they run in parallel sessions, so the longest one sets the time).
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { brainsFor } from './meter.js';
import { openBrain, type Brain } from './brain.js';
import { brainOverview, type MeterOverview, type MeterRow, type UnsizedItem } from './meter-hub.js';
import { bar, jobLine, parkedMark, percentText, truncateWords } from './meter-render.js';
import { ENDED_STATES, type Job } from './jobs.js';

// ---- the tree ----

export interface Stat {
  /** Counted agent hours, done and left in running items. */
  total: number;
  done: number;
  running: number;
  agentLeft: number;
  /** The part of agentLeft in parked work. */
  parked: number;
  /** The part of agentLeft in waiting work. */
  waitingH: number;
  sessionLeft: number;
  waiting: number;
  claims: number;
  agents: number;
}

export interface NavBrain {
  id: string;
  root: string;
  name: string;
  overview: MeterOverview;
  stat: Stat;
}

export interface NavHub {
  id: string;
  root: string;
  name: string;
  brains: NavBrain[];
  stat: Stat;
}

export interface MachineTree {
  hubs: NavHub[];
  /** Brains that are in no hub on this machine. */
  loose: NavBrain[];
}

const zero = (): Stat => ({ total: 0, done: 0, running: 0, agentLeft: 0, parked: 0, waitingH: 0, sessionLeft: 0, waiting: 0, claims: 0, agents: 0 });

/** Roll rows (or already rolled stats) up: hours and counts add up, session hours take the largest. */
export function rollUp(parts: Stat[]): Stat {
  const s = zero();
  for (const p of parts) {
    s.total += p.total;
    s.done += p.done;
    s.running += p.running;
    s.agentLeft += p.agentLeft;
    s.parked += p.parked ?? 0;
    s.waitingH += p.waitingH ?? 0;
    s.sessionLeft = Math.max(s.sessionLeft, p.sessionLeft);
    s.waiting += p.waiting;
    s.claims += p.claims;
    s.agents += p.agents;
  }
  return s;
}

export function rowStat(r: MeterRow): Stat {
  return {
    total: r.hours.total,
    done: r.hours.done,
    running: r.hours.running,
    agentLeft: r.agent_hours_left,
    parked: r.agent_hours_parked ?? 0,
    waitingH: r.agent_hours_waiting ?? 0,
    sessionLeft: r.session_hours_left,
    waiting: r.waiting,
    claims: r.live.claims,
    agents: r.live.agents,
  };
}

/** The percent a stat shows: done / counted agent hours, or null when nothing is counted. */
export const statPercent = (s: Stat): number | null => (s.total > 0 ? (s.done / s.total) * 100 : null);

const realOr = (p: string): string => {
  try { return realpathSync.native(p); } catch { return path.resolve(p); }
};

function navBrain(b: Brain): NavBrain {
  const overview = brainOverview(b);
  return { id: `brain:${realOr(b.root)}`, root: realOr(b.root), name: b.config.name, overview, stat: rollUp(overview.rows.map(rowStat)) };
}

/**
 * Read the machine: each hub (its own brain, then every spoke on this machine, in the hub's order) and every
 * other brain given in `others` that no hub covers. A brain that cannot be opened is left out.
 */
export function buildMachine(hubRoots: string[], others: string[]): MachineTree {
  const tree: MachineTree = { hubs: [], loose: [] };
  const covered = new Set<string>();
  for (const root of hubRoots) {
    let hub: Brain;
    try { hub = openBrain(root); } catch { continue; }
    const brains: NavBrain[] = [];
    for (const b of brainsFor(hub, null)) {
      try { brains.push(navBrain(b)); } catch { /* skip an unreadable spoke */ }
      covered.add(realOr(b.root));
    }
    tree.hubs.push({ id: `hub:${realOr(root)}`, root: realOr(root), name: hub.config.name, brains, stat: rollUp(brains.map((b) => b.stat)) });
  }
  const seen = new Set<string>();
  for (const root of others) {
    const r = realOr(root);
    if (covered.has(r) || seen.has(r)) continue;
    seen.add(r);
    try { tree.loose.push(navBrain(openBrain(r))); } catch { /* not a brain this version reads */ }
  }
  return tree;
}

/** Brain folders directly inside a folder (one level, never a whole-disk scan). */
export function brainsIn(dir: string): string[] {
  let names: string[] = [];
  try { names = readdirSync(dir).sort(); } catch { return []; }
  return names.map((n) => path.join(dir, n)).filter((p) => existsSync(path.join(p, 'brain', 'brain.yaml')));
}

// ---- where we are ----

/** A path of ids from the machine root: [] machine; [hub]; [hub, brain] or [brain]; [..., item]. */
export interface NavState {
  path: string[];
  /** The selected id and its last index, per list (keyed by the path that leads to it). */
  sel: Record<string, { id: string; idx: number }>;
  /** Brain ids whose "nothing sized" row is open. */
  expanded: string[];
  /** The detail view shows every item row (`d`). */
  detail: boolean;
}

export type Level = 'machine' | 'hub' | 'brain' | 'item';

export const itemId = (brain: NavBrain, ref: string) => `item:${brain.root}|${ref}`;
const isItem = (id: string) => id.startsWith('item:');
const isBrain = (id: string) => id.startsWith('brain:');
const isHub = (id: string) => id.startsWith('hub:');
const key = (p: string[]) => p.join('\u0001');

export interface Resolved {
  level: Level;
  hub?: NavHub;
  brain?: NavBrain;
  /** The row (a measured item) or the unsized item the path ends on. */
  item?: { brain: NavBrain; ref: string; kind: 'epic' | 'plan'; title: string; file: string; sized: boolean };
}

/** Walk a path down the tree; the part that still exists is returned with `valid`, so a vanished item leaves you on its list. */
export function resolve(tree: MachineTree, p: string[]): { at: Resolved; valid: string[] } {
  let at: Resolved = { level: 'machine' };
  const valid: string[] = [];
  for (const id of p) {
    if (at.level === 'machine' && isHub(id)) {
      const hub = tree.hubs.find((h) => h.id === id);
      if (!hub) break;
      at = { level: 'hub', hub };
    } else if ((at.level === 'machine' || at.level === 'hub') && isBrain(id)) {
      const brain = (at.hub ? at.hub.brains : tree.loose).find((b) => b.id === id);
      if (!brain) break;
      at = { level: 'brain', hub: at.hub, brain };
    } else if (at.level === 'brain' && isItem(id)) {
      const brain = at.brain!;
      const sized = brain.overview.rows.find((r) => itemId(brain, r.ref) === id);
      const un = sized ? undefined : brain.overview.unsized.find((u) => itemId(brain, u.ref) === id);
      const found = sized ?? un;
      if (!found) break;
      at = { ...at, level: 'item', item: { brain, ref: found.ref, kind: found.kind, title: found.title, file: found.file, sized: !!sized } };
    } else break;
    valid.push(id);
  }
  return { at, valid };
}

// ---- the rows of a list ----

export interface NavRow {
  id: string;
  kind: 'hub' | 'brain' | 'item' | 'unsized-head' | 'unsized-item' | 'jobs-head' | 'job';
  label: string;
  /** A `job` row's job. */
  job?: Job;
  /** Dim text after the figures: a title, or a count. */
  note: string;
  /** Absent on a row with nothing to measure. */
  stat?: Stat;
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

export function rowsFor(tree: MachineTree, at: Resolved, expanded: string[]): NavRow[] {
  const brainRow = (b: NavBrain): NavRow => {
    const un = b.overview.unsized.length;
    const jobs = (b.overview.jobs ?? []).length;
    const note = b.overview.rows.length || un ? `${b.overview.rows.length} open${un ? ` · ${un} unsized` : ''}` : 'nothing open';
    return { id: b.id, kind: 'brain', label: b.name, note: jobs ? `${note} · ${plural(jobs, 'job')}` : note, stat: b.stat };
  };
  const active: NavRow[] = [];
  const brains = at.brain ? [at.brain] : at.hub ? at.hub.brains : [...tree.hubs.flatMap(h => h.brains), ...tree.loose];
  for (const brain of new Map(brains.map(b => [b.root, b])).values()) {
    for (const j of brain.overview.jobs ?? []) {
      if (ENDED_STATES.has(j.state)) continue;
      const note = [at.brain ? '' : brain.name, j.ref, j.item].filter(Boolean).join(' ');
      active.push({ id: `job:${brain.id}:${j.id}`, kind: 'job', label: j.name, note, job: j });
    }
  }
  if (at.level === 'machine') {
    return [
      ...active,
      ...tree.hubs.map((h): NavRow => ({ id: h.id, kind: 'hub', label: h.name, note: `hub · ${plural(h.brains.length, 'brain')}`, stat: h.stat })),
      ...tree.loose.map(brainRow),
    ];
  }
  if (at.level === 'hub') return [...active, ...at.hub!.brains.map(brainRow)];
  if (at.level === 'brain') {
    const b = at.brain!;
    const out: NavRow[] = b.overview.rows.map((r) => ({ id: itemId(b, r.ref), kind: 'item', label: r.ref, note: r.title, stat: rowStat(r) }));
    const un: UnsizedItem[] = b.overview.unsized;
    if (un.length) {
      const open = expanded.includes(b.id);
      out.push({ id: `unsized:${b.id}`, kind: 'unsized-head', label: `${open ? '▾' : '▸'} ${un.length} with nothing sized`, note: '' });
      if (open) for (const u of un) out.push({ id: itemId(b, u.ref), kind: 'unsized-item', label: u.ref, note: u.title });
    }
    const jobs = (b.overview.jobs ?? []).filter(j => ENDED_STATES.has(j.state));
    if (jobs.length) {
      const key = `jobs:${b.id}`;
      const open = expanded.includes(key);
      const by = new Map<string, number>();
      for (const j of jobs) by.set(j.state, (by.get(j.state) ?? 0) + 1);
      out.push({ id: key, kind: 'jobs-head', label: `${open ? '▾' : '▸'} Jobs: ${[...by].map(([st, n]) => `${n} ${st}`).join(' · ')}`, note: '' });
      if (open) for (const j of jobs) out.push({ id: `job:${j.id}`, kind: 'job', label: j.name, note: j.ref ? `${j.ref} ${j.item}` : '', job: j });
    }
    return [...active, ...out];
  }
  return [];
}

// ---- keys ----

export type Action = 'up' | 'down' | 'top' | 'bottom' | 'pageup' | 'pagedown' | 'open' | 'back' | 'quit' | 'detail' | 'refresh';

/** A keypress (readline's name and ctrl flag, and the raw string) to an action; null for any other key. */
export function keyAction(str: string | undefined, k: { name?: string; ctrl?: boolean; shift?: boolean } = {}): Action | null {
  if (k.ctrl) return k.name === 'c' || k.name === 'd' ? 'quit' : null;
  switch (k.name) {
    case 'up': return 'up';
    case 'down': return 'down';
    case 'home': return 'top';
    case 'end': return 'bottom';
    case 'pageup': return 'pageup';
    case 'pagedown': return 'pagedown';
    case 'return':
    case 'enter':
    case 'right': return 'open';
    case 'left':
    case 'backspace':
    case 'escape': return 'back';
  }
  switch (str) {
    case 'k': return 'up';
    case 'j': return 'down';
    case 'l': return 'open';
    case 'h': return 'back';
    case 'g': return 'top';
    case 'G': return 'bottom';
    case 'q': return 'quit';
    case 'd': return 'detail';
    case 'r': return 'refresh';
  }
  return null;
}

export interface StepResult {
  state: NavState;
  quit: boolean;
}

/** Where the cursor sits in a list: the selected id if it is still there, else the old index kept in range. */
export function cursorIndex(state: NavState, p: string[], rows: NavRow[]): number {
  if (!rows.length) return 0;
  const s = state.sel[key(p)];
  if (!s) return 0;
  const at = rows.findIndex((r) => r.id === s.id);
  return at >= 0 ? at : Math.min(s.idx, rows.length - 1);
}

const setSel = (state: NavState, p: string[], rows: NavRow[], idx: number): NavState => {
  const i = Math.max(0, Math.min(rows.length - 1, idx));
  if (!rows.length) return state;
  return { ...state, sel: { ...state.sel, [key(p)]: { id: rows[i].id, idx: i } } };
};

/** One key's effect. `page` is how many rows a page key moves. */
export function step(tree: MachineTree, state0: NavState, action: Action, page = 10): StepResult {
  if (action === 'quit') return { state: state0, quit: true };
  const { at, valid } = resolve(tree, state0.path);
  const state = valid.length === state0.path.length ? state0 : { ...state0, path: valid };
  const same = (s: NavState): StepResult => ({ state: s, quit: false });
  if (action === 'refresh') return same(state);
  if (action === 'detail') return same(at.level === 'item' ? { ...state, detail: !state.detail } : state);
  if (action === 'back') return same(state.path.length ? { ...state, path: state.path.slice(0, -1) } : state);
  if (at.level === 'item') return same(state); // movement keys have no list to move in
  const rows = rowsFor(tree, at, state.expanded);
  const idx = cursorIndex(state, state.path, rows);
  const move = (to: number) => same(setSel(state, state.path, rows, to));
  switch (action) {
    case 'up': return move(idx - 1);
    case 'down': return move(idx + 1);
    case 'top': return move(0);
    case 'bottom': return move(rows.length - 1);
    case 'pageup': return move(idx - page);
    case 'pagedown': return move(idx + page);
    case 'open': {
      const row = rows[idx];
      if (!row) return same(state);
      const kept = setSel(state, state.path, rows, idx);
      if (row.kind === 'job') return same(kept);
      if (row.kind === 'jobs-head') {
        const open = kept.expanded.includes(row.id);
        return same({ ...kept, expanded: open ? kept.expanded.filter((x) => x !== row.id) : [...kept.expanded, row.id] });
      }
      if (row.kind === 'unsized-head') {
        const brain = at.brain!.id;
        const open = kept.expanded.includes(brain);
        return same({ ...kept, expanded: open ? kept.expanded.filter((x) => x !== brain) : [...kept.expanded, brain] });
      }
      return same({ ...kept, path: [...kept.path, row.id] });
    }
  }
  return same(state);
}

/**
 * The state to start in, from the folder the command runs in: a hub's own folder opens that hub; a brain
 * (a spoke, or a plain repo) opens that brain, under its hub when one lists it; anywhere else, the machine.
 * Each level above has its cursor on the way down, so going up lands where you came from.
 */
export function startState(tree: MachineTree, here: string | null): NavState {
  const state: NavState = { path: [], sel: {}, expanded: [], detail: false };
  if (!here) return state;
  const root = realOr(here);
  const hub = tree.hubs.find((h) => h.root === root);
  const spoke = hub ? undefined : tree.hubs.find((h) => h.brains.some((b) => b.root === root));
  const loose = tree.loose.find((b) => b.root === root);
  const idsDown: string[] = hub ? [hub.id] : spoke ? [spoke.id, `brain:${root}`] : loose ? [loose.id] : [];
  let p: string[] = [];
  for (const id of idsDown) {
    const { at } = resolve(tree, p);
    const rows = rowsFor(tree, at, []);
    const idx = Math.max(0, rows.findIndex((r) => r.id === id));
    state.sel[key(p)] = { id, idx };
    p = [...p, id];
  }
  state.path = p;
  return state;
}

// ---- the frame ----

export interface FrameOptions {
  width: number;
  /** Rows of the terminal; the list scrolls to fit. */
  height: number;
  color: boolean;
}

export interface Frame {
  /** Breadcrumb, from the machine down. */
  crumbs: string[];
  /** A list level: its rows and where the cursor is. */
  rows?: NavRow[];
  cursor?: number;
  /** The item level: the lines of the meter view. */
  body?: string[];
  hint: string;
  /** What the list is: "machine", "hub widgets", ... for the empty line. */
  empty?: string;
}

export const LIST_HINT = '↑/↓ move · Enter/→ open · ←/Esc up · q quit';
export const ITEM_HINT = '←/Esc back · d detail · q quit';
export const ITEM_DETAIL_HINT = '←/Esc back · d summary · q quit';

/** The frame for the state: lists are built here, the item body (the live meter text) is given in. */
export function frameFor(tree: MachineTree, state: NavState, body: string[] | null): Frame {
  const { at } = resolve(tree, state.path);
  const crumbs = ['meter'];
  if (at.hub) crumbs.push(at.hub.name);
  if (at.brain) crumbs.push(at.brain.name);
  if (at.item) {
    crumbs.push(at.item.ref);
    return { crumbs, body: body ?? [], hint: state.detail ? ITEM_DETAIL_HINT : ITEM_HINT };
  }
  const rows = rowsFor(tree, at, state.expanded);
  const empty = at.level === 'machine' ? 'no hubs or brains found on this machine' : at.level === 'hub' ? 'no brains in this hub on this machine' : 'nothing open in this brain';
  return { crumbs, rows, cursor: cursorIndex(state, state.path, rows), hint: LIST_HINT, empty };
}

type Paint = (code: string, s: string) => string;

/** The frame as lines (no trailing newline); with color false it is plain text and the cursor row starts with `> `. */
export function renderFrame(f: Frame, o: FrameOptions, stamp = ''): string[] {
  const paint: Paint = o.color ? (code, s) => (s ? `\x1b[${code}m${s}\x1b[0m` : s) : (_c, s) => s;
  const lines: string[] = [paint('1', f.crumbs.join(' › '))];
  const foot = [paint('2', f.hint + (stamp ? ` · live ${stamp}` : ''))];
  const avail = Math.max(2, o.height - lines.length - foot.length - 1);
  if (f.body) {
    const body = f.body.length > avail ? [...f.body.slice(0, avail - 1), paint('2', `… ${f.body.length - avail + 1} more lines (the terminal is ${o.height} rows high)`)] : f.body;
    return [...lines, ...body, '', ...foot];
  }
  const rows = f.rows ?? [];
  if (!rows.length) return [...lines, '', paint('2', f.empty ?? 'nothing here'), '', ...foot];
  const barW = 10;
  const labelW = Math.min(30, Math.max(5, ...rows.filter((r) => r.stat || r.kind === 'item').map((r) => r.label.length)));
  const head = `${'  '}${''.padEnd(labelW)}  ${'progress'.padEnd(barW)}  ${'%'.padStart(4)}  ${'agent h'.padStart(7)}  ${'session h'.padStart(9)}  ${'wait'.padStart(4)}  live`;
  lines.push(paint('2', head));
  const listH = avail - 1;
  const cur = f.cursor ?? 0;
  const top = Math.max(0, Math.min(cur - Math.floor(listH / 2), rows.length - listH));
  const num = (x: number) => (x > 0 ? String(Math.round(x * 10) / 10) : '–');
  for (let i = top; i < Math.min(rows.length, top + listH); i++) {
    const r = rows[i];
    const mark = i === cur ? '> ' : '  ';
    const label = truncateWords(r.label, labelW).padEnd(labelW);
    let line: string;
    if (r.stat) {
      const s = r.stat;
      const pct = statPercent(s);
      const total = s.total || 1;
      const pctText = pct === null ? '–' : percentText({ percent_done: pct, agent_hours_left: s.agentLeft });
      const live = s.claims ? `◆ ${s.claims} claimed${s.agents ? ` · ${plural(s.agents, 'agent')}` : ''}` : '';
      const used = 2 + labelW + 2 + barW + 2 + 4 + 2 + 7 + 2 + 9 + 2 + 4 + 2;
      const note = truncateWords(r.note, Math.max(10, o.width - used - Math.max(live.length, 4) - 2));
      line = `${mark}${paint('1', label)}  ${bar(s.done / total, s.running / total, barW, paint)}  ${paint('1', pctText.padStart(4))}  ${parkedMark(s.agentLeft, s.parked, num, s.waitingH).padStart(7)}  ${num(s.sessionLeft).padStart(9)}  ${(s.waiting ? String(s.waiting) : '').padStart(4)}  ${live ? paint('33', live) + '  ' : ''}${paint('2', note)}`;
    } else {
      line = `${mark}${paint('2', truncateWords(r.label, o.width - 6))}`;
      if (r.kind === 'unsized-item') line = `${mark}  ${paint('2', truncateWords(`${r.label}  ${r.note}`, Math.max(10, o.width - 8)))}`;
      if (r.kind === 'job' && r.job) line = `${mark}${jobLine(r.job, 2, o.width - 2, paint, r.note)}`;
    }
    line = line.replace(/\s+$/, '');
    lines.push(i === cur && o.color ? `\x1b[7m${line.replaceAll('\x1b[0m', '\x1b[0;7m')}\x1b[0m` : line);
  }
  return [...lines, '', ...foot];
}
