// RTM F-12c: the user's own sidebar order, kept in belayterm's preferences, never ~/.ssh.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { loadHostOrder, loadHostSort, saveHostOrder, saveHostSort } from '../../src/main/appearance';
import type { HostSort } from '../../src/shared/ipc';
import { diskConfigFiles } from '../../src/main/ssh/config-load';
import { createHostService, inUserOrder } from '../../src/main/ssh/host-service';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const CONFIG = ['Host web', '    HostName 10.0.0.1', 'Host db', '    HostName 10.0.0.2', 'Host build', '    HostName 10.0.0.3', ''].join('\n');

function setUp(initial: string[] = []) {
  const home = mkdtempSync(join(tmpdir(), 'belayterm-order-'));
  dirs.push(home);
  mkdirSync(join(home, '.ssh'), { mode: 0o700 });
  writeFileSync(join(home, '.ssh', 'config'), CONFIG, { mode: 0o600 });
  let order = initial;
  let sort: HostSort = 'own';
  const service = createHostService({
    files: diskConfigFiles,
    environment: { homeDir: home, localUser: 'alice', env: {}, path: posix },
    hostOrder: { get: () => order, set: (next) => (order = next) },
    hostSort: { get: () => sort, set: (next) => (sort = next) },
    connector: () => new Promise(() => undefined),
  });
  return { service, home, order: () => order };
}

describe('inUserOrder', () => {
  const hosts = ['a', 'b', 'c', 'd'].map((alias) => ({ alias }));
  it('puts the saved ones first, as saved, and the rest after in config order', () => {
    expect(inUserOrder(hosts, ['c', 'a']).map((host) => host.alias)).toEqual(['c', 'a', 'b', 'd']);
  });
  it('passes over a saved name that is no longer a host', () => {
    expect(inUserOrder(hosts, ['gone', 'd']).map((host) => host.alias)).toEqual(['d', 'a', 'b', 'c']);
  });
  it('is config order when nothing is saved', () => {
    expect(inUserOrder(hosts, []).map((host) => host.alias)).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('the host service', () => {
  it('lists in the saved order, and saves a new one', async () => {
    const { service, order, home } = setUp(['build']);
    expect((await service.list()).hosts.map((host) => host.id)).toEqual(['build', 'web', 'db']);
    const after = await service.setOrder(['db', 'web', 'build']);
    expect(after.hosts.map((host) => host.id)).toEqual(['db', 'web', 'build']);
    expect(order()).toEqual(['db', 'web', 'build']);
    // The user's own config is left exactly as it was.
    expect(readFileSync(join(home, '.ssh', 'config'), 'utf8')).toBe(CONFIG);
  });

  it('keeps only names that are hosts, each once', async () => {
    const { service, order } = setUp();
    await service.list();
    await service.setOrder(['db', 'nope', 'db', 'web']);
    expect(order()).toEqual(['db', 'web']);
  });

  it('says how the sidebar is sorted, and remembers it', async () => {
    const { service } = setUp();
    expect((await service.list()).sort).toBe('own');
    expect((await service.setSort('name')).sort).toBe('name');
    expect((await service.list()).sort).toBe('name');
  });
});

describe('preferences.json', () => {
  it('keeps the order and the sort beside each other, and reads junk as the defaults', () => {
    const dir = mkdtempSync(join(tmpdir(), 'belayterm-prefs-'));
    dirs.push(dir);
    expect(loadHostOrder(dir)).toEqual([]);
    expect(loadHostSort(dir)).toBe('own');
    saveHostOrder(dir, ['db', 'web']);
    saveHostSort(dir, 'name');
    expect(loadHostOrder(dir)).toEqual(['db', 'web']);
    expect(loadHostSort(dir)).toBe('name');
    writeFileSync(join(dir, 'preferences.json'), JSON.stringify({ hostOrder: 'web', hostSort: 'loudest', connectedFirst: 'yes' }));
    expect(loadHostOrder(dir)).toEqual([]);
    expect(loadHostSort(dir)).toBe('own');
  });

  it('keeps "Connected first" switched on from before 0.1.15 as the Connected first sort', () => {
    const dir = mkdtempSync(join(tmpdir(), 'belayterm-prefs-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'preferences.json'), JSON.stringify({ connectedFirst: true }));
    expect(loadHostSort(dir)).toBe('connected');
    // Once chosen in the menu, the menu's choice wins over the old switch.
    saveHostSort(dir, 'own');
    expect(loadHostSort(dir)).toBe('own');
  });
});
