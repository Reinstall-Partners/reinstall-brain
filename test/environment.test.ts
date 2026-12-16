import {it, expect} from 'vitest';
import {execFileSync, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {detectEnvironment, inspectEnvironment, environmentContext} from '../hooks/environment.mjs';
import {activity,sessionId} from '../src/core/progress.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const BRAIN_CLI = path.join(ROOT, 'dist', 'cli', 'brain.js');
const HUB_CLI = path.join(ROOT, 'dist', 'cli', 'hub.js');
const SESSION_HOOK = path.join(ROOT, 'hooks', 'session-start.mjs');

it('distinguishes provider from host and only trusts reported tools', () => {
  for (const agent of ['codex','claude','antigravity']) {
    expect(detectEnvironment({agent,env:{T3CODE_THREAD_ID:'abc'}})).toEqual({agent,host:'t3',model:'unknown',tools:[]});
    expect(detectEnvironment({agent,env:{T3CODE_CLI_PATH:'installed'}}).host).toBe('standalone');
  }
  expect(detectEnvironment({env:{},agent:'agent'}).host).toBe('unknown');
  expect(detectEnvironment({env:{},input:{model:{id:'m'},tools:[{name:'mcp__t3_code__example'}]}})).toMatchObject({host:'t3',model:'m'});
  expect(environmentContext({env:{},input:{model:'bad\nextra',tools:[null]}})).not.toContain('extra');
});

it('traces hook inputs separately from shell signals and keeps missing hook evidence unknown', () => {
  // Missing evidence at hook time stays unknown rather than falsely claiming standalone.
  const hookEmpty = inspectEnvironment({agent:'codex', env:{T3CODE_CLI_PATH:'installed'}, input:{}, source:'hook'});
  expect(hookEmpty.host).toBe('unknown');
  expect(hookEmpty.source).toBe('hook');
  expect(hookEmpty.signals.hook.t3).toBe(false);
  expect(hookEmpty.signals.shell.t3).toBe(false);
  expect(environmentContext({agent:'codex', env:{}, input:{}, source:'hook'}))
    .toContain('Session: unknown · codex · model unknown · tools unknown. Confirm current tools and permissions before dispatch. Hook-time host and tool signals may be incomplete');

  // Later shell signal with live T3 env vars reports t3 and records the shell signal.
  for (const key of ['T3CODE_THREAD_ID', 'T3_ACP_MCP_ENDPOINT', 'T3_ACP_MCP_NODE', 'T3CODE_DESKTOP_HOST_SCOPE']) {
    const res = inspectEnvironment({agent:'codex', env:{[key]:'live-value'}, input:{}, source:'shell'});
    expect(res.host).toBe('t3');
    expect(res.signals.shell.t3).toBe(true);
    expect(res.signals.shell.envKeys).toContain(key);
    expect(res.signals.hook.t3).toBe(false);
  }

  // Live T3 tools in hook input are recognized as hook-level T3 signals.
  for (const tool of ['mcp__t3_code_direct__run', 'orchestrator_capabilities', 'delegate_task', 't3_project_read', 't3_thread_read']) {
    const res = inspectEnvironment({agent:'codex', env:{}, input:{tools:[tool]}, source:'hook'});
    expect(res.host).toBe('t3');
    expect(res.signals.hook.t3).toBe(true);
    expect(res.signals.hook.tools).toEqual([tool]);
    expect(res.signals.shell.t3).toBe(false);
  }

  // Hook input with explicit host or non-T3 tool list resolves honestly.
  expect(detectEnvironment({agent:'claude', env:{}, input:{tools:['Read','Bash']}, source:'hook'}).host).toBe('standalone');
  expect(detectEnvironment({agent:'codex', env:{}, input:{client:'t3-code'}, source:'hook'}).host).toBe('t3');
  expect(detectEnvironment({agent:'codex', env:{}, input:{host:'standalone'}, source:'hook'}).host).toBe('standalone');
});

it('keeps local T3 handles separate from provider ownership', () => {
  expect(sessionId({T3CODE_THREAD_ID:'host',CODEX_THREAD_ID:'provider'})).toBe('provider');
  expect(sessionId({T3CODE_THREAD_ID:'host'})).toBe('host');
  const claim = {ev:'claim' as const,t:new Date().toISOString(),file:'f',session:'lead',thread:'abc',worker:'w',item:'1'};
  expect(activity([claim]).claims[0]).toMatchObject({thread:'abc',worker:'w'});
  expect(activity([claim,{...claim,ev:'clear'}]).claims).toHaveLength(0);
});

it('focuses startup context for explicit plan or task scope and falls back to hub overview otherwise', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-env-scope-'));
  const hubDir = path.join(tmp, 'acme-hub');
  const spokeDir = path.join(tmp, 'widgets');
  fs.mkdirSync(hubDir, {recursive: true});
  fs.mkdirSync(spokeDir, {recursive: true});
  for (const dir of [hubDir, spokeDir]) {
    execFileSync('git', ['init', '-q', dir]);
    execFileSync('git', ['config', 'user.name', 'Owner'], {cwd: dir});
    execFileSync('git', ['config', 'user.email', 'owner@acme.example'], {cwd: dir});
  }

  const testEnv = {...process.env, REINSTALL_BRAIN_CONFIG_DIR: path.join(tmp, 'cfg')};
  for (const k of ['CLAUDE_PROJECT_DIR', 'T3CODE_THREAD_ID', 'T3_ACP_MCP_ENDPOINT', 'T3_ACP_MCP_NODE', 'T3CODE_DESKTOP_HOST_SCOPE', 'REINSTALL_BRAIN_PLAN', 'REINSTALL_BRAIN_TASK']) {
    delete testEnv[k];
  }

  const runCli = (script: string, args: string[], cwd: string) =>
    JSON.parse(execFileSync(process.execPath, [script, ...args, '--json'], {cwd, encoding: 'utf8', env: testEnv}));

  runCli(BRAIN_CLI, ['init', '--no-wire'], spokeDir);
  runCli(BRAIN_CLI, ['new', 'task', 'Ship widgets release'], spokeDir);

  runCli(HUB_CLI, ['init'], hubDir);
  runCli(HUB_CLI, ['connect', spokeDir], hubDir);

  const plan = runCli(BRAIN_CLI, [
    'plan', 'new', 'Acme rollout',
    '--goal', 'Deliver acme rollout',
    '--done-when', 'Both phases verified',
    '--measure', 'Phases done out of 2',
    '--phase', 'Prepare fixtures',
    '--phase', 'Verify scoped startup',
  ], hubDir);

  // Finish phase 1 so phase 2 is the next unchecked step.
  runCli(BRAIN_CLI, ['plan', 'tick', plan.id, '1', '1'], hubDir);
  runCli(BRAIN_CLI, ['plan', 'finish', plan.id, '1', '--proof', 'Fixtures ready'], hubDir);

  // Add a linked decision, a blocked task, and a live claim on phase 2.
  const dep = runCli(BRAIN_CLI, ['new', 'task', 'Provision staging token'], hubDir);
  const decision = runCli(BRAIN_CLI, ['new', 'decision', 'Keep startup context focused', '--set', `serves=${plan.goal}`, '--set', `meta.plan_id=${plan.id}`], hubDir);
  const blocker = runCli(BRAIN_CLI, ['new', 'task', 'Wait for staging token', '--set', 'status=blocked', '--set', `serves=${plan.goal}`, '--set', `meta.plan_id=${plan.id}`, '--set', `blocked_by=${dep.id}`], hubDir);
  execFileSync(process.execPath, [BRAIN_CLI, 'claim', `plan:${plan.id}`, '2', '--json'], {
    cwd: hubDir,
    encoding: 'utf8',
    env: {...testEnv, CODEX_THREAD_ID: 'worker-a'},
  });

  const runHookText = (args: string[]) =>
    execFileSync(process.execPath, [SESSION_HOOK, '--text', '--agent', 'codex', ...args], {cwd: hubDir, encoding: 'utf8', env: testEnv});

  // 1. Unscoped hub startup shows the hub overview and standing instructions.
  const unscoped = runHookText([]);
  expect(unscoped).toContain('## This folder is a hub');
  expect(unscoped).toContain('### Projects, ranked');
  expect(unscoped).toContain('widgets');
  expect(unscoped).toContain('Confirm current tools and permissions before dispatch.');
  expect(unscoped).toContain('## Working with the brain');

  // 2. Explicit --plan scope includes goal, decisions, blockers, ownership, next unchecked step,
  //    suppresses the broad hub overview, and preserves standing instructions.
  const planScoped = runHookText(['--plan', plan.id]);
  expect(planScoped).toContain(`scoped to plan ${plan.id}`);
  expect(planScoped).toContain('### Goal');
  expect(planScoped).toContain('Deliver acme rollout');
  expect(planScoped).toContain('### Next unchecked step');
  expect(planScoped).toContain('Phase 2 (Verify scoped startup)');
  expect(planScoped).toContain('### Ownership');
  expect(planScoped).toContain('worker-a');
  expect(planScoped).toContain('### Blockers');
  expect(planScoped).toContain(blocker.id);
  expect(planScoped).toContain(`waits on ${dep.id}`);
  expect(planScoped).toContain('### Decisions');
  expect(planScoped).toContain(decision.id);
  expect(planScoped).not.toContain('## This folder is a hub');
  expect(planScoped).not.toContain('### Projects, ranked');
  expect(planScoped).toContain('Confirm current tools and permissions before dispatch.');
  expect(planScoped).toContain('## Working with the brain');

  // 3. Explicit --task scope via hook stdin (non-text hook mode) focuses context,
  //    suppresses hub overview, preserves standing instructions, and keeps missing hook host unknown.
  const phase2TaskId = plan.tasks[1];
  const hookRun = spawnSync(process.execPath, [SESSION_HOOK, '--agent', 'codex'], {
    cwd: hubDir,
    encoding: 'utf8',
    env: testEnv,
    input: JSON.stringify({cwd: hubDir, scope: `task:${phase2TaskId}`}),
  });
  expect(hookRun.status).toBe(0);
  const hookPayload = JSON.parse(hookRun.stdout);
  const taskScoped = hookPayload.hookSpecificOutput.additionalContext as string;
  expect(taskScoped).toContain(`scoped to task ${phase2TaskId}`);
  expect(taskScoped).toContain('Deliver acme rollout');
  expect(taskScoped).toContain('Phase 2 (Verify scoped startup)');
  expect(taskScoped).toContain('worker-a');
  expect(taskScoped).toContain('Keep startup context focused');
  expect(taskScoped).not.toContain('## This folder is a hub');
  expect(taskScoped).toContain('Session: unknown · codex');
  expect(taskScoped).toContain('Confirm current tools and permissions before dispatch.');
  expect(taskScoped).toContain('## Working with the brain');

  // 4. Unmatched explicit scope falls back to the hub overview.
  const unmatched = runHookText(['--plan', '999']);
  expect(unmatched).toContain('## This folder is a hub');
  expect(unmatched).toContain('Confirm current tools and permissions before dispatch.');

  fs.rmSync(tmp, {recursive: true, force: true});
});
