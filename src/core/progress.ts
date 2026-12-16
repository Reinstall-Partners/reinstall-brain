// Live progress: what sessions are working on right now, as events appended to `brain/.local/progress.jsonl`.
//
//   claim        a session works on an item of a plan or epic (`reinstall-brain claim <ref> <id>`)
//   clear        it stopped (one item, or every claim of the session when `item` is absent; also written by
//                the Stop hook for an item its file marks done or dropped, and by the SessionEnd hook)
//   state        its one-word answer for an item (done, running, blocked, waiting:<who>, parked)
//   moved        the Stop hook saw the item's lines change since it last looked (the new baseline)
//   agent_start  a subagent started in a session that holds a claim (SubagentStart hook)
//   agent_stop   it finished, with its duration in ms (SubagentStop hook)
//   job_*        a background job and its monitor (`reinstall-brain job start`; see src/core/jobs.ts)
//
// One JSON object per line, written with a single append, so concurrent writers (several sessions, their
// hooks) never interleave inside a line. The file is machine-local activity, not a record: it sits in the
// brain's gitignored .local/ folder, which every worktree of a repository shares (the brain is located
// through git's common dir). Events go to the log of the brain the session runs in and to the log of the
// brain that holds the claimed file (a hub claiming `<spoke>/epic:001` writes to both), so hooks find the
// session's claims where the session runs and `meter` finds them beside the file.
//
// Node standard library only: the hooks import the compiled module, and must stay fast.

import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export type ProgressEventName = 'claim' | 'clear' | 'state' | 'moved' | 'agent_start' | 'agent_stop' | 'job_start' | 'job_sample' | 'job_stall' | 'job_end';

export interface ProgressEvent {
  /** ISO time. */
  t: string;
  ev: ProgressEventName;
  session: string;
  /** The ref as given (`epic:001`, `spoke/plan:012`). */
  ref?: string;
  /** Absolute path of the plan or epic file. */
  file?: string;
  kind?: 'epic' | 'plan' | 'task';
  host?: string;
  thread?: string;
  worker?: string;
  worktree?: string;
  revision?: string;
  /** Parent phase for a unit, also when its item name is a bare U-number. */
  phase?: string;
  /** Repository root of the brain that holds the file. */
  root?: string;
  /** The item as the file writes it: `S12`, `8` (a phase), `U4`, or `8/U4` when a unit id is not unique. */
  item?: string;
  /** A fingerprint of the item's lines (state, state text, checklist, children) when the event was written. */
  mark?: string;
  /** A `state` answer: done, running, blocked, waiting:<who>, parked. */
  word?: string;
  /** Subagent events: the agent's id and type, and on stop its duration. */
  agent?: string;
  type?: string;
  ms?: number;
  /** Job events (src/core/jobs.ts): the job's id, its spec (job_start), the monitor's pid, a count, whether its
   * process was seen, whether the count moved after a stall, the end state, the minutes a stall has lasted. */
  job?: string;
  spec?: import('./jobs.js').JobSpec;
  pid?: number;
  count?: number;
  alive?: boolean;
  moved?: boolean;
  state?: string;
  minutes?: number;
  /** A `clear` written by another session (`refresh --select`): who wrote it, and the evidence it gave. */
  by?: string;
  reason?: string;
}

export const STATE_WORDS = ['done', 'running', 'blocked', 'waiting', 'parked'] as const;

/** A state word as `claim --state` takes it; null when it is none of them. */
export function readStateWord(text: string): string | null {
  const t = text.trim().toLowerCase();
  if (['done', 'running', 'blocked', 'parked'].includes(t)) return t;
  const w = /^waiting(?::\s*([a-z0-9_.@-]+))?$/.exec(t);
  if (w) return `waiting:${w[1] ?? 'someone'}`;
  return null;
}

/** A claim with no event from its session for this long is taken as abandoned (a session that ended without clearing). */
export const CLAIM_STALE_MS = 24 * 3600_000;
/** A subagent start with no stop after this long is taken as lost. */
export const AGENT_STALE_MS = 12 * 3600_000;

