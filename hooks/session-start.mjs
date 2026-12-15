#!/usr/bin/env node
// The SessionStart hook: loads what a new agent session needs about this folder's brain,
// as additionalContext. Wired into .claude/settings.json by `reinstall-brain init|wire` and
// `reinstall-hub init|connect|sync`, and into Codex's ~/.codex/hooks.json by setup.mjs (with --agent codex).
// `reinstall-brain context` runs it with --text for agents that have no session hook.
//
//   - a project brain: active goals, active and blocked tasks, open questions, recent decisions (each with its file
//     path, so the agent can link to it), and the conventions for working with the brain.
//   - a brain that keeps its own order (brain/priorities.md): its ranked goals and the top of its order.
//   - a hub: the same for the hub's own brain, plus its projects and goals in rank order and the top
//     of the task order.
//   - upkeep: updates the installed Brain checkout, then links skills, agents and hooks added since wiring.
//   - plan usage: one line with the Claude account's 5-hour and weekly percent used (hooks/usage.mjs).
//
// Node standard library only. It never fails the session: any error becomes a one-line notice.
import { environmentContext } from './environment.mjs';
import fs from 'node:fs';
import { ensureMemory, codexMemoryContext } from './memory.mjs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRAIN_CLI = path.join(PKG, 'dist', 'cli', 'brain.js');
const HUB_CLI = path.join(PKG, 'dist', 'cli', 'hub.js');


const notices = [];
const sections = [];
const notice = (s) => s && notices.push(s);
const guard = (label, fn) => {
  try {
    return fn();
  } catch (e) {
    notice(`⚠️ reinstall-brain session-start (${label}) failed: ${String((e && e.message) || e).split('\n')[0]}`);
    return undefined;
  }
};

// --text prints the context as plain text (`reinstall-brain context` uses it, for agents without a session
// hook); --agent <name> names the agent in the author line (claude by default; codex from Codex's hook).
const argv = process.argv.slice(2);
const TEXT = argv.includes('--text');
const FULL = argv.includes('--full');
const LIMITS = FULL ? {tasks: Infinity,questions: Infinity,decisions: Infinity,ranked: Infinity} : {tasks: 6,questions: 4,decisions: 4,ranked: 4};
const option = key => argv.includes(key) ? argv[argv.indexOf(key)+1] : undefined;

const AGENT = (() => {
  const i = argv.indexOf('--agent');
  return i >= 0 && argv[i + 1] ? argv[i + 1] : 'claude';
})();
const IS_ANTIGRAVITY = AGENT === 'antigravity' || AGENT === 'gemini';

let input = {};
try {
  if (!TEXT && !process.stdin.isTTY) input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
} catch {}
const cwd = process.env.CLAUDE_PROJECT_DIR || input.cwd || (Array.isArray(input.workspacePaths) && input.workspacePaths[0]) || process.cwd();

if (!TEXT) {
  try {
    const { selfUpdate } = await import('./self-update.mjs');
    const result = await selfUpdate(PKG);
    if (result) notice(`🔄 reinstall-brain: ${result}.`);
  } catch {
    notice('⚠️ reinstall-brain could not finish its startup update. Run `reinstall-brain doctor --fetch` to check it.');
  }
}

