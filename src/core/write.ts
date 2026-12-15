// The OS releases SQLite locks even on a killed writer. Use a dedicated file so
// refreshing the disposable index inside a write never locks out its own caller.
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const load = createRequire(import.meta.url);
const held = new Set<string>();

/** Synchronous critical section. Never span an await or a shell command here. */
export function withBrainLock<T>(brainDir: string, fn: () => T): T {
  const local = path.join(brainDir, '.local');
  mkdirSync(local, { recursive: true });
  const file = path.join(realpathSync(local), 'writes.db');
  if (held.has(file)) return fn();
  const Database = 'Bun' in globalThis ? load('bun:sqlite').Database : load('node:sqlite').DatabaseSync;
  const db = new Database(file);
  try {
    db.exec('PRAGMA busy_timeout=10000; BEGIN IMMEDIATE');
    held.add(file);
    const value = fn();
    if (value instanceof Promise) throw new Error('brain writes must be synchronous');
    return value;
  } finally {
    held.delete(file);
    db.close();
  }
}

/** Same-directory rename keeps readers from seeing half a record, including on another volume. */
export function atomicWrite(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), '.' + randomUUID() + '.tmp');
  const mode = existsSync(file) ? statSync(file).mode & 0o777 : undefined;
  try {
    writeFileSync(tmp, text, { flag: 'wx', mode, flush: true });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}