export function taskMark(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

export function progressLog(brainDir: string): string {
  return path.join(brainDir, '.local', 'progress.jsonl');
}

/**
 * The session this process belongs to. `REINSTALL_BRAIN_SESSION` overrides; Claude Code sets
 * `CLAUDE_CODE_SESSION_ID` in every Bash call (subagents share their parent's), Codex `CODEX_THREAD_ID`.
 * Without any, `terminal`: one session for this user's plain terminals.
 */
export function sessionId(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.REINSTALL_BRAIN_SESSION || env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID || env.CODEX_THREAD_ID || env.CODEX_SESSION_ID || env.ANTIGRAVITY_SESSION_ID || env.GEMINI_SESSION_ID || env.T3CODE_THREAD_ID || 'terminal'
  );
}

/**
 * Append one event to each log (deduplicated), one write per line. With `create: false` a log whose folder is
 * gone is skipped, never made again (a job's monitor writing to a brain that was deleted or moved).
 */
export function appendEvent(logs: string[], e: Omit<ProgressEvent, 't'> & { t?: string }, o: { create?: boolean } = {}): ProgressEvent {
  const ev: ProgressEvent = { t: e.t ?? new Date().toISOString(), ...e } as ProgressEvent;
  const line = `${JSON.stringify(ev)}\n`;
  // One brain reached by two paths (a symlinked temp dir, a worktree) is still one log.
  const seen = new Set<string>();
  for (const log of logs) {
    if (o.create === false && !existsSync(path.dirname(log))) continue;
    mkdirSync(path.dirname(log), { recursive: true });
    let real = log;
    try {
      real = path.join(realpathSync(path.dirname(log)), path.basename(log));
    } catch {
      /* keep it as given */
    }
    if (seen.has(real)) continue;
    seen.add(real);
    appendFileSync(real, line);
  }
  return ev;
}

/** Every event in a log (bad lines skipped); with `session`, only that session's. */
export function readEvents(log: string, session?: string): ProgressEvent[] {
  if (!existsSync(log)) return [];
  let text = '';
  try {
    text = readFileSync(log, 'utf8');
  } catch {
    return [];
  }
  const out: ProgressEvent[] = [];
  for (const line of text.split('\n')) {
    if (!line || (session && !line.includes(session))) continue;
    try {
      const e = JSON.parse(line);
      if (e && typeof e.ev === 'string' && typeof e.session === 'string' && (!session || e.session === session)) out.push(e);
    } catch {
      /* a torn or foreign line */
    }
  }
  return out;
}

export interface Claim {
  session: string;
  ref: string;
  file: string;
  kind: 'epic' | 'plan' | 'task';
  host?: string;
  thread?: string;
  worker?: string;
  worktree?: string;
  revision?: string;
  /** Parent phase for a unit, also when its item name is a bare U-number. */
  phase?: string;
  root: string;
  item: string;
  /** When it was claimed. */
  since: string;
  /** The item's fingerprint the Stop hook compares against: at the claim, the last answer, or the last move seen. */
  mark: string;
  /** When that baseline was set. */
  mark_at: string;
  /** The last state word given, or null. */
  word: string | null;
  /** When it was given, or null. */
  word_at: string | null;
}

export interface SessionActivity {
  claims: Claim[];
  /** Subagents started and not stopped (within AGENT_STALE_MS), per session. */
  agents: Map<string, number>;
  /** Each session's last event. */
  last: Map<string, string>;
}

const claimKey = (session: string, file: string, item: string) => `${session}\u0000${file}\u0000${item}`;