function cli(script, args) {
  const out = execFileSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000, maxBuffer: 256 * 1024 * 1024 });
  return JSON.parse(out);
}
function git(args, dir) {
  try {
    return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

if (!fs.existsSync(BRAIN_CLI)) {
  notice(`⚠️ reinstall-brain is wired here but not built at ${PKG}. Tell the user, in one line: run \`node ${path.join(PKG, 'setup.mjs')}\`.`);
  emit(notices.join('\n\n'));
  process.exit(0);
}

const where = guard('where', () => {
  try {
    return cli(BRAIN_CLI, ['where', '--json']);
  } catch {
    return null; // no brain here: say nothing
  }
});
if (!where) {
  emit(notices.join('\n\n'));
  process.exit(0);
}
const root = where.root;
const yaml = fs.readFileSync(path.join(root, 'brain', 'brain.yaml'), 'utf8');
const isHub = /^hub:\s*true\s*$/m.test(yaml) || /^(?:spokes|connects):\s*\n\s+-/m.test(yaml);

// ---- upkeep ----
await (async () => { try { await (async () => {
  // Check the build and PATH after the update, including when context is requested with --text.
  const f = await import(new URL('../scripts/freshness.mjs', import.meta.url));
  const lines = f.staleLines();
  if (lines.length) notice(`🔄 ${lines.join(' ')} Tell the user in one line, and offer to run it.`);
})(); } catch (e) { notice(`⚠️ reinstall-brain session-start (freshness) failed: ${String((e && e.message) || e).split('\n')[0]}`); } })();
// A stale build can lack the helper until the next update. Other upkeep still runs.
const isBrainHook = AGENT === 'claude'
  ? await import(new URL('../dist/core/wire.js', import.meta.url)).then(m => m.isBrainHook).catch(() => undefined)
  : undefined;
guard('wiring', () => {
  // A context preview in a development checkout must respect another installation.
  if (TEXT && ['.agents', '.claude'].some(dir => {
    const link = path.join(root, dir, 'skills', 'brain');
    return fs.existsSync(link) && fs.realpathSync(link) !== fs.realpathSync(path.join(PKG, 'skills', 'brain'));
  })) return;
  const want = ['brain', 'ci', 'cross-model', 'next', 'epic', 'plan', 'orchestrate', 'swarm', 'sub-switcher', 'look', 'disk', 'commit', 'brainstorm', ...(isHub ? ['hub'] : [])];
  const agents = (() => { try { return fs.readdirSync(path.join(PKG, 'agents')).filter((n) => n.endsWith('.md')); } catch { return []; } })();
  // The plan-usage reminder and progress hooks, in a folder whose own settings.json carries our session hook (a
  // folder wired before they existed); a session hook wired some other way is left as it is.
  const hookGap = () => {
    if (!isBrainHook) return [];
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(root, '.claude', 'settings.json'), 'utf8'));
      const commands = (event) => (cfg?.hooks?.[event] ?? [])
        .flatMap(g => Array.isArray(g?.hooks) ? g.hooks : [])
        .map(h => typeof h?.command === 'string' ? h.command : '');
      const has = (event, script) => commands(event).some(c => isBrainHook(c, script));
      if (!has('SessionStart', 'session-start.mjs')) return [];
      const out = [];
      if (!has('PreToolUse', 'usage-reminder.mjs')) out.push('the plan-usage reminder hook');
      if (!['SubagentStart', 'SubagentStop', 'Stop', 'SessionEnd'].every(ev => has(ev, 'progress.mjs'))) out.push('the progress hooks');
      // Upgrade older plain node commands to guards on machines without the script.
      const ours = Object.keys(cfg.hooks).flatMap(commands)
        .filter(c => ['session-start.mjs', 'usage-reminder.mjs', 'progress.mjs'].some(script => isBrainHook(c, script)));
      if (ours.some((c) => !c.startsWith('if [ -f '))) out.push('the fail-silent hook commands');
      return out;
    } catch {
      return [];
    }
  };
  const gaps = () => ({
    missing: want.filter((n) => ['.claude', '.agents'].some((d) => !fs.existsSync(path.join(root, d, 'skills', n, 'SKILL.md')))),
    lost: agents.filter((n) => !fs.existsSync(path.join(root, '.claude', 'agents', n))),
    hooks: hookGap(),
  });
  const names = (g) => [...g.missing.map((m) => `the /${m} skill`), ...g.lost.map((n) => `the ${n.replace(/\.md$/, '')} agent`), ...g.hooks].join(', ');
  const before = gaps();
  if (!before.missing.length && !before.lost.length && !before.hooks.length) return;
  // A skill or agent this version added since the folder was wired: link it now (wire is idempotent and
  // never replaces a real folder or file), so every brain has the current set from its next session on.
  let failed = '';
  try {
    cli(BRAIN_CLI, ['wire', '--json']);
  } catch (e) {
    failed = String((e && e.message) || e).split('\n')[0];
  }
  const after = gaps();
  const fixed = {
    missing: before.missing.filter((n) => !after.missing.includes(n)),
    lost: before.lost.filter((n) => !after.lost.includes(n)),
    hooks: before.hooks.filter((n) => !after.hooks.includes(n)),
  };
  if (fixed.missing.length || fixed.lost.length || fixed.hooks.length) notice(`🔌 reinstall-brain linked ${names(fixed)} into this ${isHub ? 'hub' : 'repo'} (new since it was last wired).`);
  if (after.missing.length || after.lost.length || after.hooks.length) notice(`🔌 This ${isHub ? 'hub' : 'repo'} is missing ${names(after)}${failed ? ` and linking failed (${failed})` : ''}. Fix it with \`reinstall-brain wire\` (offer to run it).`);
});

