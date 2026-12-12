import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { environment: 'node', include: ['tests/eval/**/*.eval.test.ts'], setupFiles: ['tests/setup-env.ts'], fileParallelism: false, testTimeout: 120000, hookTimeout: 60000 },
});