/** Fold events into the claims still open and the subagents still running. */
export function activity(events: ProgressEvent[], now = Date.now()): SessionActivity {
  const claims = new Map<string, Claim>();
  const running = new Map<string, Map<string, number>>();
  const last = new Map<string, string>();
  for (const e of events) {
    // A job's monitor writes for hours on its session's behalf: that is not the session at work.
    if (e.ev.startsWith('job_')) continue;
    // A clear another session wrote on this one's behalf (`refresh`) is not this session at work: it must
    // not refresh the session's lease, or its other claims would read live again.
    const foreign = !!e.by && e.by !== e.session;
    // Once a lease expires, unrelated activity must not revive it after another session takes over.
    const previous = last.get(e.session);
    if (!foreign && previous && Date.parse(e.t) - Date.parse(previous) >= CLAIM_STALE_MS) {
      for (const [key, c] of claims) if (c.session === e.session) claims.delete(key);
    }
    if (!foreign) last.set(e.session, e.t);
    if (e.ev === 'claim' && e.file && e.item) {
      const k = claimKey(e.session, e.file, e.item);
      if (claims.has(k)) continue;
      claims.set(k, {
        session: e.session, ref: e.ref ?? '', file: e.file, kind: e.kind ?? 'epic', root: e.root ?? '', item: e.item,
        thread: e.thread, worker: e.worker, host: e.host, worktree: e.worktree, revision: e.revision, phase: e.phase,
        since: e.t, mark: e.mark ?? '', mark_at: e.t, word: null, word_at: null,
      });
    } else if (e.ev === 'clear') {
      for (const [k, c] of claims) if (c.session === e.session && (!e.item || (c.item === e.item && (!e.file || c.file === e.file)))) claims.delete(k);
    } else if ((e.ev === 'state' || e.ev === 'moved') && e.file && e.item) {
      const c = claims.get(claimKey(e.session, e.file, e.item));
      if (c) {
        if (e.mark !== undefined) { c.mark = e.mark; c.mark_at = e.t; }
        if (e.ev === 'state' && e.word) { c.word = e.word; c.word_at = e.t; }
      }
    } else if (e.ev === 'agent_start' && e.agent) {
      if (!running.has(e.session)) running.set(e.session, new Map());
      running.get(e.session)!.set(e.agent, Date.parse(e.t));
    } else if (e.ev === 'agent_stop' && e.agent) {
      running.get(e.session)?.delete(e.agent);
    }
  }
  const agents = new Map<string, number>();
  for (const [s, m] of running) agents.set(s, [...m.values()].filter((t) => now - t < AGENT_STALE_MS).length);
  const open = [...claims.values()].filter((c) => now - Date.parse(last.get(c.session) ?? c.since) < CLAIM_STALE_MS);
  return { claims: open, agents, last };
}

/** A fresh claim, or an answer other than the ones below, is asked about this long after its baseline. */
export const ASK_AFTER_MS = 5 * 60_000;
/** After `running`, the Stop hook asks again only after this long, or the item's expected session hours if longer. */
export const RUNNING_ASK_AFTER_MS = 45 * 60_000;
/** Answers that mean the item cannot move now: no ask until its lines change in the file. */
export const QUIET_WORDS = /^(blocked|parked|waiting(:.*)?)$/;

const PASSIVE_WORD = /^(waiting(?::|$)|parked$|blocked$)/i;
const KNOWN_PROVIDERS = new Set(['claude', 'codex', 'antigravity', 'gemini', 'openai', 'anthropic']);

export function isPassiveWord(word?: string | null): boolean {
  return Boolean(word && PASSIVE_WORD.test(word.trim()));
}

/** Normalize a phase/item token (`Phase 3`, `Ph3`, `P3`, `3` -> `3`; `U4` -> `u4`). */
export function normalizeItem(item?: string | null): string {
  return (item ?? '').trim().replace(/^(?:phase\s*|ph|p)(?=\d)/i, '').toLowerCase();
}

/**
 * Normalize a plan/epic/task ref for work-identity matching: strip a redundant `<project>/` prefix and
 * pad numeric plan/epic ids (`plan:1` -> `plan:001`, `plan:widgets-1` -> `plan:widgets-001`).
 */
export function normalizeWorkRef(ref?: string | null, project?: string | null): string {
  let s = (ref ?? '').trim();
  if (!s) return '';
  if (project) {
    const prefix = `${project.trim().toLowerCase()}/`;
    if (s.toLowerCase().startsWith(prefix)) s = s.slice(prefix.length);
  }
  const m = /^(?:([^/]+)\/)?(plan|epic|task):(.+)$/i.exec(s);
  if (!m) return s.toLowerCase();
  const scope = m[1] ? `${m[1].toLowerCase()}/` : '';
  const kind = m[2].toLowerCase();
  let id = m[3].trim().toLowerCase();
  if (kind === 'plan' || kind === 'epic') {
    const num = /^([a-z0-9-]+-)?(\d{1,3})([a-z]?)$/.exec(id);
    if (num) id = `${num[1] ?? ''}${num[2].padStart(3, '0')}${num[3]}`;
  }
  return `${scope}${kind}:${id}`;
}

/** Stable work identity key across reservations, claims and jobs. */
export function workIdentityKey(project: string, ref?: string | null, item?: string | null): string | null {
  const normRef = normalizeWorkRef(ref, project);
  if (!normRef) return null;
  const proj = project.trim().toLowerCase() || 'unknown';
  const normIt = normRef.startsWith('task:') ? '' : normalizeItem(item);
  return `${proj}\u0000${normRef}\u0000${normIt}`;
}

