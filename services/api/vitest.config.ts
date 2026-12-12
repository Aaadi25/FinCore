import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup-env.ts'],
    // integration tests share one database; run files sequentially for deterministic state
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 60000,
    coverage: { provider: 'v8', reporter: ['text', 'json-summary', 'html'], include: ['src/**'] },
  },
});
