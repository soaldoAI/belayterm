/**
 * The build's identity, as shown in the About dialog and returned by `app:getInfo`.
 *
 * One function so the dialog and the IPC channel cannot disagree about what version is
 * running — a version mismatch between the menu and the UI is exactly the kind of thing that
 * wastes an hour of a bug report.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';
import type { AppInfo } from '../shared/ipc.js';

/**
 * Relative imports, not the `@shared/*` alias, in every main-process file that needs the
 * contract at runtime: `tsc` does not rewrite path aliases on emit, so an aliased import
 * compiles cleanly and then fails at startup with ERR_MODULE_NOT_FOUND. `rootDir: "src"`
 * makes the emitted tree mirror the source tree, so these relative paths hold in `dist/`.
 */

/** A commit id as git prints it: what extraMetadata may carry, and nothing else. */
const COMMIT = /^[0-9a-f]{7,40}$/;

/** The `belaytermCommit` electron-builder wrote into the app's package.json, if it is one. */
export function packagedCommit(appPath: string): string | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(appPath, 'package.json'), 'utf8'));
    const value = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>)['belaytermCommit'] : undefined;
    return typeof value === 'string' && COMMIT.test(value) ? value : null;
  } catch {
    return null;
  }
}

function resolveCommit(): string {
  /*
   * A packaged build learns its commit from the environment at package time. Nothing is
   * written into the source tree and nothing is read from `.git` at runtime — an installed
   * app has no repository to read. CI should pass it through electron-builder, e.g.
   *   electron-builder --config.extraMetadata.belaytermCommit=$GITHUB_SHA
   * and export BELAYTERM_COMMIT for the unpackaged case.
   */
  const injected = process.env['BELAYTERM_COMMIT']?.trim();
  if (injected !== undefined && injected.length > 0) {
    return injected;
  }
  // release.yml writes it into the packaged package.json (extraMetadata), from 0.1.9.
  const packaged = packagedCommit(app.getAppPath());
  if (packaged !== null) {
    return packaged;
  }
  // 'dev' is the honest answer for an unpackaged run; 'unknown' is the honest answer for a
  // packaged build whose pipeline forgot to inject one. Neither pretends to be a commit.
  return app.isPackaged ? 'unknown' : 'dev';
}

export function getAppInfo(): AppInfo {
  return {
    name: app.getName(),
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: process.platform,
    commit: resolveCommit(),
  };
}
