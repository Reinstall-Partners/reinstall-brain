// `meter`: how far a plan or an epic has come, and how long is left. One tree for both (epic -> track ->
// slice, plan -> phase -> unit), read from the files as written: track and unit tables found by their header
// row, sizes (S/M/L) turned into agent hours, State cells read by their leading words, Depends parsed into ids.
//
// Two time figures: agent hours (all the work left, summed over agents) and estimated session hours (wall
// clock: an item's agent hours over its parallel width, times the session overhead for the main session's own
// time; a container's is its longest chain through Depends; a plan's phases run in order, so its is their sum).
// Parked and waiting items count like open work (set aside or waiting on someone, not dropped: D9, D10), and
// their shares of the hours left are said on their own. Both are listed; only dropped leaves the totals. Nothing is guessed: a State
// cell the words below cannot read is `unread`, an item with no size is `unsized`, and both are listed.
//
// The JSON (`reinstall-brain meter <ref> --json`) is MeterReport below; meter-render.ts draws from it.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { openBrain, locateBrain, type Brain } from './brain.js';
import { connectPath } from './hub.js';
import { parseFrontmatter } from './frontmatter.js';
import { readSettings, getSetting } from './settings.js';
import { readPlan, planFiles, planHandle, parseScopeRef, epicTagFor, fenceMask } from './next.js';
import { createHash } from 'node:crypto';
import { liveItems, progressLog, type LiveItem } from './progress.js';
import { shownJobs, type Job } from './jobs.js';
import { realpathSync } from 'node:fs';

// ---- the JSON contract ----

/** The state words (D3). `waiting` carries who in `waiting_on`; `unread` is a cell no rule could read. */
export type MeterState = 'done' | 'running' | 'open' | 'blocked' | 'waiting' | 'parked' | 'dropped' | 'unread';
export type MeterSize = 'S' | 'M' | 'L';
export type MeterKind = 'epic' | 'plan' | 'track' | 'phase' | 'slice' | 'unit';

/** How many leaf items under a node (the node itself when it is a leaf) are in each state. */
export interface MeterCounts {
  items: number;
  done: number;
  running: number;
  open: number;
  blocked: number;
  waiting: number;
  parked: number;
  dropped: number;
  unread: number;
  /** Done, running, open, blocked, parked or waiting, but with no size: left out of every figure. */
  unsized: number;
}

export interface MeterFigures {
  /** Agent hours of the counted items: sized, and done, running, open, blocked, parked or waiting. */
  agent_hours_total: number;
  agent_hours_done: number;
  agent_hours_left: number;
  /** The part of agent_hours_left in parked items (a parked slice linked to plan phases: those phases' hours left). */
  agent_hours_parked: number;
  /** The part of agent_hours_left in waiting items (a waiting slice linked to plan phases: those phases' hours left). */
  agent_hours_waiting: number;
  /** agent_hours_done over agent_hours_total, 0-100, one decimal; null when nothing is counted. */
  percent_done: number | null;
  /** Estimated session hours left: a leaf's (agent hours left / width) × session_overhead; a container's longest chain. */
  session_hours_left: number;
  counts: MeterCounts;
  /** Items waiting, per who (`owner` for the owner's queue items, O<n>). */
  waiting_on: Record<string, number>;
}

/** A slice's link to plan phases it names in Covers ("Plan 012 Phase 3", "Plan 012 Phases 1-2"). */
export interface MeterLink {
  /** The words that named it. */
  text: string;
  /** The plan's number as written. */
  plan: string;
  phases: string[];
  /** The plan file, from the repository root; null when no plan has that number. */
  file: string | null;
  resolved: boolean;
  /**
   * True when the slice's figures come from the phases (they are its children). False when its own State is
   * done or dropped: a slice the epic has closed is not reopened by its plan. A parked or waiting slice takes its
   * phases' hours (their open work read as parked or waiting) and keeps its state.
   */
  used: boolean;
  /** Other plan phases the Covers text names after the first (taken as other names for the same work). */
  aliases: string[];
  /**
   * Where the plan number came from: the Covers text (`Plan 012 Phase 3`), or, when the Covers names bare
   * phases (`Phases 1-2`) and no plan, the one plan its track's heading names (`### Track H: … (Plan 012)`).
   */
  plan_from: 'covers' | 'track';
}

export interface MeterNode {
  /** Unique in the report: `track:A/S12`, `phase:8/U4`, `track:K/S128/plan:085/phase:8/U4`. */
  key: string;
  /** As the file writes it: `S12`, `U4`, `8.1`, a track's letter, a phase's number. */
  id: string;
  kind: MeterKind;
  title: string;
  /** The file it was read from, from the repository root (a linked phase comes from its plan). */
  file: string;
  line: number;
  size: MeterSize | null;
  /** The Size cell or `**Size:**` line as written. */
  size_text: string | null;
  /** A leaf's agent hours when whole: from its size, or lent by the slice that links it. Null when unsized. */
  hours: number | null;
  hours_from: 'size' | 'slice' | null;
  state: MeterState;
  /** Who a `waiting` item waits on. */
  waiting_on: string | null;
  /** The State cell or `**Status:**` line, whole. */
  state_text: string | null;
  state_from: 'cell' | 'status' | 'items' | 'children' | 'link' | 'none';
  /** 0-1: done 1, running its checklist's share or 0.5, else 0; a container's is its percent_done / 100. */
  fraction_done: number;
  /** A plan phase's `- [ ]` / `- [x]` items. */
  checklist: { done: number; total: number } | null;
  /** Ids this item depends on, in the same file (an epic: any track). */
  depends: string[];
  depends_text: string | null;
  link: MeterLink | null;
  /** The table row as written, by header; cells past the header are `+1`, `+2`. */
  cells: Record<string, string>;
  notes: string[];
  /** A container's longest chain, as its children's keys in order (first to last). */
  critical_path: string[];
  figures: MeterFigures;
  children: MeterNode[];
  /** An open claim on this item (`reinstall-brain claim`): the sessions working on it now. */
  live: MeterLive | null;
  /** Background jobs started `--for` this item (`reinstall-brain job start`); absent when none. */
  jobs?: Job[];
}

/** An item a session has claimed (progress.jsonl). */
export interface MeterLive {
  /** The earliest open claim, ISO time. */
  since: string;
  /** Minutes since then. */
  minutes: number;
  /** Subagents running now in the claiming sessions. */
  agents: number;
  sessions: number;
  /** Subagents running now, per claiming session. */
  agents_by_session: Record<string, number>;
  /** The latest state word a claiming session gave (`claim --state`), else running. */
  word: string;
}

/** A pointer to one item, for the report's lists. */
export interface MeterItemRef {
  key: string;
  id: string;
  title: string;
  file: string;
  line: number;
  /** What the list is about: the unread cell, why a link did not resolve, the unknown dependency. */
  text?: string;
}

export interface MeterReport {
  schema: 1;
  /** The ref as given (`epic:001`, `spoke/plan:012`). */
  ref: string;
  kind: 'epic' | 'plan';
  brain: string;
  /** Absolute path of the epic or plan file. */
  file: string;
  title: string;
  /**
   * Hours per size in use. `measured-default`: the built-in defaults, measured on finished items (provisional,
   * not this project's own); `settings`: meter.hours / meter.width / meter.session_overhead in the brain's settings.
   */
  hours_per_size: MeterHours & { calibrated: false; from: HoursFrom };
  figures: MeterFigures;
  /** The whole epic's or plan's longest chain of open work, first to last. */
  critical_path: (MeterItemRef & { session_hours_left: number })[];
  waiting: { who: string; items: MeterItemRef[] }[];
  parked: MeterItemRef[];
  unread: MeterItemRef[];
  unsized: MeterItemRef[];
  /** Slices that name a plan phase the meter could not link (with why). */
  unlinked: MeterItemRef[];
  /**
   * An epic's member plans' open phases that no slice names (the epic's `## Members` section): counted in the
   * figures, under a row per plan. One entry per phase; `text` is the plan (`Plan 084`).
   */
  unsliced: MeterItemRef[];
  /** Linked slices whose own State and their plan phases disagree (with both). */
  differs: MeterItemRef[];
  /** Claimed items (progress.jsonl), in tree order. */
  live: (MeterItemRef & MeterLive)[];
  /**
   * Background jobs of this brain with no item (`job start` without --for): the Jobs block at the end. Jobs
   * started for an item are on its node (`jobs`). Running, stalled and lost ones, and ones ended in the last hour.
   */
  jobs?: Job[];
  /** Dependency cycles, as ids; each was cut once to measure. */
  cycles: string[][];
  /** Depends entries that name no item (`text` is the entry) or words that name no id. */
  unknown_deps: MeterItemRef[];
  notes: string[];
  root: MeterNode;
}

// ---- hours per size (D4) ----

export interface MeterHours {
  S: number;
  M: number;
  L: number;
  /** Agents working one item at once: session hours = agent hours / width × session_overhead. */
  width: number;
  /**
   * Session hours per hour of agent work: the main session also works when no agent runs (reading, deciding,
   * briefing, checking), so a leaf's session hours are (agent hours / width) × this.
   */
  session_overhead: number;
  /** Who the owner's queue items (O<n> in Depends) wait on; also a `needs <owner>` State reads as waiting on them. */
  owner: string;
}

export type HoursFrom = 'measured-default' | 'settings';

/**
 * Measured on finished items' transcripts (median agent hours per size; about half of a session's active time
 * had no agent running, hence the overhead). Provisional: a project's own figures go in meter.hours.
 */
