#!/usr/bin/env node
import { VERSION } from '../core/version.js';
import { parseArgs, preflight } from './args.js';
import {
  locateHub, saveHub, openHubDb, indexHub, unrank,
  initHub, connectRepo, disconnectRepo, syncHub, listHubs, readRegistry, forgetHub, devFolder, setDevFolder, goals, cover,
  projects, placeProject, moveRecord,
} from '../core/hub.js';
import { orderCommand, orderHelp, position } from './order.js';
import { formatWire } from '../core/wire.js';
import { expandHome, locateBrain, openBrain } from '../core/brain.js';

const HELP = `reinstall-hub ${VERSION}: one order of work across every project's brain, and what to work on now.

A hub is a brain whose brain.yaml lists other brains, its spokes, under spokes:. You rank projects (the
order of spokes:) and goals; every open task then takes its place: project, then goal, then plan
(phases together, in order), then due date and age. Pin a task (place) to put it ahead of that. A spoke
may keep its own order (reinstall-brain place, place-goal): it sorts the goals the hub has not ranked.

A machine can have many hubs. A command acts on --hub <name|path>, else the hub folder you are in,
else REINSTALL_HUB, else the default hub (reinstall-hub use).

Usage: reinstall-hub <command> [--hub NAME|PATH] [--json]

Set up
  init [folder] [--name NAME] [--default] [--dry-run]   create a hub (or adopt a folder), register it, wire its skills
  connect <repo> [--name NAME]     connect a project repo as a spoke (sets up its brain if it has none) and wire it;
                                   a bare name is looked for in the dev folder
  disconnect <name>                remove a brain from this hub (its own wiring stays)
  sync [--all]                     re-wire this hub (or every hub) and its spoke repos
  list                             the hubs on this machine
  forget <name|path>               take a hub off this machine's list (init adds it; the folder stays)
  use <name|path>                  make a hub the default
  dev [folder]                     the dev folder, where this machine keeps its project repos (default ~/dev);
                                   with a folder, save it

Work
  index                            refresh every spoke brain and the hub's combined index
  goals                            ranked goals, then unranked open goals, with open tasks serving each
  cover <hub goal key> <brain/id>  a hub goal covers a project goal or task (uncover to remove)
  move <brain/id> <to-brain> [--author WHO]   move a record to another brain (keeps its id; the hub follows)
  projects                         your projects in rank order, with open and pinned tasks
  place-project <name> --top|--bottom|--at N|--above NAME|--below NAME [--drop-pins]
  status                           each spoke brain: records and problems
  version

Order (the same commands reinstall-brain runs on one brain)
${orderHelp(true)}
`;

