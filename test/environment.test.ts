import {it, expect} from 'vitest';
import {detectEnvironment, environmentContext} from '../hooks/environment.mjs';
it('distinguishes provider from host and only trusts reported tools', () => {
  for (const agent of ['codex','claude','antigravity']) {
    expect(detectEnvironment({agent,env:{T3CODE_THREAD_ID:'abc'}})).toEqual({agent,host:'t3',model:'unknown',tools:[]});
    expect(detectEnvironment({agent,env:{T3CODE_CLI_PATH:'installed'}}).host).toBe('standalone');
  }
  expect(detectEnvironment({env:{},agent:'agent'}).host).toBe('unknown');
  expect(detectEnvironment({env:{},input:{model:{id:'m'},tools:[{name:'mcp__t3_code__example'}]}})).toMatchObject({host:'t3',model:'m'});
  expect(environmentContext({env:{},input:{model:'bad\nextra',tools:[null]}})).not.toContain('extra');
});
import {activity,sessionId} from '../src/core/progress.js';
it('keeps local T3 handles separate from provider ownership', () => {
  expect(sessionId({T3CODE_THREAD_ID:'host',CODEX_THREAD_ID:'provider'})).toBe('provider');
  expect(sessionId({T3CODE_THREAD_ID:'host'})).toBe('host');
  const claim = {ev:'claim' as const,t:new Date().toISOString(),file:'f',session:'lead',thread:'abc',worker:'w',item:'1'};
  expect(activity([claim]).claims[0]).toMatchObject({thread:'abc',worker:'w'});
  expect(activity([claim,{...claim,ev:'clear'}]).claims).toHaveLength(0);
});