// Worktree placement (machine-wide): /disk's choice, handed to tools/wt-path and tools/worktree-sweep. Only on a
// machine where /disk setup has written its config: elsewhere there is nothing to hand over.
const DISK_CONFIG = process.env.REINSTALL_BRAIN_DISK_CONFIG || path.join(os.homedir(), '.config', 'reinstall-brain', 'disk.json');
if (!TEXT && fs.existsSync(DISK_CONFIG)) guard('worktree config', () => {
  execFileSync(path.join(PKG, 'tools', 'worktree-config'), ['--write'], { stdio: 'ignore', timeout: 20000 });
});

// Use the same project and policy for both agents, even without a companion installer.
guard('project memory', () => {
  const result = ensureMemory(root, { dryRun: TEXT });
  if (result.status === 'blocked') notice(result.lines.join(' '));
  if (!['brain', 'ok'].includes(result.status)) return;
  if (AGENT !== 'claude') sections.push(codexMemoryContext(root));
  if (AGENT === 'claude') sections.push('Keep project memory in brain/memory/. Commit your own memory changes and MEMORY.md index entries together before finishing.');
});

// ---- plan usage: one line (hooks/usage.mjs); nothing when there is no figure ----
// A minute-old cache answers at once; else a live read gets a second, then a figure up to half an hour old
// does and a background refresh fills the cache for the next read. Claude and Antigravity/Gemini accounts.
const usageLine = await (async () => {
  try {
    const u = await import(new URL('./usage.mjs', import.meta.url));
    u.warmSubscriptions();
    if (AGENT !== 'claude' && !IS_ANTIGRAVITY) return '';
    if (IS_ANTIGRAVITY) {
      const figures = await u.antigravityFigures({ budgetMs: 1500, staleMs: 30 * 60_000 });
      return u.sessionLine(figures, u.settings().threshold, null);
    }
    const { figures, threshold, room } = await u.look({ budgetMs: 1000, staleMs: 30 * 60_000, background: true });
    return u.sessionLine(figures, threshold, room);
  } catch {
    return '';
  }
})();

