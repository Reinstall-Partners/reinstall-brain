import {dashboard,showDashboard} from '../core/overview.js';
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
  let summary:string[]|null=null;
  let scroll=0;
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
      return renderMeter(r, { ...renderOptions(state.detail), width: Math.min(120, Math.max(80, process.stdout.columns || 100)) }).split('\n');
    } catch (e) {
      return [String((e as Error)?.message ?? e).split('\n')[0]];
    }
  };

  const draw = (force = false) => {
    const files = filesOf();
    const { at, valid } = resolve(tree, state.path);
    if (valid.length !== state.path.length) state = { ...state, path: valid };
    const body = at.level === 'item' ? itemBody(files) : null;
    const frame = frameFor(tree, state, body);
    const stamp = new Date().toLocaleTimeString([], { hour12: false });
    const footer = subs.lines();
    const height = (process.stdout.rows || 30) - footer.length - 1;
    const lines = renderFrame(frame, { width: Math.min(120, Math.max(80, process.stdout.columns || 100)), height, color: !process.env.NO_COLOR }, stamp);
    if(summary) lines.splice(0,lines.length,'Overview · ↑↓ scroll · o/Esc back · q quit',...summary.slice(scroll,scroll+Math.max(1,height-1)));
    else if(lines.length) lines[lines.length-1]=(lines.at(-1)??'')+'  o overview';
    lines.push(...footer);
    rewatch(files);
    const text = lines.join('\n');
    if (!force && text === lastFrame) return;
    lastFrame = text;
    process.stdout.write(`\x1b[H${lines.map((l) => `${l}\x1b[K`).join('\n')}\n\x1b[J`);
  };

  /** Re-read the files, then draw. */
  const reload = () => {
    try {
      tree = buildMachine(hubRoots, others);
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
        if(summary&&!k.ctrl&&k.name!=='q'){
          if(k.name==='escape'||k.name==='o'||k.name==='left') summary=null;
          else scroll=Math.max(0,Math.min(summary.length-1,scroll+(k.name==='up'?-1:k.name==='down'?1:0)));
          draw(true);return;
        }
        if(k.name==='o'){
          const {at}=resolve(tree,state.path);
          const root=at.item?.brain.root??at.brain?.root??at.hub?.root??locateBrain(cwd);
          if(root) void dashboard(openBrain(root),true).then(d=>{if(!finished){summary=showDashboard(d).split('\n');scroll=0;draw(true)}}).catch(err=>finish(1,err));
          return;
        }
        const action = keyAction(str, k);
        if (!action) return;
        const res = step(tree, state, action, Math.max(1, (process.stdout.rows || 30) - subs.lines().length - 6));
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
