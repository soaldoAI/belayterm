/**
 * RTM F-27c, F-27d: the user's own folder groups. folders:get and folders:set through the REAL
 * handlers and the real preferences file, with a host connection that records every command,
 * to prove that moving a session or making a group never reaches the host.
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { loadFolderLayouts, saveFolderLayout } from '../../src/main/appearance';
import {
  MAX_EXTRA_FOLDERS,
  MAX_MOVED_SESSIONS,
  normalizeLayoutFolder,
  parseFolderLayout,
  parseFolderLayouts,
} from '../../src/shared/folder-layout';
import { fixtureEnvironment, fixtureFiles } from '../helpers/ssh-home';
import { ownPageEvent } from '../helpers/ipc-event';

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown;
const recorder = vi.hoisted(() => ({ invoke: new Map<string, IpcHandler>() }));

vi.mock('electron', async () => {
  const { electronMock } = await import('../helpers/electron-mock');
  const base = electronMock();
  const BrowserWindow = Object.assign(function BrowserWindowStub() {}, {
    fromWebContents: () => ({}),
    getAllWindows: () => [],
    getFocusedWindow: () => null,
  });
  return {
    ...base,
    BrowserWindow,
    ipcMain: {
      handle: (channel: string, handler: IpcHandler) => recorder.invoke.set(channel, handler),
      on: () => undefined,
    },
  };
});

const event = ownPageEvent();
const ran: string[] = [];
const dir = mkdtempSync(join(tmpdir(), 'belayterm-folders-'));

function call(channel: string, ...args: unknown[]): unknown {
  const handler = recorder.invoke.get(channel);
  if (handler === undefined) throw new Error(`no handler registered for ${channel}`);
  return handler(event, ...args);
}

beforeAll(async () => {
  const { registerIpcHandlers } = await import('../../src/main/ipc/handlers');
  const { createHostService } = await import('../../src/main/ssh/host-service');
  const service = createHostService({
    files: fixtureFiles,
    environment: fixtureEnvironment(),
    connector: () =>
      Promise.resolve({
        close: () => undefined,
        onLost: () => undefined,
        run: (command: string) => {
          ran.push(command);
          return Promise.resolve({ code: 0, stdout: '', stderr: '' });
        },
        runWithInput: (command: string) => {
          ran.push(command);
          return Promise.resolve({ code: 0, stdout: '', stderr: '' });
        },
        openShell: () => Promise.reject(new Error('not used here')),
        openChannel: () => Promise.reject(new Error('not used here')),
      }),
  });
  registerIpcHandlers(
    service,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { get: () => loadFolderLayouts(dir), set: (hostId, layout) => saveFolderLayout(dir, hostId, layout) },
  );
  await call('hosts:list');
  call('hosts:connect', 'web');
  await new Promise((resolve) => setTimeout(resolve, 0));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('folders:set and folders:get', () => {
  it('keeps a moved session and an empty group on this computer, and runs nothing on the host', () => {
    const before = ran.length;
    call('folders:set', 'web', { moved: { api: '~/code/app' }, extra: ['~/code/new/'] });
    expect(call('folders:get')).toEqual({ web: { moved: { api: '~/code/app' }, extra: ['~/code/new'] } });
    expect(ran.length).toBe(before);
    // Only the user can read the file it lives in, like every other preference. Windows has
    // no POSIX mode bits to check (its ACLs are not what statSync reports).
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, 'preferences.json')).mode & 0o077).toBe(0);
    }
  });

  it('removes the host entry when its layout is empty again', () => {
    call('folders:set', 'web', { moved: {}, extra: [] });
    expect(call('folders:get')).toEqual({});
  });

  it('refuses a host that is not listed', () => {
    expect(() => call('folders:set', 'nope', { moved: {}, extra: ['~/x'] })).toThrow(/IPC rejected/);
  });

  it.each([
    ['no layout', undefined],
    ['an array', []],
    ['a relative folder', { moved: {}, extra: ['code/app'] }],
    ['a folder with a newline', { moved: {}, extra: ['~/a\nb'] }],
    ['a folder with an escape', { moved: { api: '~/\u001b[31m' }, extra: [] }],
    ['a moved folder that is not a string', { moved: { api: 7 }, extra: [] }],
    ['a session name with a control character', { moved: { 'a\u0007': '~/x' }, extra: [] }],
    ['an extra key', { moved: {}, extra: [], run: 'rm -rf ~' }],
    ['a missing key', { moved: {} }],
    ['too many groups', { moved: {}, extra: Array.from({ length: MAX_EXTRA_FOLDERS + 1 }, (_, i) => `~/f${String(i)}`) }],
    [
      'too many moved sessions',
      { moved: Object.fromEntries(Array.from({ length: MAX_MOVED_SESSIONS + 1 }, (_, i) => [`s${String(i)}`, '~/x'])), extra: [] },
    ],
  ])('refuses %s, and keeps nothing of it', (_, layout) => {
    expect(() => call('folders:set', 'web', layout)).toThrow(/IPC rejected/);
    expect(call('folders:get')).toEqual({});
  });

  it('takes exactly two arguments, and folders:get none', () => {
    expect(() => call('folders:set', 'web')).toThrow(/IPC rejected/);
    expect(() => call('folders:set', 'web', { moved: {}, extra: [] }, 'more')).toThrow(/IPC rejected/);
    expect(() => call('folders:get', 'web')).toThrow(/IPC rejected/);
  });
});

describe('folders:find', () => {
  it('takes a listed host and one text, and runs nothing for anything else', async () => {
    const before = ran.length;
    for (const args of [[], ['web'], ['web', 7], ['web', ['~']], ['web', 'x'.repeat(1025)], ['web', '~/', 'more'], ['nope', '~/'], [null, '~/']]) {
      expect(() => call('folders:find', ...args), JSON.stringify(args)).toThrow(/IPC rejected/);
    }
    // Text that could be no folder is no error: it is somebody typing.
    expect(await call('folders:find', 'web', '~/a\nb')).toEqual([]);
    expect(await call('folders:find', 'web', 'a')).toEqual([]);
    expect(ran.length).toBe(before);
  });

  it('runs one command for a search, with nothing of the text in it', async () => {
    const before = ran.length;
    expect(await call('folders:find', 'web', '~/marker-text')).toEqual([]);
    expect(ran.length).toBe(before + 1);
    expect(JSON.stringify(ran.at(-1))).not.toContain('marker-text');
  });
});

describe('the folder check', () => {
  it('accepts ~, ~/… and absolute folders, without a trailing slash', () => {
    expect(normalizeLayoutFolder('~')).toBe('~');
    expect(normalizeLayoutFolder('/')).toBe('/');
    expect(normalizeLayoutFolder(' ~/code/app// ')).toBe('~/code/app');
    expect(normalizeLayoutFolder('/srv/app')).toBe('/srv/app');
    expect(normalizeLayoutFolder('app')).toBeNull();
    expect(normalizeLayoutFolder('')).toBeNull();
    expect(normalizeLayoutFolder('~/a\u2028b')).toBeNull();
    expect(normalizeLayoutFolder(`/${'a'.repeat(1024)}`)).toBeNull();
  });

  it('does not let a session called __proto__ reach the prototype', () => {
    expect(parseFolderLayout(JSON.parse('{"moved":{"__proto__":"~/x"},"extra":[]}'))).toBeNull();
  });

  it('drops one damaged host from the file and keeps the others', () => {
    expect(
      parseFolderLayouts({ web: { moved: {}, extra: ['~/a'] }, db: { moved: {}, extra: ['bad'] }, build: 'x' }),
    ).toEqual({ web: { moved: {}, extra: ['~/a'] } });
    expect(parseFolderLayouts('junk')).toEqual({});
  });

  it('reads a hand-edited preferences file through the same check', () => {
    const other = mkdtempSync(join(tmpdir(), 'belayterm-folders-'));
    try {
      writeFileSync(
        join(other, 'preferences.json'),
        JSON.stringify({ appearance: 'light', folderLayouts: { web: { moved: { api: 'relative' }, extra: [] } } }),
      );
      expect(loadFolderLayouts(other)).toEqual({});
      saveFolderLayout(other, 'db', { moved: {}, extra: ['~/x'] });
      const saved = JSON.parse(readFileSync(join(other, 'preferences.json'), 'utf8')) as Record<string, unknown>;
      // Other preferences are kept beside it.
      expect(saved['appearance']).toBe('light');
      expect(loadFolderLayouts(other)).toEqual({ db: { moved: {}, extra: ['~/x'] } });
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});
