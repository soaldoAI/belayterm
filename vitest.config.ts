/**
 * Vitest configuration for belayterm.
 *
 * Two environments, deliberately:
 *  - `node`   — the default. Main-process tests, and every test that reads source files to
 *               assert an invariant (the security posture, the IPC surface).
 *  - `jsdom`  — anything under `test/renderer/`. The renderer is sandboxed and has no Node,
 *               so its tests must not accidentally get Node globals.
 *
 * The integration suite (a real sshd in a container) has its own config,
 * vitest.integration.config.ts, and its own script, so that it never slows or blocks this one.
 */
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const resolveFromRoot = (relativePath: string): string =>
  fileURLToPath(new URL(relativePath, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      // Mirrors `paths` in tsconfig.json and tsconfig.main.json. Without this, a test that
      // imports the IPC contract the way main/renderer import it would not resolve.
      '@shared': resolveFromRoot('./src/shared'),
    },
  },
  test: {
    // Vitest 4 removed `environmentMatchGlobs`; `projects` is its replacement. `extends: true`
    // gives both projects every option below, so the two differ only in where and how they run.
    projects: [
      {
        extends: true,
        test: {
          name: 'main',
          include: ['test/**/*.test.ts'],
          exclude: ['test/renderer/**'],
          environment: 'node',
        },
      },
      {
        extends: true,
        test: {
          name: 'renderer',
          include: ['test/renderer/**/*.test.ts'],
          environment: 'jsdom',
        },
      },
    ],
    // A test that silently passes because a mock leaked is worse than no test.
    clearMocks: true,
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,
    // Nothing here does long-running I/O; a slow test means something is wrong.
    testTimeout: 10_000,
  },
});
