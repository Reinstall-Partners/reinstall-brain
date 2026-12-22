#!/usr/bin/env node
// The live-progress hooks (`reinstall-brain claim`, `meter`): one script for four Claude Code hook events,
// told apart by the input's hook_event_name. They act only for a session that holds a claim; with none they
// read one file (or none) and write nothing.
//
//   SubagentStart  appends agent_start (agent_id, agent_type) to brain/.local/progress.jsonl
//   SubagentStop   appends agent_stop with the agent's duration
//   Stop           for each claimed item: one its file marks done or dropped gets a `clear` (the claim is over);
//                  one whose lines changed since the claim, the last answer or the last change seen gets a
//                  `moved` event (the new baseline); one that did not move is asked about (askDue in
//                  src/core/progress.ts): a fresh claim after 5 minutes, after `running` only after
//                  max(45 minutes, the item's expected session hours), after blocked, waiting:<who> or parked
//                  never until the item moves in its file. The asks go out together as one block with a line
//                  per item: give one state word with `reinstall-brain claim <ref> <id> --state <word>`. It never
//                  asks while stop_hook_active is set, so it cannot loop, nor when the brain's settings say
//                  `meter.stop_ask: off`, and it never edits the plan or epic.
//   SessionEnd     writes a `clear` for every open claim of the session, so a closed session stops reading as running
//
// The session is the input's session_id (Claude Code's; subagents share it), else the environment's
// (see sessionId in src/core/progress.ts). Wired into .claude/settings.json by `reinstall-brain wire` and
// removed by `unwire`. Any error is silence and exit 0: a hook never fails the turn or the tool call.
// When an optional local trace store is installed, the hook's own error or near-timeout is reported to it as a
// hook event (src/core/trace-relay.ts), so a broken hook shows as a coverage gap.
import fs from 'node:fs';
import path from 'node:path';

let input = {};
try {
  if (!process.stdin.isTTY) input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
} catch {}
const body = async () => {
  const event = input.hook_event_name;
  if (['SubagentStart', 'SubagentStop', 'Stop', 'SessionEnd'].includes(event) && !(event === 'Stop' && input.stop_hook_active)) {
    const dist = new URL('../dist/core/', import.meta.url);
    const p = await import(new URL('progress.js', dist));
    const { locateBrain } = await import(new URL('brain.js', dist));
    const session = input.session_id || p.sessionId();
    const root = locateBrain(input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd());
    const own = root ? p.progressLog(path.join(root, 'brain')) : null;
    if (own && fs.existsSync(own)) {
      const events = p.readEvents(own, session);
      const now = Date.now();
      const claims = p.activity(events, now).claims.filter((c) => c.session === session);
      if (claims.length) {
        const logOf = (c) => p.progressLog(path.join(c.root, 'brain'));
        const logs = [own, ...claims.map(logOf)];
        if (event === 'SubagentStart' && input.agent_id) {
          p.appendEvent(logs, { ev: 'agent_start', session, agent: String(input.agent_id), type: input.agent_type ? String(input.agent_type) : undefined });
        } else if (event === 'SubagentStop' && input.agent_id) {
          const start = events.filter((e) => e.ev === 'agent_start' && e.agent === String(input.agent_id)).at(-1);
          if (start) p.appendEvent(logs, { ev: 'agent_stop', session, agent: String(input.agent_id), type: input.agent_type ? String(input.agent_type) : undefined, ms: now - Date.parse(start.t) });
        } else if (event === 'SessionEnd') {
          p.appendEvent(logs, { ev: 'clear', session });
        } else if (event === 'Stop' && !(await stopAskOff(dist, root))) {
          const { meterFile, meterHours, findItem, itemMark, expectedSessionHours } = await import(new URL('meter.js', dist));
          // Each file read once, however many of its items are claimed. Marks are taken as `claim` takes them (the
          // default hours: hours change no mark); the expected session hours use the brain's own meter settings.
          const reports = new Map();
          const report = (c, sized) => {
            const k = `${sized ? 'h' : 'm'}\u0000${c.file}`;
            if (!reports.has(k)) {
              const hours = sized ? meterHours({ root: c.root, dir: path.join(c.root, 'brain') }) : undefined;
              reports.set(k, meterFile(c.file, c.kind, { root: c.root, hours }));
            }
            return reports.get(k);
          };
          const readTask = claims.some((c) => c.kind === 'task') ? (await import(new URL('record.js', dist))).readRecordFile : null;
          const look = (c) => {
            try {
              if (c.kind === 'task') return { node: { state: readTask(c.file).fields.status }, mark: p.taskMark(c.file) };
              const f = findItem(report(c, false).root, c.kind, c.item);
              return 'error' in f ? null : { node: f.node, mark: itemMark(f.node) };
            } catch {
              return null;
            }
          };
          const expected = (c) => {
            if (c.kind === 'task') return 0;
            try {
              const r = report(c, true);
              const f = findItem(r.root, c.kind, c.item);
              return 'error' in f ? 0 : expectedSessionHours(f.node, r.hours_per_size);
            } catch {
              return 0;
            }
          };
          const ask = [];
          for (const c of claims) {
            const cur = look(c);
            if (cur === null) continue;
            if (cur.node.state === 'done' || cur.node.state === 'dropped') {
              // The file says it is finished: end the claim rather than ask.
              p.appendEvent([own, logOf(c)], { ev: 'clear', session, ref: c.ref, file: c.file, item: c.item });
            } else if (cur.mark !== c.mark) {
              p.appendEvent([own, logOf(c)], { ev: 'moved', session, ref: c.ref, file: c.file, item: c.item, mark: cur.mark });
            } else if (p.askDue(c, now, c.word === 'running' ? expected(c) : 0)) {
              ask.push(c);
            }
          }
          if (ask.length) {
            const since = (c) => (c.word ? 'your last answer' : 'its claim');
            const lines = ask.map((c) => `${c.ref} ${c.item} has not moved in its file since ${since(c)}: give one state word (done, running, blocked, waiting:<who>, parked) with \`reinstall-brain claim ${c.ref} ${c.item} --state <word>\`.`);
            const reason = `reinstall-brain: ${lines.join('\n')}\n(Edit the plan or epic as you usually do; the word is only recorded. blocked, waiting and parked are not asked about again until the item moves.)`;
            process.stdout.write(JSON.stringify({ decision: 'block', reason }) + '\n');
          }
        }
      }
    }
  }
};
try {
  const { guardHook } = await import(new URL('../dist/core/trace-relay.js', import.meta.url));
  // Claude Code stops the hook at 5 seconds; report before that.
  await guardHook({ name: 'progress', cwd: input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd(),
    session: typeof input.session_id === 'string' ? input.session_id : undefined, budgetMs: 4000 }, body);
} catch {
  try { await body(); } catch {}
}
process.exit(0);

/** `meter.stop_ask: off` (or false) in the brain's settings turns the Stop ask off; claims and agents are still recorded. */
async function stopAskOff(dist, root) {
  try {
    const { readSettings, getSetting } = await import(new URL('settings.js', dist));
    const v = getSetting(readSettings({ root, dir: path.join(root, 'brain') }), 'meter.stop_ask');
    return v === false || (typeof v === 'string' && ['off', 'false', 'no'].includes(v.trim().toLowerCase()));
  } catch {
    return false;
  }
}
