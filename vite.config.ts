/**
 * Vite configuration for the renderer.
 *
 * The renderer is the sandboxed half: it builds to plain files that the main process serves
 * from `app://belayterm/` (src/main/app-protocol.ts). Main-process code is not
 * built by Vite at all — `tsc -p tsconfig.main.json` emits it.
 */
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { contentSecurityPolicy } from './src/main/csp.ts';

const fromRoot = (relativePath: string): string =>
  fileURLToPath(new URL(relativePath, import.meta.url));

/**
 * Stamp the production CSP into the built HTML as well as serving it as a header.
 *
 * The header from `src/main/security.ts` is authoritative and is what actually enforces the
 * policy. This is the second copy: if someone later changes how the renderer is loaded — a
 * custom protocol, a different session, a window created without going through the shared
 * helper — the meta tag still binds. The string comes from the same function, so the two
 * cannot drift.
 *
 * Build only. In development the dev server needs the looser policy (Vite's inline Fast
 * Refresh preamble), and that relaxation should exist in exactly one place: the header.
 */
function productionCspMetaTag(): Plugin {
  return {
    name: 'belayterm:csp-meta',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler: () => [
        {
          tag: 'meta',
          attrs: {
            'http-equiv': 'Content-Security-Policy',
            content: contentSecurityPolicy('production', { forMetaTag: true }),
          },
          injectTo: 'head-prepend',
        },
        {
          // Filled in for each page load by app-protocol.ts (csp.ts, `stampStyleNonce`).
          tag: 'meta',
          attrs: { name: 'bt-style-nonce', content: '' },
          injectTo: 'head',
        },
      ],
    },
  };
}

export default defineConfig({
  root: fromRoot('.'),
  /*
   * Relative asset URLs, so the bundle does not depend on where it is served from: it is
   * served from `app://belayterm/`, and relative paths keep it loadable from anywhere else.
   */
  base: './',
  plugins: [react(), productionCspMetaTag()],
  resolve: {
    alias: {
      // Mirrors `paths` in tsconfig.json and the alias in vitest.config.ts. The renderer
      // imports the IPC contract through this.
      '@shared': fromRoot('./src/shared'),
    },
  },
  build: {
    outDir: 'dist/renderer',
    emptyOutDir: true,
    /*
     * The only browser this bundle will ever run in is the Chromium that ships inside the
     * Electron version in package.json — verified as Chromium 156 for Electron 45.8.2 by
     * reading `process.versions.chrome` from a real run, not from release notes. Targeting it
     * directly means no transpilation or polyfill for syntax Chromium already has.
     */
    target: 'chrome156',
    // A stack trace from a packaged app is unreadable without these, and there is no
    // telemetry that would have collected the original error for us.
    sourcemap: true,
    /*
     * Never turn a small asset into a data: URL. The CSP allows fonts and images from 'self'
     * only, and it should stay that way, so an inlined font (the bundled fonts' smallest
     * unicode-range subsets are under Vite's default 4 KiB) is blocked and that script's glyphs
     * fall back silently. Found by the UI test (test/e2e), which fails on any CSP violation.
     */
    assetsInlineLimit: 0,
  },
  server: {
    port: 5173,
    /*
     * Fail instead of sliding to 5174. `src/main/env.ts` hardcodes this port as the dev
     * default, and a dev server that quietly moves leaves the window pointed at nothing.
     */
    strictPort: true,
  },
  // The main process logs to the same terminal under `npm run dev`; clearing it eats those.
  clearScreen: false,
});