async function main(argv: string[]): Promise<number> {
  const a = parseArgs(argv);
  const [cmd, ...pos] = a.positional;
  const stop = preflight(a, 'reinstall-hub', HELP, cmd);
  if (stop !== null) return stop;
  const json = a.flag('json');
  const out = (value: unknown, human: () => void) => (json ? console.log(JSON.stringify(value, null, 2)) : human());

  if (cmd === undefined || cmd === 'help' || cmd === '--help') {
    process.stdout.write(HELP);
    return 0;
  }
  if (cmd === 'version' || cmd === '--version') {
    console.log(VERSION);
    return 0;
  }
  if (cmd === 'use') {
    if (!pos[0]) throw new Error('usage: reinstall-hub use <name or path>');
    const root = saveHub(pos[0]);
    console.log(`default hub: ${root}`);
    return 0;
  }
  if (cmd === 'dev') {
    if (pos[0]) setDevFolder(pos[0]);
    const d = devFolder();
    out(d, () => console.log(`${d.path}${d.set ? '' : '   (default: save one with reinstall-hub dev <folder>)'}${d.exists ? '' : '   (missing)'}`));
    return 0;
  }
  if (cmd === 'forget') {
    if (!pos[0]) throw new Error('usage: reinstall-hub forget <name or path>');
    const gone = forgetHub(pos[0]);
    out({ forgotten: gone ?? null }, () => console.log(gone ? `forgot ${gone.name} (${gone.path}); its folder is untouched` : `no hub named ${pos[0]} on this machine`));
    return gone ? 0 : 1;
  }
  if (cmd === 'list') {
    const hubs = listHubs();
    out(hubs, () => {
      for (const h of hubs) console.log(`${h.default ? '*' : ' '} ${h.name.padEnd(24)} ${h.path}${h.ok ? '' : '   (missing)'}`);
      if (!hubs.length) console.log('(no hubs yet: reinstall-hub init <folder>)');
    });
    return 0;
  }
  if (cmd === 'init') {
    const r = initHub(pos[0] ?? '.', { name: a.value('name'), makeDefault: a.flag('default'), dryRun: a.flag('dry-run') });
    out({ hub: r.hub.config.name, root: r.hub.root, adopted: r.adopted, created: r.created, wired: r.wired }, () => {
      console.log(`${r.adopted ? 'adopted' : 'created'} hub ${r.hub.config.name} at ${r.hub.root}`);
      for (const c of r.created) console.log(`  [create] ${c}`);
      const w = formatWire(r.wired);
      if (w) console.log(w);
      console.log(`\nNext: reinstall-hub connect <repo> for each project, or open this folder with your agent and run /hub.`);
    });
    return 0;
  }
  if (cmd === 'sync' && a.flag('all')) {
    const reg = readRegistry();
    const results: any[] = [];
    for (const h of reg.hubs) {
      const root = locateBrain(expandHome(h.path));
      if (!root) {
        results.push({ hub: h.name, error: `missing (${h.path})` });
        continue;
      }
      results.push(syncHub(openBrain(root)));
    }
    out(results, () => printSync(results));
    return 0;
  }

  const hub = locateHub(a.value('hub'));
  if (cmd === 'connect') {
    if (!pos[0]) throw new Error('usage: reinstall-hub connect <repo folder> [--name NAME]');
    const r = connectRepo(hub, pos[0], { name: a.value('name') });
    out(r, () => {
      console.log(`${r.already ? 'already connected' : 'connected'}: ${r.name} (${r.root})${r.createdBrain ? ', with a new brain' : ''}`);
      const w = formatWire(r.wired);
      if (w) console.log(w);
      if (r.kit) console.log(`[kit] this hub's kit is not installed there yet. To install it: cd ${r.root} && ${r.kit.install}`);
    });
    return 0;
  }
  if (cmd === 'disconnect') {
    const ok = disconnectRepo(hub, pos[0] ?? '');
    out({ removed: ok }, () => console.log(ok ? `disconnected ${pos[0]} (its own wiring stays; it may belong to another hub)` : `${pos[0]} is not connected to ${hub.config.name}`));
    return ok ? 0 : 1;
  }
  if (cmd === 'sync') {
    const r = syncHub(hub);
    out([r], () => printSync([r]));
    return 0;
  }
  const db = await openHubDb(hub);
  try {
    // Every command reads fresh data: brains are small and indexing is incremental.
    const indexed = await indexHub(hub, db);
    const ordered = await orderCommand(cmd, pos, a, hub, db, 'reinstall-hub');
    if (ordered !== null) return ordered;
    switch (cmd) {
      case 'index':
      case 'status': {
        out(indexed, () => {
          for (const b of indexed.brains) console.log(`${b.name.padEnd(24)} ${String(b.records).padStart(5)} records${b.error ? `   ${b.error}` : ''}`);
        });
        return indexed.brains.some((b) => b.error) && cmd === 'status' ? 1 : 0;
      }
      case 'projects': {
        const r = projects(hub, db);
        out(r, () => {
          for (const p of r) console.log(`${String(p.rank).padStart(3)}. ${p.name.padEnd(28)} ${String(p.open_tasks).padStart(4)} open${p.pins ? `, ${p.pins} pinned` : ''}${p.error ? `   ${p.error}` : ''}`);
        });
        return 0;
      }
      case 'place-project': {
        const name = pos[0];
        if (!name) throw new Error('usage: reinstall-hub place-project <name> --top|--bottom|--at N|--above NAME|--below NAME [--drop-pins]');
        const r = placeProject(hub, db, name, position(a));
        let pins = r.pins;
        if (a.flag('drop-pins') && pins.length) {
          for (const k of pins) unrank(hub, db, k);
          pins = [];
        }
        out({ name, rank: r.rank, pins }, () => {
          console.log(`${name} is project #${r.rank}`);
          if (pins.length) console.log(`${pins.length} pinned task(s) still go ahead of the new order: ${pins.join(', ')}\n(reinstall-hub unrank <key>, or re-run with --drop-pins)`);
        });
        return 0;
      }
      case 'goals': {
        const r = goals(hub, db, { prune: true });
        out(r, () => {
          const show = (g: any, lead: string) => console.log(`${lead} ${g.key.padEnd(30)} ${g.title}${g.due ? `  (due ${g.due})` : ''}  [${g.level}, ${g.open_tasks} open task(s)]`);
          for (const g of r.ranked) show(g, `${String(g.rank).padStart(3)}.`);
          if (r.unranked.length) console.log(r.ranked.length ? '\nnot ranked yet:' : 'not ranked yet:');
          for (const g of r.unranked) show(g, '    ');
          if (r.not_ranked.length) console.log(`\nkept out of the ranking (ranking: off): ${r.not_ranked.map((g: any) => g.title).join('; ')}`);
          if (!r.ranked.length && !r.unranked.length) console.log('(no goals yet: reinstall-brain new goal "<the outcome>" in the hub or a project)');
        });
        return 0;
      }
      case 'move': {
        if (pos.length < 2) throw new Error('usage: reinstall-hub move <brain/id> <to-brain> [--author WHO]');
        const r = await moveRecord(hub, db, pos[0], pos[1], { author: a.value('author') });
        out(r, () => {
          console.log(`moved ${r.from} -> ${r.to}  (${r.file})`);
          if (r.covers.length) console.log(`  repointed in ${r.covers.join(', ')}`);
          if (r.pinned) console.log('  repointed its pin in priorities.md');
        });
        return 0;
      }
      case 'cover':
      case 'uncover': {
        if (pos.length < 2) throw new Error(`usage: reinstall-hub ${cmd} <hub goal key> <brain/id>`);
        const next = await cover(hub, db, pos[0], pos[1], cmd === 'uncover');
        out({ goal: pos[0], covers: next }, () => console.log(`${pos[0]} covers ${next.length ? next.join(', ') : 'nothing'}`));
        return 0;
      }
      default:
        process.stderr.write(`Unknown command: ${cmd}\n\n${HELP}`);
        return 2;
    }
  } finally {
    db.close();
  }
}

function printSync(results: any[]): void {
  for (const r of results) {
    if (r.error) {
      console.log(`${r.hub}: ${r.error}`);
      continue;
    }
    console.log(`${r.hub}:`);
    for (const l of r.lines) {
      const w = formatWire(l.wired, '    ');
      console.log(`  ${l.where}: ${l.error ?? (w ? 'updated' : 'ok')}`);
      if (w) console.log(w);
    }
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    process.stderr.write(`reinstall-hub: ${(e as Error).message}\n`);
    process.exitCode = 1;
  },
);