// ---- the brain ----
guard('brain', () => {
  const all = cli(BRAIN_CLI, ['list', '--status', 'active', '--json']);
  const blocked = cli(BRAIN_CLI, ['list', '--status', 'blocked', '--json']);
  const plan=option('--plan'), goal=option('--goal'), topic=option('--topic');
  const matches=new Set();
  if (topic) for(const r of cli(BRAIN_CLI,['search',topic,'--limit','100','--json'])) {
    matches.add(r.id);
    let current=r;
    const seen=new Set();
    while(current.status==='superseded'&&current.fields?.superseded_by&&!seen.has(current.id)){
      seen.add(current.id);
      current=cli(BRAIN_CLI,['show',String(current.fields.superseded_by),'--json']);
      matches.add(current.id);
    }
  }
  if(plan || goal) for(const r of [...all,...blocked]) {
    const f=r.fields??{}, m=f.meta??{};
    if ((plan && [m.plan_id,m.plan_path].includes(plan)) || (goal && [r.id,f.serves].includes(goal))) matches.add(r.id);
  }
  if(plan || goal || topic) {
    for(const r of all) if(matches.has(r.id)) {
      for(const id of [r.fields?.serves,r.fields?.parent,...(r.fields?.blocked_by??[])]) if(id) matches.add(id);
    }
    for(const r of all) if(matches.has(r.fields?.parent)) matches.add(r.id);
  }
  const active=(plan||goal||topic)?all.filter(r=>matches.has(r.id)):all;
  active.sort((a,b)=>Number(!!b.fields?.left_off)-Number(!!a.fields?.left_off)||String(a.fields?.due??'9999').localeCompare(String(b.fields?.due??'9999')));

  const line = (r, extra = '') => {
    const f = r.fields || {};
    const who = f.assignee ? ` @${f.assignee}` : '';
    const legacy = f.legacy_id ? ` (#${f.legacy_id})` : '';
    return `- ${r.id}${legacy} ${r.title}${f.left_off?' · '+f.left_off:''}${who}${extra} · ${r.path}`;
  };
  const capped = (rows, n, more, fmt = (r) => line(r)) => {
    const out = rows.slice(0, n).map(fmt);
    if (rows.length > n) out.push(`- … ${rows.length - n} more: ${more}`);
    return out.join('\n');
  };
  const tasks = active.filter((r) => r.type === 'task');
  const blockedTasks = blocked.filter((r) => r.type === 'task' && (!(topic||plan||goal) || matches.has(r.id) || goal && r.fields?.serves===goal || plan && r.fields?.meta?.plan_id===plan));
  const questions = active.filter((r) => r.type === 'question');
  const decisions = active.filter((r) => r.type === 'decision');
  const goals = active.filter((r) => r.type === 'goal');
  let s = `## ${isHub ? 'Hub' : 'Brain'}: ${where.name} (auto-loaded at session start)\n\nRecords are in brain/, one markdown file each.`;
  const owner = git(['config', 'user.name'], root);
  if (owner) s += ` Write as \`--author "${AGENT} (for ${owner})"\`.`;
  if (goals.length) {
    s += `\n\n### Goals\n${goals.slice(0,LIMITS.ranked).map((g) => {
      const f = g.fields || {};
      return `- ${g.id} ${g.title}${f.due ? ` (due ${f.due})` : ''}${f.measure ? `; measure: ${f.measure}` : ''} · ${g.path}`;
    }).join('\n')}\nA task names the goal it serves with \`serves: <goal id>\`.`;
  }
  s += `\n\n### Active tasks\n${tasks.length ? capped(tasks, LIMITS.tasks, 'reinstall-brain list --type task --status active') : 'None.'}`;
  if (blockedTasks.length) {
    s += `\n\n### Blocked tasks\n${capped(blockedTasks, LIMITS.tasks, 'reinstall-brain list --type task --status blocked', (r) => {
      const by = (r.fields && r.fields.blocked_by) || [];
      return line(r, by.length ? ` (waits on ${by.join(', ')})` : '');
    })}`;
  }
  if (questions.length) s += `\n\n### Open questions\n${capped(questions, LIMITS.questions, 'reinstall-brain list --type question --status active')}`;
  if (decisions.length) s += `\n\n### Recent decisions\n${capped(decisions, LIMITS.decisions, 'reinstall-brain list --type decision --status active')}`;
  if(!FULL) s+='\n\nMore: rb context --full | --topic | --goal | --plan';
  sections.push(s);
});
guard('activity',()=>{
  const w=cli(BRAIN_CLI,['working','--json']);
  const lines=[...w.claims.filter(c=>c.status==='live').map(c=>c.ref+' '+c.item+' · '+c.session.slice(0,8)+' · '+(c.word??'working')),...w.jobs.map(j=>j.name+' · '+j.state)];
  if(lines.length) sections.push('### Concurrent work\n'+lines.slice(0,LIMITS.tasks).join('\n'));
});

