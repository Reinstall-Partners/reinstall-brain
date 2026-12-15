import { existsSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { withBrainLock } from './write.js';
import { recoverRecords, publishRecords } from './journal.js';
import { TEMPLATES } from './templates.gen.js';
import type { Db } from './sqlite.js';
import { type Brain, openBrain } from './brain.js';
import { openIndex, refresh } from './indexer.js';
import { FIELD_ORDER, lintFields, formatRecord, newId, nowIso, slugify, normalizeTags, readRecordFile, writeRecordFile, type Fields, CORE_TYPES } from './record.js';

export interface Opened {
  brain: Brain;
  db: Db;
}

/** Open the brain's index and bring it up to date. Every read goes through this. */
export async function openFresh(brain: Brain, rebuild = false): Promise<Opened & { refreshed: ReturnType<typeof refresh> }> {
  recoverRecords(brain.dir);
  const db = await openIndex(brain, { rebuild });
  const refreshed = refresh(brain, db);
  return { brain, db, refreshed };
}

export interface RecordRow {
  id: string;
  type: string;
  title: string;
  status: string;
  path: string;
  fields: Fields;
  body?: string;
}

function rowToRecord(r: Record<string, unknown>, withBody = false): RecordRow {
  return {
    id: String(r.id),
    type: String(r.type),
    title: String(r.title),
    status: String(r.status),
    path: `brain/${r.path}`,
    fields: JSON.parse(String(r.fields)),
    ...(withBody ? { body: String(r.body) } : {}),
  };
}

/** Find a record by id, or by its legacy id from a migrated system (e.g. `512` or `#512`). */
export function findRecord({ db }: Opened, ref: string): RecordRow | undefined {
  const key = ref.replace(/^#/, '');
  const r =
    db.prepare('SELECT * FROM records WHERE id = ?').get(key) ??
    db.prepare('SELECT * FROM records WHERE legacy_id = ?').get(key);
  return r ? rowToRecord(r, true) : undefined;
}

export interface ListFilter {
  type?: string;
  status?: string;
  tag?: string;
  scope?: string;
  limit?: number;
}

export function listRecords({ db }: Opened, f: ListFilter): RecordRow[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (f.type) { where.push('type = ?'); params.push(f.type); }
  if (f.status) { where.push('status = ?'); params.push(f.status); }
  if (f.scope) { where.push('(scope = ? OR scope LIKE ?)'); params.push(f.scope, `${f.scope}/%`); }
  if (f.tag) { where.push('EXISTS (SELECT 1 FROM json_each(records.tags) WHERE value = ?)'); params.push(f.tag.toLowerCase()); }
  const sql = `SELECT * FROM records ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created DESC${f.limit ? ` LIMIT ${Math.floor(f.limit)}` : ''}`;
  return db.prepare(sql).all(...params).map((r) => rowToRecord(r));
}

/** Full-text search. Plain words are matched as prefixes; FTS5 syntax passes through when quoted or using operators. */
export function searchRecords({ db }: Opened, query: string, limit = 25): (RecordRow & { snippet: string })[] {
  const fts = /["*:()]|\b(AND|OR|NOT|NEAR)\b/.test(query)
    ? query
    : query.split(/\s+/).filter(Boolean).map((w) => `"${w.replace(/"/g, '""')}"*`).join(' ');
  const rows = db
    .prepare(
      `SELECT r.*, snippet(records_fts, 1, '[', ']', '…', 12) AS snip
       FROM records_fts JOIN records r ON r.rowid = records_fts.rowid
       WHERE records_fts MATCH ? ORDER BY rank LIMIT ?`,
    )
    .all(fts, limit);
  return rows.map((r) => ({ ...rowToRecord(r), snippet: String(r.snip ?? '') }));
}

/** Read-only SQL over the index. */
export function runSql({ db }: Opened, sql: string): Record<string, unknown>[] {
  if (!/^\s*(select|with|pragma\s+table_info|explain)\b/i.test(sql)) {
    throw new Error('only read queries (SELECT/WITH) are allowed: the index is rebuilt from the files, so writes would be lost. Change the record files instead.');
  }
  return db.prepare(sql).all();
}

export interface NewRecordInput {
  type: string;
  title: string;
  body?: string;
  tags?: string[];
  parent?: string;
  scope?: string;
  author?: string;
  status?: string;
  extra?: Fields;
}

/** Validate the proposed record and follow forward links before touching any file. */
function validate(opened: Opened, fields: Fields, file: string, changed: Fields): void {
  const { brain, db } = opened;
  const named = file.startsWith(path.join(brain.dir, 'records') + path.sep);
  const { errors } = lintFields(fields, named ? path.basename(file) : undefined, new Set(brain.typeDirs.keys()));
  for (const [key, value] of Object.entries(changed)) {
    if (value !== undefined && !(FIELD_ORDER as readonly string[]).includes(key)) errors.push('unknown field "' + key + '" (move it under meta:)');
  }
  for (const key of ['title', 'type', 'id', 'status', 'created']) {
    if (typeof fields[key] !== 'string' || !String(fields[key]).trim()) errors.push(key + ' must be nonempty text');
  }
  for (const key of ['blocked_by', 'covers', 'tags', 'docs']) {
    if (fields[key] !== undefined && (!Array.isArray(fields[key]) || fields[key].some(v => typeof v !== 'string'))) errors.push(key + ' must be a list of strings');
  }
  if (fields.meta !== undefined && (!fields.meta || typeof fields.meta !== 'object' || Array.isArray(fields.meta))) errors.push('meta must be a mapping');
  if (fields.due !== undefined) {
    const day = String(fields.due);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) errors.push('invalid due date');
  }
  if (errors.length) throw new Error(errors.join('; '));
  // Only validate affected links. A stale link in a handwritten file must not prevent a separate repair.
  for (const key of ['serves', 'parent', 'blocked_by', 'supersedes', 'superseded_by']) {
    if (!(key in changed) || fields[key] === undefined) continue;
    const seen = new Set<string>();
    const pending = [fields[key]].flat().map(String);
    while (pending.length) {
      const id = pending.pop()!;
      if (id === fields.id) throw new Error(key + ' cycle through ' + id);
      if (seen.has(id)) continue;
      seen.add(id);
      const rows = db.prepare('SELECT type, fields FROM records WHERE id = ?').all(id);
      if (rows.length !== 1) throw new Error(key + ' target "' + id + '" is missing or ambiguous');
      if (key === 'serves' && rows[0].type !== 'goal') throw new Error('serves "' + id + '" must point to a goal');
      if (key.startsWith('supersed') && rows[0].type !== fields.type) throw new Error('superseded records must have the same type');
      const next = JSON.parse(String(rows[0].fields))[key];
      if (next !== undefined) pending.push(...[next].flat().map(String));
    }
  }
}

export function createRecord(opened: Opened, input: NewRecordInput): RecordRow {
  return withBrainLock(opened.brain.dir, () => {
    recoverRecords(opened.brain.dir);
    refresh(opened.brain, opened.db);
    return createLocked(opened, input);
  });
}

function checkChainFields(fields: Fields): void {
  if ('supersedes' in fields || 'superseded_by' in fields || fields.status === 'superseded') {
    throw new Error('use supersede <old> <new> to change both sides of a decision chain');
  }
}

function createLocked(opened: Opened, input: NewRecordInput): RecordRow {
  checkChainFields({ status: input.status, ...input.extra });
  if ('id' in (input.extra ?? {}) || 'type' in (input.extra ?? {})) throw new Error('id and type are assigned by new');
  const { brain, db } = opened;
  const dir = brain.typeDirs.get(input.type);
  if (!dir) throw new Error(`unknown type "${input.type}". Known: ${[...brain.typeDirs.keys()].join(', ')}`);
  const count = Number(db.prepare('SELECT count(*) AS n FROM records').get()?.n ?? 0);
  const taken = (id: string) =>
    db.prepare('SELECT 1 AS x FROM records WHERE id = ?').get(id) !== undefined ||
    (existsSync(dir) && readdirSync(dir).some((f) => f.startsWith(`${id}-`)));
  const id = newId(taken, count);
  const fields: Fields = {
    id,
    type: input.type,
    title: input.title,
    status: input.status ?? 'active',
    created: nowIso(),
    scope: input.scope,
    tags: input.tags?.length ? normalizeTags(input.tags) : undefined,
    author: input.author,
    parent: input.parent,
    ...(input.extra ?? {}),
  };
  const template = path.join(brain.dir, 'templates', `${input.type}.md`);
  let body = input.body;
  if (body === undefined && existsSync(template)) {
    // Fill the template's placeholder log line ("- YYYY-MM-DD who: created") with the real date and author.
    body = readRecordFile(template).body.replace(/YYYY-MM-DD who:/g, `${String(fields.created).slice(0, 10)} ${input.author ?? 'unknown'}:`);
  }
  const file = path.join(dir, `${id}-${slugify(input.title)}.md`);
  validate(opened, fields, file, fields);
  writeRecordFile(file, fields, body ?? '');
  refresh(brain, db);
  return findRecord(opened, id)!;
}

/** Change fields on one record, touching only its file. `undefined` removes a field. */
export function updateRecord(opened: Opened, ref: string, changes: Fields, appendLog?: string, newBody?: string, expected?: RecordRow): RecordRow {
  checkChainFields(changes);
  const before = expected ?? findRecord(opened, ref);
  if (!before) throw new Error(`no record "${ref}"`);
  return withBrainLock(opened.brain.dir, () => {
    recoverRecords(opened.brain.dir);
    refresh(opened.brain, opened.db);
    const edit = prepareUpdate(opened, ref, changes, before, appendLog, newBody);
    writeRecordFile(edit.file, edit.fields, edit.body);
    refresh(opened.brain, opened.db);
    return findRecord(opened, before.id)!;
  });
}

/** Publish a handoff or completion together with its linked record. The caller
 * holds the same lock while reading the plan and preparing its new text. */
export function updateRecordWithFile(opened: Opened, expected: RecordRow, changes: Fields, log: string | undefined, otherFile: string, text: string): RecordRow {
  checkChainFields(changes);
  const { brain, db } = opened;
  return withBrainLock(brain.dir, () => {
    recoverRecords(brain.dir);
    refresh(brain, db);
    const edit = prepareUpdate(opened, expected.id, changes, expected, log);
    publishRecords(brain.dir, [
      { file: edit.file, text: formatRecord(edit.fields, edit.body) },
      { file: otherFile, text },
    ]);
    refresh(brain, db);
    return findRecord(opened, expected.id)!;
  });
}

function prepareUpdate(opened: Opened, ref: string, changes: Fields, before: RecordRow, appendLog?: string, newBody?: string) {
  if ('id' in changes || 'type' in changes) throw new Error('id and type cannot be changed');
  const found = findRecord(opened, ref);
  if (!found) throw new Error(`no record "${ref}"`);
  const file = path.join(opened.brain.root, found.path);
  const rec = readRecordFile(file);
  if (before.id !== rec.fields.id || before.path !== found.path ||
      opened.db.prepare('SELECT id FROM records WHERE id = ?').all(before.id).length !== 1) throw new Error('ambiguous or moved record ' + ref);
  if (rec.fields.superseded_by && 'status' in changes && changes.status !== 'superseded') throw new Error('cannot reopen a superseded record');
  const conflict = (key: string) => { throw new Error(`conflict: ${ref} ${key} changed, reread before retrying`); };
  if (newBody !== undefined && before.body !== rec.body) conflict('body');
  const fields = { ...rec.fields };
  // Implicit deletions are writes too. Never discard another session's newer handoff.
  if (changes.status === 'done') changes = { ...changes, left_off: undefined };
  if ((changes.status === 'active' || changes.status === 'blocked') && fields.status === 'done') {
    changes = { ...changes, completed: undefined };
  }
  for (const key of Object.keys(changes)) {
    if (key === 'meta' && changes.meta && typeof changes.meta === 'object') {
      for (const k of Object.keys(changes.meta)) {
        if (!isDeepStrictEqual((before.fields.meta as Fields)?.[k], (fields.meta as Fields)?.[k])) conflict('meta.' + k);
      }
    } else if (!isDeepStrictEqual(before.fields[key], fields[key]) && !isDeepStrictEqual(changes[key], fields[key])) conflict(key);
  }
  for (const [k, v] of Object.entries(changes)) {
    if (v === undefined) delete fields[k];
    else if (k === 'meta' && typeof v === 'object' && !Array.isArray(v)) {
      const meta = { ...((fields.meta as Record<string, unknown>) ?? {}) };
      for (const [mk, mv] of Object.entries(v as Record<string, unknown>)) {
        if (mv === undefined) delete meta[mk];
        else meta[mk] = mv;
      }
      if (Object.keys(meta).length) fields.meta = meta;
      else delete fields.meta;
    } else fields[k] = v;
  }
  // No automatic `updated` stamp: it would change on every edit, so any two concurrent edits to the
  // same record would conflict in git. Git history already records when a file changed.
  const now = nowIso();
  if (changes.status === 'done' && fields.completed === undefined) fields.completed = now;
  let body = newBody ?? rec.body;
  if (appendLog) {
    const line = `- ${now.slice(0, 10)} ${appendLog}`;
    body = /^## Log\s*$/m.test(body) ? `${body.replace(/\s+$/, '')}\n${line}` : `${body.replace(/\s+$/, '')}\n\n## Log\n${line}`;
  }
  validate(opened, fields, file, changes);
  return { file, fields, body };
}

/** Called under the owning brain lock. Publish the plan and its tasks as one recoverable edit. */
export function retirePlan(o: Opened, file: string, text: string, tasks: RecordRow[], status: 'done' | 'dropped', author: string) {
  const edits = tasks.map(t => {
    const edit = prepareUpdate(o, t.id, { status }, t, author + ': plan cleanup, ' + status);
    return { file: edit.file, text: formatRecord(edit.fields, edit.body) };
  });
  publishRecords(o.brain.dir, [...edits, { file, text }]);
  refresh(o.brain, o.db);
}

/** Record that `newRef` replaces `oldRef`: set both sides of the link and retire the old record. */
export function supersede(opened: Opened, oldRef: string, newRef: string): { old: RecordRow; replacement: RecordRow } {
  const { brain, db } = opened;
  return withBrainLock(brain.dir, () => {
    recoverRecords(brain.dir);
    refresh(brain, db);
    const a = findRecord(opened, oldRef);
    const b = findRecord(opened, newRef);
    if (!a || !b) throw new Error('no record "' + (!a ? oldRef : newRef) + '"');
    if (a.id === b.id || a.type !== b.type || b.status === 'superseded' ||
        (a.fields.superseded_by && a.fields.superseded_by !== b.id) ||
        (b.fields.supersedes && b.fields.supersedes !== a.id)) throw new Error('conflicting supersession chain');
    const edits = [
      prepareUpdate(opened, a.id, { status: 'superseded', superseded_by: b.id }, a),
      prepareUpdate(opened, b.id, { supersedes: a.id }, b),
    ];
    publishRecords(brain.dir, edits.map(({ file, fields, body }) => ({ file, text: formatRecord(fields, body) })));
    refresh(brain, db);
    return { old: findRecord(opened, a.id)!, replacement: findRecord(opened, b.id)! };
  });
}

/** Create brain/ in `root` from the shipped templates. Never overwrites existing files. */
export function initBrain(root: string, name: string): { created: string[]; brain: Brain } {
  const dir = path.join(root, 'brain');
  const created: string[] = [];
  const put = (relPath: string, content: string) => {
    const dest = path.join(dir, relPath);
    if (existsSync(dest)) return;
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, content);
    created.push(`brain/${relPath}`);
  };
  put('brain.yaml', TEMPLATES['brain.yaml'].replace('{{name}}', name));
  put('README.md', TEMPLATES['README.md']);
  put('.gitignore', TEMPLATES['gitignore']);
  for (const t of Object.keys(CORE_TYPES)) {
    put(`templates/${t}.md`, TEMPLATES[`templates/${t}.md`]);
    mkdirSync(path.join(dir, 'records', CORE_TYPES[t]), { recursive: true });
  }
  return { created, brain: openBrain(root) };
}

export function defaultBrainName(root: string): string {
  return slugify(path.basename(path.resolve(root))) || 'brain';
}

export interface GoalRow extends RecordRow {
  open_tasks: number;
  done_tasks: number;
}

/** Goals with how many tasks serve each, and the open tasks that serve no goal. */
export function goalsReport({ db }: Opened, opts: { all?: boolean } = {}): { goals: GoalRow[]; unserved: RecordRow[] } {
  const goals = db
    .prepare(`SELECT * FROM records WHERE type = 'goal' ${opts.all ? '' : "AND status IN ('active','blocked')"} ORDER BY created`)
    .all()
    .map((r) => {
      const g = rowToRecord(r) as GoalRow;
      const c = db
        .prepare("SELECT sum(status IN ('active','blocked')) AS open, sum(status = 'done') AS done FROM records WHERE type = 'task' AND json_extract(fields, '$.serves') = ?")
        .get(g.id) as Record<string, unknown>;
      g.open_tasks = Number(c?.open ?? 0);
      g.done_tasks = Number(c?.done ?? 0);
      return g;
    });
  const unserved = db
    .prepare("SELECT * FROM records WHERE type = 'task' AND status IN ('active','blocked') AND json_extract(fields, '$.serves') IS NULL ORDER BY created")
    .all()
    .map((r) => rowToRecord(r));
  return { goals, unserved };
}
