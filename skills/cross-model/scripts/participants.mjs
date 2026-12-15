// Resolve an entire cross-model brief before dispatch. Only publish the public
// projection to judges. Private entries include the mapping and host arguments.
import { randomInt } from 'node:crypto';
import { assignment, providerName } from '../../../tools/delegate.mjs';

export function participants({mode, members, ...config}, random = randomInt) {
  if (!Array.isArray(members) || !['send','team','compete'].includes(mode)) throw Error('invalid mode or members');
  const providers = new Set(members.map(m => providerName(m.provider)));
  if (mode === 'send' ? members.length !== 1 || providers.has(providerName(config.lead)) :
      providers.size < 2) throw Error('check participant count and provider diversity');
  if (mode === 'team' && (members.some(m => !m.role || !/^[a-z][a-z0-9-]*$/i.test(m.role)) ||
      new Set(members.map(m => m.role)).size !== members.length)) throw Error('assign a unique role per member');
  const shuffled = members.slice();
  if (mode === 'compete') for (let i = shuffled.length - 1; i > 0; --i) {
    const j = random(i + 1);
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const assignments = shuffled.map((member, i) => {
    if (!member.model || !member.effort) throw Error('model and effort required');
    const label = mode === 'team' ? member.role : mode === 'send' ? 'out' : 'entry-' + (i + 1);
    const request = assignment({...config, pin:member, userSettings:true,
      ownerEffort:member.effort, highReason:member.highReason ?? config.highReason});
    return {label, request};
  });
  return {ready:assignments.every(a => a.request.adapter !== 'blocked'),
    public:assignments.map(({label}) => ({label})), private:assignments};
}
