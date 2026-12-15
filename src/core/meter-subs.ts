import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { packageRoot } from './wire.js';
import { bar } from './meter-render.js';

type Sub = { provider: string; nickname: string; plan: string; five: number | null; week: number | null };

export async function readSubs(): Promise<Sub[]> {
  try {
    const usage = await import(pathToFileURL(path.join(packageRoot(), 'hooks/usage.mjs')).href);
    return await usage.meterSubscriptions();
  } catch {
    return [];
  }
}

export function renderSubs(rows: Sub[], width = process.stdout.columns || 100): string[] {
  if (!rows.length) return [];
  const clean = (s: string) => String(s).replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
  const names = rows.map(r => {
    const plan = clean(r.plan).replace(/^prolite$/i, 'Pro Lite').replace(/^./, c => c.toUpperCase());
    return [r.provider, plan || 'tier unknown', clean(r.nickname)].filter(Boolean).join(' ');
  });
  const label = Math.min(Math.max(...names.map(n => n.length)), Math.max(12, width - 44));
  const size = Math.max(3, Math.min(14, Math.floor((width - label - 24) / 2)));
  const window = (key: string, used: number | null) => used === null ? '' :
    key + ' ' + bar(used / 100, 0, size, (_, s) => s) + ' ' + String(used).padStart(3) + '%';
  return ['', 'Subs · used', ...rows.map((r, i) => {
    const name = names[i].length > label ? names[i].slice(0, label - 1) + '…' : names[i];
    const bars = [window('5h', r.five), window('week', r.week)].filter(Boolean);
    return name.padEnd(label) + '  ' + (bars.join('  ') || 'usage unavailable');
  })];
}

export async function subsSuffix(json: boolean) {
  return json ? '' : renderSubs(await readSubs()).join('\n').replace(/^\n/, '\n\n');
}

export function watchSubs(redraw: () => void) {
  let rows: Sub[] = [];
  let stopped = false;
  const refresh = async () => {
    const next = await readSubs();
    if (stopped) return;
    rows = next;
    redraw();
  };
  void refresh();
  const timer = setInterval(refresh, 60_000);
  return {
    lines: () => renderSubs(rows),
    stop() { stopped = true; clearInterval(timer); },
  };
}
