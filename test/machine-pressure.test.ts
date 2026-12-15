import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

it.skipIf(process.platform === 'win32')('uses headroom and swap growth during macOS warnings', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rb-pressure-'));
  try {
    const stub = (name: string, body: string) =>
      writeFileSync(path.join(dir, name), '#!/bin/sh\n' + body, { mode: 0o755 });
    stub('memory_pressure', 'echo "System-wide memory free percentage: $FREE%"');
    stub('sysctl', `case "$2" in
      kern.memorystatus_vm_pressure_level) echo "$LEVEL" ;;
      vm.swapusage) echo "used = $SWAP.00M" ;;
    esac`);
    function pressure(level: number, free: string, swap = '1811', floor = '10') {
      writeFileSync(path.join(dir, 'swap-sample'), '1811\n' + (Math.floor(Date.now()/1000) - 30) + '\n');
      const result = spawnSync('bash', [path.resolve(__dirname, '../skills/swarm/machine.sh'), 'pressure'], {
        encoding: 'utf8', env: { PATH: dir + path.delimiter + process.env.PATH,
          SWARM_SETTINGS_JSON: '/dev/null', SWARM_HEAVY_DIR: dir, SWARM_MIN_FREE_PCT: floor,
          FREE: free, LEVEL: String(level), SWAP: swap },
      });
      expect(result.status, result.stderr).toBe(result.stdout.startsWith('ok ') ? 0 : 1);
      return result.stdout.split(' ')[0];
    }
    expect(pressure(2, '45')).toBe('ok');
    expect(pressure(2, '20', '2322')).toBe('ok');
    expect(pressure(2, '19')).toBe('short');
    expect(pressure(2, '45', '2323')).toBe('short');
    expect(pressure(2, '45', '1811', '50')).toBe('short');
    expect(pressure(2, '')).toBe('short');
    expect(pressure(2, '45', '')).toBe('short');
    expect(pressure(4, '60')).toBe('short');
    expect(pressure(1, '10')).toBe('ok');
    expect(pressure(1, '9')).toBe('short');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
