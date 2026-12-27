/**
 * Regression (owner 2026-12-27): "if we click Open installer it should close belayterm
 * automatically, otherwise it doesn't install, says application is open".
 */
import { describe, expect, it } from 'vitest';

import { openInstaller, QUIT_AFTER_OPEN_MS, type InstallerOpenDependencies } from '../../src/main/installer-open';
import { readSources } from '../helpers/source';

function fake(platform: NodeJS.Platform, openProblem = ''): InstallerOpenDependencies & { log: string[] } {
  const log: string[] = [];
  return {
    log,
    platform,
    openPath: (path) => {
      log.push(`open ${path}`);
      return Promise.resolve(openProblem);
    },
    showInFolder: (path) => log.push(`show ${path}`),
    quit: () => log.push('quit'),
    wait: (ms) => {
      log.push(`wait ${String(ms)}`);
      return Promise.resolve();
    },
  };
}

describe('opening the downloaded installer', () => {
  it.each(['darwin', 'win32'] as const)('on %s opens it, then quits so it can replace belayterm', async (platform) => {
    const deps = fake(platform);
    expect(await openInstaller('/Downloads/belayterm-9.9.9.dmg', deps)).toBe('quitting');
    expect(deps.log).toEqual(['open /Downloads/belayterm-9.9.9.dmg', `wait ${String(QUIT_AFTER_OPEN_MS)}`, 'quit']);
  });

  it('stays open when the installer did not open, so the user is not left with neither', async () => {
    const deps = fake('darwin', 'Failed to open path');
    expect(await openInstaller('/Downloads/belayterm-9.9.9.dmg', deps)).toBe('failed');
    expect(deps.log).not.toContain('quit');
  });

  it('on Linux shows the AppImage in its folder and keeps running', async () => {
    const deps = fake('linux');
    expect(await openInstaller('/Downloads/belayterm-9.9.9.AppImage', deps)).toBe('shown');
    expect(deps.log).toEqual(['show /Downloads/belayterm-9.9.9.AppImage']);
  });

  it('quits through app.quit, so every session is detached, never killed', () => {
    const index = readSources('src/main').find((each) => each.rel === 'src/main/index.ts')?.code ?? '';
    expect(index).toContain('quit: () => app.quit(),');
    expect(index).toMatch(/app\.on\("before-quit"[\s\S]*?attachments\.detachAll\(\);/);
  });
});
