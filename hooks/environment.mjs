// Only use signals scoped to this session. Installed programs do not imply tool access.
const label = value => typeof value === 'string' && /^[\w.:/+@-]{1,128}$/.test(value) ? value : undefined;
export function detectEnvironment({env = process.env, agent, input = {}} = {}) {
  const reported = label(agent) || label(input?.agent);
  const provider = reported && reported !== 'agent' ? reported :
    env.CODEX_THREAD_ID || env.CODEX_SESSION_ID ? 'codex' :
    env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID ? 'claude' :
    env.ANTIGRAVITY_SESSION_ID || env.GEMINI_SESSION_ID ? 'antigravity' : 'unknown';
  const tools = Array.isArray(input?.tools) ? input.tools.map(t => label(t?.name ?? t)).filter(Boolean) : [];
  const t3 = !!env.T3CODE_THREAD_ID || tools.some(t => /^mcp__t3_code(_direct)?__/.test(t));
  return {host: t3 ? 't3' : provider === 'unknown' ? 'unknown' : 'standalone',
    agent: provider, model: label(input?.model?.id) || label(input?.model) || label(input?.modelName) || 'unknown', tools};
}
export function environmentContext(options) {
  const {host,agent,model,tools} = detectEnvironment(options);
  return 'Session: '+host+' · '+agent+' · model '+model+' · tools '+(tools.slice(0,12).join(', ') || 'unknown')+
    '. Confirm current tools and permissions before dispatch.'+
    (host === 't3' ? ' Use the host’s delegation and checkout rules. Notice repeatable commands or sequences suited to a T3 button or workflow. Capture useful ideas in CI without creating them.' : '');
}
