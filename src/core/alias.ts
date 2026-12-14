// `rb`, the short name for reinstall-brain: made only where it is free. It is not a package bin (npm link
// fails outright, linking nothing, when another package owns a bin name), so setup.mjs and
// `reinstall-brain update` call linkShortName after the build: a link in npm's global bin folder to this
// install's CLI, and a shim beside reinstall-brain's in ~/.reinstall-brain/shim/, unless some other `rb` is
// already on PATH or in that folder. Then it says in one line that rb was skipped, and why.

import { chmodSync, existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface ShortNameResult {
  kind: 'ok' | 'link' | 'skip';
  /** One line for the person running setup or update. */
  line: string;
}

export interface ShortNameOptions {
  /** The short name, `rb`. */
  name: string;
  /** The CLI file it runs (dist/cli/brain.js). */
  target: string;
  /** npm's global bin folder (`npm prefix -g` + /bin); null when unknown. */
  binDir: string | null;
  /** The PATH to look along. */
  pathEnv: string;
  /** ~/.reinstall-brain/shim: an `rb` shim is written there from the reinstall-brain one when the name is free. */
  shimDir?: string;
  dryRun?: boolean;
  platform?: NodeJS.Platform;
}

const real = (p: string): string | null => {
  try { return realpathSync(p); } catch { return null; }
};

const exists = (p: string): boolean => {
  try { lstatSync(p); return true; } catch { return false; }
};

/** Is the file at `p` this install's: a link to the target, or a shim that runs it. */
function ours(p: string, target: string): boolean {
  const t = real(target) ?? target;
  if (real(p) === t) return true;
  try {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) {
      // A dangling link to a reinstall-brain CLI: left by this install before its clone moved.
      const to = path.resolve(path.dirname(p), readlinkSync(p));
      return !existsSync(to) && to.endsWith(path.join('dist', 'cli', 'brain.js'));
    }
    return st.size < 4096 && readFileSync(p, 'utf8').includes(t);
  } catch {
    return false;
  }
}

/** Make `rb` when the name is free; never replace another tool's. */
export function linkShortName(o: ShortNameOptions): ShortNameResult {
  const name = o.name;
  const shim = o.shimDir ? path.join(o.shimDir, name) : null;
  const skip = (why: string): ShortNameResult => {
    // A link or shim this install made before is taken back: the name belongs to someone else now.
    const mine = [shim, o.binDir ? path.join(o.binDir, name) : null].filter((p): p is string => !!p && exists(p) && ours(p, o.target));
    if (!o.dryRun) for (const p of mine) { try { unlinkSync(p); } catch { /* leave it */ } }
    return { kind: 'skip', line: `[skip] ${name} was not added: ${why}; use reinstall-brain` };
  };
  if ((o.platform ?? process.platform) === 'win32') return skip('short names are not made on Windows');
  if (!o.binDir) return skip("npm's global bin folder is unknown");
  const binLink = path.join(o.binDir, name);
  // Anything named rb on PATH that is not this install's own is someone else's.
  for (const dir of o.pathEnv.split(path.delimiter).filter(Boolean)) {
    const p = path.join(dir, name);
    if (!exists(p) || ours(p, o.target)) continue;
    return skip(`${p} is another tool's ${name}`);
  }
  if (exists(binLink) && !ours(binLink, o.target)) return skip(`${binLink} is another tool's ${name}`);
  const already = exists(binLink) && real(binLink) === (real(o.target) ?? o.target);
  if (!o.dryRun) {
    if (!already) {
      if (exists(binLink)) unlinkSync(binLink); // our own stale link
      symlinkSync(o.target, binLink);
      try { chmodSync(o.target, 0o755); } catch { /* the bin link of reinstall-brain made it executable */ }
    }
    if (shim && o.shimDir) {
      const from = path.join(o.shimDir, 'reinstall-brain');
      if (existsSync(from)) {
        writeFileSync(shim, readFileSync(from, 'utf8').replace(/reinstall-brain: node not found/g, `${name}: node not found`));
        chmodSync(shim, 0o755);
      }
    }
  }
  return already
    ? { kind: 'ok', line: `[ok] ${name} is a short name for reinstall-brain (${binLink})` }
    : { kind: 'link', line: `[link] ${name} -> reinstall-brain (${binLink})` };
}
