import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { planFiles } from './plans.js';
import { withBrainLock, atomicWrite } from './write.js';

function destination(dir: string, name: string): string {
  const root = path.dirname(dir);
  const dest = path.resolve(dir, name);
  const inBrain = dest.startsWith(path.resolve(dir) + path.sep);
  // Plans may live under a configured root elsewhere in the repo.
  if (!name.endsWith('.md') || !realpathSync(dest).startsWith(realpathSync(root) + path.sep) ||
      (!inBrain && !planFiles(root).includes(path.relative(root, dest).split(path.sep).join('/')))) {
    throw new Error('bad record journal path: ' + name);
  }
  return dest;
}

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
type Edit = { name: string; before: string; text: string };
const pending = (dir: string) => path.join(dir, '.local', 'pending-records.json');

/** Complete interrupted multi-record edits. Never overwrite a subsequent manual edit. */
export function recoverRecords(dir: string): void {
  const file = pending(dir);
  if (!existsSync(file)) return;
  withBrainLock(dir, () => {
    if (!existsSync(file)) return;
    const edits: Edit[] = JSON.parse(readFileSync(file, 'utf8'));
    const changes = edits.flatMap(({ name, before, text }) => {
      const dest = destination(dir, name);
      const current = readFileSync(dest, 'utf8');
      if (current === text) return [];
      if (digest(current) !== before) throw new Error('record conflict: ' + name + ' changed during recovery. Reconcile with ' + file);
      return [{ dest, text }];
    });
    for (const { dest, text } of changes) atomicWrite(dest, text);
    rmSync(file);
  });
}

/** Caller prepares and validates all edits under the same brain lock. */
export function publishRecords(dir: string, changes: { file: string; text: string }[]): void {
  const edits = changes.map(({ file, text }) => {
    const name = path.relative(dir, file);
    return { name, before: digest(readFileSync(destination(dir, name), 'utf8')), text };
  });
  atomicWrite(pending(dir), JSON.stringify(edits));
  recoverRecords(dir);
}
