/**
 * Tests against REAL cloud services (test/real). Never in CI or `npm test`: they need a cloud
 * sign-in, which is never stored in GitHub. See test/real/aws-start-stop.rtest.ts.
 */
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: { '@shared': fileURLToPath(new URL('./src/shared', import.meta.url)) },
  },
  test: {
    include: ['test/real/**/*.rtest.ts'],
    environment: 'node',
    testTimeout: 60_000,
    hookTimeout: 600_000,
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
