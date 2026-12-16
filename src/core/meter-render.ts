// The terminal display of a MeterReport (`reinstall-brain meter <ref>`): a header with one big bar, a row
// per track (epic) or phase (plan), the running items under their row, and a footer for the critical path
// and for what is not counted. It reads the report only; the maths are in meter.ts.
//
// A row whose items have no countable hours left shows its real state ("waiting on sam", "done") and never
// "100%"; a row whose only work left is parked or waiting shows that, with its hours (both count: D9, D10). Colour is added only when asked for (the CLI asks on a TTY with NO_COLOR unset).

import { basename } from 'node:path';
import { DEFAULT_HOURS_ITEMS, type MeterFigures, type MeterLive, type MeterNode, type MeterReport } from './meter.js';
import { elapsedText } from './progress.js';
import type { MeterOverview } from './meter-hub.js';
import { ENDED_STATES, jobFigureParts, jobShare, jobTone, type Job } from './jobs.js';

const JOB = '⧗';

/**
 * One job as a line: `⧗ name  ████░░░░░░  1,234/5,000 24% · 120/min · 34m left · running · 8s ago`. Without a total
 * there is no bar (pbar's rule: no made-up percentages), only count, rate and elapsed time. `label` names the
 * item when the job hangs under a row that is not its own item, or the ref in the overview.
 *
 * It always fits `width` on one line: when it does not, the figures lose the count's age first, then the time
 * left (or elapsed), then the rate, and only then is the name cut. Never wrapped.
 */
export function jobLine(j: Job, indent: number, width: number, paint: (code: string, s: string) => string, label = '', now = Date.now()): string {
  const lead = `${' '.repeat(indent)}${JOB} `;
  // The bar goes on a screen too narrow for it next to a few letters of the name and a short count.
  const share = lead.length + 4 + 2 + 12 + 8 <= width ? jobShare(j) : null;
  const barText = share === null ? '' : `${bar(share, 0, 10, paint)}  `;
  const barW = share === null ? 0 : 12;
  const p = jobFigureParts(j, now);
  const join = (xs: (string | undefined)[]) => xs.filter(Boolean).join(' · ');
  const variants = [
    join([p.count, p.rate, p.time, p.state, p.ago]),
    join([p.count, p.rate, p.time, p.state]),
    join([p.count, p.rate, p.state]),
    join([p.count, p.state]),
  ];
  const full = truncateWords(`${j.name}${label ? ` (${label})` : ''}`, 36);
  const fixed = (figures: string) => lead.length + 2 + barW + figures.length;
  let figures = variants.find((f) => fixed(f) + full.length <= width) ?? variants[variants.length - 1];
  let name = full;
  if (fixed(figures) + name.length > width) {
    // The shortest figures and still too wide: cut the name, keeping at least a few letters of it.
    name = truncateWords(full, Math.max(4, width - fixed(figures)));
    // A very narrow screen: cut the figures too, so the line still never wraps.
    const room = width - lead.length - name.length - 2 - barW;
    if (figures.length > room) figures = room > 1 ? `${figures.slice(0, room - 1)}…` : '';
  }
  return `${paint('33', lead)}${paint('1', name)}  ${barText}${paint(jobTone(j), figures)}`.replace(/\s+$/, '');
}

/** What a claimed item says beside its bar: `running · 2 agents · 1h20 in`. */
export function liveText(l: MeterLive): string {
  const agents = l.agents ? ` · ${l.agents} agent${l.agents === 1 ? '' : 's'}` : '';
  return `${l.word}${agents} · ${elapsedText(l.minutes)} in`;
}

export interface RenderOptions {
  /** Columns to fit; clamped to 60 or more. */
  width: number;
  color: boolean;
  /** Every item row under its track or phase, and the texts behind the footer's lists (unread, unsliced, differs, unlinked, unknown, notes). */
  detail: boolean;
  /** Include 0h / 100% open plans in the overview. */
  all?: boolean;
}

/** Width and colour from the process's stdout: a TTY gets its columns (80-120) and colour unless NO_COLOR is set. */
export function renderOptions(detail: boolean): RenderOptions {
  const tty = !!process.stdout.isTTY;
  const cols = tty ? process.stdout.columns || 100 : 100;
  return { width: Math.min(120, Math.max(80, cols)), color: tty && !process.env.NO_COLOR, detail };
}

const FULL = '█';
const RUN = '▓';
const OPEN = '░';
const MARK = '◆';

