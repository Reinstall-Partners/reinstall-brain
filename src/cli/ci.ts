import type { Args } from './args.js';
import type { Brain } from '../core/brain.js';
import { changeStatus, findings, observe, summarize } from '../core/ci.js';
import { openFresh } from '../core/ops.js';
import { CI_STATUSES } from '../core/record.js';

export async function ciCommand(brain: Brain, a: Args): Promise<number> {
  const [, op = 'list', ...args] = a.positional;
  const json = a.flag('json');
  const required = (key: string) => {
    const value = a.value(key)?.trim();
    if (!value) throw Error('missing --' + key);
    return value;
  };
  const context = ['agent', 'environment', 'model', 'effort', 'skill', 'outcome', 'provider', 'work', 'verified', 'interventions', 'rework'];
  const flags = op === 'observe' ? [...context, 'author', 'kind', 'evidence', 'key', 'event']
    : op === 'set' ? ['author', 'reason'] : ['status', 'local'];
  for (const k of a.keys()) if (k !== 'json' && !flags.includes(k)) throw Error('unexpected --' + k + ' for ci ' + op);
  if (op === 'observe' || op === 'set') {
    if (args.length !== (op === 'set' ? 2 : 1)) throw Error('see reinstall-brain ci --help for arguments');
    const opened = await openFresh(brain);
    try {
      const author = required('author');
      const record = op === 'set' ? changeStatus(opened, args[0], args[1], required('reason'), author)
        : observe(opened, args[0], required('key'), {
          id: required('event'), evidence: required('evidence'), author, kind: a.value('kind') ?? 'friction',
          ...Object.fromEntries(context.filter(k => a.value(k) !== undefined).map(k => [k, a.value(k)])),
        });
      if (op === 'observe') {
        const { relay } = await import('../core/trace-relay.js');
        await relay([{ type: 'improve', record: record.id }], brain.root);
      }
      console.log(json ? JSON.stringify(record, null, 2) : record.status + '  ' + record.path);
    } finally { opened.db.close(); }
    return 0;
  }
  if (!['list', 'stats', 'search'].includes(op) || (op === 'search' ? !args.join(' ').trim() : args.length))
    throw Error('see reinstall-brain ci --help for arguments');
  const status = a.value('status');
  if (status && !CI_STATUSES.some(s => s === status)) throw Error('invalid CI status');
  const result = await findings(brain, { local: a.flag('local'), query: args.join(' '), status });
  if (json) console.log(JSON.stringify(op === 'stats' ? summarize(result) : result, null, 2));
  else {
    for (const warning of result.warnings) console.error(warning);
    if (op === 'stats') {
      const stats = summarize(result);
      console.log(stats.topics + ' topics, ' + stats.records + ' records, ' + stats.occurrences + ' observations, ' + stats.contributors + ' contributors');
      console.table(stats.statuses);
    } else {
      for (const item of result.items) {
        console.log(item.key + ' · ' + item.occurrences + ' observations');
        for (const source of item.sources) console.log('  ' + source.status + '  ' + source.title + '  ' + source.path);
      }
      if (!result.items.length) console.log('(no findings)');
    }
  }
  return 0;
}
