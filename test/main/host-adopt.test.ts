// "Make editable" (owner 2026-12-26): copying one of the user's own hosts from ~/.ssh/config
// into belayterm.conf, through the host service, against real files in a scratch home.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { INCLUDE_LINE } from '../../src/main/host-files';
import { diskConfigFiles } from '../../src/main/ssh/config-load';
import { createHostService, type WriteConfirmation } from '../../src/main/ssh/host-service';

const homes: string[] = [];
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const CONFIG = [
  'Host web',
  '    HostName 10.0.0.42',
  '    User alice',
  '    Port 2222',
  '',
  // Something the Add host templates cannot say: never copied, so never half-copied.
  'Host tunnel',
  '    HostName 10.0.0.43',
  '    LocalForward 8080 localhost:80',
  '',
  'Host twice',
  '    HostName 10.0.0.44',
  'Host twice',
  '    User alice',
  '',
].join('\n');

function setUp(answer = true, config = CONFIG) {
  const home = mkdtempSync(join(tmpdir(), 'belayterm-adopt-'));
  homes.push(home);
  const ssh = join(home, '.ssh');
  mkdirSync(ssh, { mode: 0o700 });
  writeFileSync(join(ssh, 'config'), config, { mode: 0o600 });
  const asked: WriteConfirmation[] = [];
  const service = createHostService({
    files: diskConfigFiles,
    environment: { homeDir: home, localUser: 'alice', env: {}, path: posix },
    confirmWrite: (request) => {
      asked.push(request);
      return Promise.resolve(answer);
    },
    connector: () => new Promise(() => undefined),
  });
  return { service, ssh, asked };
}

const row = async (service: ReturnType<typeof setUp>['service'], alias: string) =>
  (await service.list()).hosts.find((host) => host.alias === alias);

describe('Make editable', () => {
  it('offers it only for a host of the user\'s own that belayterm can copy field for field', async () => {
    const { service } = setUp();
    expect(await row(service, 'web')).toMatchObject({ editable: false, adoptable: true, alsoInOwnConfig: false });
    expect(await row(service, 'tunnel')).toMatchObject({ editable: false, adoptable: false });
    expect(await row(service, 'twice')).toMatchObject({ editable: false, adoptable: false });
  });

  it('copies the entry into belayterm.conf after the user\'s yes, adds the Include, and leaves config\'s lines as they were', async () => {
    const { service, ssh, asked } = setUp();
    await service.list();
    expect(await service.adopt('web')).toEqual({ ok: true });
    expect(asked).toEqual([
      { kind: 'adopt-host', alias: 'web', text: 'Host web\n    HostName 10.0.0.42\n    User alice\n    Port 2222\n', addsInclude: true },
    ]);
    // belayterm.conf starts with its usual header, as when Add host makes it.
    expect(readFileSync(join(ssh, 'belayterm.conf'), 'utf8')).toMatch(/^# Hosts added in belayterm\..*\n\nHost web\n {4}HostName 10\.0\.0\.42\n {4}User alice\n {4}Port 2222\n$/);
    // The one change to config is the Include on top, as for Add host; every line of the user's stays.
    const config = readFileSync(join(ssh, 'config'), 'utf8');
    expect(config.endsWith(CONFIG)).toBe(true);
    expect(config.slice(0, config.length - CONFIG.length)).toContain(`${INCLUDE_LINE}\n`);
    expect(readdirSync(ssh).some((name) => name.startsWith('config.belayterm-backup-'))).toBe(true);
    // Now Edit, and the Settings note that the user's own entry is still there.
    expect(await row(service, 'web')).toMatchObject({ editable: true, adoptable: false, alsoInOwnConfig: true });
    // The host still resolves exactly as before: same address, user and port.
    expect(await row(service, 'web')).toMatchObject({ address: '10.0.0.42', user: 'alice', port: 2222 });
  });

  it('writes nothing when the user says no', async () => {
    const { service, ssh } = setUp(false);
    await service.list();
    expect(await service.adopt('web')).toEqual({ ok: false, problem: 'cancelled' });
    expect(readdirSync(ssh).sort()).toEqual(['config']);
    expect(readFileSync(join(ssh, 'config'), 'utf8')).toBe(CONFIG);
  });

  it('refuses a host it cannot copy, one already editable, and a name it never listed, without asking', async () => {
    const { service, asked } = setUp();
    await service.list();
    expect(await service.adopt('tunnel')).toEqual({ ok: false, problem: 'not-adoptable' });
    expect(await service.adopt('twice')).toEqual({ ok: false, problem: 'not-adoptable' });
    expect(await service.adopt('nope')).toEqual({ ok: false, problem: 'not-adoptable' });
    expect(await service.adopt('web')).toEqual({ ok: true });
    expect(await service.adopt('web')).toEqual({ ok: false, problem: 'not-adoptable' });
    expect(asked.map((request) => request.kind)).toEqual(['adopt-host']);
  });

  it('tells the remove dialog when the user\'s own entry will still be there', async () => {
    const { service, asked } = setUp();
    await service.list();
    await service.adopt('web');
    await service.list();
    expect(await service.remove('web')).toEqual({ ok: true });
    expect(asked.at(-1)).toMatchObject({ kind: 'remove-host', alias: 'web', alsoInOwnConfig: true });
    // Back to the user's own entry: listed, not editable, offered again.
    expect(await row(service, 'web')).toMatchObject({ editable: false, adoptable: true, address: '10.0.0.42' });
  });
});
