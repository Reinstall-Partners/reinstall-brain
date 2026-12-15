// Read only the subscription limits. No conversation, account switching or token handling.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';

export function poolKey(...parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
}

export function codexLimits(bin, dir, env, timeoutMs) {
  if (!bin) return Promise.resolve(null);
  return new Promise(resolve => {
    const child = spawn(bin, ['app-server'], {
      env: { ...env, CODEX_HOME: dir }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    });
    const lines = createInterface({ input: child.stdout });
    let done = false;
    const finish = result => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      child.kill();
      const hardStop = setTimeout(() => child.kill('SIGKILL'), 500);
      hardStop.unref();
      child.once('close', () => clearTimeout(hardStop));
      resolve(result);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    child.on('error', () => finish(null));
    child.stdin.on('error', () => finish(null));
    child.once('close', () => finish(null));
    const send = msg => child.stdin.write(JSON.stringify(msg) + '\n');
    lines.on('line', line => {
      if (done) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.id === 1 && msg.result) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/rateLimits/read', params: null });
      } else if (msg.id === 2 || msg.id === 1) {
        finish(msg.result ?? null);
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'reinstall_brain', version: '1' } } });
  });
}

// Never persist the raw response. A weekly-only account may use the primary slot.
export function parseCodexLimits(result, fallbackIdentity) {
  const limits = { ...result?.rateLimitsByLimitId };
  if (result?.rateLimits) limits[result.rateLimits.limitId || 'codex'] ??= result.rateLimits;
  const groups = [];
  for (const [name, limit] of Object.entries(limits)) {
    if (!limit || !/^[\w.-]{1,100}$/.test(name)) continue;
    const windows = [limit.primary, limit.secondary];
    const pick = (minutes, index) => {
      const w = windows.find(v => v?.windowDurationMins === minutes)
        ?? (windows[index]?.windowDurationMins == null ? windows[index] : null);
      if (!Number.isFinite(w?.usedPercent)) return null;
      const reset = Number.isFinite(w.resetsAt) ? new Date(w.resetsAt * 1000) : null;
      return { used: Math.max(0, Math.min(100, w.usedPercent)), resets_at: reset && Number.isFinite(+reset) ? reset.toISOString() : null };
    };
    const five_hour = pick(300, 0), weekly = pick(10080, 1);
    const blocked = limit.spendControlReached === true || result.ordinaryUsageAllowed === false;
    if (!five_hour && !weekly && !blocked) continue;
    groups.push({ name, pool: poolKey('codex', result.accountId || fallbackIdentity, name),
      plan: typeof limit.planType === 'string' ? limit.planType : '', five_hour, weekly, blocked });
  }
  if (!groups.length) return null;
  return { groups, ...(groups.find(g => g.name === 'codex') || groups[0]) };
}