export const DEFAULT_HOURS: MeterHours = { S: 0.1, M: 0.7, L: 1, width: 1, owner: 'owner', session_overhead: 1.9 };
/** How many finished items the default hours were measured on (said beside them in the output). */
export const DEFAULT_HOURS_ITEMS = 41;

/** `meter:` in the brain's settings: `hours: {S, M, L}`, `width`, `session_overhead`, `owner`. Anything missing keeps its default. */
export function meterHours(brain: Brain): MeterHours & { from: HoursFrom } {
  const s = getSetting(readSettings(brain), 'meter') as Record<string, any> | undefined;
  const h = { ...DEFAULT_HOURS };
  let from: HoursFrom = 'measured-default';
  const num = (v: unknown) => (typeof v === 'number' && v > 0 ? v : typeof v === 'string' && Number(v) > 0 ? Number(v) : null);
  if (s && typeof s === 'object') {
    for (const k of ['S', 'M', 'L'] as const) {
      const v = num(s.hours?.[k]);
      if (v !== null) { h[k] = v; from = 'settings'; }
    }
    const w = num(s.width);
    if (w !== null) { h.width = w; from = 'settings'; }
    const o = num(s.session_overhead);
    if (o !== null) { h.session_overhead = o; from = 'settings'; }
    if (typeof s.owner === 'string' && s.owner.trim()) h.owner = s.owner.trim().toLowerCase();
  }
  return { ...h, from };
}

// ---- tables ----

/** One markdown table row's cells. A `|` inside backticks or escaped `\|` stays in its cell. */
export function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const naive = () => s.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim());
  const cells: string[] = [];
  let cur = '';
  let tick = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue; }
    if (c === '`') tick = !tick;
    if (c === '|' && !tick) { cells.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  if (tick) return naive(); // an unmatched backtick: don't let it swallow the row
  cells.push(cur.trim());
  return cells;
}

export interface TableRow { line: number; cells: string[] }
export interface Table { line: number; header: string[]; rows: TableRow[] }

/** Every markdown table in lines [from, to) (1-based line numbers in the result). */
export function readTables(lines: string[], from = 0, to = lines.length, fenced = fenceMask(lines)): Table[] {
  const out: Table[] = [];
  for (let i = from; i < to - 1; i++) {
    if (fenced[i] || !/^\s*\|/.test(lines[i]) || !/^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) continue;
    const t: Table = { line: i + 1, header: splitRow(lines[i]), rows: [] };
    let j = i + 2;
    for (; j < to && !fenced[j] && /^\s*\|/.test(lines[j]); j++) t.rows.push({ line: j + 1, cells: splitRow(lines[j]) });
    out.push(t);
    i = j - 1;
  }
  return out;
}

type Col = 'id' | 'covers' | 'size' | 'depends' | 'state' | 'task';
const COLS: [Col, RegExp][] = [
  ['id', /^(slice|unit)s?$/i],
  ['covers', /^(covers?|what|title)$/i],
  ['size', /^size$/i],
  ['depends', /^depends(\s+on)?$/i],
  ['state', /^(state|status)$/i],
  ['task', /^tasks?$/i],
];

