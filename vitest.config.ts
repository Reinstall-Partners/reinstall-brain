import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The session hook and the reminder read plan usage (hooks/usage.mjs): in tests, from the cache only,
    // never the sign-in or the network. Every process a test starts inherits this.
    env: { REINSTALL_BRAIN_USAGE_OFFLINE: '1' },
  },
});
