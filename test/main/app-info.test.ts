// 0.1.9: About said "Commit unknown" in every release, because the release build never
// passed the commit in. It now arrives in the packaged package.json (release.yml).
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: true, getAppPath: () => '', getName: () => 'belayterm', getVersion: () => '0.0.0' } }));

const { packagedCommit } = await import('../../src/main/app-info');

function appWith(contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'bt-appinfo-'));
  writeFileSync(join(dir, 'package.json'), contents);
  return dir;
}

describe('packagedCommit', () => {
  it('reads the commit release.yml writes in', () => {
    expect(packagedCommit(appWith(JSON.stringify({ belaytermCommit: '3f2a9c1d0e' })))).toBe('3f2a9c1d0e');
  });

  it('takes nothing that is not a commit id, and survives a missing or broken file', () => {
    expect(packagedCommit(appWith(JSON.stringify({ belaytermCommit: '<script>' })))).toBeNull();
    expect(packagedCommit(appWith(JSON.stringify({ belaytermCommit: 42 })))).toBeNull();
    expect(packagedCommit(appWith(JSON.stringify({})))).toBeNull();
    expect(packagedCommit(appWith('{ not json'))).toBeNull();
    expect(packagedCommit(join(tmpdir(), 'bt-no-such-dir'))).toBeNull();
  });
});
