/**
 * The PATH a ProxyCommand runs with on macOS. Regression for the first tester (2026-12-23):
 * `ssh <host>` through `aws ssm start-session` worked in Terminal, while belayterm,
 * opened from the Dock, said "ProxyCommand stopped before connecting". `aws` and
 * `session-manager-plugin` were in /opt/homebrew/bin.
 */
import { afterEach, describe, expect, it } from 'vitest';

import {
  MACOS_TOOL_DIRECTORIES,
  macosProxyPath,
  proxyCommandEnvironment,
  resetProxyCommandEnvironment,
} from '../../src/main/ssh/proxy-command';

const LAUNCHD_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

afterEach(() => resetProxyCommandEnvironment());

describe('the ProxyCommand PATH on macOS', () => {
  it('finds Homebrew tools even when the login shell never answered', () => {
    const path = macosProxyPath(null, LAUNCHD_PATH).split(':');
    expect(path).toContain('/opt/homebrew/bin');
    expect(path).toContain('/usr/local/bin');
    expect(path.slice(0, 4)).toEqual(LAUNCHD_PATH.split(':'));
  });

  it("puts the login shell's own PATH first, and lists each folder once", () => {
    const path = macosProxyPath('/Users/alice/bin:/opt/homebrew/bin:/usr/bin', LAUNCHD_PATH).split(':');
    expect(path[0]).toBe('/Users/alice/bin');
    expect(path[1]).toBe('/opt/homebrew/bin');
    expect(new Set(path).size).toBe(path.length);
    for (const folder of MACOS_TOOL_DIRECTORIES) {
      expect(path).toContain(folder);
    }
  });

  it('asks a shell that did not answer again on the next connection, but remembers one that did', async () => {
    let asked = 0;
    const silent = () => {
      asked += 1;
      return Promise.resolve(null);
    };
    await proxyCommandEnvironment('darwin', { PATH: LAUNCHD_PATH }, silent);
    await proxyCommandEnvironment('darwin', { PATH: LAUNCHD_PATH }, silent);
    expect(asked).toBe(2);

    resetProxyCommandEnvironment();
    asked = 0;
    const answering = () => {
      asked += 1;
      return Promise.resolve('/opt/homebrew/bin:/usr/bin');
    };
    const first = await proxyCommandEnvironment('darwin', { PATH: LAUNCHD_PATH }, answering);
    await proxyCommandEnvironment('darwin', { PATH: LAUNCHD_PATH }, answering);
    expect(asked).toBe(1);
    expect(first['PATH']?.startsWith('/opt/homebrew/bin:')).toBe(true);
  });

  it('leaves other platforms exactly as they are', async () => {
    const base = { PATH: '/usr/bin' };
    expect(await proxyCommandEnvironment('linux', base, () => Promise.resolve('/elsewhere'))).toBe(base);
  });
});
