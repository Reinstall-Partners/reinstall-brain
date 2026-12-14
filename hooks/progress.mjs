#!/usr/bin/env node
// The live-progress hooks (`reinstall-brain claim`, `meter`): one script for three Claude Code hook events,
// told apart by the input's hook_event_name. They act only for a session that holds a claim; with none they
// read one file (or none) and write nothing.
//
//   SubagentStart  appends agent_start (agent_id, agent_type) to brain/.local/progress.jsonl
//   SubagentStop   appends agent_stop with the agent's duration
//   Stop           for each claimed item whose lines in its plan or epic file did not change since the claim,
//                  the last answer or the last change seen (and not in the last 5 minutes), blocks once with
//                  a one-line ask per item: give one state word with `reinstall-brain claim <ref> <id> --state <word>`.
//                  A change it sees becomes the new baseline (a `moved` event). It never asks while
//                  stop_hook_active is set, so it cannot loop, and it never edits the plan or epic.
//
// The session is the input's session_id (Claude Code's; subagents share it), else the environment's
// (see sessionId in src/core/progress.ts). Wired into .claude/settings.json by `reinstall-brain wire` and
// removed by `unwire`. Any error is silence and exit 0: a hook never fails the turn or the tool call.
import fs from 'node:fs';
import path from 'node:path';

const ASK_AFTER_MS = 5 * 60_000;

try {
  let input = {};
  try {
    if (!process.stdin.isTTY) input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  } catch {}
  const event = input.hook_event_name;
  if (['SubagentStart', 'SubagentStop', 'Stop'].includes(event) && !(event === 'Stop' && input.stop_hook_active)) {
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
        } else if (event === 'Stop') {
          const { meterFile, findItem, itemMark } = await import(new URL('meter.js', dist));
          // Each file read once, however many of its items are claimed.
          const trees = new Map();
          const markOf = (c) => {
            try {
              if (!trees.has(c.file)) trees.set(c.file, meterFile(c.file, c.kind, { root: c.root }).root);
              const f = findItem(trees.get(c.file), c.kind, c.item);
              return 'error' in f ? null : itemMark(f.node);
            } catch {
              return null;
            }
          };
          const ask = [];
          for (const c of claims) {
            const cur = markOf(c);
            if (cur === null) continue;
            if (cur !== c.mark) {
              p.appendEvent([own, logOf(c)], { ev: 'moved', session, ref: c.ref, file: c.file, item: c.item, mark: cur });
            } else if (now - Date.parse(c.mark_at) >= ASK_AFTER_MS) {
              ask.push(c);
            }
          }
          if (ask.length) {
            const since = (c) => (c.word ? 'your last answer' : 'its claim');
            const lines = ask.map((c) => `${c.ref} ${c.item} has not moved in its file since ${since(c)}: give one state word (done, running, blocked, waiting:<who>, parked) with \`reinstall-brain claim ${c.ref} ${c.item} --state <word>\`.`);
            const reason = `reinstall-brain: ${lines.join('\n')}\n(Edit the plan or epic as you usually do; the word is only recorded.)`;
            process.stdout.write(JSON.stringify({ decision: 'block', reason }) + '\n');
          }
        }
      }
    }
  }
} catch {}
process.exit(0);
