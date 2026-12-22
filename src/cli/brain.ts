#!/usr/bin/env node
import path from 'node:path';
import { readFileSync, mkdirSync, existsSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { wire, unwire, formatWire, packageRoot } from '../core/wire.js';
import { hubsConnecting, openHubDb, indexHub, readPrioritiesFile, goals as hubGoals } from '../core/hub.js';
import { orderCommand, orderHelp, ORDER_COMMANDS } from './order.js';
import { draftFeedback, fileFeedback, privateHits, KINDS, type Kind } from '../core/feedback.js';
import { openDb } from '../core/sqlite.js';
import { doctor } from '../core/doctor.js';
import { dashboard, showDashboard, working, showWorking, health } from '../core/overview.js';
import { cleanup } from './cleanup.js';
import { refreshCommand, showRefresh } from './refresh.js';
import { planCommand, syncEpic, runCheck, workflowCommand, normalizeWorkflowArgv } from './workflow.js';
import { VERSION } from '../core/version.js';
import { readSettings, getSetting } from '../core/settings.js';
import { meter } from '../core/meter.js';
import { meterOverview, overviewJson } from '../core/meter-hub.js';
import { subsSuffix } from '../core/meter-subs.js';
import { renderMeter, renderOptions, renderOverview } from '../core/meter-render.js';
import { locateBrain, requireBrain } from '../core/brain.js';
import { lintBrain, refresh, planDrift } from '../core/indexer.js';
import {
  openFresh, findRecord, listRecords, searchRecords, runSql, createRecord, updateRecord, supersede,
  initBrain, defaultBrainName, goalsReport, type RecordRow,
} from '../core/ops.js';
import { parseArgs, preflight } from './args.js';
import { claimCommand, jobCommand, meterLive } from './live.js';
import { machineJobs, runMonitor } from '../core/jobs.js';
import { ciCommand } from './ci.js';
import { commandClass, relay, type RelayEvent } from '../core/trace-relay.js';
import { meterNavigate } from './nav.js';

const HELP = `reinstall-brain ${VERSION}: context and project management for agents, as plain markdown in git.

A brain is a repo's brain/ folder: its goals, plans, tasks, decisions and questions, one file each, and the
order of its work. Agents read it at the start of every session and write to it as they work.

Usage: reinstall-brain <command> [options]     (add --json to any read command for machine output)

Read
  list [--type T] [--status S] [--tag X] [--scope P] [--limit N]
  search "<words>" [--limit N]       full-text search over titles, bodies and tags
  show <id>                          one record; also accepts a legacy id such as 512 or #512
  sql "<SELECT ...>"                 read-only SQL over the index (table: records)
  goals [--all]                      goals (ranked ones first, in rank order), how many open tasks serve each,
                                     and tasks that serve none
  ci [list|stats|search WORDS] [--local] [--status STATE]  continuous improvement across this brain and spokes
  ci observe TITLE --key TOPIC --event ID --evidence TEXT --author WHO [--kind friction|success|correction|opportunity]
      [--agent NAME] [--environment HOST] [--model NAME] [--effort LEVEL] [--skill NAME] [--outcome TEXT]
      [--work TYPE] [--provider NAME] [--verified true|false] [--interventions N] [--rework N]
  ci set ID observing|proposed|accepted|implemented|dismissed --reason TEXT --author WHO
  working                            current sessions, stale claims and jobs
  health                             grouped findings for this brain
  meter [<plan:REF|epic:REF>] [--overview] [--json] [--detail] [--once]
                                     how far a plan or epic has come: percent done by agent hours, agent hours
                                     and estimated session hours left (critical path), waiting, parked, unread
                                     states, claimed items (running · agents · time in); in a hub
                                     <spoke>/epic:REF. On a terminal it stays live, redrawing as the files and
                                     brain/.local/progress.jsonl change, until Ctrl-C; it prints once when
                                     stdout is not a terminal, with --json, or with --once. With no ref on a
                                     terminal it is an arrow-key navigator: every hub on this machine, its brains,
                                     their open epics and plans, then one item's live view (Enter/→ open, ←/Esc up,
                                     d detail, o overview, PgUp/PgDn page, q quit). Hours per size
                                     (provisional, measured): settings meter.hours, meter.width, meter.session_overhead;
                                     meter.stop_ask: off turns off the Stop hook's state-word asks

Live progress (events in brain/.local/progress.jsonl; the hooks wire adds record subagents, ask for state words and clear a session's claims when it ends)
  claim task:<id> [--state WORD]     claim a standalone task in its own brain or use <brain>/task:<id>
  claim <plan|epic>:<ref> <item id>  this session works on that item (a slice S12, a phase 8, a unit U4 or 8/U4);
                                     a session may hold several. Alone: list this session's claims
  claim <plan|epic>:<ref> <item id> --state <done|running|blocked|waiting:WHO|parked>
                                     record one state word for an item this session claimed; done also ends
                                     its claim; blocked, waiting and parked quiet the ask until the item moves
  claim --clear [<ref>] [<item id>]  end one claim, or every claim of this session
  job start "<name>" [--for <plan|epic>:<ref> <item id>] --count <measure> [--total N] [--alive <pattern>] [--stall <minutes>]
                                     register a long background job (5+ minutes) and launch a detached monitor;
                                     prints the job id. Measures: lines:<file>, bytes:<file>, files:<dir>[:<glob>],
                                     log:<file>:<regex with one (number) group> (a path with a colon: <file>::<regex>),
                                     or --count-cmd "<command printing a number>" instead of --count (run by the
                                     monitor only, 10 s timeout; the last number on its last line).
                                     --alive: a pgrep -f pattern, the job is finished when no process matches it
                                     (write it '[m]y-job' so it cannot match the shell that waits on it); without
                                     it a count still for 4 x --stall (at least an hour) ends the watch;
                                     --stall: minutes without a change before it is called stalled (15).
                                     A notification goes out once when it finishes, ends or stalls. No --total: no
                                     bar, only count, rate and elapsed. meter shows active jobs at the top
  job stop <id> [--state done|failed] end a job's watch (its monitor exits at its next sample; nothing is killed)
  job list                           this machine's running jobs, in any brain

Order (this brain's own: goals ranked and tasks pinned in brain/priorities.md, keys are bare ids;
a hub that connects this brain uses it for the goals the hub has not ranked)
${orderHelp(false)}
Write
  cleanup [drop|finish REF] [--days N] [--yes] [--author WHO] [--json]
                                     preview stale or finished plans, apply one local change with --yes
  refresh [epic:REF|plan:REF] [--select ID]... [--owner-confirmed] [--yes] [--author WHO] [--json]
                                     reconcile an epic and its plans, one plan, or the whole repo against tasks,
                                     git, claims, jobs, swarm runs and worktrees; reports only. --select names a
                                     finding's safe change (close a task its plan marks done, clear a settled claim,
                                     end a lost job's watch, remove a landed worktree), checked afresh; --yes applies
  plan new TITLE --phase TITLE ... [--scope DIR] [--goal TEXT] [--measure TEXT] [--done-when TEXT] [--author WHO] [--agent NAME]
  plan resume REF                    read phase items, handoff, claims and task state
  plan tick REF PHASE ITEM           mark one checklist item (1-based)
  plan finish REF PHASE --proof TEXT [--author WHO] [--agent NAME]
  plan handoff REF PHASE --note TEXT save evidence, open reviews and next step
  workflow start <plan-ref> <phase> [--run ID] [--run-id ID] [--provider NAME] [--pinned] [--stop TEXT] [--next TEXT] [--worktree PATH]
  workflow checkpoint <run-id> --step <key> [--next TEXT] [--proof TEXT] [--effect-path PATH] [--effect-hash HEX] [--ack]
  workflow event <run-id> --step <key> [--kind pr|manual] [--reconcile] [--yes] [--author WHO]
  workflow resume <run-id> [--step KEY] [--provider NAME] [--available-providers a,b] [--stop-met] [--complete] [--proof TEXT]
  workflow cancel <run-id> [--reason TEXT]
  workflow status [run-id]
  epic sync REF                      reconcile explicit task cells without moving pins
  check [check|test|build] [package] [--inputs DIGEST]   run the project's configured command
  new <type> "<title>" [--body TEXT|--body-file F] [--tag X]... [--parent ID] [--scope P] [--author WHO] [--set field=value]...
                                     a goal takes --set done_when=... --set measure=...; a task --set serves=<goal id>
  set <id> [field=value...] [--log "who: what"] [--body TEXT|--body-file F]
                                     change fields (meta.key=value for nested; "" removes), add a log line, or replace the body
  done <id> [--log "who: what happened"]
  supersede <old-id> <new-id>        the new record replaces the old one

Accounts (several Claude and ChatGPT subscriptions on one machine)
  workers [status|sync|config|preferences|explain|reserve|start|renew|finish|resume]   local capacity and routing
  subs                               the same as sub-switcher, shorter
  sub-switcher                       an arrow-key menu: add accounts, sign in through each one's browser profile,
                                     make VS Code profiles and map them to accounts, switch the terminal, pin folders,
                                     order them on one priority ladder, remove one
  sub [check|add|login|use|default|pin|unpin|env|run|set|usage|ladder|next|vscode|rm|shell-init] ...
                                     the same, scriptable (reinstall-brain sub help)

Maintain
  init [--name NAME] [--no-wire]     create brain/ in the current repository and wire its skill and guide
  wire [--dry-run]                   re-link this repo's skills, session hook and guide lines
  unwire [--dry-run]                 remove what wire added (skill links, hook, CLAUDE.md/AGENTS.md/.gitignore
                                     blocks); brain/ stays. Warns when a hub still connects it
  update                             git pull this install, rebuild, and re-wire every hub
  index [--rebuild]                  refresh the index (every command does this first)
  lint [--fix] [--author WHO]        check every record; exit 1 on errors. --fix closes phase tasks
                                     whose plan file marks the phase done
  context [--agent NAME] [--full] [--plan REF|--goal ID|--topic TEXT]             print what the session hook loads (open tasks, questions, decisions,
                                     goals; a hub's ranking), for agents with no session hook
  where                              print the brain this folder uses
  settings [<key>] [--json]          this project's settings for the brain's skills (rules.epic, swarm.maxAgents…):
                                     brain.yaml's settings:; nothing when unset
  feedback "<what>" [--body TEXT|--body-file F] [--kind bug|nit|idea] [--command CMD] [--yes]
                                     report a rough edge to this tool's GitHub repo, as you (your gh login),
                                     with version and OS. Shows the issue; files it only with --yes
  localdb <name> "<sql>" [--json]    read/write SQL on a skill's own live-state database, brain/.local/<name>.db
  doctor [--fetch]                   check this machine can run the brain, and that it runs the clone's current
                                     build, level with GitHub (--fetch checks GitHub now), with no other copy on PATH
  version
`;

/** Parse field=value pairs. Dotted keys (meta.plan_id=002) set nested values; list fields split on commas; "" removes. */
/** A list field's value: `a,b` or a JSON array `["a","b"]`. */
function listValue(raw: string): string[] {
  const t = raw.trim();
  if (t.startsWith('[')) {
    try {
      const v = JSON.parse(t);
      if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
    } catch {}
  }
  return raw.split(',').map((x) => x.trim()).filter(Boolean);
}

function parseAssignments(pairs: string[]): Record<string, unknown> {
  const changes: Record<string, unknown> = {};
  for (const kv of pairs) {
    const i = kv.indexOf('=');
    if (i < 1) throw new Error(`"${kv}" is not field=value`);
    const key = kv.slice(0, i);
    const raw = kv.slice(i + 1);
    if (key === 'body') throw new Error('the body is not a field: use --body TEXT or --body-file F');
    const value =
      raw === '' ? undefined
      : ['tags', 'blocked_by', 'docs', 'covers'].includes(key) ? listValue(raw)
      : key === 'importance' && /^-?\d+$/.test(raw) ? Number(raw)
      : raw;
    const parts = key.split('.');
    if (parts.length === 1) changes[key] = value;
    else {
      let node = (changes[parts[0]] ??= {}) as Record<string, unknown>;
      for (const part of parts.slice(1, -1)) node = (node[part] ??= {}) as Record<string, unknown>;
      node[parts.at(-1)!] = value;
    }
  }
  return changes;
}

function printRecords(rows: RecordRow[]): void {
  for (const r of rows) console.log(`${r.id}  ${r.type.padEnd(9)} ${r.status.padEnd(10)} ${r.title}`);
  if (rows.length === 0) console.log('(none)');
}

/** `sub` and `sub-switcher` live in tools/sub-switcher (Node standard library, shared with the hooks and
 * cross-model's runner); they parse their own flags. */
function subSwitcher(argv: string[]): number {
  const menu = argv[0] === 'sub-switcher' || argv[0] === 'subs';
  const script = path.join(packageRoot(), 'tools', 'sub-switcher', menu ? 'menu.mjs' : 'sub.mjs');
  const r = spawnSync(process.execPath, [script, ...argv.slice(1)], { stdio: 'inherit' });
  return r.status ?? 1;
}

async function main(argv: string[]): Promise<number> {
  if (argv[0] === 'workers') {
    const workers = await import(pathToFileURL(path.join(packageRoot(), 'tools', 'workers.mjs')).href);
    await workers.workersCommand(argv.slice(1));
    return 0;
  }
  if (argv[0] === 'sub' || argv[0] === 'sub-switcher' || argv[0] === 'subs') return subSwitcher(argv);
  const a = parseArgs(argv[0] === 'workflow' ? normalizeWorkflowArgv(argv) : argv);
  const [cmd, ...pos] = a.positional;
  const stop = preflight(a, 'reinstall-brain', HELP, cmd);
  if (stop !== null) return stop;
  const json = a.flag('json');
  const out = (value: unknown, human: () => void) => (json ? console.log(JSON.stringify(value, null, 2)) : human());

  switch (cmd) {
    case 'doctor': {
      const r = await doctor();
      // Is this the clone's current build, level with GitHub, and the only copy on PATH?
      try {
        const f = JSON.parse(execFileSync(process.execPath, [path.join(packageRoot(), 'scripts', 'freshness.mjs'), '--json', ...(a.flag('fetch') ? ['--fetch'] : [])], { encoding: 'utf8', timeout: 30000 }));
        r.problems.push(...f.problems);
        if (f.problems.length) r.ok = false;
      } catch {}
      out(r, () => {
        console.log(`${r.ok ? 'ok' : 'FAIL'}  reinstall-brain ${r.version} on ${r.runtime}, ${r.platform}`);
        console.log(`    sqlite ${r.sqlite}, fts5 ${r.fts5 ? 'yes' : 'no'}, frontmatter ${r.frontmatter ? 'yes' : 'no'}`);
        for (const p of r.problems) console.log(`    problem: ${p}`);
      });
      return r.ok ? 0 : 1;
    }
    case 'version':
    case '--version': {
      // The version, and the commit dist/ was built from (scripts/freshness.mjs writes the stamp).
      let from = '';
      try {
        from = String(JSON.parse(readFileSync(path.join(packageRoot(), 'dist', '.build-stamp.json'), 'utf8')).head || '').slice(0, 7);
      } catch {}
      console.log(from ? `${VERSION} (built from ${from})` : VERSION);
      return 0;
    }
    case undefined:
    case 'help':
    case '--help':
      process.stdout.write(HELP);
      return 0;
    case 'init': {
      const root = locateBrain() ?? process.cwd();
      const { created, brain } = initBrain(root, a.value('name') ?? defaultBrainName(root));
      const wired = a.flag('no-wire') ? [] : wire(brain.root, brain.config.hub ? 'hub' : 'brain');
      out({ root: brain.root, name: brain.config.name, created, wired }, () => {
        console.log(`brain "${brain.config.name}" at ${path.join(brain.root, 'brain')}`);
        for (const c of created) console.log(`  created ${c}`);
        const w = formatWire(wired);
        if (w) console.log(w);
        if (created.length === 0 && !w) console.log('  already set up; nothing changed');
      });
      return 0;
    }
    case 'wire': {
      const brain = requireBrain();
      const wired = wire(brain.root, brain.config.hub ? 'hub' : 'brain', { dryRun: a.flag('dry-run') });
      out(wired, () => console.log(formatWire(wired) || 'wired; nothing changed'));
      return 0;
    }
    case 'feedback': {
      // Report a rough edge to this package's GitHub repo as the user (their gh login). Public repo:
      // without --yes it only shows the issue; show it to the user, and file it once they agree.
      const title = pos.join(' ').trim();
      if (!title) throw new Error('usage: reinstall-brain feedback "<what went wrong>" [--body TEXT|--body-file F] [--kind bug|nit|idea] [--command CMD] [--yes]');
      const kind = (a.value('kind') ?? 'bug') as Kind;
      if (!KINDS.includes(kind)) throw new Error(`--kind is one of ${KINDS.join(', ')}`);
      const bodyFile = a.value('body-file');
      const body = bodyFile ? readFileSync(bodyFile === '-' ? 0 : bodyFile, 'utf8') : a.value('body');
      const draft = draftFeedback({ title, body, kind, command: a.value('command') });
      const hits = privateHits(draft);
      if (hits.length) {
        process.stderr.write(`reinstall-brain feedback: the issue names ${hits.map((h) => `"${h}"`).join(', ')} from your private-words list, and this repository is public. Rewrite it with generic names.\n`);
        return 1;
      }
      if (!a.flag('yes') || a.flag('dry-run')) {
        out({ filed: false, preview: draft }, () => {
          console.log(`Would file on github.com/${draft.repo} (public), as your gh login:\n\n# ${draft.title}\n\n${draft.body}`);
          console.log('Show this to the user. Once they agree, run the same command with --yes.');
        });
        return 0;
      }
      const r = fileFeedback(draft);
      out(r, () => console.log(r.filed ? `filed: ${r.url}` : `not filed: ${r.error}. The issue text is in ${r.savedTo}, to file by hand.`));
      return r.filed ? 0 : 1;
    }
    case 'context': {
      // The same text the session hook gives agents that have one (Claude Code, Codex): one code path.
      const hook = path.join(packageRoot(), 'hooks', 'session-start.mjs');
      const args = [hook, '--text', '--agent', a.value('agent') ?? 'agent'];
      for (const flag of ['plan','goal','topic']) if(a.value(flag)) args.push('--'+flag,a.value(flag)!);
      if(a.flag('full')) args.push('--full');
      process.stdout.write(execFileSync(process.execPath, args, { cwd: process.cwd(), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '' } }));
      return 0;
    }
    case 'unwire': {
      const brain = requireBrain();
      const done = unwire(brain.root, { dryRun: a.flag('dry-run') });
      const hubs = hubsConnecting(brain.root);
      out({ removed: done, connectedTo: hubs }, () => {
        console.log(formatWire(done) || 'nothing to remove');
        if (hubs.length) console.log(`note: ${hubs.join(', ')} connect${hubs.length === 1 ? 's' : ''} this repo, and a sync there wires it again: reinstall-hub disconnect <name> --hub <hub> first`);
      });
      return 0;
    }
    case 'update': {
      const pkg = packageRoot();
      const run = (cmdName: string, args: string[]) => execFileSync(cmdName, args, { cwd: pkg, stdio: 'inherit', shell: process.platform === 'win32' });
      if (!existsSync(path.join(pkg, '.git'))) throw new Error(`${pkg} is not a git clone; update it the way you installed it`);
      run('git', ['pull', '--ff-only']);
      run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund']);
      run('npm', ['run', 'build']);
      // rb, where the name is free: from the fresh build, as setup.mjs does.
      try {
        const { linkShortName } = await import(pathToFileURL(path.join(pkg, 'dist', 'core', 'alias.js')).href) as typeof import('../core/alias.js');
        let binDir: string | null = null;
        try {
          const prefix = execFileSync('npm', ['prefix', '-g'], { encoding: 'utf8', shell: process.platform === 'win32' }).trim();
          binDir = process.platform === 'win32' ? prefix : path.join(prefix, 'bin');
        } catch { /* npm's prefix unknown: linkShortName says rb was skipped */ }
        const shimDir = path.join(pkg, 'shim');
        console.log(linkShortName({ name: 'rb', target: path.join(pkg, 'dist', 'cli', 'brain.js'), binDir, pathEnv: process.env.PATH ?? '', shimDir: existsSync(shimDir) ? shimDir : undefined }).line);
      } catch (e) {
        console.error(`rb: not checked (${(e as Error).message})`);
      }
      run(process.execPath, [path.join(pkg, 'dist', 'cli', 'hub.js'), 'sync', '--all']);
      return 0;
    }
    case 'localdb': {
      const [name, ...sqlParts] = pos;
      if (!name || !/^[a-z0-9-]+$/.test(name) || !sqlParts.length) throw new Error('usage: reinstall-brain localdb <name> "<sql>"');
      const brain = requireBrain();
      mkdirSync(path.join(brain.dir, '.local'), { recursive: true });
      const db = await openDb(path.join(brain.dir, '.local', `${name}.db`));
      try {
        const sql = sqlParts.join(' ');
        const rows = /^\s*(select|with|pragma)\b/i.test(sql) ? db.prepare(sql).all() : (db.exec(sql), []);
        out(rows, () => { if (rows.length) console.table(rows); });
      } finally {
        db.close();
      }
      return 0;
    }
    case 'where': {
      const brain = requireBrain();
      out({ root: brain.root, dir: brain.dir, name: brain.config.name }, () => console.log(brain.dir));
      return 0;
    }
    case 'ci': return ciCommand(requireBrain(), a);
    case 'working': {
      const w=working(requireBrain());
      out(w,()=>console.log(showWorking(w)));
      return 0;
    }
    case 'meter': {
      if(a.flag('overview')){
        if(pos.length) throw Error('overview takes no reference');
        const suffix = await subsSuffix(json);
        const d=await dashboard(requireBrain(),!!process.stdout.isTTY&&!json);
        out(d,()=>console.log(showDashboard(d) + suffix));
        return 0;
      }
      // Live on a terminal; once when piped (agents run it through a non-TTY Bash), with --json, or --once.
      // --watch (hidden) is an old name for the live view, and only on a terminal: piped, it would never end, so an
      // agent that tries it is refused at once rather than left hanging.
      if (a.flag('watch') && !process.stdout.isTTY) {
        process.stderr.write('reinstall-brain: meter --watch needs a terminal; piped, meter prints once (drop --watch)\n');
        return 2;
      }
      if (a.flag('watch') && json) throw new Error('--json prints once; it does not go with --watch');
      if (!json && !a.flag('once') && process.stdout.isTTY) {
        // No ref: the navigator (machine, hub, brain, one item); a ref: that item's live view.
        if (!pos[0] && process.stdin.isTTY && !a.flag('watch')) return meterNavigate(process.cwd());
        return meterLive(requireBrain(), pos[0] ?? null, a.flag('detail'));
      }
      const suffix = await subsSuffix(json, a.flag('detail'), pos[0], requireBrain().config.name);
      if (!pos[0]) {
        // No ref: every open epic and plan (a hub: its own brain and every spoke).
        const o = meterOverview(requireBrain());
        out(overviewJson(o), () => console.log(renderOverview(o, { ...renderOptions(false), all: a.flag('all') }) + suffix));
        return 0;
      }
      const r = meter(requireBrain(), pos[0]);
      out(r, () => console.log(renderMeter(r, renderOptions(a.flag('detail')), machineJobs()) + suffix));
      return 0;
    }
    case 'job': {
      if (pos[0] === 'monitor') {
        // Run by `job start` as a detached process: `job monitor <id> <progress log>`.
        if (!pos[1] || !pos[2]) throw new Error('job monitor <id> <log> is started by job start');
        await runMonitor(pos[1], pos[2]);
        return 0;
      }
      const res = jobCommand(pos, {
        for: a.value('for'), count: a.value('count'), countCmd: a.value('count-cmd'), total: a.value('total'),
        alive: a.value('alive'), stall: a.value('stall'), state: a.value('state'),
      });
      out(res.json, () => console.log(res.lines.join('\n')));
      return 0;
    }
    case 'claim': {
      const brain = requireBrain();
      // Optional local evidence: only the progress transitions this command actually wrote, with the line's own
      // session, time and state word, so live rows and a later progress-log backfill describe the same events.
      const transitions: RelayEvent[] = [];
      const res = claimCommand(brain, pos, { clear: a.flag('clear'), state: a.value('state'),
        observed(e) {
          if (e.ev !== 'claim' && e.ev !== 'state' && e.ev !== 'clear') return;
          const family = e.kind === 'task' || (typeof e.ref === 'string' && e.ref.startsWith('task:')) ? 'task' : 'plan';
          transitions.push({ type: `${family}.${e.ev}`, session: e.session, ref: e.ref, item: e.item, t: e.t, at: Date.parse(e.t),
            ...(e.ev === 'state' && typeof e.word === 'string' && { state: e.word }) });
        },
      });
      out(res.json, () => console.log(res.lines.join('\n')));
      if (transitions.length) await relay(transitions, brain.root);
      return 0;
    }
    case 'settings': {
      const s = readSettings(requireBrain());
      const v = getSetting(s, pos[0]);
      if (json) console.log(JSON.stringify(v ?? null, null, 2));
      else if (v !== undefined) console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
      return 0;
    }
  }

  const brain = requireBrain();
  if ((ORDER_COMMANDS as readonly string[]).includes(cmd)) {
    // The same code a hub runs across its spokes, on this brain alone (in a hub: on the hub).
    const db = await openHubDb(brain);
    try {
      await indexHub(brain, db);
      return (await orderCommand(cmd, pos, a, brain, db, 'reinstall-brain'))!;
    } finally {
      db.close();
    }
  }
  const opened = await openFresh(brain, cmd === 'index' && a.flag('rebuild'));
  try {
    switch (cmd) {
      case 'health': {
        const report=health(opened);
        out(report,()=>console.log(report.issues.map(i=>i.group+' · '+i.path+' · '+i.message).join('\n')||'No findings'));
        return 0;
      }
      case 'cleanup': {
        const rows = cleanup(opened, pos, a);
        out(rows, () => console.log(rows.map(r => [
          [r.applied ? 'applied' : 'preview', r.action, r.file, r.state, r.age + 'd', r.reason].filter(Boolean).join(' · '),
          ...r.tasks.map(t => '  task  ' + t), ...r.goals.map(g => '  goal (review separately)  ' + g),
        ].join('\n')).join('\n') || 'No cleanup candidates'));
        return 0;
      }
      case 'refresh': {
        const r = await refreshCommand(opened, pos, a);
        out(json ? { ...r.report, selected: r.selected.map((f) => f.id), applied: r.applied } : null, () => console.log(showRefresh(r)));
        return r.applied?.some((x) => !x.ok) ? 1 : 0;
      }
      case 'plan':
      case 'epic':
      case 'check': {
        if(cmd==='epic' && pos[0]!=='sync') throw Error('epic sync <ref>');
        const result=cmd==='plan'?planCommand(opened,pos,a):cmd==='epic'?syncEpic(opened,pos[1]):runCheck(opened,pos[0]??'check',pos[1],a);
        out(result,()=>console.log(JSON.stringify(result,null,2)));
        return 0;
      }
      case 'workflow': {
        const result = await workflowCommand(opened, pos, a);
        out(result, () => console.log(JSON.stringify(result, null, 2)));
        return 0;
      }
      case 'index': {
        const r = opened.refreshed;
        out(r, () => {
          console.log(`indexed ${r.scanned} files: ${r.added} added, ${r.updated} updated, ${r.removed} removed`);
          for (const e of r.errors) console.log(`  error ${e.path}: ${e.error}`);
        });
        return r.errors.length ? 1 : 0;
      }
      case 'list': {
        const rows = listRecords(opened, {
          type: a.value('type'), status: a.value('status'), tag: a.value('tag'), scope: a.value('scope'),
          limit: a.value('limit') ? Number(a.value('limit')) : undefined,
        });
        out(rows, () => printRecords(rows));
        return 0;
      }
      case 'goals': {
        const r = goalsReport(opened, { all: a.flag('all') });
        if (brain.config.hub) {
          // In a hub, roll up spoke tasks covered by or serving hub goals so hub goals don't report 0 open.
          const hdb = await openHubDb(brain);
          try {
            await indexHub(brain, hdb);
            const hg = hubGoals(brain, hdb);
            const byId = new Map(
              [...hg.ranked, ...hg.unranked, ...hg.not_ranked]
                .filter((x) => x.brain === brain.config.name)
                .map((x) => [x.id, x.open_tasks]),
            );
            for (const g of r.goals) {
              const hubCount = byId.get(g.id);
              if (hubCount !== undefined && hubCount > g.open_tasks) g.open_tasks = hubCount;
            }
          } finally {
            hdb.close();
          }
        }
        // This brain's own goal ranking (brain/priorities.md): ranked goals first, in rank order.
        const ranks = readPrioritiesFile(brain).goals.map((k) => k.slice(k.indexOf('/') + 1));
        const rankOf = (id: string) => (ranks.includes(id) ? ranks.indexOf(id) + 1 : null);
        for (const g of r.goals) (g as typeof g & { rank: number | null }).rank = rankOf(g.id);
        r.goals.sort((x, y) => (rankOf(x.id) ?? Infinity) - (rankOf(y.id) ?? Infinity));
        out(r, () => {
          for (const g of r.goals) {
            const f = g.fields;
            const rank = rankOf(g.id);
            console.log(`${rank ? `${rank}. ` : ''}${g.id}  ${g.status === 'active' ? '' : `[${g.status}] `}${g.title}${f.due ? `  (due ${f.due})` : ''}`);
            console.log(`      ${g.open_tasks} open task(s) serve it, ${g.done_tasks} done${f.measure ? `; measure: ${f.measure}` : ''}`);
          }
          if (!r.goals.length) console.log('(no goals yet: reinstall-brain new goal "<the outcome>" --set done_when="..." --set measure="...")');
          console.log(`${r.unserved.length} open task(s) serve no goal`);
        });
        return 0;
      }
      case 'search': {
        if (!pos.length) throw new Error('usage: reinstall-brain search "<words>"');
        const rows = searchRecords(opened, pos.join(' '), a.value('limit') ? Number(a.value('limit')) : 25);
        out(rows, () => {
          for (const r of rows) console.log(`${r.id}  ${r.type.padEnd(9)} ${r.title}\n      ${r.snippet.replace(/\s+/g, ' ')}`);
          if (!rows.length) console.log('(no matches)');
        });
        return 0;
      }
      case 'show': {
        const r = pos[0] ? findRecord(opened, pos[0]) : undefined;
        if (!r) throw new Error(`no record "${pos[0] ?? ''}"`);
        out(r, () => {
          console.log(r.path);
          console.log(JSON.stringify(r.fields, null, 2));
          console.log('');
          console.log(r.body);
        });
        return 0;
      }
      case 'sql': {
        const rows = runSql(opened, pos.join(' '));
        out(rows, () => console.table(rows));
        return 0;
      }
      case 'new': {
        const [type, ...titleParts] = pos;
        if (!type || !titleParts.length) throw new Error('usage: reinstall-brain new <type> "<title>"');
        const bodyFile = a.value('body-file');
        const r = createRecord(opened, {
          type, title: titleParts.join(' '),
          body: bodyFile ? readFileSync(bodyFile === '-' ? 0 : bodyFile, 'utf8') : a.value('body'),
          tags: a.values('tag'), parent: a.value('parent'), scope: a.value('scope'), author: a.value('author'),
          extra: parseAssignments(a.values('set')),
        });
        out(r, () => console.log(`${r.id}  ${r.path}`));
        return 0;
      }
      case 'set': {
        const [ref, ...assignments] = pos;
        const newBody = a.value('body-file') !== undefined ? readFileSync(a.value('body-file') === '-' ? 0 : a.value('body-file')!, 'utf8') : a.value('body');
        if (!ref || (!assignments.length && !a.value('log') && newBody === undefined)) {
          throw new Error('usage: reinstall-brain set <id> [field=value...] [--log "who: what"] [--body TEXT|--body-file F]');
        }
        const r = updateRecord(opened, ref, parseAssignments(assignments), a.value('log'), newBody);
        out(r, () => console.log(`${r.id}  ${r.path}`));
        return 0;
      }
      case 'done': {
        if (!pos[0]) throw new Error('usage: reinstall-brain done <id>');
        const r = updateRecord(opened, pos[0], { status: 'done' }, a.value('log'));
        out(r, () => console.log(`${r.id}  done  ${r.title}`));
        return 0;
      }
      case 'supersede': {
        if (pos.length < 2) throw new Error('usage: reinstall-brain supersede <old-id> <new-id>');
        const r = supersede(opened, pos[0], pos[1]);
        out(r, () => console.log(`${r.old.id} superseded by ${r.replacement.id}`));
        return 0;
      }
      case 'lint': {
        if (a.flag('fix')) {
          // The one fix lint makes: close phase tasks their plan file already marks done.
          for (const d of planDrift(brain, opened.db)) {
            updateRecord(opened, d.id, { status: 'done' }, `${a.value('author') ?? 'reinstall-brain lint --fix'}: closed, ${d.plan} marks phase ${d.phase} done`);
            if (!json) console.log(`closed ${d.id}  ${d.title}`);
          }
          await refresh(brain, opened.db);
        }
        const issues = lintBrain(brain, opened.db);
        const errors = issues.filter((i) => i.level === 'error').length;
        out({ errors, warnings: issues.length - errors, issues }, () => {
          for (const i of issues) console.log(`${i.level === 'error' ? 'error  ' : 'warning'} ${i.path}: ${i.message}`);
          console.log(`${opened.refreshed.scanned} files, ${errors} errors, ${issues.length - errors} warnings`);
        });
        return errors ? 1 : 0;
      }
      default:
        process.stderr.write(`Unknown command: ${cmd}\n\n${HELP}`);
        return 2;
    }
  } finally {
    opened.db.close();
  }
}

// Set the exit code and let Node exit on its own: process.exit() right after a large write to a
// pipe truncates stdout at the pipe buffer (64 KB).
const argv = process.argv.slice(2), started = Date.now();
main(argv).then(
  (code) => {
    process.exitCode = code;
    return traceCommand(argv, started, code);
  },
  (e) => {
    process.stderr.write(`reinstall-brain: ${(e as Error).message}\n`);
    process.exitCode = 1;
    return traceCommand(argv, started, 1);
  },
);

/** Optional local evidence: one event per command with its class (first word only), duration and exit code. */
async function traceCommand(argv: string[], started: number, code: number) {
  try {
    const name = commandClass(argv);
    if (name === 'help' || (name === 'job' && argv.includes('monitor'))) return;
    const root = locateBrain();
    if (root) await relay([{ type: 'command', name, startedAt: started, at: Date.now(), exitCode: code }], root);
  } catch { /* never changes the command's result */ }
}