/** Format provider and model into a display runner (`codex/gpt-5`, `codex`, or `unknown`). */
export function formatRunner(provider?: string | null, model?: string | null): string {
  const p = provider?.trim() || null;
  const m = model?.trim() || null;
  if (p && m) return `${p}/${m}`;
  if (p) return p;
  if (m) return `unknown/${m}`;
  return 'unknown';
}

/** Extract provider/model from a claim's `worker` tag (`provider/model[/effort]`) and/or `host`. */
export function parseRunner(worker?: string | null, host?: string | null): { provider: string | null; model: string | null; runner: string } {
  let provider: string | null = null;
  let model: string | null = null;
  const w = worker?.trim();
  if (w) {
    const parts = w.split('/').map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 2) {
      provider = parts[0].toLowerCase();
      model = parts[1];
    } else if (parts.length === 1 && KNOWN_PROVIDERS.has(parts[0].toLowerCase())) {
      provider = parts[0].toLowerCase();
    }
  }
  const h = host?.trim().toLowerCase();
  if (!provider && h && h !== 'terminal' && h !== 'unknown') {
    provider = h;
  }
  return { provider, model, runner: formatRunner(provider, model) };
}

/**
 * Whether the Stop hook asks for a word about a claim whose item did not move since its baseline (`mark_at`).
 * blocked, waiting:<who> and parked: never, until the item moves in its file after the answer. running: after
 * max(45 minutes, the item's expected session hours). Otherwise (a fresh claim, a quiet word the file has since
 * moved past): after 5 minutes.
 */
export function askDue(c: Claim, now: number, expectedHours = 0): boolean {
  const word = c.word ?? '';
  const movedSinceWord = !!c.word_at && Date.parse(c.mark_at) > Date.parse(c.word_at);
  if (QUIET_WORDS.test(word) && !movedSinceWord) return false;
  const wait = word === 'running' ? Math.max(RUNNING_ASK_AFTER_MS, expectedHours * 3600_000) : ASK_AFTER_MS;
  return now - Date.parse(c.mark_at) >= wait;
}

/** One item's live figures for `meter`: every open claim on it, across sessions. */
export interface LiveItem {
  threads?: string[];
  /** Known provider/model runners claiming this item (omitted when none are known). */
  runners?: string[];
  file: string;
  item: string;
  /** The earliest claim. */
  since: string;
  minutes: number;
  /** Subagents running in the sessions that claim it. */
  agents: number;
  sessions: number;
  /** Subagents running now, per claiming session (a session's agents are counted once however many items it claims). */
  agents_by_session: Record<string, number>;
  /** The latest state word any of those sessions gave, else running. */
  word: string;
}

export function liveItems(log: string, now = Date.now(), include?: (claim: Claim) => boolean): LiveItem[] {
  const act = activity(readEvents(log), now);
  const by = new Map<string, LiveItem & { _sessions: Set<string>; _word_at: string }>();
  for (const c of act.claims) {
    if (include && !include(c)) continue;
    const k = `${c.file}\u0000${c.item}`;
    let x = by.get(k);
    if (!x) {
      x = { file: c.file, item: c.item, since: c.since, minutes: 0, agents: 0, sessions: 0, agents_by_session: {}, word: 'running', _sessions: new Set(), _word_at: '' };
      by.set(k, x);
    }
    if (c.thread && !x.threads?.includes(c.thread)) (x.threads ??= []).push(c.thread);
    const { runner } = parseRunner(c.worker, c.host);
    if (runner !== 'unknown' && !x.runners?.includes(runner)) (x.runners ??= []).push(runner);
    if (c.since < x.since) x.since = c.since;
    if (!x._sessions.has(c.session)) {
      x._sessions.add(c.session);
      x.agents += act.agents.get(c.session) ?? 0;
      x.agents_by_session[c.session] = act.agents.get(c.session) ?? 0;
    }
    if (c.word && c.word_at === c.mark_at && c.mark_at >= x._word_at) { x.word = c.word; x._word_at = c.mark_at; }
  }
  return [...by.values()].map(({ _sessions, _word_at, ...x }) => ({ ...x, sessions: _sessions.size, minutes: Math.max(0, Math.floor((now - Date.parse(x.since)) / 60_000)) }));
}

/** `1h20`, `45m`, `2d3h`. */
export function elapsedText(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  const h = Math.floor(minutes / 60);
  if (h < 48) return `${h}h${String(minutes % 60).padStart(2, '0')}`;
  return `${Math.floor(h / 24)}d${h % 24}h`;
}
