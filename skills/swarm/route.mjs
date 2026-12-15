// Shared by both skill entry points. The lead supplies facts from the brief and diff.
// This pure decision never spawns agents or treats a suggested review as completed.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function route(input) {
  const { work = 'standard', pin, previous, highReason, ownerEffort, risk, teamReview,
    requiredReview, shared, scopeMatches, proven, critical, failure } = input;
  if (!['tiny', 'mechanical', 'standard', 'design'].includes(work)) throw Error('unknown work class');
  if (failure === 'infrastructure' && !previous) throw Error('provide previous pair to resume');
  const resume = failure === 'infrastructure';
  const mechanical = work === 'mechanical' || work === 'tiny';
  const model = pin?.model ?? (resume ? previous.model :
    work === 'design' ? 'opus' : work === 'tiny' ? 'haiku' : 'sonnet');
  const reason = highReason?.trim();
  const effort = pin?.effort ?? (resume ? previous.effort :
    ownerEffort ?? (reason ? 'high' : mechanical ? 'low' : 'medium'));
  if (!['haiku', 'sonnet', 'opus'].includes(model) ||
      !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) throw Error('unknown pair');
  if (effort === 'high' && !reason) throw Error('name the unresolved reasoning problem');
  if (['xhigh', 'max'].includes(effort) && ownerEffort !== effort) throw Error('explicit owner direction required');
  const dispatch = resume ? 'resume' : work === 'tiny' && !pin ? 'inline' :
    failure === 'fix' ? 'reuse' : 'worker';
  const review = critical ? 'park' : scopeMatches !== true || proven !== true ? 'get-evidence' :
    requiredReview ? 'independent' : teamReview ? 'team' : shared ? 'shared' :
    risk ? 'independent' : 'direct';
  return { dispatch, model, effort, review };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    console.log(JSON.stringify(route(JSON.parse(process.argv[2]))));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 2;
  }
}
