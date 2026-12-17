import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initBrain, openFresh, createRecord, findRecord } from '../src/core/ops.js';
import { activity, appendEvent, progressLog, readEvents } from '../src/core/progress.js';
import type { PrerequisiteVerifier } from '../src/core/refresh.js';
import { parseArgs, preflight } from '../src/cli/args.js';
import {
  listCheckpoints,
  normalizeWorkflowArgv,
  readCheckpoint,
  workflowCommand,
  type WorkflowCheckpoint,
} from '../src/cli/workflow.js';

const ROOT = path.resolve(__dirname, '..');
const BRAIN_HELP = /const HELP = `([\s\S]*?)`;/.exec(
  readFileSync(path.join(ROOT, 'src', 'cli', 'brain.ts'), 'utf8').replace(/\r\n/g, '\n'),
)![1];

const temps: string[] = [];

function makeRepo(planBody?: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rb-wf-recovery-'));
  temps.push(dir);
  execFileSync('git', ['init', '-q', dir]);
  execFileSync('git', ['config', 'user.name', 'Acme Owner'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'owner@acme.example'], { cwd: dir });
  const { brain } = initBrain(dir, 'acme-widgets');
  mkdirSync(path.join(brain.dir, 'plans'), { recursive: true });
  const planFile = path.join(brain.dir, 'plans', '001_2026-01-01_widgets-rollout.md');
  writeFileSync(
    planFile,
    planBody ??
      [
        '# Plan: Widgets rollout',
        '',
        '## Goal',
        'Ship widgets cleanly.',
        '',
        '## Build Order',
        '',
        '### Phase 1 — Core module',
        '**Size:** M',
        '- [ ] Write widget output',
        '',
        '### Phase 2 — Verification',
        '**Size:** S',
        '**Depends on:** 1',
        '- [ ] Verify widget output',
        '',
      ].join('\n'),
  );
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init acme repo'], { cwd: dir });
  return { dir, brain, planFile };
}

function wfArgs(argv: string[]) {
  const normalized = normalizeWorkflowArgv(['workflow', ...argv]);
  const a = parseArgs(normalized);
  const stop = preflight(a, 'reinstall-brain', BRAIN_HELP, 'workflow');
  expect(stop).toBeNull();
  expect(a.errors).toEqual([]);
  return { pos: a.positional.slice(1), a };
}

