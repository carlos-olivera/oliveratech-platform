import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Integration tests share one database; run files sequentially to keep them deterministic.
    fileParallelism: false,
    testTimeout: 20_000,
  },
});
