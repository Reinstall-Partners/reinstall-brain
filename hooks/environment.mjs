// Only use signals scoped to this session. Installed programs do not imply tool access.
const label = value => typeof value === 'string' && /^[\w.:/+@-]{1,128}$/.test(value) ? value : undefined;
const T3_ENV_KEYS = [
  'T3CODE_THREAD_ID',
  'T3_ACP_MCP_ENDPOINT',
  'T3_ACP_MCP_NODE',
  'T3CODE_DESKTOP_HOST_SCOPE',
];
const isT3Tool = (name) =>
  /^mcp__t3_code(?:_direct)?__/.test(name) ||
  /^(?:orchestrator_capabilities|delegate_task|t3_project_read|t3_thread_read)$/.test(name);
const hostHint = (value) => {
  const raw = label(value)?.toLowerCase();
  if (!raw) return undefined;
  if (raw === 't3' || raw === 't3-code' || raw === 't3code') return 't3';
  if (raw === 'standalone') return 'standalone';
  return undefined;
};

export function inspectEnvironment({env = process.env, agent, input = {}, source = 'shell'} = {}) {
  const safeInput = input && typeof input === 'object' ? input : {};
  const mode = source === 'hook' ? 'hook' : 'shell';
  const reported = label(agent) || label(safeInput.agent);
  const shellProvider =
    env.CODEX_THREAD_ID || env.CODEX_SESSION_ID ? 'codex' :
    env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID ? 'claude' :
    env.ANTIGRAVITY_SESSION_ID || env.GEMINI_SESSION_ID ? 'antigravity' : 'unknown';
  const provider = reported && reported !== 'agent' ? reported : shellProvider;
  const tools = Array.isArray(safeInput.tools) ? safeInput.tools.map(t => label(t?.name ?? t)).filter(Boolean) : [];
  const hookHost = hostHint(safeInput.host) || hostHint(safeInput.client) || hostHint(safeInput.source);
  const hookT3Tools = tools.filter(isT3Tool);
  const hookT3 = hookHost === 't3' || hookT3Tools.length > 0;
  const shellT3EnvKeys = T3_ENV_KEYS.filter(k => Boolean(env[k] && String(env[k]).trim()));
  const shellT3 = shellT3EnvKeys.length > 0;
  const host =
    hookT3 || shellT3 ? 't3' :
    provider === 'unknown' ? 'unknown' :
    mode === 'hook' && hookHost !== 'standalone' && tools.length === 0 ? 'unknown' :
    'standalone';
  const model = label(safeInput.model?.id) || label(safeInput.model) || label(safeInput.modelName) || 'unknown';
  return {
    host,
    agent: provider,
    model,
    tools,
    source: mode,
    signals: {
      hook: {host: hookHost ?? null, t3: hookT3, tools: hookT3Tools},
      shell: {t3: shellT3, envKeys: shellT3EnvKeys, provider: shellProvider},
    },
  };
}

export function detectEnvironment(options = {}) {
  const {host, agent, model, tools} = inspectEnvironment(options);
  return {host, agent, model, tools};
}

export function environmentContext(options = {}) {
  const {host, agent, model, tools, source} = inspectEnvironment(options);
  const missingHint =
    host === 'unknown'
      ? (source === 'hook'
          ? ' Hook-time host and tool signals may be incomplete; recheck live host variables and tools before dispatch.'
          : ' Host signal is missing; recheck live host variables and tools before dispatch.')
      : '';
  return 'Session: '+host+' · '+agent+' · model '+model+' · tools '+(tools.slice(0,12).join(', ') || 'unknown')+
    '. Confirm current tools and permissions before dispatch.'+
    missingHint+
    (host === 't3' ? ' Use the host’s delegation and checkout rules. Notice repeatable commands or sequences suited to a T3 button or workflow. Capture useful ideas in CI without creating them.' : '');
}