// ---- a brain's own order (parity): when it ranks goals or pins tasks in its own priorities.md ----
if (!isHub && fs.existsSync(path.join(root, 'brain', 'priorities.md'))) {
  guard('order', () => {
    const goals = cli(BRAIN_CLI, ['goals', '--json']).goals.filter((g) => g.rank);
    const pr = cli(BRAIN_CLI, ['priorities', '--json']);
    if (!goals.length && !pr.ranked.some((i) => i.pinned)) return;
    let s = `## This brain's order\n\nThis brain ranks its own goals and pins its own tasks in \`brain/priorities.md\` (\`reinstall-brain place-goal\`, \`place\`); every other open task follows: goal rank, then plan, then due date and age. \`reinstall-brain priorities\` prints it.`;
    if (goals.length) s += `\n\n### Goals, ranked\n${goals.map((g) => `${g.rank}. ${g.id} ${g.title}${g.fields && g.fields.measure ? ` (measure: ${g.fields.measure})` : ''} · ${g.path}`).join('\n')}`;
    s += `\n\n### Top of the order\n${pr.ranked.slice(0, LIMITS.ranked).map((i) => `${i.rank}.${i.pinned ? ' (pinned)' : ''} ${i.key} ${i.title}${i.goal_title ? ` (for: ${i.goal_title})` : ''} · ${i.file}`).join('\n')}`;
    if (pr.ranked.length > LIMITS.ranked) s += `\n- … ${pr.ranked.length - LIMITS.ranked} more: reinstall-brain priorities`;
    sections.push(s);
  });
}

// ---- the hub ----
if (isHub) {
  guard('hub', () => {
    const pr = cli(HUB_CLI, ['priorities', '--json', '--hub', root]);
    const projects = cli(HUB_CLI, ['projects', '--json', '--hub', root]) || [];
    const status = cli(HUB_CLI, ['status', '--json', '--hub', root]);
    const goals = cli(HUB_CLI, ['goals', '--json', '--hub', root]);
    const brains = (status.brains || []).filter((b) => b.name !== where.name);
    const missing = brains.filter((b) => b.error);
    const pins = pr.ranked.filter((i) => i.pinned).length;
    let s = `## This folder is a hub\n\nIt connects ${brains.length} brain(s).`;
    if (missing.length) s += ` Not readable on this machine: ${missing.map((b) => `${b.name} (${b.error})`).join('; ')}.`;
    s += ` Open tasks: ${pr.ranked.length}, ordered by project rank, then goal rank, then plan; ${pins} pinned ahead of that. Read \`brain/HUB.md\` before changing the ranking; the \`/hub\` skill runs setup and prioritizing.`;
    const unserved = pr.ranked.filter((i) => !i.goal).length;
    s += ` Open goals: ${goals.ranked.length} ranked, ${goals.unranked.length} not ranked. Open tasks serving no goal: ${unserved}.`;
    if (projects.length) s += `\n\n### Projects, ranked\n${projects.map((p) => `${p.rank}. ${p.name} (${p.open_tasks} open${p.pins ? `, ${p.pins} pinned` : ''})`).join('\n')}`;
    if (goals.ranked.length) {
      s += `\n\n### Goals, ranked\n${goals.ranked.map((g) => `${g.rank}. ${g.key} ${g.title} (${g.level}, ${g.open_tasks} open task(s)${g.measure ? `; measure: ${g.measure}` : ''}) · ${g.file}`).join('\n')}`;
    }
    if (pr.ranked.length) {
      s += `\n\n### Top of the order\n${pr.ranked.slice(0, LIMITS.ranked).map((i) => `${i.rank}.${i.pinned ? ' (pinned)' : ''} ${i.key} ${i.title}${i.goal_title ? ` (for: ${i.goal_title})` : ''} · ${i.file}`).join('\n')}`;
      if (pr.ranked.length > LIMITS.ranked) s += `\n- … ${pr.ranked.length - LIMITS.ranked} more: reinstall-hub priorities`;
    }
    sections.push(s);
  });
}

sections.push(environmentContext({ agent: AGENT, input }));
const guide = guard('guide', () => fs.readFileSync(path.join(PKG, 'guide', 'session.md'), 'utf8').trim());
if (guide) sections.push(guide.replaceAll('<agent>', () => AGENT));
emit([notices.join('\n\n'), usageLine, ...sections].filter(Boolean).join('\n\n'));

function emit(ctx) {
  if (TEXT) process.stdout.write(ctx ? `${ctx}\n` : '');
  else if (IS_ANTIGRAVITY) process.stdout.write(JSON.stringify(ctx ? { injectSteps: [{ systemMessage: { systemMessage: ctx } }] } : {}) + '\n');
  else process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: ctx } }) + '\n');
}
