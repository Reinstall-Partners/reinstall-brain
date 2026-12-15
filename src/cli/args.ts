/** Minimal argument parser: positionals, --flag, --key value, --key=value, repeated keys. */
export interface Args {
  positional: string[];
  flag(name: string): boolean;
  value(name: string): string | undefined;
  values(name: string): string[];
  /** Every --flag given, without the dashes. */
  keys(): string[];
  /** -h or --help anywhere: print help, never run the command. */
  wantsHelp: boolean;
  errors: string[];
}

const BOOLEAN = new Set([
  'json',
  'local',
  'rebuild',
  'help',
  'dry-run',
  'detail',
  'pins',
  'flat',
  'run',
  'drop-pins',
  'fix',
  'explain',
  'full',
  'overview',
  'verify',
  'top',
  'bottom',
  'all',
  'default',
  'no-wire',
  'unserved',
  'yes',
  'fetch',
  'once',
  'clear',
  'watch',
  'owner-confirmed',
]);

export function parseArgs(argv: string[]): Args {
  const errors: string[] = [];
  const positional: string[] = [];
  const opts = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    // A token with a space in it is text (a title like "--tag splits commas"), never a flag.
    if (t.startsWith('--') && !/\s/.test(t)) {
      const eq = t.indexOf('=');
      const key = eq > 0 ? t.slice(2, eq) : t.slice(2);
      let val: string;
      if (eq > 0) val = t.slice(eq + 1);
      else if (!BOOLEAN.has(key) && i + 1 < argv.length && !argv[i + 1].startsWith('--')) val = argv[++i];
      else {
        val = 'true';
        if (!BOOLEAN.has(key)) errors.push('missing value for --' + key);
      }
      if (BOOLEAN.has(key) && !['true', 'false'].includes(val)) errors.push('expected boolean for --' + key);
      if (!BOOLEAN.has(key) && !val) errors.push('empty --' + key);
      if (opts.has(key) && !['tag', 'set', 'phase', 'select'].includes(key)) errors.push('duplicate --' + key);
      opts.set(key, [...(opts.get(key) ?? []), val]);
    } else positional.push(t);
  }
  return {
    positional,
    errors,
    flag: (n) => opts.has(n) && opts.get(n)!.at(-1) !== 'false',
    value: (n) => opts.get(n)?.at(-1),
    values: (n) => opts.get(n) ?? [],
    keys: () => [...opts.keys()],
    wantsHelp: opts.has('help') || argv.includes('-h'),
  };
}

/** Flags every command takes, besides the ones its help line names. */
export const GLOBAL_FLAGS = ['json', 'hub', 'help', 'author'];

/** The flags a help text names (`--name`), plus the global ones. */
/** Flags that work but are left out of the help (kept for old habits): `meter --watch`. */
export const HIDDEN_FLAGS = ['watch'];

export function knownFlags(help: string): Set<string> {
  return new Set([...GLOBAL_FLAGS, ...HIDDEN_FLAGS, ...[...help.matchAll(/--([a-z][a-z-]*)/g)].map((m) => m[1])]);
}

/** One command's lines from a help text (its line and the more-indented lines under it), or null. */
export function commandHelp(help: string, cmd: string): string | null {
  const lines = help.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('  ' + cmd) || !/^($|\s)/.test(lines[i].slice(2 + cmd.length))) continue;
    out.push(lines[i]);
    while (i + 1 < lines.length && /^ {4,}\S/.test(lines[i + 1])) out.push(lines[++i]);
  }
  return out.length ? out.join('\n') : null;
}

/**
 * Before any command runs: answer -h/--help with help (never run the command), and refuse a flag the
 * CLI doesn't know (a typo would otherwise be ignored, and the command run without it).
 * Returns an exit code to stop with, or null to go on.
 */
export function preflight(a: Args, tool: string, help: string, cmd: string | undefined): number | null {
  if (a.wantsHelp) {
    const one = cmd ? commandHelp(help, cmd) : null;
    process.stdout.write(one ? `Usage: ${tool} ${one.trim()}\n\n(${tool} --help lists every command.)\n` : help);
    return 0;
  }
  const section = commandHelp(help, cmd ?? '') ?? '';
  const known = new Set(['json', ...Array.from(section.matchAll(/--([a-z][a-z-]*)/g), (m) => m[1])]);
  if (tool === 'reinstall-hub' && !['init', 'dev', 'list', 'use', 'forget', 'version'].includes(cmd ?? ''))
    known.add('hub');
  if (cmd === 'meter') known.add('watch');
  if (cmd === 'feedback') known.add('dry-run');
  if (cmd === 'plan' || cmd === 'loop') {
    const operation: Record<string, string[]> = {
      new: ['scope', 'phase', 'goal', 'measure', 'done-when', 'author', 'agent'],
      finish: ['proof', 'author', 'agent'],
      handoff: ['note'],
      start: ['stop'],
      done: ['item'],
      fail: ['item', 'note'],
      pause: ['item', 'note'],
      stop: ['note'],
    };
    const allowed = Object.hasOwn(operation, a.positional[1]) ? operation[a.positional[1]] : [];
    for (const key of known) if (key !== 'json' && !allowed.includes(key)) known.delete(key);
  }
  if (cmd === 'job') {
    const allowed =
      a.positional[1] === 'start'
        ? ['for', 'count', 'count-cmd', 'alive', 'total', 'stall']
        : a.positional[1] === 'stop'
          ? ['state']
          : [];
    for (const key of known) if (key !== 'json' && !allowed.includes(key)) known.delete(key);
  }
  const bad = a.keys().filter((k) => !known.has(k));
  if (bad.length) {
    process.stderr.write(
      `${tool}: unknown flag ${bad.map((b) => `--${b}`).join(', ')}${cmd ? ` (${tool} ${cmd} --help shows its flags)` : ''}\n`,
    );
    return 2;
  }
  const max: Record<string, number> = {
    done: 1,
    supersede: 2,
    move: 2,
    wire: 0,
    unwire: 0,
    lint: 0,
    meter: 1,
    place: 1,
    unrank: 1,
    'place-goal': 1,
    'place-project': 1,
  };
  if (cmd && Object.hasOwn(max, cmd) && a.positional.length > max[cmd] + 1)
    a.errors.push('unexpected argument for ' + cmd);
  const op = a.positional[1];
  const arity: Record<string, Record<string, number>> = {
    plan: { new: 2, resume: 2, tick: 4, finish: 3, handoff: 3 },
    loop: { start: 2, stop: 1, next: 1, status: 1, resume: 1, pause: 1, done: 1, fail: 1 },
    epic: { sync: 2 },
  };
  if (
    cmd &&
    Object.hasOwn(arity, cmd) &&
    (!Object.hasOwn(arity[cmd], op) || arity[cmd][op] !== a.positional.length - 1)
  )
    a.errors.push('invalid arguments for ' + cmd + ' (see --help)');
  if (['plan', 'topic', 'goal', 'full'].filter((key) => a.flag(key)).length > 1 && cmd === 'context')
    a.errors.push('choose one context selector');
  if (['at', 'above', 'below', 'top', 'bottom'].filter((key) => a.flag(key)).length > 1)
    a.errors.push('choose one position');
  if (a.value('body') && a.value('body-file')) a.errors.push('choose --body or --body-file');
  for (const key of ['at', 'limit', 'alternatives'])
    if (a.value(key) && !/^\d+$/.test(a.value(key)!)) a.errors.push('expected a number for --' + key);
  if (a.errors.length) {
    process.stderr.write(tool + ': ' + a.errors.join(', ') + '\n');
    return 2;
  }
  return null;
}
