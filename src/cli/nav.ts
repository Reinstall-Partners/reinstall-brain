import { Pager, paintScreen } from './pager.js';
import { dashboard, showDashboard } from '../core/overview.js';
// Bare `meter` on a terminal: the arrow-key navigator (machine > hub > brain > one epic or plan's live meter).
// The model, keys and frame are in core/meter-nav.ts; this file owns the terminal (alternate screen, raw
// mode, restored on every exit) and the live redraws, in the manner of live.ts.
import { existsSync, mkdirSync, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { locateBrain, openBrain } from '../core/brain.js';
import { devFolder, listHubs } from '../core/hub.js';
import { meter, type MeterNode } from '../core/meter.js';
import { watchSubs } from '../core/meter-subs.js';
import { machineJobs } from '../core/jobs.js';
import { renderMeter, renderOptions } from '../core/meter-render.js';
import {
  brainsIn, buildMachine, frameFor, keyAction, renderFrame, resolve, startState, step, type MachineTree, type NavState,
} from '../core/meter-nav.js';
import { progressLog } from '../core/progress.js';

/** Where the navigator looks: the registered hubs, and the brains side by side in the dev folder. */
export function discover(cwd: string): { hubRoots: string[]; others: string[]; here: string | null } {
  const hubRoots = listHubs().filter((h) => h.ok).map((h) => h.path.replace(/^~(?=\/|$)/, process.env.HOME ?? '~'));
  const here = locateBrain(cwd) ?? null;
  const dev = devFolder();
  const others = [...(dev.exists ? brainsIn(dev.path) : []), ...(here ? [here] : [])];
  return { hubRoots, others, here };
}

function linkedFiles(n: MeterNode, root: string, out: Set<string>): void {
  if (n.link?.file) out.add(path.resolve(root, n.link.file));
  for (const c of n.children) linkedFiles(c, root, out);
}

export function meterNavigate(cwd: string, opts: { tickMs?: number; debounceMs?: number } = {}): Promise<number> {
  const { hubRoots, others, here } = discover(cwd);
  let tree: MachineTree = buildMachine(hubRoots, others);
  let state: NavState = startState(tree, here);
  let watchers: FSWatcher[] = [];
  let watched = '';
  let debounce: NodeJS.Timeout | null = null;
  let lastFrame = '';
  let tick: NodeJS.Timeout | null = null;
  let alt = false;
  const itemPage = new Pager();
  const usagePage = new Pager();
  let showUsage = false;
  const overviewPage = new Pager();
  let overview: { brain: ReturnType<typeof openBrain>; lines: string[]; loading: boolean; since?: string } | null = null;
  async function refreshOverview() {
    const view = overview;
    if (!view || view.loading) return;
    view.loading = true;
    try {
      const data = await dashboard(view.brain, view.since === undefined, view.since);
      view.since = data.since;
      view.lines = showDashboard(data, { color: !process.env.NO_COLOR }).split('\n');
    } catch (error) {
      view.lines = ['Overview unavailable: ' + String(error).split('\n')[0]];
    } finally {
      view.loading = false;
      if (overview === view) draw(true);
    }
  }
  let rawOn = false;

  const rewatch = (files: Set<string>) => {
    const dirs = new Map<string, Set<string>>();
    for (const f of files) {
      const d = path.dirname(f);
      if (!dirs.has(d)) dirs.set(d, new Set());
      dirs.get(d)!.add(path.basename(f));
    }
    const sig = [...dirs].map(([d, n]) => `${d}:${[...n].sort().join(',')}`).sort().join(';');
    if (sig === watched) return;
    watched = sig;
    for (const w of watchers) w.close();
    watchers = [];
    for (const [d, names] of dirs) {
      if (!existsSync(d)) continue;
      try {
        watchers.push(watch(d, (_ev, name) => { if (!name || names.has(String(name))) schedule(); }));
      } catch {
        /* the tick still redraws */
      }
    }
  };

  /** Every file whose change should redraw: each brain's progress log and the files of its listed items. */
  const filesOf = (): Set<string> => {
    const files = new Set<string>();
    const brains = [...tree.hubs.flatMap((h) => h.brains), ...tree.loose];
    for (const b of brains) {
      const log = progressLog(path.join(b.root, 'brain'));
      mkdirSync(path.dirname(log), { recursive: true });
      files.add(log);
      for (const r of b.overview.rows) files.add(r.file);
      for (const u of b.overview.unsized) files.add(u.file);
    }
    return files;
  };

  /** The live meter text for the item the path ends on (what `meter <ref>` shows). */
  const itemBody = (files: Set<string>): string[] => {
    const { at } = resolve(tree, state.path);
    if (!at.item) return [];
    const b = openBrain(at.item.brain.root);
    const ref = b.config.hub ? `${b.config.name}/${at.item.ref}` : at.item.ref;
    try {
      const r = meter(b, ref);
      files.add(r.file);
      linkedFiles(r.root, b.root, files);
      return renderMeter(r, { ...renderOptions(state.detail), width: Math.min(120, Math.max(80, process.stdout.columns || 100)) }, machineJobs()).split('\n');
    } catch (e) {
      return [String((e as Error)?.message ?? e).split('\n')[0]];
    }
  };

  const draw = (force = false) => {
    const files = filesOf();
    const { at, valid } = resolve(tree, state.path);
    if (valid.length !== state.path.length) {
      state = { ...state, path: valid };
      itemPage.offset = 0;
    }
    const body = at.level === 'item' ? itemBody(files) : null;
    const stamp = new Date().toLocaleTimeString([], { hour12: false });
    const rows = process.stdout.rows || 30;
    if (showUsage) {
      const usage = usagePage.page(subs.details(at.item?.ref, at.item?.brain.name), rows - 1);
      paintScreen(['Subs · s/Esc back · q quit' + usagePage.hint, ...usage]);
      lastFrame = '';
      return;
    }
    const footer = subs.lines().slice(0, Math.max(0, rows - 6));
    const height = rows - footer.length;
    const frame = frameFor(tree, state, body && itemPage.page(body, height - 3));
    frame.hint = 's subs · ' + frame.hint + (body ? itemPage.hint : ' · PgUp/PgDn') + ' · o dashboard';
    let lines: string[];
    if (overview) {
      const page = overviewPage.page(overview.lines, height - 2);
      const bar = !process.env.NO_COLOR
        ? `\x1b[1mDashboard\x1b[0m  \x1b[2mo/Esc back · s subs · q quit${overviewPage.hint}\x1b[0m`
        : 'Dashboard  o/Esc back · s subs · q quit' + overviewPage.hint;
      lines = [bar, '', ...page];
    } else {
      lines = renderFrame(frame, { width: Math.min(120, process.stdout.columns || 100), height, color: !process.env.NO_COLOR }, stamp);
    }
    lines.push(...footer);
    rewatch(files);
    const text = lines.join('\n');
    if (!force && text === lastFrame) return;
    lastFrame = text;
    paintScreen(lines);
  };

  /** Re-read the files, then draw. */
  const reload = () => {
    try {
      tree = buildMachine(hubRoots, others);
      void refreshOverview();
    } catch {
      /* keep the last tree; the next tick tries again */
    }
    draw();
  };

  function schedule() {
    if (debounce) return;
    debounce = setTimeout(() => { debounce = null; reload(); }, opts.debounceMs ?? 150);
  }

  const subs = watchSubs(() => draw(true));
  const leave = () => {
    subs.stop();
    if (rawOn) {
      rawOn = false;
      try { process.stdin.setRawMode(false); process.stdin.pause(); } catch { /* gone */ }
    }
    if (alt) {
      alt = false;
      try { process.stdout.write('\x1b[?25h\x1b[?1049l'); } catch { /* the terminal is gone */ }
    }
  };

  return new Promise((resolvePromise, reject) => {
    const resize = () => draw(true);
    let finished = false;
    const finish = (code: number, err?: unknown) => {
      if (finished) return;
      finished = true;
      overview = null;
      if (tick) clearInterval(tick);
      if (debounce) clearTimeout(debounce);
      for (const w of watchers) w.close();
      process.stdout.off('resize', resize);
      process.stdin.off('keypress', onKey);
      for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.off(sig, onSignal);
      process.off('exit', leave);
      leave();
      if (err) reject(err);
      else resolvePromise(code);
    };
    const onSignal = () => finish(0);
    const onKey = (str: string | undefined, k: { name?: string; ctrl?: boolean } = {}) => {
      try {
        const action = keyAction(str, k);
        if (action === 'quit') return finish(0);
        if (str === 's' || (showUsage && action === 'back')) {
          showUsage = !showUsage;
          usagePage.offset = 0;
          return draw(true);
        }
        if (showUsage) {
          if (action) usagePage.move(action);
          return draw(true);
        }
        const { at } = resolve(tree, state.path);
        if (overview) {
          if (k.name === 'o' || action === 'back' || action === 'detail') overview = null;
          else if (action === 'refresh') return reload();
          else if (action) overviewPage.move(action);
          draw(true);
          return;
        }
        if (k.name === 'o') {
          const root = at.brain?.root ?? at.hub?.root ?? here;
          if (root) {
            overviewPage.offset = 0;
            overview = { brain: openBrain(root), lines: ['Loading…'], loading: false };
            draw(true);
            void refreshOverview();
          }
          return;
        }
        if (!action) return;
        if (at.item && itemPage.move(action)) return draw();
        if (action === 'detail' || action === 'open' || action === 'back') itemPage.offset = 0;
        const res = step(tree, state, action, Math.max(1, (process.stdout.rows || 30) - subs.lines().length - 4));
        if (res.quit) return finish(0);
        state = res.state;
        if (action === 'refresh') return reload();
        draw();
      } catch (e) {
        finish(1, e);
      }
    };

    try {
      readline.emitKeypressEvents(process.stdin);
      process.stdin.setRawMode(true);
      process.stdin.resume();
      rawOn = true;
      process.stdout.write('\x1b[?1049h\x1b[?25l');
      alt = true;
      process.once('exit', leave);
      for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, onSignal);
      process.stdin.on('keypress', onKey);
      process.stdout.on('resize', resize);
      draw(true);
      tick = setInterval(() => { try { reload(); } catch (e) { finish(1, e); } }, opts.tickMs ?? 5000);
    } catch (e) {
      finish(1, e);
    }
  });
}
