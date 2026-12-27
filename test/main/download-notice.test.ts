/**
 * Telling the user an update finished downloading (owner 2026-12-27: "after download can I be
 * informed", "for MAC, linux, windows"): download-notice.ts.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { notificationText, tellDownloadDone, type AttentionDependencies, type DownloadOutcome } from '../../src/main/download-notice';
import { repoPath } from '../helpers/source';

function desktop(platform: NodeJS.Platform, { focused = false, supported = true } = {}): { deps: AttentionDependencies; did: string[]; click: () => void } {
  const did: string[] = [];
  let onClick = (): void => undefined;
  const deps: AttentionDependencies = {
    platform,
    focused: () => focused,
    notificationsSupported: () => supported,
    notify: (title, body, clicked) => {
      did.push(`notify: ${title} / ${body}`);
      onClick = clicked;
    },
    bounce: () => did.push('bounce'),
    flash: () => did.push('flash'),
    show: () => did.push('show'),
    openInstaller: () => did.push('open installer'),
  };
  return { deps, did, click: () => onClick() };
}

const saved: DownloadOutcome = { ok: true, version: '0.1.15' };
const failed: DownloadOutcome = { ok: false, version: '0.1.15' };

describe('when a download ends', () => {
  it('does nothing more while belayterm is in front: its own notice already says so', () => {
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const { deps, did } = desktop(platform, { focused: true });
      tellDownloadDone(saved, deps);
      expect(did, platform).toEqual([]);
    }
  });

  it('on a Mac, behind another app: a notification and one bounce of the Dock icon', () => {
    const { deps, did } = desktop('darwin');
    tellDownloadDone(saved, deps);
    expect(did).toEqual(['notify: belayterm 0.1.15 is downloaded / Click to install it.', 'bounce']);
  });

  it('on Windows and Linux: a notification and a flashing taskbar entry', () => {
    for (const platform of ['win32', 'linux'] as const) {
      const { deps, did } = desktop(platform);
      tellDownloadDone(saved, deps);
      expect(did, platform).toEqual(['notify: belayterm 0.1.15 is downloaded / Click to install it.', 'flash']);
    }
  });

  it('still asks for attention where the desktop has no notifications', () => {
    const { deps, did } = desktop('linux', { supported: false });
    tellDownloadDone(saved, deps);
    expect(did).toEqual(['flash']);
  });

  it('clicking it brings belayterm to the front and opens the checked installer', () => {
    const { deps, did, click } = desktop('darwin');
    tellDownloadDone(saved, deps);
    click();
    expect(did.slice(-2)).toEqual(['show', 'open installer']);
  });

  it('says when it failed, and clicking it only brings belayterm to the front', () => {
    const { deps, did, click } = desktop('win32');
    tellDownloadDone(failed, deps);
    expect(did[0]).toBe('notify: belayterm 0.1.15 could not be downloaded / Open belayterm to try again, or to use the browser.');
    click();
    expect(did.slice(-1)).toEqual(['show']);
    expect(did).not.toContain('open installer');
  });

  it('names the version and nothing else: no path, no host', () => {
    for (const outcome of [saved, failed]) {
      const { title, body } = notificationText(outcome);
      expect(`${title} ${body}`).not.toMatch(/[/\\\\]|@|\.com/);
    }
  });

  it('gives Windows the installer\'s own app id, or its notifications would not show', () => {
    const appId = (JSON.parse(readFileSync(repoPath('package.json'), 'utf8')) as { build: { appId: string } }).build.appId;
    expect(readFileSync(repoPath('src', 'main', 'index.ts'), 'utf8')).toContain(`app.setAppUserModelId("${appId}")`);
  });
});
