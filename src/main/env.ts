/**
 * Where this process is running and what it should load.
 *
 * Kept apart from `index.ts` so that `security.ts` and the window code agree on one answer
 * instead of each re-deriving it from `process.env`.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app } from 'electron';

/**
 * Development is opt-in and explicit — and impossible in a packaged build.
 *
 * Opt-in, because `app.isPackaged` is false in two situations that need opposite behaviour:
 * `npm run dev` (a Vite dev server is up, load it) and `npm run build && npm start` (no dev
 * server exists, load the built bundle). Guessing wrong gives a blank window.
 *
 * Impossible when packaged, because dev mode loads a URL from an environment variable with
 * the preload bridge attached, loosens the CSP and adds DevTools. Anyone who can set an
 * environment variable for the user (a wrapper script, `launchctl setenv`) could otherwise
 * point the signed app at their own page and drive the user's SSH connections from it.
 * Found by the security review of 2026-12-22.
 */
export const isDevelopment: boolean =
  !app.isPackaged &&
  (process.env['BELAYTERM_DEV_SERVER_URL'] !== undefined || process.env['NODE_ENV'] === 'development');

/**
 * Must match `server.port` in `vite.config.ts`, which sets `strictPort` so that a port clash
 * fails the dev server loudly rather than silently moving to 5174 and leaving us pointed at
 * nothing.
 */
const DEFAULT_DEV_SERVER_URL = 'http://localhost:5173';

/**
 * The dev server, held to plain http on this machine. Even unpackaged, a page from anywhere
 * else gets the bridge, so anything that is not loopback falls back to the default.
 */
export function parseDevServerUrl(value: string | undefined): string {
  if (value === undefined) {
    return DEFAULT_DEV_SERVER_URL;
  }
  try {
    const url = new URL(value.trim());
    const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
    return url.protocol === 'http:' && loopback && url.username === '' && url.password === ''
      ? url.origin
      : DEFAULT_DEV_SERVER_URL;
  } catch {
    return DEFAULT_DEV_SERVER_URL;
  }
}

export const devServerUrl: string = parseDevServerUrl(process.env['BELAYTERM_DEV_SERVER_URL']);

/**
 * `import.meta.url` rather than `__dirname`: this package is `"type": "module"` and the main
 * process really does run as ESM, where `__dirname` does not exist.
 */
const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));

/**
 * Anchored to the app root, not to this file.
 *
 * Where the compiled main process lands depends on `outDir`/`rootDir` in tsconfig.main.json,
 * and those are currently inconsistent with package.json's `main` field (reported with Phase
 * 1 — the emitted entry is `dist/main/main/index.js`, the manifest says `dist/main/index.js`).
 * Walking up a fixed number of directories from here would quietly break whichever way that
 * is resolved. `app.getAppPath()` is the project root when unpackaged and the asar root when
 * packaged, and electron-builder's `files` glob for `dist` keeps `dist/renderer/` in the
 * same place inside both.
 */
export const rendererEntryFile: string = path.join(
  app.getAppPath(),
  'dist',
  'renderer',
  'index.html',
);

/** Emitted alongside this file by the same `tsc` run, so this one *is* layout-independent. */
export const preloadScript: string = path.resolve(moduleDirectory, 'preload.js');

/**
 * The macOS SSH_ASKPASS script (resources/askpass-macos). It must be a real, executable file
 * that `ssh-add` can run, so it cannot live inside the asar: packaged, electron-builder copies
 * it beside the asar (`extraResources`) inside the signed bundle; unpackaged, it is the
 * repository's copy.
 */
export function askpassScript(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'askpass-macos')
    : path.join(app.getAppPath(), 'resources', 'askpass-macos');
}