async function runWf(
  o: Awaited<ReturnType<typeof openFresh>>,
  argv: string[],
  opts?: Parameters<typeof workflowCommand>[3],
) {
  const { pos, a } = wfArgs(argv);
  return workflowCommand(o, pos, a, opts);
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (temps.length) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('workflow checkpoints and recovery', () => {
  it('recovers an interrupted write before acknowledgement with one write, one completion, and zero orphan claims', async () => {
    vi.stubEnv('REINSTALL_BRAIN_SESSION', 'session-alpha');
    vi.stubEnv('T3CODE_THREAD_ID', '');

    const { dir, brain } = makeRepo();
    const o = await openFresh(brain);
    try {
      const started = (await runWf(o, [
        'start',
        'plan:001',
        '1',
        '--run',
        'run-disposable-1',
        '--provider',
        'claude',
        '--next',
        'write-artifact',
        '--worktree',
        dir,
      ])) as WorkflowCheckpoint;

      expect(started.run_id).toBe('run-disposable-1');
      expect(started.status).toBe('running');
      expect(started.plan_ref).toBe('plan:001');
      expect(started.phase).toBe('1');
      expect(started.revision).toMatch(/^[0-9a-f]{40}$/);

      // Live claim is recorded on start.
      expect(activity(readEvents(progressLog(brain.dir))).claims).toHaveLength(1);

      // Simulate a disposable file write followed by interruption BEFORE acknowledgement.
      let writeCount = 0;
      const artifactFile = path.join(dir, 'widget-output.txt');
      const writeArtifactOnce = () => {
        writeCount += 1;
        writeFileSync(artifactFile, 'widget-payload-v1\n', 'utf8');
      };
      writeArtifactOnce();
      const expectedHash = createHash('sha256').update(readFileSync(artifactFile)).digest('hex');

      const pending = (await runWf(o, [
        'checkpoint',
        'run-disposable-1',
        '--step',
        'write-artifact',
        '--effect-path',
        artifactFile,
        '--effect-hash',
        expectedHash,
        '--next',
        'ack-artifact',
      ])) as WorkflowCheckpoint;

      expect(pending.pending_effects['write-artifact']).toBeDefined();
      expect(pending.pending_effects['write-artifact'].acknowledged).toBe(false);
      expect(pending.processed_events['run-disposable-1:write-artifact']).toBeUndefined();

      // Also record an unexecuted pending effect whose file is NOT on disk, to verify retry_steps.
      await runWf(o, [
        'checkpoint',
        'run-disposable-1',
        '--step',
        'missing-artifact',
        '--effect-path',
        path.join(dir, 'does-not-exist.txt'),
      ]);

      // Interrupt happens here; next process resumes from Brain checkpoint.
      const resumed = (await runWf(o, [
        'resume',
        'run-disposable-1',
        '--step',
        'write-artifact',
      ])) as {
        resumed: boolean;
        status: string;
        recovered_steps: string[];
        retry_steps: string[];
        step_already_processed: boolean;
        checkpoint: WorkflowCheckpoint;
      };

      expect(resumed.resumed).toBe(true);
      expect(resumed.status).toBe('running');
      expect(resumed.recovered_steps).toEqual(['write-artifact']);
      expect(resumed.retry_steps).toEqual(['missing-artifact']);
      expect(resumed.step_already_processed).toBe(true);
      expect(resumed.checkpoint.pending_effects['write-artifact'].acknowledged).toBe(true);
      expect(resumed.checkpoint.processed_events['run-disposable-1:write-artifact']?.outcome).toBe(
        'recovered_from_disk',
      );

      // Caller respects recovered step and does not write again.
      if (!resumed.step_already_processed) writeArtifactOnce();
      expect(writeCount).toBe(1);

      // Replaying the event for the recovered step is deduplicated with no mutation.
      const replayed = (await runWf(o, [
        'event',
        'run-disposable-1',
        '--step',
        'write-artifact',
        '--kind',
        'manual',
      ])) as { duplicate: boolean; applied: boolean; status: string };

      expect(replayed).toEqual({
        run_id: 'run-disposable-1',
        step: 'write-artifact',
        duplicate: true,
        applied: false,
        status: 'running',
      });
      expect(writeCount).toBe(1);

      // Complete the workflow once and verify zero orphan claims remain.
      const completed = (await runWf(o, [
        'resume',
        'run-disposable-1',
        '--complete',
        '--proof',
        'widget-output verified',
      ])) as { resumed: boolean; status: string; checkpoint: WorkflowCheckpoint };

      expect(completed.resumed).toBe(true);
      expect(completed.status).toBe('completed');
      expect(completed.checkpoint.proof).toEqual(['widget-output verified']);
      expect(activity(readEvents(progressLog(brain.dir))).claims).toEqual([]);

      // Durable checkpoint on disk reflects completion.
      const stored = readCheckpoint(brain.dir, 'run-disposable-1');
      expect(stored?.status).toBe('completed');
      expect(stored?.proof).toEqual(['widget-output verified']);
    } finally {
      o.db.close();
    }
  });

  it('deduplicates events by (run_id, step) and integrates --reconcile --yes without repeating mutations', async () => {
    vi.stubEnv('REINSTALL_BRAIN_SESSION', 'session-events');
    const { dir, brain } = makeRepo();
    const o = await openFresh(brain);
    try {
      const blockedTask = createRecord(o, {
        type: 'task',
        title: 'Plan 001 Phase 1: Core module',
        author: 'test',
        extra: {
          status: 'blocked',
          meta: {
            plan_id: '001',
            plan_path: 'brain/plans/001_2026-01-01_widgets-rollout.md',
            auto_reconcile: true,
            prerequisites: [{ kind: 'pr_merge', repo: 'acme/widgets', number: 42 }],
          },
        },
      });

      await runWf(o, ['start', 'plan:001', '1', '--run', 'run-dedup', '--worktree', dir]);

      let lookupCalls = 0;
      const verifier: PrerequisiteVerifier = {
        async lookupPr() {
          lookupCalls += 1;
          return {
            state: 'MERGED',
            mergedAt: '2026-01-02T00:00:00Z',
            mergeCommit: 'abc1234',
            baseRefName: 'main',
          };
        },
      };

      const first = (await runWf(
        o,
        ['event', 'run-dedup', '--step', 'pr-42-merged', '--kind', 'pr', '--reconcile', '--yes'],
        { verifier },
      )) as { duplicate: boolean; applied: boolean; outcome: string };

      expect(first.duplicate).toBe(false);
      expect(first.applied).toBe(true);
      expect(first.outcome).toContain('reconciled');
      expect(lookupCalls).toBeGreaterThan(0);
      expect(findRecord(o, blockedTask.id)?.status).toBe('active');

      const callsAfterFirst = lookupCalls;
      const beforeReplay = readCheckpoint(brain.dir, 'run-dedup')!;

      const second = (await runWf(
        o,
        ['event', 'run-dedup', '--step', 'pr-42-merged', '--kind', 'pr', '--reconcile', '--yes'],
        { verifier },
      )) as { duplicate: boolean; applied: boolean; status: string };

      expect(second).toEqual({
        run_id: 'run-dedup',
        step: 'pr-42-merged',
        duplicate: true,
        applied: false,
        status: 'running',
      });
      expect(lookupCalls).toBe(callsAfterFirst);
      expect(readCheckpoint(brain.dir, 'run-dedup')?.updated_at).toBe(beforeReplay.updated_at);
    } finally {
      o.db.close();
    }
  });

  it('clears claims on cancel and stays stopped on subsequent resume, event, and checkpoint calls', async () => {
    vi.stubEnv('REINSTALL_BRAIN_SESSION', 'session-cancel');
    const { dir, brain } = makeRepo();
    const o = await openFresh(brain);
    try {
      await runWf(o, ['start', 'plan:001', '1', '--run', 'run-cancel', '--worktree', dir]);
      expect(activity(readEvents(progressLog(brain.dir))).claims).toHaveLength(1);

      const cancelled = (await runWf(o, [
        'cancel',
        'run-cancel',
        '--reason',
        'owner halted rollout',
      ])) as { status: string; cancelled_at: string; cleared_claims: number; reason: string };

      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.cancelled_at).toBeTruthy();
      expect(cancelled.cleared_claims).toBe(1);
      expect(cancelled.reason).toBe('owner halted rollout');
      expect(activity(readEvents(progressLog(brain.dir))).claims).toEqual([]);

      const snapshotAfterCancel = readCheckpoint(brain.dir, 'run-cancel');

      // Resume stays stopped with zero changes.
      const resumeAttempt = (await runWf(o, ['resume', 'run-cancel'])) as {
        status: string;
        resumed: boolean;
        reason: string;
      };
      expect(resumeAttempt).toEqual({
        run_id: 'run-cancel',
        status: 'cancelled',
        resumed: false,
        reason: 'cancelled',
      });
      expect(activity(readEvents(progressLog(brain.dir))).claims).toEqual([]);
      expect(readCheckpoint(brain.dir, 'run-cancel')).toEqual(snapshotAfterCancel);

      // Event is ignored with zero changes.
      const eventAttempt = (await runWf(o, [
        'event',
        'run-cancel',
        '--step',
        'late-pr-event',
        '--kind',
        'pr',
      ])) as { status: string; ignored: boolean; applied: boolean };
      expect(eventAttempt).toEqual({
        run_id: 'run-cancel',
        step: 'late-pr-event',
        status: 'cancelled',
        ignored: true,
        applied: false,
      });
      expect(readCheckpoint(brain.dir, 'run-cancel')).toEqual(snapshotAfterCancel);

      // Checkpoint refuses cancelled runs.
      await expect(
        runWf(o, ['checkpoint', 'run-cancel', '--step', 'after-cancel', '--ack']),
      ).rejects.toThrow(/cancelled/);
    } finally {
      o.db.close();
    }
  });

  it('pauses on conflicting ownership, stop rules, owner decisions, and unavailable pinned providers, and resumes on explicit provider switch', async () => {
    const { dir, brain, planFile } = makeRepo();
    const o = await openFresh(brain);
    try {
      // Another session already owns Phase 1.
      appendEvent([progressLog(brain.dir)], {
        ev: 'claim',
        session: 'session-other',
        ref: 'plan:001',
        file: planFile,
        kind: 'plan',
        root: dir,
        item: '1',
      });

      vi.stubEnv('REINSTALL_BRAIN_SESSION', 'session-mine');
      const blockedStart = (await runWf(o, [
        'start',
        'plan:001',
        '1',
        '--run',
        'run-conflict',
        '--provider',
        'claude',
        '--pinned',
        '--worktree',
        dir,
      ])) as WorkflowCheckpoint;

      expect(blockedStart.status).toBe('paused');
      expect(blockedStart.pause_reason).toBe('conflicting_ownership');
      // Ownership was NOT stolen.
      const claimsAfterConflict = activity(readEvents(progressLog(brain.dir))).claims;
      expect(claimsAfterConflict).toHaveLength(1);
      expect(claimsAfterConflict[0].session).toBe('session-other');

      // Resuming while conflict still exists stays paused.
      const blockedResume = (await runWf(o, ['resume', 'run-conflict'])) as {
        status: string;
        resumed: boolean;
        reason: string;
      };
      expect(blockedResume.status).toBe('paused');
      expect(blockedResume.resumed).toBe(false);
      expect(blockedResume.reason).toBe('conflicting_ownership');

      // Other session clears its claim.
      appendEvent([progressLog(brain.dir)], {
        ev: 'clear',
        session: 'session-other',
        ref: 'plan:001',
        file: planFile,
        item: '1',
      });

      // Pinned provider unavailable pauses without silently switching.
      const pinnedPause = (await runWf(o, [
        'resume',
        'run-conflict',
        '--available-providers',
        'codex,gemini',
      ])) as { status: string; resumed: boolean; reason: string; checkpoint: WorkflowCheckpoint };
      expect(pinnedPause.status).toBe('paused');
      expect(pinnedPause.resumed).toBe(false);
      expect(pinnedPause.reason).toBe('pinned_provider_unavailable');
      expect(pinnedPause.checkpoint.provider).toBe('claude');

      // Save progress before switching provider.
      await runWf(o, [
        'checkpoint',
        'run-conflict',
        '--step',
        'prep-done',
        '--proof',
        'prep verified',
        '--ack',
      ]);

      // Explicit --provider switch continues from saved progress.
      const switched = (await runWf(o, [
        'resume',
        'run-conflict',
        '--provider',
        'codex',
        '--available-providers',
        'codex,gemini',
      ])) as { status: string; resumed: boolean; checkpoint: WorkflowCheckpoint };
      expect(switched.resumed).toBe(true);
      expect(switched.status).toBe('running');
      expect(switched.checkpoint.provider).toBe('codex');
      expect(switched.checkpoint.pause_reason).toBeUndefined();
      expect(switched.checkpoint.proof).toEqual(['prep verified']);
      expect(switched.checkpoint.processed_events['run-conflict:prep-done']).toBeDefined();

      // Stop rule pauses cleanly.
      const stopPaused = (await runWf(o, ['resume', 'run-conflict', '--stop-met'])) as {
        status: string;
        resumed: boolean;
        reason: string;
      };
      expect(stopPaused.status).toBe('paused');
      expect(stopPaused.resumed).toBe(false);
      expect(stopPaused.reason).toBe('stop_rule');

      // Owner decision (open question in plan) pauses cleanly.
      const origPlan = readFileSync(planFile, 'utf8');
      writeFileSync(
        planFile,
        `${origPlan}\n## Open questions\n### Should widgets default to light mode?\n**Answer:** _(open)_\n`,
      );
      const ownerPaused = (await runWf(o, ['resume', 'run-conflict'])) as {
        status: string;
        resumed: boolean;
        reason: string;
      };
      expect(ownerPaused.status).toBe('paused');
      expect(ownerPaused.resumed).toBe(false);
      expect(ownerPaused.reason).toBe('owner_decision');
    } finally {
      o.db.close();
    }
  });

  it('supports standalone CLI recovery and status inspection without T3', async () => {
    // Simulate a plain terminal even when the test runner is hosted by an agent.
    for (const key of [
      'REINSTALL_BRAIN_SESSION',
      'CLAUDE_CODE_SESSION_ID',
      'CLAUDE_SESSION_ID',
      'CODEX_THREAD_ID',
      'CODEX_SESSION_ID',
      'ANTIGRAVITY_SESSION_ID',
      'GEMINI_SESSION_ID',
      'T3CODE_THREAD_ID',
    ]) vi.stubEnv(key, undefined);

    const { dir, brain } = makeRepo();
    const o = await openFresh(brain);
    try {
      await runWf(o, [
        'start',
        'plan:001',
        '2',
        '--run',
        'standalone-1',
        '--provider',
        'gemini',
        '--next',
        'verify-widgets',
        '--worktree',
        dir,
      ]);

      await runWf(o, [
        'checkpoint',
        'standalone-1',
        '--step',
        'check-pass',
        '--proof',
        'npm run test passed',
        '--ack',
      ]);

      const singleStatus = (await runWf(o, ['status', 'standalone-1'])) as WorkflowCheckpoint;
      expect(singleStatus.run_id).toBe('standalone-1');
      expect(singleStatus.status).toBe('running');
      expect(singleStatus.session).toBe('terminal');
      expect(singleStatus.proof).toEqual(['npm run test passed']);

      const allStatus = (await runWf(o, ['status'])) as WorkflowCheckpoint[];
      expect(allStatus.map((c) => c.run_id)).toEqual(['standalone-1']);
      expect(listCheckpoints(brain.dir)).toHaveLength(1);

      const finished = (await runWf(o, ['resume', 'standalone-1', '--complete'])) as {
        status: string;
        resumed: boolean;
      };
      expect(finished.resumed).toBe(true);
      expect(finished.status).toBe('completed');
      expect(activity(readEvents(progressLog(brain.dir))).claims).toEqual([]);
    } finally {
      o.db.close();
    }
  });
});