type Paint = (code: string, s: string) => string;

/** A percent as shown: floored, and never 100 while any agent hours are left. */
export function percentText(f: Pick<MeterFigures, 'percent_done' | 'agent_hours_left'>): string {
  if (f.percent_done === null) return '–';
  const p = Math.floor(f.percent_done);
  return `${f.agent_hours_left > 0 ? Math.min(99, p) : p}%`;
}

const hrs = (x: number) => (x > 0 ? `${Math.round(x * 10) / 10}h` : '–');

/** Cut on a word, with an ellipsis. */
export function truncateWords(text: string, max: number): string {
  const t = text.replace(/\*\*|`/g, '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  if (max <= 1) return '…'.slice(0, max);
  const cut = t.slice(0, max - 1);
  const sp = cut.lastIndexOf(' ');
  const base = sp >= max * 0.5 ? cut.slice(0, sp) : cut;
  return `${base.replace(/[\s,;:.\-–—(]+$/, '')}…`;
}

/** Leaves under a node (the node itself when it has no children). */
function leaves(n: MeterNode): MeterNode[] {
  return n.children.length ? n.children.flatMap(leaves) : [n];
}

/** The bar: done, then the share still to do in running items, then open; `width` cells. */
export function bar(done: number, running: number, width: number, paint: Paint): string {
  const d = Math.min(width, Math.round(done * width));
  const r = Math.min(width - d, Math.round(running * width));
  return paint('32', FULL.repeat(d)) + paint('33', RUN.repeat(r)) + paint('2', OPEN.repeat(width - d - r));
}

/** 0-1 shares of the counted agent hours: done, and left in running items. */
export function shares(n: MeterNode): { done: number; running: number } {
  const total = n.figures.agent_hours_total;
  if (total <= 0) return { done: 0, running: 0 };
  const run = leaves(n).filter((l) => l.state === 'running').reduce((a, l) => a + l.figures.agent_hours_left, 0);
  return { done: n.figures.agent_hours_done / total, running: run / total };
}

/**
 * What a row says: a percent while counted work is left; otherwise the real state (never "100%" for a row
 * with nothing to count). `numbers` is whether the hours columns apply.
 */
function status(n: MeterNode): { text: string; tone: string; numbers: boolean; full: boolean } {
  const f = n.figures;
  const c = f.counts;
  const who = Object.keys(f.waiting_on).join(', ') || n.waiting_on || 'someone';
  const open = c.running + c.open + c.blocked;
  const mk = (text: string, tone: string, full = false, numbers = false) => ({ text, tone, numbers, full });
  if (f.agent_hours_total > 0 && open > 0) return mk(percentText({ percent_done: f.percent_done ?? 0, agent_hours_left: f.agent_hours_left }), '1', false, true);
  // No open work: what remains, if anything, is waiting, parked (counted, with its hours) or already done.
  if (c.waiting) return mk(`waiting on ${who}`, '33', false, f.agent_hours_left > 0);
  if (c.parked) return mk('parked', '2', false, f.agent_hours_left > 0);
  if (c.items && c.dropped === c.items) return mk('dropped', '2');
  if (c.done) return mk('done', '32', true);
  if (c.unsized) return mk('unsized', '31');
  if (c.unread) return mk('unread', '31');
  if (n.state === 'done') return mk('done', '32', true);
  return mk(n.state, '2');
}

/** Lines wrapped on spaces to `width`, continuation lines indented by `hang`. */
function wrap(text: string, width: number, hang: number): string[] {
  const out: string[] = [];
  let cur = '';
  for (const w of text.split(' ')) {
    if (cur && cur.length + 1 + w.length > width) { out.push(cur); cur = ' '.repeat(hang) + w; } else cur = cur ? `${cur} ${w}` : w;
  }
  if (cur) out.push(cur);
  return out;
}

const idList = (ids: string[]) => ids.join(', ');

/** The display, as lines of text joined by newlines (no trailing newline). */
export function renderMeter(r: MeterReport, opts: RenderOptions, jobs: Job[] = []): string {
  const width = Math.max(60, opts.width);
  const paint: Paint = opts.color ? (code, s) => (s ? `\x1b[${code}m${s}\x1b[0m` : s) : (_c, s) => s;
  const f = r.figures;
  const out: string[] = [];
  const plan = r.kind === 'plan';
  const unit = plan ? 'phase' : 'track';
  const critical = new Set(r.critical_path.map((c) => c.key));
  const onCritical = (n: MeterNode) => critical.has(n.key) || [...critical].some((k) => k.startsWith(`${n.key}/`));

  const active = new Map<string, Job>();
  const collect = (node: MeterNode) => {
    for (const j of node.jobs ?? []) if (!ENDED_STATES.has(j.state)) active.set(j.id, j);
    node.children.forEach(collect);
  };
  collect(r.root);
  for (const j of r.jobs ?? []) if (!ENDED_STATES.has(j.state)) active.set(j.id, j);
  // Keep the report's fresh samples when the machine registry also lists the job.
  const local = new Set(active.keys());
  for (const j of jobs) if (!ENDED_STATES.has(j.state) && !active.has(j.id)) active.set(j.id, j);
  if (active.size) {
    out.push(paint('1', 'Active jobs'));
    for (const j of active.values()) {
      const label = local.has(j.id) ? j.item ?? '' : [basename(j.root), j.ref, j.item].filter(Boolean).join(' ');
      out.push(jobLine(j, 2, width, paint, label));
    }
    out.push('');
  }

  // Header.
  out.push(paint('1', truncateWords(r.title, width)));
  const pct = percentText(f);
  const bigW = Math.min(50, width - 10);
  const sh = shares(r.root);
  out.push(`${bar(sh.done, sh.running, bigW, paint)}  ${paint('1', pct)}${f.percent_done === null ? ' nothing countable yet' : ''}`);
  const num = (x: number) => String(Math.round(x * 10) / 10);
  const parkedH = f.agent_hours_parked ?? 0;
  const waitH = f.agent_hours_waiting ?? 0;
  const incl = [parkedH > 0 ? `${num(parkedH)} h parked` : '', waitH > 0 ? `${num(waitH)} h waiting` : ''].filter(Boolean).join(', ');
  for (const l of wrap(`${num(f.agent_hours_left)} agent h left${incl ? ` (incl. ${incl})` : ''} · ${num(f.session_hours_left)} session h left (estimated)`, width, 2)) out.push(l);
  const waitN = Object.values(f.waiting_on).reduce((a, b) => a + b, 0);
  if (waitN) out.push(paint('33', `waiting on ${Object.entries(f.waiting_on).map(([w, n]) => `${w}: ${n}`).join(' · ')}`));
  const hp = r.hours_per_size;
  const sizes = `S ${hp.S}h · M ${hp.M}h · L ${hp.L}h per item, width ${hp.width}, session ×${hp.session_overhead}`;
  const order = !plan ? '' : r.root.children.some(p => p.depends_text !== null)
    ? '; phases follow dependencies' : '; phases run in order';
  const hoursLine = hp.from === 'settings'
    ? `hours from settings (meter.*): ${sizes}${order}`
    : `hours are provisional: measured on ${DEFAULT_HOURS_ITEMS} items; set meter.hours to override. ${sizes}${order}`;
  for (const l of wrap(hoursLine, width, 2)) out.push(paint('2', l));
  const live = r.live ?? [];
  if (live.length) {
    const bySession: Record<string, number> = {};
    for (const l of live) Object.assign(bySession, l.agents_by_session ?? {});
    const agents = Object.values(bySession).reduce((a, b) => a + b, 0);
    out.push(paint('33', `live: ${live.length} claimed (${live.map((l) => l.id).join(', ')})${agents ? ` · ${agents} agent${agents === 1 ? '' : 's'} running` : ''}`));
  }
  out.push('');

  // Rows.
  const rows = r.root.children;
  const shown = (n: MeterNode) => (opts.detail ? n.children : n.children.filter((c) => c.state === 'running' || c.live));
  const idW = Math.max(unit.length, ...rows.map((n) => n.id.length), ...rows.flatMap((n) => shown(n).map((c) => c.id.length + 2)));
  const barW = Math.max(10, Math.min(20, width - idW - 28 - 30));
  const smallW = Math.min(10, barW);
  const numbers = `${'%'.padStart(4)}  ${'agent'.padStart(6)}  ${'session'.padStart(7)}`;
  const nw = 4 + 2 + 6 + 2 + 7;
  const fixed = 2 + idW + 2 + barW + 2 + nw + 2;
  const titleW = Math.max(12, width - fixed);
  out.push(paint('2', `${' '.repeat(2)}${unit.padEnd(idW)}  ${'progress'.padEnd(barW)}  ${numbers}  title`));

  const row = (n: MeterNode, sub: boolean) => {
    const st = status(n);
    const w = sub ? smallW : barW;
    // Only a counted row or a done one fills its bar; parked, waiting and the rest read as empty.
    const s = st.full ? { done: 1, running: 0 } : st.numbers ? shares(n) : { done: 0, running: 0 };
    const b = bar(s.done, s.running, w, paint) + ' '.repeat(barW - w);
    const mark = onCritical(n) ? paint('36', MARK) : ' ';
    const id = (sub ? `  ${n.id}` : n.id).padEnd(idW);
    // A parked row's word runs into the agent column: `parked  2.1h`, the same width as `  9%    2.1h`.
    const parkedRow = st.numbers && st.text === 'parked';
    const text = parkedRow ? 'parked' : st.numbers ? (st.text.startsWith('waiting on') ? 'wait' : st.text).padStart(4) : truncateWords(st.text, nw).padEnd(nw);
    const agentCol = hrs(n.figures.agent_hours_left).padStart(parkedRow ? 6 - (st.text.length - 4) : 6);
    const nums = st.numbers ? `  ${agentCol}  ${hrs(n.figures.session_hours_left).padStart(7)}` : '';
    // A waiting row with hours says "wait" in the % column and the full label ahead of its title.
    const waitRow = st.numbers && st.text.startsWith('waiting on');
    const lv = n.live ? `${liveText(n.live)} — ` : waitRow && titleW - st.text.length - 3 >= 8 ? `${st.text} — ` : '';
    const title = lv ? `${paint('33', lv)}${truncateWords(n.title, Math.max(8, titleW - lv.length))}` : truncateWords(n.title, titleW);
    return `${mark} ${sub ? paint('2', id) : paint('1', id)}  ${b}  ${paint(st.tone, text)}${nums}  ${title}`.replace(/\s+$/, '');
  };

  if (!rows.length) out.push('  nothing to measure (no tracks or phases found)');
  // Finished jobs hang under their item's row; under the top row when the item has no row of its own here.
  const jobsUnder = (n: MeterNode, skip: Set<MeterNode>): { j: Job; item: string }[] => {
    const got: { j: Job; item: string }[] = [];
    const visit = (x: MeterNode) => {
      if (x !== n && skip.has(x)) return;
      for (const j of x.jobs ?? []) if (ENDED_STATES.has(j.state)) got.push({ j, item: x === n ? '' : x.id });
      x.children.forEach(visit);
    };
    visit(n);
    return got;
  };
  for (const n of rows) {
    out.push(row(n, false));
    const subs = shown(n);
    for (const x of jobsUnder(n, new Set(subs))) out.push(jobLine(x.j, 4, width, paint, x.item));
    for (const c of subs) {
      out.push(row(c, true));
      for (const x of jobsUnder(c, new Set())) out.push(jobLine(x.j, 6, width, paint, x.item));
    }
  }

  // Footer.
  out.push('');
  // A labelled block, wrapped; continuation lines hang under the text.
  const block = (head: string, text: string, tone = '0') => {
    const pre = head.padEnd(11);
    const lines = wrap(text, width - pre.length, 0);
    lines.forEach((l, i) => out.push(`${i === 0 ? paint('1', pre) : ' '.repeat(pre.length)}${paint(tone, l)}`));
  };
  if (r.critical_path.length) {
    const chain = r.critical_path.map((c) => `${plan ? 'phase ' : ''}${c.id} (${hrs(c.session_hours_left)})`).join(' → ');
    block(`${MARK} critical`, `${chain} = ${num(f.session_hours_left)}h`, '36');
  } else out.push(`${paint('1', `${MARK} critical`.padEnd(11))}nothing left to chain`);
  for (const w of r.waiting) block('waiting', `${w.who}: ${idList(w.items.map((i) => i.id))}`, '33');
  if (r.parked.length) {
    const ids = r.parked.map((i) => i.id);
    let text = `${ids.length}: ${idList(ids)}`;
    const room = width - 11;
    if (text.length > room) {
      let keep = ids.length;
      while (keep > 1 && `${ids.length}: ${idList(ids.slice(0, keep))} +${ids.length - keep} more`.length > room) keep--;
      text = `${ids.length}: ${idList(ids.slice(0, keep))} +${ids.length - keep} more`;
    }
    out.push(`${paint('2', 'parked'.padEnd(11))}${paint('2', text)}`);
  }
  if (r.unread.length) {
    block('unread', `${r.unread.length} not counted: ${idList(r.unread.map((i) => i.id))}${opts.detail ? '' : ' (--detail shows their texts)'}`, '31');
    if (opts.detail) for (const u of r.unread) block('', `${u.id}: ${truncateWords(u.text ?? '', 300)}`, '2');
  }
  // An item that is done but never sized is no news; the rest are not counted in any figure.
  const byKey = new Map<string, MeterNode>();
  const index = (n: MeterNode) => { byKey.set(n.key, n); n.children.forEach(index); };
  index(r.root);
  const unsized = r.unsized.filter((i) => byKey.get(i.key)?.state !== 'done');
  const doneUnsized = r.unsized.length - unsized.length;
  if (unsized.length) block('unsized', `${unsized.length} not counted: ${idList(unsized.map((i) => i.id))}${doneUnsized ? ` (and ${doneUnsized} done without a size)` : ''}`, '31');
  else if (doneUnsized) out.push(paint('2', `${'unsized'.padEnd(11)}${doneUnsized} done without a size (not counted)`));
  // Lists of items with a reason each: a count and the ids; the reasons under --detail.
  const listed = (head: string, items: { id: string; text?: string }[], tone: string, what = '') => {
    if (!items.length) return;
    const ids = [...new Set(items.map((i) => i.id))];
    block(head, `${items.length}${what}: ${idList(ids)}${opts.detail ? '' : ' (--detail shows why)'}`, tone);
    if (opts.detail) for (const i of items) block('', `${i.id}: ${truncateWords(i.text ?? '', 300)}`, '2');
  };
  // Member plans' open phases no slice names: counted, one row per plan; the count per plan here.
  if (r.unsliced.length) {
    const per = new Map<string, typeof r.unsliced>();
    for (const u of r.unsliced) per.set(u.text ?? '', [...(per.get(u.text ?? '') ?? []), u]);
    const plans = [...per].map(([p, items]) => `${p} (${items.length})`).join(', ');
    block('unsliced', `${r.unsliced.length} phase${r.unsliced.length === 1 ? '' : 's'} in ${per.size} plan${per.size === 1 ? '' : 's'}: ${plans}${opts.detail ? '' : ' (--detail lists them)'}`, '33');
    if (opts.detail) for (const u of r.unsliced) block('', `${u.text} Phase ${u.id}: ${truncateWords(u.title, 300)}`, '2');
  }
  listed('differs', r.differs, '33');
  listed('unlinked', r.unlinked, '2');
  listed('unknown', r.unknown_deps, '2', ' dependencies name nothing');
  if (r.cycles.length) block('cycles', r.cycles.map((c) => c.join(' → ')).join('; '), '31');
  if (r.notes.length) {
    block('notes', `${r.notes.length}${opts.detail ? '' : ' (--detail shows them)'}`, '2');
    if (opts.detail) for (const n of r.notes) block('', truncateWords(n, 300), '2');
  }
  const ended = r.jobs?.filter(j => ENDED_STATES.has(j.state));
  if (ended?.length) {
    out.push('', paint('1', 'Jobs'));
    for (const j of ended) out.push(jobLine(j, 2, width, paint));
  }
  while (out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

/** What a `P` or `W` after agent hours means, in the overview and the navigator. */
export const PARKED_LEGEND = 'P: agent h include parked work';
export const WAITING_LEGEND = 'W: agent h include waiting work';

/** Agent hours left as a 7-wide column shows them, with `P` (parked) or `W` (waiting) when some are (dropped when it would not fit; P wins). */
export function parkedMark(left: number, parked: number, num: (x: number) => string, waiting = 0): string {
  const t = num(left);
  const m = parked > 0 ? 'P' : waiting > 0 ? 'W' : '';
  return m && t.length < 7 ? `${t}${m}` : t;
}

/** `meter` with no ref: one line per open epic and plan, with a small bar. */
export function renderOverview(o: MeterOverview, opts: RenderOptions): string {
  const paint: Paint = opts.color ? (code, s) => (s ? `\x1b[${code}m${s}\x1b[0m` : s) : (_c, s) => s;
  const out: string[] = [];
  const num = (x: number) => (x > 0 ? String(Math.round(x * 10) / 10) : '–');
  const active: string[] = [];
  const ended: string[] = [];
  for (const j of o.jobs ?? []) {
    const where = [o.hub ? j.brain : '', j.ref, j.item].filter(Boolean).join(' ');
    const lines = ENDED_STATES.has(j.state) ? ended : active;
    lines.push(jobLine(j, 2, opts.width, paint, where));
  }
  if (active.length) out.push(paint('1', 'Active jobs'), ...active, '');

  const visible = opts.all
    ? o.rows
    : o.rows.filter((r) => r.agent_hours_left > 0 || r.live.claims > 0 || r.waiting > 0);
  const hiddenDone = o.rows.length - visible.length;
  const refOf = (r: MeterOverview['rows'][number]) => (o.hub ? r.ref.slice(r.brain.length + 1) : r.ref);
  const rankRow = (r: MeterOverview['rows'][number]) => (r.live.claims > 0 ? 0 : r.waiting > 0 ? 1 : 2);
  const barW = 10;

  const renderGroup = (rows: MeterOverview['rows'], indent: string) => {
    const sorted = [...rows].sort((a, b) => rankRow(a) - rankRow(b));
    const refW = Math.max(3, ...sorted.map((r) => refOf(r).length));
    const head = `${indent}${'ref'.padEnd(refW)}  ${'progress'.padEnd(barW)}  ${'%'.padStart(4)}  ${'agent h'.padStart(7)}  ${'session h'.padStart(9)}  ${'wait'.padStart(4)}  live`;
    out.push(paint('2', head));
    for (const r of sorted) {
      const pct = r.percent_done === null ? '–' : percentText({ percent_done: r.percent_done, agent_hours_left: r.agent_hours_left });
      const liveTextRaw = r.live.claims ? `${MARK} ${r.live.claims} claimed${r.live.agents ? ` · ${r.live.agents} agent${r.live.agents === 1 ? '' : 's'}` : ''}` : '';
      const live = liveTextRaw ? paint('33', liveTextRaw) : '';
      const used = indent.length + refW + 2 + barW + 2 + 4 + 2 + 7 + 2 + 9 + 2 + 4 + 2;
      const liveSpace = liveTextRaw ? liveTextRaw.length + 2 : 0;
      const title = truncateWords(r.title, Math.max(12, opts.width - used - liveSpace));
      out.push(`${indent}${paint('1', refOf(r).padEnd(refW))}  ${bar(r.shares.done, r.shares.running, barW, paint)}  ${paint('1', pct.padStart(4))}  ${parkedMark(r.agent_hours_left, r.agent_hours_parked ?? 0, num, r.agent_hours_waiting ?? 0).padStart(7)}  ${num(r.session_hours_left).padStart(9)}  ${(r.waiting ? String(r.waiting) : '').padStart(4)}  ${live}${live ? '  ' : ''}${paint('2', title)}`.replace(/\s+$/, ''));
    }
  };

  if (!visible.length) {
    out.push('nothing open and measurable');
  } else if (o.hub) {
    const groups = new Map<string, MeterOverview['rows']>();
    for (const r of visible) {
      const list = groups.get(r.brain);
      if (list) list.push(r);
      else groups.set(r.brain, [r]);
    }
    let first = true;
    for (const [brain, rows] of groups) {
      if (!first) out.push('');
      first = false;
      const liveCount = rows.reduce((n, r) => n + r.live.claims, 0);
      const badge = liveCount ? `  ${paint('33', `${MARK} ${liveCount} live`)}` : '';
      out.push(`${paint('1', brain)}${badge}`);
      renderGroup(rows, '  ');
    }
  } else {
    renderGroup(visible, '');
  }

  const tail: string[] = [];
  if (o.rows.some((r) => (r.agent_hours_parked ?? 0) > 0)) tail.push(PARKED_LEGEND);
  if (o.rows.some((r) => (r.agent_hours_waiting ?? 0) > 0)) tail.push(WAITING_LEGEND);
  if (hiddenDone > 0) tail.push(`${hiddenDone} at 0h hidden (--all)`);
  if (o.unmeasurable) tail.push(`${o.unmeasurable} open plan${o.unmeasurable === 1 ? '' : 's'} or epic${o.unmeasurable === 1 ? '' : 's'} with nothing sized, not shown`);
  if (tail.length) out.push('', paint('2', tail.join(' · ')));
  if (ended.length) out.push('', paint('1', 'Jobs'), ...ended);
  return out.join('\n');
}
