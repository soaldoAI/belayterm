// RTM F-12b: editing and removing a host belayterm added, through the host service, against
// real files in a scratch home. host-files.test.ts covers the byte-level rewriting.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { INCLUDE_LINE } from '../../src/main/host-files';
import { diskConfigFiles } from '../../src/main/ssh/config-load';
import { createHostService, type WriteConfirmation } from '../../src/main/ssh/host-service';
import type { HostChoice, NewHost } from '../../src/shared/ipc';

const homes: string[] = [];
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const OWN = 'Host web1\n    HostName 10.0.0.42\n    User alice\n\nHost db1\n    HostName 10.0.0.50\n    User alice\n';
const fields = (extra: Partial<NewHost> = {}): NewHost => ({
  template: 'plain',
  alias: 'web1',
  hostName: '10.0.0.42',
  user: 'alice',
  port: null,
  identityFile: null,
  jumpHost: null,
  region: null,
  profile: null,
  project: null,
  zone: null,
  ...extra,
});

function setUp(answer = true, choice: HostChoice | null = null) {
  const home = mkdtempSync(join(tmpdir(), 'belayterm-edit-'));
  homes.push(home);
  const ssh = join(home, '.ssh');
  mkdirSync(ssh, { mode: 0o700 });
  // The user's own host, in their own file: never editable here.
  writeFileSync(join(ssh, 'config'), `${INCLUDE_LINE}\n\nHost mine\n    HostName 10.0.0.1\n`, { mode: 0o600 });
  writeFileSync(join(ssh, 'belayterm.conf'), OWN, { mode: 0o600 });
  const asked: WriteConfirmation[] = [];
  let stored = choice;
  const service = createHostService({
    files: diskConfigFiles,
    environment: { homeDir: home, localUser: 'alice', env: {}, path: posix },
    confirmWrite: (request) => {
      asked.push(request);
      return Promise.resolve(answer);
    },
    hostChoice: { get: () => stored, set: (next) => (stored = next) },
    // Never resolves: "connecting" is all a test needs of a host in use.
    connector: () => new Promise(() => undefined),
  });
  return { service, ssh, asked, choice: () => stored };
}

describe('editing hosts belayterm added', () => {
  it('marks only the hosts in belayterm.conf as editable, and gives their fields', async () => {
    const { service } = setUp();
    const list = await service.list();
    expect(list.hosts.map((host) => [host.alias, host.editable])).toEqual([
      ['web1', true],
      ['db1', true],
      ['mine', false],
    ]);
    expect(await service.getEditable('web1')).toEqual(fields());
    expect(await service.getEditable('mine')).toBeNull();
  });

  it('saves an edit after the user says yes, showing the old and new entry', async () => {
    const { service, ssh, asked } = setUp();
    await service.list();
    expect(await service.saveEdit('web1', fields({ port: 2222 }))).toEqual({ ok: true });
    expect(asked).toEqual([
      {
        kind: 'edit-host',
        alias: 'web1',
        before: 'Host web1\n    HostName 10.0.0.42\n    User alice\n',
        text: 'Host web1\n    HostName 10.0.0.42\n    User alice\n    Port 2222\n',
      },
    ]);
    expect(readFileSync(join(ssh, 'belayterm.conf'), 'utf8')).toBe(OWN.replace('User alice\n\n', 'User alice\n    Port 2222\n\n'));
    expect(readdirSync(ssh).filter((name) => name.includes('backup'))).toHaveLength(1);
    expect((await service.list()).hosts.find((host) => host.alias === 'web1')?.port).toBe(2222);
  });

  it('changes nothing when the user says no', async () => {
    const { service, ssh } = setUp(false);
    await service.list();
    expect(await service.saveEdit('web1', fields({ port: 2222 }))).toEqual({ ok: false, problem: 'cancelled' });
    expect(await service.remove('web1')).toEqual({ ok: false, problem: 'cancelled' });
    expect(readFileSync(join(ssh, 'belayterm.conf'), 'utf8')).toBe(OWN);
    expect(readdirSync(ssh).some((name) => name.includes('backup'))).toBe(false);
  });

  it('will not rename onto another host, its own name being fine', async () => {
    const { service, asked } = setUp();
    await service.list();
    for (const taken of ['db1', 'mine', 'MINE']) {
      const preview = await service.previewEdit('web1', fields({ alias: taken }));
      expect(preview.ok, taken).toBe(false);
      expect(await service.saveEdit('web1', fields({ alias: taken }))).toMatchObject({ ok: false, errors: { alias: expect.any(String) } });
    }
    expect((await service.previewEdit('web1', fields())).ok).toBe(true);
    expect(asked).toEqual([]);
  });

  it('renames a host, and carries it over in the host choice', async () => {
    const { service, choice } = setUp(true, { aliases: ['web1', 'mine'] });
    await service.list();
    expect(await service.saveEdit('web1', fields({ alias: 'web2' }))).toEqual({ ok: true });
    expect(choice()).toEqual({ aliases: ['mine', 'web2'] });
    expect((await service.list()).hosts.map((host) => host.alias)).toEqual(['web2', 'db1', 'mine']);
  });

  it('removes a host, and drops it from the host choice', async () => {
    const { service, ssh, asked, choice } = setUp(true, { aliases: ['web1', 'db1'] });
    await service.list();
    expect(await service.remove('web1')).toEqual({ ok: true });
    expect(asked[0]).toEqual({ kind: 'remove-host', alias: 'web1', before: 'Host web1\n    HostName 10.0.0.42\n    User alice\n', alsoInOwnConfig: false });
    expect(readFileSync(join(ssh, 'belayterm.conf'), 'utf8')).toBe('Host db1\n    HostName 10.0.0.50\n    User alice\n');
    expect(choice()).toEqual({ aliases: ['db1'] });
  });

  it("never edits or removes the user's own hosts", async () => {
    const { service, ssh, asked } = setUp();
    await service.list();
    const config = readFileSync(join(ssh, 'config'), 'utf8');
    expect(await service.saveEdit('mine', fields({ alias: 'mine', hostName: '10.0.0.2' }))).toEqual({ ok: false, problem: 'not-editable' });
    expect(await service.remove('mine')).toEqual({ ok: false, problem: 'not-editable' });
    expect(readFileSync(join(ssh, 'config'), 'utf8')).toBe(config);
    expect(asked).toEqual([]);
  });

  it('will not rename or remove a host in use, but saves other changes to it', async () => {
    const { service } = setUp();
    await service.list();
    service.connect('web1');
    expect(await service.remove('web1')).toEqual({ ok: false, problem: 'connected' });
    expect(await service.saveEdit('web1', fields({ alias: 'web2' }))).toEqual({ ok: false, problem: 'connected' });
    expect(await service.saveEdit('web1', fields({ user: 'bob' }))).toEqual({ ok: true });
    service.shutdown();
  });
});
