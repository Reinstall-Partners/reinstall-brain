// `meter` with no ref: one row per open epic and open plan, in a hub across its own brain and every spoke (in
// the hub's project order), in a plain repo for that repo. Each file is read once; a plan or epic is measured
// with meterFile, and only its headline figures are kept (the tree is dropped).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Brain } from './brain.js';
import { parseFrontmatter } from './frontmatter.js';
import { planFiles, planHandle } from './next.js';
import { liveItems, progressLog } from './progress.js';
import { brainsFor, epicFiles, meterFile, meterHours, type MeterReport } from './meter.js';

export interface MeterRow {
  brain: string;
  /** Copyable: `plan:acme-004`, or `<brain>/plan:085` in a hub. */
  ref: string;
  kind: 'epic' | 'plan';
  title: string;
  file: string;
  percent_done: number | null;
  agent_hours_left: number;
  session_hours_left: number;
  waiting: number;
  live: { claims: number; agents: number };
  /** The measured tree, for drawing the bar (not in the JSON). */
  shares: { done: number; running: number };
  /** Agent hours behind the shares, for rolling rows up (not in the JSON). */
  hours: { total: number; done: number; running: number };
}

/** An open plan or epic with nothing sized: listed by the navigator, only counted in the overview. */
export interface UnsizedItem {
  brain: string;
  ref: string;
  kind: 'epic' | 'plan';
  title: string;
  file: string;
}

export interface MeterOverview {
  schema: 1;
  hub: boolean;
  rows: MeterRow[];
  /** Open plans and epics with nothing sized: not listed, counted. */
  unmeasurable: number;
  /** The same open items as `unmeasurable`, one each (not in the JSON). */
  unsized: UnsizedItem[];
  /** Plans closed by their header Status, or with no open phase. */
  closed: number;
}

const CLOSED = /^(closed|done|complete|completed|shipped|dropped|abandoned|superseded|cancelled|canceled|finished)\b/i;

/** A plan header's Status word (the first `**Status:**` before the first `## ` heading), or null. */
export function planHeaderStatus(text: string): string | null {
  const head = text.split(/\r?\n## /, 1)[0];
  return /\*\*Status:?\*\*:?\s*([^\s·|*]+)/i.exec(head)?.[1] ?? null;
}

/** `<scope>-NNN` for a plan inside brain/plans/<scope>/, else its number. */
export function planRefId(rel: string): string {
  const h = planHandle(rel, null);
  const parts = rel.split('/');
  const scope = parts[2];
  return parts.length > 3 && !/^\d{3}[a-z]?_/.test(scope) ? `${scope}-${h}` : h;
}

function row(r: MeterReport, brain: string, ref: string, hub: boolean, sh: { done: number; running: number }, hours: MeterRow['hours']): MeterRow {
  const bySession: Record<string, number> = {};
  for (const l of r.live) Object.assign(bySession, l.agents_by_session ?? {});
  return {
    brain,
    ref: hub ? `${brain}/${ref}` : ref,
    kind: r.kind,
    title: r.title,
    file: r.file,
    percent_done: r.figures.percent_done,
    agent_hours_left: r.figures.agent_hours_left,
    session_hours_left: r.figures.session_hours_left,
    waiting: Object.values(r.figures.waiting_on).reduce((a, b) => a + b, 0),
    live: { claims: r.live.length, agents: Object.values(bySession).reduce((a, b) => a + b, 0) },
    shares: sh,
    hours,
  };
}

/** The open epics and plans of this brain, and in a hub of every spoke, in the hub's project order. */
export function meterOverview(scope: Brain): MeterOverview {
  const hub = !!scope.config.hub;
  const out: MeterOverview = { schema: 1, hub, rows: [], unmeasurable: 0, unsized: [], closed: 0 };
  for (const b of brainsFor(scope, null)) overviewInto(out, b, hub);
  return out;
}

/** One brain's open epics and plans (its own only, a hub's spokes left out), refs plain. */
export function brainOverview(b: Brain): MeterOverview {
  const out: MeterOverview = { schema: 1, hub: false, rows: [], unmeasurable: 0, unsized: [], closed: 0 };
  overviewInto(out, b, false);
  return out;
}

function overviewInto(out: MeterOverview, b: Brain, hub: boolean): void {
  const name = b.config.name;
  const hours = meterHours(b);
  const live = liveItems(progressLog(b.dir));
  const unsized = (kind: 'epic' | 'plan', ref: string, file: string, title: string) => {
    out.unmeasurable++;
    out.unsized.push({ brain: name, ref: hub ? `${name}/${ref}` : ref, kind, title, file });
  };
  const keep = (r: MeterReport, ref: string) => {
    const f = r.figures;
    if (!(f.agent_hours_total > 0) || !r.root.children.some((c) => c.state !== 'done' && c.state !== 'dropped')) {
      // Nothing sized, or nothing open: only the unsized ones are worth a count.
      if (r.root.children.some((c) => c.state !== 'done' && c.state !== 'dropped')) unsized(r.kind, ref, r.file, r.title);
      else out.closed++;
      return;
    }
    const total = f.agent_hours_total;
    const running = leafRunning(r.root);
    out.rows.push(row(r, name, ref, hub, { done: f.agent_hours_done / total, running: running / total }, { total, done: f.agent_hours_done, running }));
  };
  const titleOf = (text: string, file: string) => /^#\s+(?:Plan:\s*)?(.+)$/m.exec(text)?.[1]?.trim() ?? path.basename(file, '.md');
  for (const file of epicFiles(b)) {
    const text = readFileSync(file, 'utf8');
    let data: Record<string, any> = {};
    try { data = parseFrontmatter(text).data; } catch { /* no frontmatter */ }
    if (String(data.status ?? '') !== 'active') continue;
    const id = data.meta?.epic_id ? String(data.meta.epic_id) : String(data.id ?? path.basename(file, '.md'));
    const ref = `epic:${id}`;
    try {
      keep(meterFile(file, 'epic', { root: b.root, brain: name, ref, text, hours, live }), ref);
    } catch { unsized('epic', ref, file, String(data.title ?? titleOf(text, file))); }
  }
  for (const rel of planFiles(b.root).sort()) {
    const file = path.join(b.root, rel);
    const text = readFileSync(file, 'utf8');
    const status = planHeaderStatus(text);
    if (status && CLOSED.test(status)) { out.closed++; continue; }
    const ref = `plan:${planRefId(rel)}`;
    try {
      keep(meterFile(file, 'plan', { root: b.root, brain: name, ref, text, hours, live }), ref);
    } catch { unsized('plan', ref, file, titleOf(text, file)); }
  }
}

/** Agent hours left in running leaves (what the bar shows in the running shade). */
function leafRunning(n: MeterReport['root']): number {
  if (n.children.length) return n.children.reduce((a, c) => a + leafRunning(c), 0);
  return n.state === 'running' ? n.figures.agent_hours_left : 0;
}

/** The JSON: the per-ref headline figures, as an array. */
export function overviewJson(o: MeterOverview): unknown[] {
  return o.rows.map(({ shares: _s, hours: _h, ...r }) => r);
}
