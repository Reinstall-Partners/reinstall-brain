#!/usr/bin/env node
// The PreToolUse hook on subagent spawns (the Agent tool): when the account's plan usage is at or past the
// threshold (80% unless set otherwise, see usage.mjs), it adds a short reminder to the agent's context:
// finish the unit in hand, write the handoff, start nothing new, say when the window resets. Below the
// threshold, or with no figure, it says nothing. It never blocks or asks: the spawn always goes ahead.
//
// Wired into .claude/settings.json by `reinstall-brain wire` (matcher "Agent|Task") and removed by `unwire`.
// Node standard library only; any error is silence.
import fs from 'node:fs';

try {
  let input = {};
  try {
    if (!process.stdin.isTTY) input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  } catch {}
  const tool = input.tool_name;
  if (!tool || tool === 'Agent' || tool === 'Task') {
    const u = await import(new URL('./usage.mjs', import.meta.url));
    // A minute-old cache answers at once; else a live read gets 1.5 s, then a figure up to 15 minutes old does.
    const { figures, threshold, room } = await u.look({ budgetMs: 1500, staleMs: 15 * 60_000, background: true });
    const text = u.reminderText(figures, threshold, room);
    if (text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text } }) + '\n');
  }
} catch {}
process.exit(0);
