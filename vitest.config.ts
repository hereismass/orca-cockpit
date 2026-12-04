import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts', 'test/**/*.test.tsx'],
    environment: 'node',
    testTimeout: 20_000,
    // A zone away from UTC, so local-time handling is actually tested.
    env: { TZ: 'America/New_York' },
  },
});