/** A table's columns by role; null when it is not an item table (an id column named Slice or Unit, plus Size or State). */
export function itemColumns(header: string[]): Partial<Record<Col, number>> | null {
  const cols: Partial<Record<Col, number>> = {};
  header.forEach((h, i) => {
    const name = h.replace(/[*_`]/g, '').trim();
    for (const [c, re] of COLS) if (cols[c] === undefined && re.test(name)) cols[c] = i;
  });
  if (cols.id === undefined || (cols.size === undefined && cols.state === undefined)) return null;
  return cols;
}

// ---- state words (D3) ----

const STATE_WORDS: [Exclude<MeterState, 'waiting' | 'unread'>, RegExp][] = [
  ['done', /^(done|on main|deployed|released|shipped|merged|passed|complete|completed|closed|finished|live)\b/],
  ['running', /^(running|in review|in fixes|in progress|under review|started|building)\b/],
  ['dropped', /^(dropped|moved to|superseded|cancell?ed|won'?t do|not needed)\b/],
  ['parked', /^parked\b/],
  ['blocked', /^blocked\b/],
  ['open', /^(open|not started|to ?do|ready|planned)\b/],
];

/** After `needs` / `waiting on`: a step the work is going through, not a person. The item is in flight: running. */
const PROCESS_WHO = /^(reviews?|ci|checks?|tests?|merge|deploy|build|qa)$/i;

/**
 * A State cell (or a `**Status:**` line) read by its leading words: struck-through text (`~~…~~`), leading
 * marks and emoji (`✅ done`) and a leading date are skipped. `needs <Name>'s word` and `waits on <Name>` are
 * waiting on that name when it is a person-like word (a capitalised name: `Sam`, not `CI`) or `owner` (the
 * configured owner, `meter.owner`). `needs review`, `waiting on CI` and the like are running: the work is in
 * a review or a check, not waiting on someone's word. Anything else is unread.
 */
export function readState(text: string | null | undefined, owner = DEFAULT_HOURS.owner): { state: MeterState; who: string | null } {
  const lead = /^[^\p{L}\p{N}]+/u;
  const raw = (text ?? '').replace(/~~[^~]*~~/g, ' ').replace(lead, '').replace(/^\d{4}-\d{2}-\d{2}\b[\s:,—–-]*/, '').replace(lead, '');
  if (!raw) return { state: 'unread', who: null };
  const wait = /^(?:needs|waits (?:on|for)|waiting (?:on|for))\s+(?:the\s+)?([\p{L}][\w-]*)(?:'s\b|\b)/iu.exec(raw);
  if (wait) {
    const who = wait[1];
    if (PROCESS_WHO.test(who)) return { state: 'running', who: null };
    if (who.toLowerCase() === owner.toLowerCase()) return { state: 'waiting', who: owner.toLowerCase() };
    if (/^\p{Lu}\p{Ll}/u.test(who)) return { state: 'waiting', who: who.toLowerCase() };
  }
  const lower = raw.toLowerCase();
  for (const [state, re] of STATE_WORDS) if (re.test(lower)) return { state, who: null };
  return { state: 'unread', who: null };
}

/** A Size cell or `**Size:**` value: S, M or L at its start; anything else is no size. */
export function readSize(text: string | null | undefined): MeterSize | null {
  const m = /^[\s*_`]*(S|M|L)\b/i.exec(text ?? '');
  return m ? (m[1].toUpperCase() as MeterSize) : null;
}

// ---- dependencies ----

export interface ParsedDepends {
  ids: string[];
  /** The owner's queue items (O<n>) named. */
  owner: string[];
  /** Plan phases named ("Plan 012 Phase 3 done"). */
  plans: { plan: string; phase: string }[];
  /** Ids that look like this file's ids but name no item. */
  missing: string[];
  /** Parts that name nothing the meter can follow. */
  words: string[];
}

const ID_TOKEN = /\b([A-Z]{1,3}\d+[a-z]?|\d+\.\d+[a-z]?)\b/g;
const PLAN_PHASE = /\bPlan\s+(\d{1,4}[a-z]?)\s+Phases?\s+(\d+[a-z]?\b(?:\s*(?:[-–]|to|and|,|&)\s*\d+[a-z]?\b)*)/gi;

/** The shape of an id (`S`, `U`, or `.` for dotted ids like 8.1), to tell an unknown id from a word. */
export function idShape(id: string): string {
  return /^\d+\.\d+/.test(id) ? '.' : (/^[A-Z]+/.exec(id)?.[0] ?? '');
}

/** Split on `sep` where it is not inside parentheses. */
function splitOutside(text: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const c of text) {
    if (c === '(') depth++;
    if (c === ')') depth = Math.max(0, depth - 1);
    if (c === sep && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  out.push(cur.trim());
  return out.filter(Boolean);
}

/** Every number a phase list names: `1-2` -> 1, 2; `3, 6 and 7` -> 3, 6, 7. */
function phaseList(text: string): string[] {
  const out: string[] = [];
  for (const part of text.split(/\s*(?:,|and|&)\s*/)) {
    const r = /^(\d+)\s*(?:[-–]|to)\s*(\d+)$/.exec(part.trim());
    if (r && Number(r[2]) >= Number(r[1]) && Number(r[2]) - Number(r[1]) < 50) for (let n = Number(r[1]); n <= Number(r[2]); n++) out.push(String(n));
    else if (/^\d+[a-z]?$/.test(part.trim())) out.push(part.trim().toLowerCase());
  }
  return out;
}

/**
 * A Depends cell: `none`, `—`, ids (`S3`, `S3's interfaces`, `U1-U4`, `8.1`), the owner's queue (`O2`), plan
 * phases. `known` holds every id in the file; tokens shaped like them but unknown are `missing`.
 */
export function parseDepends(text: string | null | undefined, known: Set<string>): ParsedDepends {
  const out: ParsedDepends = { ids: [], owner: [], plans: [], missing: [], words: [] };
  const shapes = new Set([...known].map(idShape));
  const add = (id: string) => { if (!out.ids.includes(id)) out.ids.push(id); };
  const t = (text ?? '').trim();
  if (!t || /^[\s—–\-]*$/.test(t)) return out;
  for (const part0 of splitOutside(t, ';')) {
    let part = part0;
    let named = false;
    for (const m of part.matchAll(PLAN_PHASE)) {
      for (const ph of phaseList(m[2])) out.plans.push({ plan: m[1], phase: ph });
      named = true;
    }
    part = part.replace(PLAN_PHASE, ' ');
    // O<n> only as a token of its own (O2, O14): not the O of I/O.
    for (const m of part.matchAll(/(?<![\w'/])O(\d+)(?![\w'/])/g)) { out.owner.push(`O${m[1]}`); named = true; }
    // Ranges first: S70-S75, U1-U4, U1-4.
    part = part.replace(/\b([A-Z]{1,3})(\d+)\s*[-–]\s*(?:\1)?(\d+)\b/g, (all, p: string, a: string, b: string) => {
      if (!shapes.has(p)) return all;
      const lo = Number(a), hi = Number(b);
      const hits = [...known].filter((k) => { const m = /^([A-Z]+)(\d+)/.exec(k); return !!m && m[1] === p && Number(m[2]) >= lo && Number(m[2]) <= hi; });
      if (hits.length) hits.forEach(add); else out.missing.push(all);
      named = true;
      return ' ';
    });
    for (const m of part.matchAll(ID_TOKEN)) {
      const id = m[1];
      if (!shapes.has(idShape(id))) continue;
      if (known.has(id)) add(id); else if (!out.missing.includes(id)) out.missing.push(id);
      named = true;
    }
    const bare = part.replace(/\([^)]*\)/g, '').trim().toLowerCase();
    if (!named && bare && !/\b(none|nothing)\b|^n\/?a\b|^[—–-]+$/.test(bare)) out.words.push(part0.trim());
  }
  return out;
}

// ---- links (D2) ----

const BARE_PHASE = /\bPhases?\s+(\d+[a-z]?\b(?:\s*(?:[-–]|to|and|,|&)\s*\d+[a-z]?\b)*)/i;
const PLANS_NAMED = /\bPlans?\s+(\d{1,4}[a-z]?\b(?:\s*(?:,|and|&)\s*\d{1,4}[a-z]?\b)*)/gi;

/** Every plan number a text names (`Plan 083`, `Plans 058, 067 and 070`), normalised, each once. */
export function plansNamed(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(PLANS_NAMED)) for (const n of m[1].split(/\s*(?:,|and|&)\s*/)) if (n.trim() && !out.includes(normPlan(n))) out.push(normPlan(n));
  return out;
}

/**
 * The first `Plan NNN Phase N` a Covers text names, with any later ones as aliases. Part of a phase (`Phase 8
 * item 0`, `Phase 10.2`) is not a link. With no `Plan NNN Phase N` in it, bare phases (`Phases 1-2: …`) name
 * phases of `context`, the plan the slice's track heading names, unless the text names a plan itself: one plan
 * named takes the place of the track's, several leave the bare phases unlinked.
 */
export function findLink(text: string, context: string | null = null): { plan: string; phases: string[]; text: string; part: boolean; aliases: string[]; from: 'covers' | 'track' } | null {
  const ms = [...text.matchAll(PLAN_PHASE)];
  const tail = (m: RegExpExecArray | RegExpMatchArray) => {
    const after = text.slice(m.index! + m[0].length);
    const sub = /^\.\d[\w.]*(?:\s*[-–]\s*[\d.]+\w*)?/.exec(after)?.[0];
    // `Phase 8 item 0`, `Phase 6, unit U9`, `Phase 4 fixes, units U1 and U2`: part of the phase.
    const item = /^(?:\s+[a-z]+)?,?\s+(?:items?|units?|steps?)\s+[\w.]+/i.exec(after)?.[0];
    return { text: m[0] + (sub ?? item ?? ''), part: !!(sub || item) };
  };
  if (ms.length) {
    const m = ms[0];
    return { plan: m[1], phases: phaseList(m[2]), ...tail(m), aliases: ms.slice(1).map((x) => x[0]), from: 'covers' };
  }
  const named = plansNamed(text);
  const plan = named.length === 1 ? named[0] : named.length ? null : context;
  if (!plan) return null;
  const b = BARE_PHASE.exec(text);
  if (!b) return null;
  return { plan, phases: phaseList(b[1]), ...tail(b), aliases: [], from: named.length ? 'covers' : 'track' };
}

// ---- reading files into a tree ----

interface Ctx {
  hours: MeterHours;
  /** Claimed items, by absolute file. */
  live: LiveItem[];
  /** Repository root of the brain being read. */
  root: string;
  /** Plan files by number, read on demand. */
  plans: Map<string, { file: string; tree: MeterNode } | null>;
  notes: string[];
}

function blankFigures(): MeterFigures {
  return {
    agent_hours_total: 0, agent_hours_done: 0, agent_hours_left: 0, agent_hours_parked: 0, agent_hours_waiting: 0, percent_done: null, session_hours_left: 0,
    counts: { items: 0, done: 0, running: 0, open: 0, blocked: 0, waiting: 0, parked: 0, dropped: 0, unread: 0, unsized: 0 },
    waiting_on: {},
  };
}

function node(p: Partial<MeterNode> & Pick<MeterNode, 'key' | 'id' | 'kind' | 'title' | 'file' | 'line'>): MeterNode {
  return {
    size: null, size_text: null, hours: null, hours_from: null, state: 'unread', waiting_on: null, state_text: null,
    state_from: 'none', fraction_done: 0, checklist: null, depends: [], depends_text: null, link: null, cells: {},
    notes: [], critical_path: [], figures: blankFigures(), children: [], live: null, ...p,
  };
}

function headingLevel(line: string): number {
  return /^(#{1,6})\s/.exec(line)?.[1].length ?? 0;
}

/** Where a heading's section ends: the next heading at its level or above, outside code fences (0-based index, exclusive). */
function sectionEnd(lines: string[], start: number, level: number, fenced = fenceMask(lines)): number {
  for (let i = start + 1; i < lines.length; i++) {
    if (fenced[i]) continue;
    const l = headingLevel(lines[i]);
    if (l && l <= level) return i;
  }
  return lines.length;
}

/** Item rows from the tables in [from, to): one node each, with depends left as text for later. */
function rowsToItems(lines: string[], from: number, to: number, file: string, kind: 'slice' | 'unit', keyPrefix: string, hours: MeterHours, fenced = fenceMask(lines)): { items: MeterNode[]; deps: Map<MeterNode, string> } {
  const items: MeterNode[] = [];
  const deps = new Map<MeterNode, string>();
  for (const t of readTables(lines, from, to, fenced)) {
    const cols = itemColumns(t.header);
    if (!cols) continue;
    for (const r of t.rows) {
      const id = (r.cells[cols.id!] ?? '').replace(/[*_`]/g, '').trim();
      if (!id) continue;
      const cells: Record<string, string> = {};
      t.header.forEach((h, i) => { if (r.cells[i] !== undefined) cells[h] = r.cells[i]; });
      r.cells.slice(t.header.length).forEach((c, i) => { cells[`+${i + 1}`] = c; });
      const notes: string[] = [];
      const get = (c: Col) => (cols[c] !== undefined ? r.cells[cols[c]!] : undefined);
      let stateText = get('state');
      let sizeText = get('size');
      let depText = get('depends');
      if (r.cells.length < t.header.length) {
        // A short row: its last cell is taken for the State when State is the last column; the cells between are unknown.
        notes.push(`the row has ${r.cells.length} cells, its header ${t.header.length}`);
        if (cols.state === t.header.length - 1) {
          stateText = r.cells[r.cells.length - 1];
          const known = r.cells.length - 1;
          if (cols.size !== undefined && cols.size >= known) sizeText = undefined;
          if (cols.depends !== undefined && cols.depends >= known) depText = undefined;
        }
      }
      if (r.cells.length > t.header.length) notes.push(`${r.cells.length - t.header.length} cell(s) past the header, kept as +1…`);
      const size = readSize(sizeText);
      const st = readState(stateText, hours.owner);
      const n = node({
        key: `${keyPrefix}${id}`, id, kind, title: (get('covers') ?? id).trim(), file, line: r.line,
        size, size_text: sizeText?.trim() || null, hours: size ? hours[size] : null, hours_from: size ? 'size' : null,
        state: st.state, waiting_on: st.who, state_text: stateText?.trim() ?? null, state_from: stateText ? 'cell' : 'none',
        depends_text: depText?.trim() || null, cells, notes,
      });
      if (sizeText && !size && !/^[\s—–\-]*$/.test(sizeText)) n.notes.push(`size "${sizeText.trim()}" is not S, M or L`);
      items.push(n);
      deps.set(n, depText ?? '');
    }
  }
  return { items, deps };
}

/** A plan number as one key: `12`, `012` and `0012` are the same plan (a letter suffix is kept, lower case). */
export function normPlan(num: string): string {
  const m = /^0*(\d+)([a-z]?)$/i.exec(num.trim());
  return m ? `${m[1].padStart(3, '0')}${m[2].toLowerCase()}` : num.trim().toLowerCase();
}

type PlanDeps = Map<MeterNode, { plan: string; phase: string }[]>;

/**
 * Resolve each item's Depends among `all` (ids unique in the file); the owner's queue makes an open item wait.
 * Plan phases named in Depends are returned, for resolvePlanDepends once the slices are linked.
 */
function resolveDepends(deps: Map<MeterNode, string>, all: MeterNode[], hours: MeterHours): PlanDeps {
  const known = new Set(all.map((n) => n.id));
  const plans: PlanDeps = new Map();
  for (const [n, text] of deps) {
    const d = parseDepends(text, known);
    n.depends = d.ids.filter((x) => x !== n.id);
    if (d.plans.length) plans.set(n, d.plans);
    if (d.owner.length && (n.state === 'open' || n.state === 'blocked')) {
      n.state = 'waiting';
      n.waiting_on = hours.owner;
      n.notes.push(`waits on the owner's queue (${d.owner.join(', ')})`);
    }
    for (const m of d.missing) n.notes.push(`depends on ${m}, which no row names`);
    for (const w of d.words) n.notes.push(`depends on "${w}"`);
    (n as MeterNode & { _unknown?: string[] })._unknown = [...d.missing, ...d.words];
  }
  return plans;
}

/** `Plan N Phase M` in Depends: the slice linked to that phase (plan numbers normalised), else an unknown dependency. */
function resolvePlanDepends(plans: PlanDeps, linked?: Map<string, MeterNode>): void {
  for (const [n, refs] of plans) {
    const unknown = ((n as MeterNode & { _unknown?: string[] })._unknown ??= []);
    for (const p of refs) {
      const via = linked?.get(`${normPlan(p.plan)}#${p.phase.toLowerCase()}`);
      if (via) { if (via !== n && !n.depends.includes(via.id)) n.depends.push(via.id); continue; }
      n.notes.push(`depends on "Plan ${p.plan} Phase ${p.phase}"`);
      unknown.push(`Plan ${p.plan} Phase ${p.phase}`);
    }
  }
}

/** A plan file as a tree: phases (reusing readPlan), each with its unit table, `**Size:**` and `**Status:**` lines. */
export function readPlanTree(text: string, file: string, hours: MeterHours, keyPrefix = ''): MeterNode {
  const doc = readPlan(text);
  const lines = text.split(/\r?\n/);
  const fenced = fenceMask(lines);
  const root = node({ key: `${keyPrefix}plan`, id: planHandle(file, null), kind: 'plan', title: doc.title || path.basename(file, '.md'), file, line: 1 });
  doc.phases.forEach((ph, i) => {
    const start = ph.line - 1;
    const level = headingLevel(lines[start]);
    const nextPhase = doc.phases[i + 1] ? doc.phases[i + 1].line - 1 : lines.length;
    const end = Math.min(sectionEnd(lines, start, level, fenced), nextPhase);
    const key = `${keyPrefix}phase:${ph.num}`;
    const n = node({ key, id: ph.num, kind: 'phase', title: ph.title, file, line: ph.line });
    let status: string | null = null;
    let sizeText: string | null = null;
    for (let j = start + 1; j < end; j++) {
      if (fenced[j]) continue;
      const s = /^\s*\*\*Status:?\*\*:?\s*(.*)$/i.exec(lines[j]);
      if (s && status === null) status = s[1].trim();
      const z = /^\s*\*\*Size:?\*\*:?\s*(.*)$/i.exec(lines[j]);
      if (z && sizeText === null) sizeText = z[1].trim();
    }
    const ticked = ph.items.filter((x) => x.done).length;
    n.checklist = ph.items.length ? { done: ticked, total: ph.items.length } : null;
    n.state_text = status;
    n.size_text = sizeText;
    const { items, deps } = rowsToItems(lines, start + 1, end, file, 'unit', `${key}/`, hours, fenced);
    if (items.length) {
      resolvePlanDepends(resolveDepends(deps, items, hours));
      n.children = items;
      n.state_from = 'children';
      if (ph.items.some((x) => !x.done)) n.notes.push(`${ph.items.filter((x) => !x.done).length} open checklist item(s) beside the unit table, not counted: the units are the phase's work`);
      if (sizeText) n.notes.push(`its **Size:** line is not used: the units are sized`);
    } else {
      n.size = readSize(sizeText);
      n.hours = n.size ? hours[n.size] : null;
      n.hours_from = n.size ? 'size' : null;
      const st = status !== null ? readState(status, hours.owner) : { state: 'unread' as MeterState, who: null };
      if (status !== null && st.state !== 'unread') {
        n.state = st.state; n.waiting_on = st.who; n.state_from = 'status';
      } else if (ph.items.length) {
        n.state = ticked === ph.items.length ? 'done' : ticked > 0 ? 'running' : 'open';
        n.state_from = 'items';
        if (status !== null) n.notes.push('its Status line is unread; its state comes from its checklist');
      } else if (status === null) {
        n.state = ph.done ? 'done' : 'open';
        n.state_from = 'none';
      } else {
        n.state = 'unread'; n.state_from = 'status';
      }
    }
    root.children.push(n);
  });
  if (!doc.phases.length) root.notes.push('no `## Phase N` headings: nothing to measure');
  return root;
}

/** What an epic file says beside its slices: the plans each track's heading names, and its member plans. */
export interface EpicPlans {
  /** Per track node, the plan numbers its heading names (normalised). */
  tracks: Map<MeterNode, string[]>;
  /** Plan files the `## Members` section links to, from the repository root, in file order, with their line. */
  members: { file: string; line: number }[];
}

/**
 * The plan files a `## Members` section's bullets link to (`- [Plan 084](../plans/084_….md) · …`, `Plans
 * [058](…), [067](…)`), resolved from the epic's folder. Links to anything other than a plan file are skipped.
 */
export function epicMembers(lines: string[], file: string, fenced = fenceMask(lines)): { file: string; line: number }[] {
  const out: { file: string; line: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (fenced[i]) continue;
    const h = /^(#{2,4})\s+Members\b/i.exec(lines[i]);
    if (!h) continue;
    const end = sectionEnd(lines, i, h[1].length, fenced);
    for (let j = i + 1; j < end; j++) {
      if (fenced[j] || !/^\s*[-*+]\s/.test(lines[j])) continue;
      for (const m of lines[j].matchAll(/\[[^\]]*\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)/g)) {
        const href = decodeURI(m[1].split('#')[0]);
        if (!href.endsWith('.md') || /^[a-z]+:/i.test(href)) continue;
        const rel = path.posix.normalize(path.posix.join(path.posix.dirname(file), href));
        if (!/(^|\/)plans\//.test(rel) || out.some((x) => x.file === rel)) continue;
        out.push({ file: rel, line: j + 1 });
      }
    }
  }
  return out;
}

/** An epic file as a tree: tracks (`### Track X: …` headings), each with its slice table. */
export function readEpicTree(text: string, file: string, hours: MeterHours): { root: MeterNode; deps: Map<MeterNode, string>; plans: EpicPlans } {
  const { data, body } = parseFrontmatter(text);
  const offset = text.split(/\r?\n/).length - body.split(/\r?\n/).length;
  const lines = text.split(/\r?\n/);
  const fenced = fenceMask(lines);
  const title = /^#\s+(.*)$/m.exec(body)?.[1]?.trim() ?? String(data.title ?? path.basename(file, '.md'));
  const root = node({ key: 'epic', id: String((data.meta as any)?.epic_id ?? data.id ?? path.basename(file).slice(0, 3)), kind: 'epic', title, file, line: 1 });
  const deps = new Map<MeterNode, string>();
  const tracks: { start: number; end: number; n: MeterNode }[] = [];
  for (let i = offset; i < lines.length; i++) {
    if (fenced[i]) continue;
    const h = /^(#{2,4})\s+Track\s+([A-Za-z0-9]+)\b[\s:.—–-]*(.*)$/.exec(lines[i]);
    if (!h) continue;
    const id = h[2];
    tracks.push({ start: i, end: sectionEnd(lines, i, h[1].length, fenced), n: node({ key: `track:${id}`, id, kind: 'track', title: h[3].trim(), file, line: i + 1, state_from: 'children' }) });
  }
  const loose = node({ key: 'track:-', id: '-', kind: 'track', title: 'slices outside any track', file, line: 1, state_from: 'children' });
  const inTrack = (line: number) => tracks.some((t) => line - 1 >= t.start && line - 1 < t.end);
  for (const t of tracks) {
    const r = rowsToItems(lines, t.start + 1, t.end, file, 'slice', `${t.n.key}/`, hours, fenced);
    t.n.children = r.items;
    for (const [k, v] of r.deps) deps.set(k, v);
  }
  const rest = rowsToItems(lines, offset, lines.length, file, 'slice', 'track:-/', hours, fenced);
  for (const it of rest.items) if (!inTrack(it.line)) { loose.children.push(it); deps.set(it, rest.deps.get(it) ?? ''); }
  root.children = tracks.map((t) => t.n);
  if (loose.children.length) root.children.push(loose);
  if (!tracks.length) root.notes.push('no `### Track X` headings');
  const plans: EpicPlans = { tracks: new Map(tracks.map((t) => [t.n, plansNamed(t.n.title)])), members: epicMembers(lines, file, fenced) };
  return { root, deps, plans };
}

// ---- figures ----

/** States in the figures. Parked and waiting are work set aside or waiting on someone, not dropped (D9, D10): they count, and are told apart in agent_hours_parked and agent_hours_waiting. */
const COUNTED: MeterState[] = ['done', 'running', 'open', 'blocked', 'parked', 'waiting'];

/** A claimed leaf with nothing inside it (no checklist, no units): time since its claim over its hours, at most 95% (D7). */
export const LIVE_CAP = 0.95;
function liveFraction(n: MeterNode): number | null {
  if (!n.live || n.hours === null || n.hours <= 0) return null;
  return Math.min(LIVE_CAP, n.live.minutes / 60 / n.hours);
}
const round = (x: number) => Math.round(x * 100) / 100;

function leafFigures(n: MeterNode, hours: MeterHours): void {
  const f = blankFigures();
  f.counts.items = 1;
  f.counts[n.state] += 1;
  if (n.state === 'waiting') f.waiting_on[n.waiting_on ?? 'someone'] = 1;
  const ticked = n.checklist && n.checklist.total ? n.checklist.done / n.checklist.total : null;
  // A parked or waiting item is measured like open work, its ticked items credited.
  n.fraction_done = n.state === 'done' ? 1 : n.state === 'running' ? (ticked ?? liveFraction(n) ?? 0.5) : n.state === 'parked' || n.state === 'waiting' ? (ticked ?? 0) : 0;
  if (COUNTED.includes(n.state)) {
    if (n.hours === null) f.counts.unsized = 1;
    else {
      f.agent_hours_total = n.hours;
      f.agent_hours_done = n.hours * n.fraction_done;
      f.agent_hours_left = n.hours - f.agent_hours_done;
      f.session_hours_left = (f.agent_hours_left / hours.width) * hours.session_overhead;
      if (n.state === 'parked') f.agent_hours_parked = f.agent_hours_left;
      if (n.state === 'waiting') f.agent_hours_waiting = f.agent_hours_left;
    }
  }
  f.percent_done = f.agent_hours_total > 0 ? (f.agent_hours_done / f.agent_hours_total) * 100 : null;
  n.figures = f;
}

/** Sum the children's figures into `n` (session hours are set by the caller). */
function sumFigures(n: MeterNode): void {
  const f = blankFigures();
  for (const c of n.children) {
    f.agent_hours_total += c.figures.agent_hours_total;
    f.agent_hours_done += c.figures.agent_hours_done;
    f.agent_hours_left += c.figures.agent_hours_left;
    f.agent_hours_parked += c.figures.agent_hours_parked;
    f.agent_hours_waiting += c.figures.agent_hours_waiting;
    for (const k of Object.keys(f.counts) as (keyof MeterCounts)[]) f.counts[k] += c.figures.counts[k];
    for (const [w, x] of Object.entries(c.figures.waiting_on)) f.waiting_on[w] = (f.waiting_on[w] ?? 0) + x;
  }
  f.percent_done = f.agent_hours_total > 0 ? (f.agent_hours_done / f.agent_hours_total) * 100 : null;
  n.figures = f;
  n.fraction_done = f.percent_done === null ? 0 : f.percent_done / 100;
  const c = f.counts;
  const live = c.done + c.running + c.open + c.blocked;
  // Done items beside parked or waiting ones are not a done container: that work is still to do.
  n.state = live && c.done === live && !c.parked && !c.waiting ? 'done' : c.running || (c.done && live > c.done) ? 'running' : c.blocked && !c.open ? 'blocked' : c.open || c.blocked ? 'open' : c.waiting ? 'waiting' : c.parked ? 'parked' : c.dropped && c.dropped === c.items ? 'dropped' : c.unread ? 'unread' : 'open';
  if (n.state === 'waiting') n.waiting_on = Object.keys(f.waiting_on)[0] ?? null;
}

/**
 * The longest chain through Depends among `nodes`, weighted by session hours left. Deps outside `nodes`
 * are not followed. A cycle is cut where it closes and reported.
 */
export function longestChain(nodes: MeterNode[], cycles: string[][]): { hours: number; path: MeterNode[] } {
  // A done or dropped item holds nothing up: the chain stops there, whatever it depended on.
  const closed = (n: MeterNode) => n.state === 'done' || n.state === 'dropped';
  const byId = new Map<string, MeterNode>();
  for (const n of nodes) if (!byId.has(n.id)) byId.set(n.id, n);
  const memo = new Map<MeterNode, { hours: number; path: MeterNode[] }>();
  const stack: MeterNode[] = [];
  const seen = new Set<string>(cycles.map((c) => c.slice(0, -1).sort().join(',')));
  const visit = (n: MeterNode): { hours: number; path: MeterNode[] } => {
    const m = memo.get(n);
    if (m) return m;
    if (closed(n)) {
      const none = { hours: 0, path: [] as MeterNode[] };
      memo.set(n, none);
      return none;
    }
    stack.push(n);
    let best = { hours: 0, path: [] as MeterNode[] };
    for (const id of n.depends) {
      const d = byId.get(id);
      if (!d) continue;
      const at = stack.indexOf(d);
      if (at >= 0) {
        const cyc = stack.slice(at).map((x) => x.id);
        const sig = [...cyc].sort().join(',');
        if (!seen.has(sig)) { seen.add(sig); cycles.push([...cyc, d.id]); }
        continue;
      }
      const r = visit(d);
      if (r.hours > best.hours) best = r;
    }
    stack.pop();
    const res = { hours: best.hours + n.figures.session_hours_left, path: [...best.path, n] };
    memo.set(n, res);
    return res;
  };
  let top = { hours: 0, path: [] as MeterNode[] };
  for (const n of nodes) {
    const r = visit(n);
    if (r.hours > top.hours) top = r;
  }
  return { hours: top.hours, path: top.path.filter((x) => x.figures.session_hours_left > 0) };
}

/** One phase: a leaf, or its units chained through their Depends. */
function measurePhase(ph: MeterNode, hours: MeterHours, cycles: string[][]): void {
  if (!ph.children.length) return leafFigures(ph, hours);
  for (const u of ph.children) leafFigures(u, hours);
  sumFigures(ph);
  const ch = longestChain(ph.children, cycles);
  ph.figures.session_hours_left = ch.hours;
  ph.critical_path = ch.path.map((x) => x.key);
}

/** Figures for a plan tree: units chain inside their phase through their Depends; the phases run in order (the build order), so the plan's session hours are the open phases' summed. */
export function measurePlan(root: MeterNode, hours: MeterHours, cycles: string[][]): void {
  for (const ph of root.children) measurePhase(ph, hours, cycles);
  sumFigures(root);
  const open = root.children.filter((ph) => ph.figures.session_hours_left > 0);
  root.figures.session_hours_left = open.reduce((a, ph) => a + ph.figures.session_hours_left, 0);
  root.critical_path = open.map((ph) => ph.key);
}

function cloneTree(n: MeterNode, prefix: string): MeterNode {
  return { ...n, key: `${prefix}${n.key}`, notes: [...n.notes], depends: [...n.depends], cells: { ...n.cells }, figures: blankFigures(), critical_path: [], children: n.children.map((c) => cloneTree(c, prefix)) };
}

/** A plan in the same brain by its number, read once. */
function planByNumber(ctx: Ctx, num: string): { file: string; tree: MeterNode } | null {
  const want = normPlan(num);
  if (ctx.plans.has(want)) return ctx.plans.get(want)!;
  const files = planFiles(ctx.root).filter((p) => planHandle(p, null) === want);
  // A plan directory holds its plan as NNN_…/NNN_….md; prefer the shallowest file.
  files.sort((a, b) => a.split('/').length - b.split('/').length);
  const file = files[0];
  const got = file ? { file, tree: readPlanTree(readFileSync(path.join(ctx.root, file), 'utf8'), file, ctx.hours) } : null;
  if (got) applyLive(got.tree, 'plan', path.resolve(ctx.root, file!), ctx.live);
  if (files.length > 1) ctx.notes.push(`Plan ${want}: ${files.length} plan files carry that number; read ${file}`);
  ctx.plans.set(want, got);
  return got;
}

/** Own states a link does not override. A parked or waiting slice takes its phases' hours and keeps its state (D9, D10). */
const KEEP_OWN: MeterState[] = ['done', 'dropped'];

/** A parked or waiting slice's linked phases: their open work (open, running, blocked leaves) reads as the slice's state; done stays done. */
function setAsideTree(n: MeterNode, by: string, state: 'parked' | 'waiting', who: string | null): void {
  if (n.children.length) { for (const c of n.children) setAsideTree(c, by, state, who); return; }
  if (n.state !== 'open' && n.state !== 'running' && n.state !== 'blocked') return;
  n.notes.push(`read as ${state}: ${by} is ${state} (its own State reads ${n.state})`);
  n.state = state;
  n.waiting_on = state === 'waiting' ? who : null;
}

/**
 * Link each slice that names a plan phase; the slice's figures then come from that phase (D2). Slices are
 * taken in file order and a phase is linked once: a later slice naming a phase already linked keeps its own
 * figures and state, and is listed as unlinked. Bare phases (`Phases 1-2`) are the phases of the one plan the
 * slice's track heading names (`context`). Returns the linking slice per `NNN#phase`, and every `NNN#phase`
 * any slice names (linked or not, aliases and parts of a phase included).
 */
function linkSlices(slices: MeterNode[], ctx: Ctx, cycles: string[][], unlinked: MeterItemRef[], differs: MeterItemRef[], context: Map<MeterNode, string | null> = new Map()): { byPhase: Map<string, MeterNode>; named: Set<string> } {
  const byPhase = new Map<string, MeterNode>();
  const named = new Set<string>();
  for (const s of [...slices].sort((a, b) => a.line - b.line)) {
    const l = findLink(s.title, context.get(s) ?? null);
    if (!l) continue;
    for (const p of l.phases) named.add(`${normPlan(l.plan)}#${p.toLowerCase()}`);
    for (const a of l.aliases) for (const m of a.matchAll(PLAN_PHASE)) for (const p of phaseList(m[2])) named.add(`${normPlan(m[1])}#${p.toLowerCase()}`);
    const ref = (text: string): MeterItemRef => ({ key: s.key, id: s.id, title: s.title, file: s.file, line: s.line, text });
    if (l.part) {
      s.notes.push(`names part of a plan phase ("${l.text}"): keeps its own figures`);
      unlinked.push(ref(`names part of a phase: ${l.text}`));
      continue;
    }
    const plan = planByNumber(ctx, l.plan);
    const link: MeterLink = { text: l.text, plan: l.plan, phases: l.phases, file: plan?.file ?? null, resolved: false, used: false, aliases: l.aliases, plan_from: l.from };
    s.link = link;
    if (l.from === 'track') s.notes.push(`names bare phases (${l.text}): read as Plan ${l.plan}'s, the plan its track names`);
    if (!plan) {
      s.notes.push(`no Plan ${l.plan} in this brain: keeps its own figures`);
      unlinked.push(ref(`no Plan ${l.plan} in this brain`));
      continue;
    }
    const phases = l.phases.map((p) => plan.tree.children.find((ph) => ph.id === p));
    const missing = l.phases.filter((_, i) => !phases[i]);
    if (missing.length) {
      s.notes.push(`Plan ${l.plan} has no Phase ${missing.join(', ')}: keeps its own figures`);
      unlinked.push(ref(`Plan ${l.plan} has no Phase ${missing.join(', ')}`));
      continue;
    }
    const key = (p: string) => `${normPlan(l.plan)}#${p}`;
    const taken = l.phases.filter((p) => byPhase.has(key(p)));
    if (taken.length) {
      const by = taken.map((p) => `Plan ${l.plan} Phase ${p} already linked by ${byPhase.get(key(p))!.id}`).join('; ');
      s.notes.push(`${by}: keeps its own figures and state`);
      unlinked.push(ref(by));
      continue;
    }
    link.resolved = true;
    for (const p of l.phases) byPhase.set(key(p), s);
    const linked = (phases as MeterNode[]).map((ph) => cloneTree(ph, `${s.key}/plan:${l.plan}/`));
    // An open slice whose linked phases all read done is not done: plans get renumbered, so the
    // link more likely points at other work. Its own State stands, as a closed one's does.
    const openOnDone = s.state === 'open' && linked.every((ph) => (measurePhase(ph, ctx.hours, cycles), ph.state === 'done'));
    if (KEEP_OWN.includes(s.state) || openOnDone) {
      // Measured first, so a phase made of units has its state (not the blank node's "unread").
      for (const ph of linked) measurePhase(ph, ctx.hours, cycles);
      const own = s.state;
      const theirs = linked.map((ph) => `Phase ${ph.id} ${ph.state}`).join(', ');
      if (linked.some((ph) => ph.state !== own)) {
        s.notes.push(`its own State (${own}) stands; Plan ${l.plan} reads ${theirs}`);
        differs.push(ref(`own ${own}; Plan ${l.plan} ${theirs}`));
      }
    } else {
      link.used = true;
      if (s.state === 'parked' || s.state === 'waiting') for (const ph of linked) setAsideTree(ph, s.id, s.state, s.waiting_on);
      s.children = linked;
    }
  }
  return { byPhase, named };
}

/** A linked slice's figures: its phases measured, an unsized leaf phase lent the slice's own hours. */
function measureLinked(s: MeterNode, hours: MeterHours, cycles: string[][], differs: MeterItemRef[]): void {
  const unsized = s.children.filter((ph) => !ph.children.length && ph.hours === null);
  const ownHours = s.size ? hours[s.size] : null;
  for (const ph of unsized) {
    if (ownHours === null) continue;
    ph.hours = ownHours / unsized.length;
    ph.hours_from = 'slice';
    ph.notes.push(`unsized in its plan: takes ${s.id}'s size (${s.size}${unsized.length > 1 ? `, split over ${unsized.length} phases` : ''})`);
  }
  for (const ph of s.children) measurePhase(ph, hours, cycles);
  const own = { state: s.state, text: s.state_text, waiting_on: s.waiting_on };
  sumFigures(s);
  if (own.state === 'parked' || own.state === 'waiting') {
    // It keeps its state; only a plan that reads it all done disagrees.
    if (s.state === 'done') {
      differs.push({ key: s.key, id: s.id, title: s.title, file: s.file, line: s.line, text: `own ${own.state}; linked ${s.children.map((c) => `Phase ${c.id} ${c.state}`).join(', ')}` });
      s.notes.push(`its own State reads ${own.state}; its linked phase(s) read done`);
    }
    s.state = own.state;
    s.waiting_on = own.waiting_on;
    // One slice waits on one person, however many phases it links.
    if (own.state === 'waiting') s.figures.waiting_on = { [own.waiting_on ?? 'someone']: 1 };
    own.state = s.state;
  }
  if (own.state !== s.state) differs.push({ key: s.key, id: s.id, title: s.title, file: s.file, line: s.line, text: `own ${own.state}; linked ${s.children.map((c) => `Phase ${c.id} ${c.state}`).join(', ')}` });
  // One slice is one piece of work: its phases follow each other.
  s.figures.session_hours_left = s.children.reduce((a, c) => a + c.figures.session_hours_left, 0);
  s.critical_path = s.children.filter((c) => c.figures.session_hours_left > 0).map((c) => c.key);
  s.state_from = 'link';
  if (own.state !== s.state) s.notes.push(`its own State reads ${own.state}; its linked phase(s) read ${s.state}`);
}

/** A plan header's Status word (the first `**Status:**` before the first `## ` heading), or null. */
export function planHeaderStatus(text: string): string | null {
  const head = text.split(/\r?\n## /, 1)[0];
  return /\*\*Status:?\*\*:?\s*([^\s·|*]+)/i.exec(head)?.[1] ?? null;
}

/** A plan header Status that closes the plan. */
export const PLAN_CLOSED = /^(closed|done|complete|completed|shipped|dropped|abandoned|superseded|cancelled|canceled|finished)\b/i;

/** Phase states that are work left: the ones a member plan's unsliced phases are taken in (parked counts, D9). */
const OPEN_WORK: MeterState[] = ['open', 'running', 'blocked', 'parked'];

/**
 * The epic's member plans' open phases that no slice names: one row per plan (kind `plan`, its phases as
 * children), under the track whose heading names that plan when exactly one does, else under an "Unsliced
 * plan work" track at the end. A closed plan, or one with no open sized phase left unnamed, adds nothing.
 * Returns the rows, with each phase's row per `NNN#phase` (for Depends that name those phases).
 */
function unslicedRows(root: MeterNode, plans: EpicPlans, named: Set<string>, ctx: Ctx, cycles: string[][], unsliced: MeterItemRef[]): { rows: MeterNode[]; byPhase: Map<string, MeterNode> } {
  const rows: MeterNode[] = [];
  const byPhase = new Map<string, MeterNode>();
  let extra: MeterNode | null = null;
  const seen = new Set<string>();
  for (const m of plans.members) {
    const num = normPlan(planHandle(m.file, null));
    if (seen.has(num)) continue;
    seen.add(num);
    if (!existsSync(path.join(ctx.root, m.file))) {
      ctx.notes.push(`Members links ${m.file} (line ${m.line}), which is not in this brain`);
      continue;
    }
    const status = planHeaderStatus(readFileSync(path.join(ctx.root, m.file), 'utf8'));
    if (status && PLAN_CLOSED.test(status)) continue;
    const plan = planByNumber(ctx, num);
    if (!plan) continue;
    const naming = root.children.filter((t) => (plans.tracks.get(t) ?? []).includes(num));
    let track = naming.length === 1 ? naming[0] : null;
    if (!track) {
      extra ??= node({ key: 'track:+', id: '+', kind: 'track', title: 'Unsliced plan work', file: root.file, line: 1, state_from: 'children' });
      track = extra;
    }
    const key = `${track.key}/unsliced:${num}`;
    const phases = plan.tree.children
      .filter((ph) => !named.has(`${num}#${ph.id.toLowerCase()}`))
      .map((ph) => cloneTree(ph, `${key}/plan:${num}/`));
    for (const ph of phases) measurePhase(ph, ctx.hours, cycles);
    const open = phases.filter((ph) => OPEN_WORK.includes(ph.state) && ph.figures.agent_hours_left > 0);
    if (!open.length) continue;
    const row = node({
      key, id: `P${num}`, kind: 'plan', title: `Plan ${num}: ${open.length} open phase${open.length === 1 ? '' : 's'} in no slice`,
      file: plan.file, line: 1, state_from: 'children', children: open,
      notes: [`a member plan (line ${m.line}): its open phases no slice names, in plan order`],
    });
    track.children.push(row);
    rows.push(row);
    for (const ph of open) {
      byPhase.set(`${num}#${ph.id.toLowerCase()}`, row);
      unsliced.push({ key: ph.key, id: ph.id, title: ph.title, file: ph.file, line: ph.line, text: `Plan ${num}` });
    }
  }
  if (extra) root.children.push(extra);
  return { rows, byPhase };
}

/** Figures for an epic tree: slices (linked ones through their phases), member plans' unsliced phases, tracks by their own chains, the epic by one chain across every track. */
export function measureEpic(root: MeterNode, deps: Map<MeterNode, string>, ctx: Ctx, cycles: string[][], unlinked: MeterItemRef[], differs: MeterItemRef[], plans: EpicPlans = { tracks: new Map(), members: [] }, unsliced: MeterItemRef[] = []): void {
  const slices = root.children.flatMap((t) => t.children);
  const ids = new Map<string, number>();
  for (const s of slices) ids.set(s.id, (ids.get(s.id) ?? 0) + 1);
  for (const [id, n] of ids) if (n > 1) ctx.notes.push(`slice id ${id} appears ${n} times; dependencies go to the first`);
  // Bare phases in a Covers are the phases of the one plan the track's heading names.
  const context = new Map<MeterNode, string | null>();
  for (const t of root.children) {
    const named = plans.tracks.get(t) ?? [];
    for (const s of t.children) context.set(s, named.length === 1 ? named[0] : null);
  }
  // Depends first: a slice the owner's queue makes waiting keeps its own figures, not its link's.
  const planDeps = resolveDepends(deps, slices, ctx.hours);
  const { byPhase, named } = linkSlices(slices, ctx, cycles, unlinked, differs, context);
  const extra = unslicedRows(root, plans, named, ctx, cycles, unsliced);
  resolvePlanDepends(planDeps, new Map([...byPhase, ...extra.byPhase]));
  for (const s of slices) {
    if (s.link?.used) measureLinked(s, ctx.hours, cycles, differs);
    else leafFigures(s, ctx.hours);
  }
  for (const r of extra.rows) {
    // Measured already; a plan's phases run in order, as measurePlan has them.
    sumFigures(r);
    const open = r.children.filter((c) => c.figures.session_hours_left > 0);
    r.figures.session_hours_left = open.reduce((a, c) => a + c.figures.session_hours_left, 0);
    r.critical_path = open.map((c) => c.key);
  }
  for (const t of root.children) {
    sumFigures(t);
    const ch = longestChain(t.children, cycles);
    t.figures.session_hours_left = ch.hours;
    t.critical_path = ch.path.map((x) => x.key);
  }
  sumFigures(root);
  const ch = longestChain([...slices, ...extra.rows], cycles);
  root.figures.session_hours_left = ch.hours;
  root.critical_path = ch.path.map((x) => x.key);
}

// ---- resolving a ref ----

export interface MeterTarget {
  brain: Brain;
  kind: 'epic' | 'plan';
  /** Absolute path. */
  file: string;
}

/** The brains a ref may name: this one, and in a hub its spokes. */
export function brainsFor(scope: Brain, name: string | null): Brain[] {
  const out: Brain[] = [];
  if (!name || name === scope.config.name) out.push(scope);
  if (scope.config.hub) {
    for (const s of scope.config.spokes) {
      if (name && s.name !== name) continue;
      const root = s.path ? locateBrain(connectPath(scope, s.path)) : undefined;
      if (root && existsSync(path.join(root, 'brain', 'brain.yaml'))) out.push(openBrain(root));
      else if (name) throw new Error(`spoke ${name} has no brain on this machine`);
    }
  }
  if (name && !out.length) throw new Error(`no brain named ${name}${scope.config.hub ? ' in this hub' : ` (this brain is ${scope.config.name})`}`);
  return out;
}

export function epicFiles(brain: Brain): string[] {
  const dir = brain.typeDirs.get('epic') ?? path.join(brain.dir, 'epics');
  const out: string[] = [];
  const walk = (d: string) => {
    let es: string[] = [];
    try { es = readdirSync(d); } catch { return; }
    for (const e of es) {
      const p = path.join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else if (e.endsWith('.md')) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

/** `<scope>-NNN`: the hub-style plan id tasks carry as `meta.plan_id` (`acme-004` is brain/plans/acme/004_*.md). */
export function scopedPlanId(ref: string): { scope: string; num: string } | null {
  const m = /^([a-z0-9][a-z0-9-]*?)-(\d{1,4}[a-z]?)$/i.exec(ref);
  return m ? { scope: m[1], num: normPlan(m[2]) } : null;
}

/** The plan files of one brain a `<scope>-NNN` id names: the number inside plans/<scope>/. */
function scopedPlanFiles(brain: Brain, ref: string): string[] {
  const id = scopedPlanId(ref);
  if (!id) return [];
  return shallowest(planFiles(brain.root).filter((p) => p.split('/')[2] === id.scope && normPlan(planHandle(p, null)) === id.num)).map((p) => path.join(brain.root, p));
}

/** The shallowest wins only when it is alone at its depth. */
function shallowest(hits: string[]): string[] {
  hits.sort((a, b) => a.split('/').length - b.split('/').length);
  const top = hits.filter((p) => p.split('/').length === hits[0]?.split('/').length);
  return top.length === 1 ? top : hits;
}

function findIn(brain: Brain, kind: 'epic' | 'plan', ref: string): string[] {
  if (kind === 'plan') {
    const scoped = scopedPlanFiles(brain, ref);
    if (scoped.length) return scoped;
    const want = /^\d+$/.test(ref) ? ref.padStart(3, '0') : ref;
    const files = planFiles(brain.root);
    const exact = files.filter((p) => planHandle(p, null) === want || p === ref || p === `brain/plans/${ref}`);
    const hits = exact.length ? exact : files.filter((p) => p.includes(ref));
    return shallowest(hits).map((p) => path.join(brain.root, p));
  }
  const tag = epicTagFor(ref);
  const num = /^\d+$/.test(ref) ? ref.padStart(3, '0') : null;
  return epicFiles(brain).filter((f) => {
    let data: Record<string, any> = {};
    try { data = parseFrontmatter(readFileSync(f, 'utf8')).data; } catch { /* no frontmatter */ }
    const tags = Array.isArray(data.tags) ? data.tags.map(String) : [];
    return data.id === ref || (tag && tags.includes(tag)) || (num && (String(data.meta?.epic_id ?? '') === num || path.basename(f).startsWith(`${num}_`)));
  });
}

/** `[<brain>/](plan|epic):<ref>`, resolved as `next --within` reads it: a hub's `<spoke>/` prefix reads that spoke's brain. */
export function resolveMeterRef(scope: Brain, text: string): MeterTarget {
  const m = parseScopeRef(scope, text);
  if (!m || m.kind === 'goal') throw new Error(`meter takes plan:<number or path> or epic:<number or id> (a hub: <spoke>/epic:<ref>), not "${text}"`);
  const kind = m.kind;
  const hits: { brain: Brain; file: string }[] = [];
  const brains = brainsFor(scope, m.brain);
  // A `<scope>-NNN` plan id resolves in the current brain first (the hub's own, in a hub), then the spokes.
  const own = kind === 'plan' && !m.prefixed ? brains.find((b) => scopedPlanFiles(b, m.ref).length) : undefined;
  for (const b of own ? [own] : brains) for (const f of findIn(b, kind, m.ref)) hits.push({ brain: b, file: f });
  if (!hits.length) throw new Error(`no ${kind} "${m.ref}"${m.brain ? ` in ${m.brain}` : ''}`);
  if (hits.length > 1) throw new Error(`${kind}:${m.ref} names ${hits.length} files: ${hits.map((h) => `${h.brain.config.name}/${path.relative(h.brain.root, h.file)}`).join(', ')}; name one (a path, or <brain>/${kind}:…)`);
  return { brain: hits[0].brain, kind, file: hits[0].file };
}

// ---- the report ----

function walk(n: MeterNode, f: (n: MeterNode) => void): void {
  f(n);
  for (const c of n.children) walk(c, f);
}

function roundTree(n: MeterNode): void {
  walk(n, (x) => {
    const f = x.figures;
    f.agent_hours_total = round(f.agent_hours_total);
    f.agent_hours_done = round(f.agent_hours_done);
    f.agent_hours_left = round(f.agent_hours_left);
    f.agent_hours_parked = round(f.agent_hours_parked);
    f.agent_hours_waiting = round(f.agent_hours_waiting);
    f.session_hours_left = round(f.session_hours_left);
    f.percent_done = f.percent_done === null ? null : Math.round(f.percent_done * 10) / 10;
    x.fraction_done = round(x.fraction_done);
    if (x.hours !== null) x.hours = round(x.hours);
  });
}

/** Measure a plan or epic file. `hours` defaults to DEFAULT_HOURS (measured, provisional). */
export function meterFile(file: string, kind: 'epic' | 'plan', opts: { root: string; brain?: string; ref?: string; text?: string; hours?: Partial<MeterHours> & { from?: HoursFrom }; live?: LiveItem[]; jobs?: Job[] }): MeterReport {
  const text = opts.text ?? readFileSync(file, 'utf8');
  const rel = path.relative(opts.root, file).split(path.sep).join('/');
  const { from: _from, ...given } = opts.hours ?? {};
  const hours: MeterHours = { ...DEFAULT_HOURS, ...given };
  const ctx: Ctx = { hours, live: opts.live ?? [], root: opts.root, plans: new Map(), notes: [] };
  const cycles: string[][] = [];
  const unlinked: MeterItemRef[] = [];
  const differs: MeterItemRef[] = [];
  const unsliced: MeterItemRef[] = [];
  let root: MeterNode;
  if (kind === 'plan') {
    root = readPlanTree(text, rel, hours);
    applyLive(root, 'plan', path.resolve(file), ctx.live);
    measurePlan(root, hours, cycles);
  } else {
    const r = readEpicTree(text, rel, hours);
    root = r.root;
    applyLive(root, 'epic', path.resolve(file), ctx.live);
    measureEpic(root, r.deps, ctx, cycles, unlinked, differs, r.plans, unsliced);
  }
  roundTree(root);
  const looseJobs = opts.jobs ? applyJobs(root, opts.root, opts.jobs) : undefined;

  const ref = (n: MeterNode, t?: string): MeterItemRef => ({ key: n.key, id: n.id, title: n.title, file: n.file, line: n.line, ...(t !== undefined ? { text: t } : {}) });
  const waiting = new Map<string, MeterItemRef[]>();
  const parked: MeterItemRef[] = [];
  const unread: MeterItemRef[] = [];
  const unsized: MeterItemRef[] = [];
  const unknown: MeterItemRef[] = [];
  const keys = new Map<string, MeterNode>();
  const live: (MeterItemRef & MeterLive)[] = [];
  walk(root, (n) => {
    keys.set(n.key, n);
    if (n.live) live.push({ ...ref(n), ...n.live });
    if (n.children.length) return;
    if (n.state === 'unread') unread.push(ref(n, n.state_text ?? ''));
    if (n.figures.counts.unsized) unsized.push(ref(n));
  });
  // Parked: leaf items, and a parked slice linked to plan phases as itself (not its phases).
  const park = (n: MeterNode) => {
    if (n.state === 'parked' && (!n.children.length || n.link?.used)) { parked.push(ref(n)); return; }
    n.children.forEach(park);
  };
  park(root);
  // Waiting: the same, listed per who.
  const wait = (n: MeterNode) => {
    if (n.state === 'waiting' && (!n.children.length || n.link?.used)) {
      const w = n.waiting_on ?? 'someone';
      if (!waiting.has(w)) waiting.set(w, []);
      waiting.get(w)!.push(ref(n));
      return;
    }
    n.children.forEach(wait);
  };
  wait(root);
  walk(root, (n) => {
    const u = (n as MeterNode & { _unknown?: string[] })._unknown;
    delete (n as MeterNode & { _unknown?: string[] })._unknown;
    if (u && n.state !== 'done' && n.state !== 'dropped') for (const x of u) unknown.push(ref(n, x));
  });
  return {
    schema: 1,
    ref: opts.ref ?? `${kind}:${root.id}`,
    kind,
    brain: opts.brain ?? '',
    file,
    title: root.title,
    hours_per_size: { S: hours.S, M: hours.M, L: hours.L, width: hours.width, owner: hours.owner, session_overhead: hours.session_overhead, calibrated: false, from: _from ?? 'measured-default' },
    figures: root.figures,
    critical_path: root.critical_path.map((k) => keys.get(k)!).map((n) => ({ ...ref(n), session_hours_left: n.figures.session_hours_left })),
    waiting: [...waiting].map(([who, items]) => ({ who, items })),
    parked,
    unread,
    unsized,
    unlinked,
    unsliced,
    differs,
    live,
    ...(looseJobs ? { jobs: looseJobs } : {}),
    cycles,
    unknown_deps: unknown,
    notes: ctx.notes,
    root,
  };
}

/** `meter <ref>` from a brain or a hub. */
export function meter(scope: Brain, text: string): MeterReport {
  const t = resolveMeterRef(scope, text);
  const hours = meterHours(t.brain);
  const log = progressLog(t.brain.dir);
  return meterFile(t.file, t.kind, { root: t.brain.root, brain: t.brain.config.name, ref: text, hours, live: liveItems(log), jobs: shownJobs(log) });
}

const realOr = (p: string) => {
  try { return realpathSync.native(p); } catch { return path.resolve(p); }
};

/**
 * Put each job started for an item on that item's node: a node read from the job's file (the plan or epic
 * itself, or a plan an epic's slice links) whose id is the job's item (`8`, `U4`, `8/U4`, `S12`). Returns the
 * jobs of this brain with no item (the Jobs block); jobs for items of other files are left out.
 */
export function applyJobs(root: MeterNode, brainRoot: string, jobs: Job[]): Job[] {
  const here = realOr(brainRoot);
  const loose = jobs.filter((j) => !j.file && realOr(j.root) === here);
  const forItems = jobs.filter((j) => j.file && j.item);
  if (!forItems.length) return loose;
  const want = (j: Job) => {
    const it = j.item!.trim().replace(/^(?:phase\s*|ph|p)(?=\d)/i, '').toLowerCase();
    const slash = /^(.+?)\/(.+)$/.exec(it);
    return slash ? { phase: slash[1], id: slash[2] } : { phase: null, id: it };
  };
  const visit = (n: MeterNode, parent: MeterNode | null) => {
    for (const j of forItems) {
      if (path.resolve(brainRoot, n.file) !== path.resolve(j.file!) && realOr(path.resolve(brainRoot, n.file)) !== realOr(j.file!)) continue;
      const w = want(j);
      if (n.id.toLowerCase() !== w.id || n.kind === 'plan' || n.kind === 'epic') continue;
      if (w.phase !== null && parent?.id.toLowerCase() !== w.phase) continue;
      (n.jobs ??= []).push(j);
    }
    for (const c of n.children) visit(c, n);
  };
  visit(root, null);
  return loose;
}

// ---- items, for claims ----

/** The items a claim may name: an epic's slices; a plan's phases and their units (not linked copies). */
export function claimable(root: MeterNode, kind: 'epic' | 'plan'): MeterNode[] {
  const out: MeterNode[] = [];
  if (kind === 'epic') {
    for (const t of root.children) for (const s of t.children) if (s.kind === 'slice') out.push(s);
  } else {
    for (const ph of root.children) {
      out.push(ph);
      for (const u of ph.children) if (u.kind === 'unit') out.push(u);
    }
  }
  return out;
}

/** A phase's unit as `8/U4`; anything else as its id. */
function itemName(n: MeterNode, root: MeterNode): string {
  if (n.kind !== 'unit') return n.id;
  const ph = root.children.find((p) => p.children.includes(n));
  return ph ? `${ph.id}/${n.id}` : n.id;
}

/**
 * Find the item a claim names: `S12` in an epic; `8` (a phase), `U4` or `8/U4` in a plan; ids compared without
 * case, a `Phase 8`, `Ph8` or `P8` read as phase 8. Returns the node and the name to record (`8/U4` when a unit id
 * repeats across phases), or an error that lists what the file holds.
 */
export function findItem(root: MeterNode, kind: 'epic' | 'plan', text: string): { node: MeterNode; item: string } | { error: string } {
  const all = claimable(root, kind);
  // `Phase 8`, `Ph8`, `P8` and `8` all name phase 8 (skills write `P085 Ph8`).
  const want = text.trim().replace(/^(?:phase\s*|ph|p)(?=\d)/i, '');
  const lower = want.toLowerCase();
  let hits: MeterNode[];
  const slash = /^(.+?)[/.](.+)$/.exec(want);
  if (kind === 'plan' && slash && !/^\d+\.\d+[a-z]?$/i.test(want)) {
    const ph = root.children.find((p) => p.id.toLowerCase() === slash[1].toLowerCase());
    hits = ph ? ph.children.filter((u) => u.id.toLowerCase() === slash[2].toLowerCase()) : [];
  } else {
    hits = all.filter((n) => n.id.toLowerCase() === lower);
    // A phase and a unit both named `8.1`-style or the like: the phase wins only when it is the one phase.
    if (hits.length > 1 && hits.some((h) => h.kind === 'phase')) hits = hits.filter((h) => h.kind === 'phase');
  }
  if (hits.length === 1) {
    const n = hits[0];
    const repeated = n.kind === 'unit' && all.filter((x) => x.kind === 'unit' && x.id === n.id).length > 1;
    return { node: n, item: repeated ? itemName(n, root) : n.id };
  }
  if (hits.length > 1) return { error: `${text} names ${hits.length} items: ${hits.map((h) => itemName(h, root)).join(', ')}; name one as <phase>/<unit>` };
  const names = all.map((n) => (n.kind === 'unit' && all.filter((x) => x.kind === 'unit' && x.id === n.id).length > 1 ? itemName(n, root) : n.id));
  const shown = names.length > 24 ? `${names.slice(0, 24).join(', ')} … (${names.length})` : names.join(', ') || 'none';
  return { error: `no item ${text} in it; its ${kind === 'epic' ? 'slices' : 'phases and units'}: ${shown}` };
}

/** Mark the claimed items of one file's tree (an open one becomes running, unless its last word says otherwise). */
function applyLive(root: MeterNode, kind: 'epic' | 'plan', fileAbs: string, live: LiveItem[]): void {
  for (const l of live) {
    if (path.resolve(l.file) !== fileAbs) continue;
    const r = findItem(root, kind, l.item);
    if ('error' in r) continue;
    const n = r.node;
    // The file says it is finished: an open claim on it is left over, not work in flight.
    if (n.state === 'done' || n.state === 'dropped') continue;
    n.live = { since: l.since, minutes: l.minutes, agents: l.agents, sessions: l.sessions, agents_by_session: { ...l.agents_by_session }, word: l.word };
    if (n.state === 'open' && l.word === 'running') {
      n.state = 'running';
      n.notes.push(`claimed ${l.minutes} min ago: read as running`);
    }
  }
}

/**
 * A fingerprint of an item's lines as the files write them: its state, State text, checklist and the same for
 * everything inside it (a linked slice: its plan phases). The Stop hook compares it with the one taken at the
 * claim or the last answer, to see whether the item moved.
 */
export function itemMark(n: MeterNode): string {
  const parts: string[] = [];
  const add = (x: MeterNode) => {
    parts.push(`${x.id}|${x.state}|${x.state_text ?? ''}|${x.checklist ? `${x.checklist.done}/${x.checklist.total}` : ''}`);
    x.children.forEach(add);
  };
  add(n);
  return createHash('sha1').update(parts.join('\n')).digest('hex').slice(0, 12);
}

/**
 * An item's expected session hours, whole (not only what is left): its agent hours over the parallel width, times
 * the session overhead. The Stop hook waits at least this long after a `running` answer before it asks again.
 */
export function expectedSessionHours(n: MeterNode, h: Pick<MeterHours, 'width' | 'session_overhead'>): number {
  return (n.figures.agent_hours_total / (h.width || 1)) * h.session_overhead;
}

/** Read a file and fingerprint one item (no claims applied). Null when the file or the item is gone. */
export function markOf(file: string, kind: 'epic' | 'plan', root: string, item: string): string | null {
  try {
    const r = meterFile(file, kind, { root });
    const f = findItem(r.root, kind, item);
    return 'error' in f ? null : itemMark(f.node);
  } catch {
    return null;
  }
}
