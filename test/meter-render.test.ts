// The terminal display of `meter` (plain mode) on generic fixtures: an acme epic with a plan-linked slice,
// a parked track and a track waiting on its owner; a widgets plan whose phases run in order.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { meterFile } from '../src/core/meter.js';
import { renderMeter, truncateWords } from '../src/core/meter-render.js';

function measure(kind: 'epic' | 'plan', text: string, extra: Record<string, string> = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'rb-meter-render-'));
  const rel = kind === 'epic' ? 'brain/epics/001_2026-01-01_acme.md' : 'brain/plans/001_2026-01-01_widgets.md';
  for (const [f, t] of Object.entries({ [rel]: text, ...extra })) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    writeFileSync(path.join(root, f), t);
  }
  return meterFile(path.join(root, rel), kind, { root });
}

const head = '---\nid: ep01\ntype: epic\ntitle: "Epic 001: acme widgets"\nmeta:\n  epic_id: "001"\n---\n\n# Epic 001: acme widgets\n\n';
const th = '| Slice | Covers | Size | Depends on | Owns | State | Task |\n|---|---|---|---|---|---|---|\n';
const row = (id: string, covers: string, size: string, deps: string, state: string) => `| ${id} | ${covers} | ${size} | ${deps} | — | ${state} | — |\n`;

const epic = head
  + '### Track A: the gadget line, built first and tested against the sprocket rig\n\n' + th
  + row('S1', 'the gadget reader', 'L', 'none', 'done (on main)')
  + row('S2', 'the gadget writer for the widgets, with a long title that must be cut on a word', 'M', 'S1', 'running')
  + row('S3', 'the gadget gate', 'S', 'S2', 'open')
  + '\n### Track B: the sprocket\n\n' + th
  + row('S4', 'the sprocket', 'M', 'none', 'parked (later)')
  + row('S5', 'the sprocket test', 'S', 'none', 'parked')
  + '\n### Track C: sign-off\n\n' + th
  + row('S6', 'the sign-off', 'S', 'S3', 'needs Sam\'s word')
  + row('S7', 'a thing in odd words', 'S', 'none', 'first half agreed')
  + row('S8', 'unsized thing', '—', 'none', 'open');

const plan = `# Plan: widgets

## Build Order

### Phase 1 — Base
**Size:** M
**Status:** done

### Phase 2 — Reader
**Size:** L
- [x] one
- [ ] two

### Phase 3 — Migration

| Unit | Covers | Depends | Size | State |
|---|---|---|---|---|
| U1 | first | — | L | running |
| U2 | second | U1 | M | open |

### Phase 4 — Retirement
**Size:** S
**Status:** waits on Robin
`;

const plain = { width: 100, color: false, detail: false };

describe('renderMeter (plain)', () => {
  it('an epic: big bar, honest rows, running items, critical path, folded footer', () => {
    expect(renderMeter(measure('epic', epic), plain)).toMatchInlineSnapshot(`
      "Epic 001: acme widgets
      ████████████████████████████████████████▓▓▓▓▓▓░░░░  79%
      2.5 agent h left · 2.5 session h left (estimated)
      waiting on sam: 1
      hours are uncalibrated: S 1h · M 3h · L 8h per item, width 1

        track  progress                 %   agent  session  title
      ◆ A      ████████████████▓▓▓░   79%    2.5h     2.5h  the gadget line, built first and tested…
      ◆   S2   █████▓▓▓▓▓             50%    1.5h     1.5h  the gadget writer for the widgets, with a…
        B      ░░░░░░░░░░░░░░░░░░░░  parked                 the sprocket
        C      ░░░░░░░░░░░░░░░░░░░░  waiting on sam         sign-off

      ◆ critical S2 (1.5h) → S3 (1h) = 2.5h
      waiting    sam: S6
      parked     2: S4, S5
      unread     1 not counted: S7 (--detail shows their texts)
      unsized    1 not counted: S8"
    `);
  });

  it('an epic with --detail: every slice under its track, unread texts in full', () => {
    expect(renderMeter(measure('epic', epic), { ...plain, detail: true })).toMatchInlineSnapshot(`
      "Epic 001: acme widgets
      ████████████████████████████████████████▓▓▓▓▓▓░░░░  79%
      2.5 agent h left · 2.5 session h left (estimated)
      waiting on sam: 1
      hours are uncalibrated: S 1h · M 3h · L 8h per item, width 1

        track  progress                 %   agent  session  title
      ◆ A      ████████████████▓▓▓░   79%    2.5h     2.5h  the gadget line, built first and tested…
          S1   ██████████            done                   the gadget reader
      ◆   S2   █████▓▓▓▓▓             50%    1.5h     1.5h  the gadget writer for the widgets, with a…
      ◆   S3   ░░░░░░░░░░              0%      1h       1h  the gadget gate
        B      ░░░░░░░░░░░░░░░░░░░░  parked                 the sprocket
          S4   ░░░░░░░░░░            parked                 the sprocket
          S5   ░░░░░░░░░░            parked                 the sprocket test
        C      ░░░░░░░░░░░░░░░░░░░░  waiting on sam         sign-off
          S6   ░░░░░░░░░░            waiting on sam         the sign-off
          S7   ░░░░░░░░░░            unread                 a thing in odd words
          S8   ░░░░░░░░░░            unsized                unsized thing

      ◆ critical S2 (1.5h) → S3 (1h) = 2.5h
      waiting    sam: S6
      parked     2: S4, S5
      unread     1 not counted: S7
                 S7: first half agreed
      unsized    1 not counted: S8"
    `);
  });

  it('a plan: phases in sequence, critical path is the open phases in order', () => {
    expect(renderMeter(measure('plan', plan), plain)).toMatchInlineSnapshot(`
      "widgets
      █████████████████████████▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓░░░░░░░  50%
      11 agent h left · 11 session h left (estimated)
      waiting on robin: 1
      hours are uncalibrated: S 1h · M 3h · L 8h per item, width 1; phases run in order

        phase  progress                 %   agent  session  title
        1      ████████████████████  done                   Base
      ◆ 2      ██████████▓▓▓▓▓▓▓▓▓▓   50%      4h       4h  Reader
      ◆ 3      ███████▓▓▓▓▓▓▓░░░░░░   36%      7h       7h  Migration
          U1   █████▓▓▓▓▓             50%      4h       4h  first
        4      ░░░░░░░░░░░░░░░░░░░░  waiting on robin       Retirement

      ◆ critical phase 2 (4h) → phase 3 (7h) = 11h
      waiting    robin: 4"
    `);
  });

  it('fits its width, and colour only when asked', () => {
    const r = measure('epic', epic);
    for (const w of [80, 100, 120]) for (const l of renderMeter(r, { ...plain, width: w, detail: true }).split('\n')) expect(l.length).toBeLessThanOrEqual(w);
    expect(renderMeter(r, plain)).not.toMatch(/\x1b/);
    expect(renderMeter(r, { ...plain, color: true })).toMatch(/\x1b\[32m/);
  });

  it('cuts titles on a word', () => {
    expect(truncateWords('the gadget writer for the widgets', 20)).toBe('the gadget writer…');
    expect(truncateWords('short', 20)).toBe('short');
  });
});
