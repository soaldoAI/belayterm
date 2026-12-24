/**
 * The integration suite: belayterm's SSH transport against a real sshd in a container.
 *
 * Separate from vitest.config.ts because it needs Docker and the OpenSSH client tools, takes
 * tens of seconds, and must never be the reason `npm test` is skipped on a laptop. Run it with
 * `npm run test:integration`. CLAUDE.md: "Integration tests run against a real `tmux` in a
 * container, not a mock" — the same rule, applied to the SSH layer under it.
 */
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: { '@shared': fileURLToPath(new URL('./src/shared', import.meta.url)) },
  },
  test: {
    include: ['test/integration/**/*.itest.ts'],
    environment: 'node',
    testTimeout: 60_000,
    hookTimeout: 180_000,
    // One container, shared by every test in the file; the last test kills it.
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
